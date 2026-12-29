/**
 * Account cloud — local data bridge, server side (Node only).
 *
 * Runs inside the local Next server (Electron child) or a self-hosted Web
 * server. It is the ONLY code that touches chats/settings/graph/auth.json for
 * account sync; the renderer talks to it through /api/account/local/*.
 *
 * Every function takes an explicit LocalPaths context instead of reading
 * config at import time, so tests can drive the real disk adapters against a
 * temp directory. Route handlers build the context from config.ts.
 *
 * Safety rules:
 *  - chat ids are `[A-Za-z0-9_-]+`; graph paths are validated relative POSIX
 *    paths (lib/account/graph-filter.ts) and stay inside data/graph;
 *  - no auth.json content ever enters settings or chats;
 *  - `sources.json` (local source paths) and temp/binary/symlink graph files
 *    are never listed, read for sync, applied, or tombstoned;
 *  - every apply is guarded by an optimistic-concurrency base value captured
 *    before the merge decision, so a local write racing a sync is never
 *    clobbered (reported as conflict and retried on the next pass);
 *  - apply emits the existing app events so open views refetch.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { emit } from "../../src/core/events.ts";
import { MAX_READABLE_CHAT_VERSION } from "../../src/core/contracts/chat.ts";
import { sanitizeUserSettings } from "../../src/core/settings.ts";
import { writeFileAtomicSync } from "../../src/store/atomic-write.ts";
import { AccountError } from "./errors.ts";
import { hashPayload, stableStringify } from "./hash.ts";
import { epochMs } from "./merge.ts";
import { isScannableGraphFileName, isSyncedGraphPath, isTextualGraphContent, GRAPH_MAX_FILE_BYTES } from "./graph-filter.ts";
import { mergeAppliedSettings, sanitizeSettingsForSync } from "./settings-sync.ts";
import { extractVaultKeys, isVaultKeyName } from "./vault-crypto.ts";
import { isReviewItemId, normalizeReviewSettings, validateReviewItemPayload, type ReviewItem, type ReviewStateData } from "../../src/core/review.ts";
import { readReviewStateStrict, ReviewStateUnreadableError, writeReviewState } from "../../src/store/review.ts";
import type {
	ApplyResult,
	ChatApplyWrite,
	GraphApplyWrite,
	LocalChatSummary,
	LocalDataSummary,
	LocalGraphSummary,
	LocalReviewItemSummary,
	LocalReviewSettingsSnapshot,
	LocalSecretsSnapshot,
	LocalSettingsSnapshot,
	ReviewItemApplyWrite,
	ReviewSettingsApplyWrite,
	SettingsApplyWrite,
	SyncMeta,
} from "./types.ts";

export interface LocalPaths {
	dataDir: string;
	chatsDir: string;
	graphDir: string;
	settingsFile: string;
	authFile: string;
	syncStateFile: string;
	/** data/review/state.json — the account-bound review queue file. */
	reviewStateFile: string;
}

export function localPaths(input: { dataDir: string; chatsDir: string; graphDir: string; settingsFile: string; authFile: string }): LocalPaths {
	// Dynamic runtime locations must not widen Turbopack's file tracing (#1206).
	return {
		...input,
		syncStateFile: path.join(/* turbopackIgnore: true */ input.dataDir, ".account-sync.json"),
		reviewStateFile: path.join(/* turbopackIgnore: true */ input.dataDir, "review", "state.json"),
	};
}

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function localIo(error: unknown, message: string): AccountError {
	if (error instanceof AccountError) return error;
	return new AccountError("local_io", message, { cause: error });
}

function isSafeChatId(id: unknown): id is string {
	return typeof id === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(id);
}

// ── Chats ──────────────────────────────────────────────────────────────────

function chatPayloadHash(record: unknown): string {
	return sha256(stableStringify(record));
}

function validChatPayload(value: unknown, expectedId?: string): value is Record<string, unknown> {
	if (!isObject(value)) return false;
	if (typeof value.id !== "string" || (expectedId !== undefined && value.id !== expectedId)) return false;
	if (!isSafeChatId(value.id)) return false;
	if (typeof value.title !== "string") return false;
	if (typeof value.createdAt !== "string" || typeof value.updatedAt !== "string") return false;
	if (!Array.isArray(value.messages)) return false;
	if (value.version !== undefined && (typeof value.version !== "number" || !Number.isInteger(value.version) || value.version < 1 || value.version > MAX_READABLE_CHAT_VERSION)) return false;
	return true;
}

function readChatFile(file: string): Record<string, unknown> | null {
	let text: string;
	try { text = fs.readFileSync(/* turbopackIgnore: true */ file, "utf8"); }
	catch { return null; }
	try {
		const parsed: unknown = JSON.parse(text);
		return validChatPayload(parsed) ? parsed : null;
	} catch { return null; }
}

export function listLocalChats(paths: LocalPaths): LocalChatSummary[] {
	let names: string[];
	try { names = fs.readdirSync(/* turbopackIgnore: true */ paths.chatsDir); }
	catch { return []; }
	const summaries: LocalChatSummary[] = [];
	for (const name of names) {
		if (!name.endsWith(".json") || name.includes(".tmp-")) continue;
		const id = name.slice(0, -5);
		if (!isSafeChatId(id)) continue;
		const record = readChatFile(path.join(/* turbopackIgnore: true */ paths.chatsDir, name));
		if (!record || record.id !== id) continue;
		summaries.push({ id, updatedAt: record.updatedAt as string, hash: chatPayloadHash(record) });
	}
	return summaries.sort((a, b) => a.id.localeCompare(b.id));
}

export function readLocalChat(paths: LocalPaths, id: string): Record<string, unknown> | null {
	if (!isSafeChatId(id)) throw new AccountError("local_io", "invalid chat id");
	const record = readChatFile(path.join(/* turbopackIgnore: true */ paths.chatsDir, `${id}.json`));
	return record;
}

function readCurrentChatUpdatedAt(file: string): { exists: boolean; updatedAt: string | null; corrupt: boolean } {
	let text: string;
	try { text = fs.readFileSync(/* turbopackIgnore: true */ file, "utf8"); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, updatedAt: null, corrupt: false };
		return { exists: true, updatedAt: null, corrupt: true };
	}
	try {
		const parsed = JSON.parse(text) as { updatedAt?: unknown };
		return { exists: true, updatedAt: typeof parsed?.updatedAt === "string" ? parsed.updatedAt : null, corrupt: typeof parsed?.updatedAt !== "string" };
	} catch { return { exists: true, updatedAt: null, corrupt: true }; }
}

/** Apply remote chat records/tombstones. Writes are ordered; each is checked
 *  against the base snapshot the engine read before deciding. */
export function applyLocalChats(paths: LocalPaths, writes: ChatApplyWrite[]): ApplyResult[] {
	const results: ApplyResult[] = [];
	let listChanged = false;
	for (const write of writes) {
		const key = String(write?.id ?? "");
		try {
			if (!isSafeChatId(write.id)) { results.push({ key, applied: false, conflict: true }); continue; }
			const file = path.join(/* turbopackIgnore: true */ paths.chatsDir, `${write.id}.json`);
			const current = readCurrentChatUpdatedAt(file);
			if (current.corrupt || current.updatedAt !== (write.baseUpdatedAt ?? null)) {
				results.push({ key, applied: false, conflict: true });
				continue;
			}
			if (write.deleted) {
				let existed = false;
				try { fs.unlinkSync(/* turbopackIgnore: true */ file); existed = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
				results.push({ key, applied: true });
				if (existed) { listChanged = true; emit("chats-changed", {}); }
				continue;
			}
			if (!validChatPayload(write.payload, write.id)) { results.push({ key, applied: false, conflict: true }); continue; }
			fs.mkdirSync(/* turbopackIgnore: true */ paths.chatsDir, { recursive: true });
			writeFileAtomicSync(/* turbopackIgnore: true */ file, `${JSON.stringify(write.payload, null, "\t")}`, { allowInPlaceFallback: true });
			results.push({ key, applied: true });
			listChanged = true;
			if (current.exists) emit("record-changed", { chatId: write.id });
			emit("chats-changed", {});
		} catch (error) {
			results.push({ key, applied: false, conflict: false });
			if (error instanceof AccountError) throw error;
			throw localIo(error, "failed to apply chat write");
		}
	}
	if (listChanged) emit("chats-changed", {});
	return results;
}

// ── Settings ───────────────────────────────────────────────────────────────

function settingsHashOf(payload: Record<string, unknown> | null): string | null {
	return payload ? sha256(stableStringify(payload)) : null;
}

function readSettingsRawStrict(file: string): { exists: boolean; raw: unknown; sanitized: Record<string, unknown> | null } {
	let text: string;
	try { text = fs.readFileSync(/* turbopackIgnore: true */ file, "utf8"); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, raw: null, sanitized: null };
		return { exists: true, raw: null, sanitized: null };
	}
	try {
		const raw: unknown = JSON.parse(text);
		const sanitized = sanitizeUserSettings(raw);
		return { exists: true, raw, sanitized: sanitized ? sanitized as unknown as Record<string, unknown> : null };
	} catch { return { exists: true, raw: null, sanitized: null }; }
}

export function readLocalSettings(paths: LocalPaths): LocalSettingsSnapshot {
	try {
		const stat = fs.statSync(/* turbopackIgnore: true */ paths.settingsFile);
		const read = readSettingsRawStrict(/* turbopackIgnore: true */ paths.settingsFile);
		const payload = read.sanitized ? sanitizeSettingsForSync(read.sanitized) : null;
		if (!payload) return { exists: false, payload: null, hash: null, updatedAt: stat.mtime.toISOString() };
		return { exists: true, payload, hash: settingsHashOf(payload), updatedAt: stat.mtime.toISOString() };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, payload: null, hash: null, updatedAt: null };
		return { exists: false, payload: null, hash: null, updatedAt: null };
	}
}

/** Apply the remote `desktop.settings` payload (LWW decided by the engine).
 *  Device-local fields and local unknown sections are preserved; the base
 *  hash guards against a settings save racing the sync. */
export function applyLocalSettings(paths: LocalPaths, write: SettingsApplyWrite): ApplyResult {
	const key = "settings";
	const current = readSettingsRawStrict(/* turbopackIgnore: true */ paths.settingsFile);
	const currentSync = current.sanitized ? sanitizeSettingsForSync(current.sanitized) : null;
	const currentHash = settingsHashOf(currentSync);
	if (currentHash !== (write.baseHash ?? null)) return { key, applied: false, conflict: true };
	const merged = mergeAppliedSettings(write.payload, current.sanitized ?? {});
	if (!merged) return { key, applied: false, conflict: true };
	// Mirror the settings store's corrupt-file repair: a previously unreadable
	// record must not silently restore unrestricted learner-file access.
	if (current.exists && current.sanitized === null) {
		merged.agent = { ...(isObject(merged.agent) ? merged.agent : {}), fileAccess: { restricted: true, folders: [] } };
	}
	const record = sanitizeUserSettings(merged);
	if (!record) return { key, applied: false, conflict: true };
	try {
		fs.mkdirSync(/* turbopackIgnore: true */ path.dirname(/* turbopackIgnore: true */ paths.settingsFile), { recursive: true });
		writeFileAtomicSync(/* turbopackIgnore: true */ paths.settingsFile, JSON.stringify(record, null, "\t"), { allowInPlaceFallback: true });
		return { key, applied: true };
	} catch (error) {
		throw localIo(error, "failed to apply settings");
	}
}

// ── Graph text files ───────────────────────────────────────────────────────

function graphHash(content: string): string {
	return sha256(content);
}

function graphTarget(paths: LocalPaths, relPath: string): string | null {
	if (!isSyncedGraphPath(relPath)) return null;
	const root = path.resolve(/* turbopackIgnore: true */ paths.graphDir);
	const target = path.resolve(/* turbopackIgnore: true */ root, ...relPath.split("/"));
	if (target !== root && !target.startsWith(root + path.sep)) return null;
	return target;
}

function readGraphText(file: string): string | null {
	try {
		const stat = fs.lstatSync(/* turbopackIgnore: true */ file);
		if (!stat.isFile() || stat.isSymbolicLink()) return null;
		if (stat.size > GRAPH_MAX_FILE_BYTES) return null;
		const content = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(/* turbopackIgnore: true */ file));
		return isTextualGraphContent(content) ? content : null;
	} catch { return null; }
}

export function listLocalGraph(paths: LocalPaths): LocalGraphSummary[] {
	const out: LocalGraphSummary[] = [];
	const walk = (dir: string, prefix: string): void => {
		let entries: fs.Dirent[];
		try { entries = fs.readdirSync(/* turbopackIgnore: true */ dir, { withFileTypes: true }); } catch { return; }
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) { walk(path.join(/* turbopackIgnore: true */ dir, entry.name), rel); continue; }
			if (!entry.isFile()) continue;
			if (!prefix && !isScannableGraphFileName(entry.name)) continue;
			if (!isSyncedGraphPath(rel)) continue;
			const file = path.join(/* turbopackIgnore: true */ dir, entry.name);
			const content = readGraphText(file);
			if (content === null) continue;
			let mtime: string;
			try { mtime = fs.statSync(/* turbopackIgnore: true */ file).mtime.toISOString(); } catch { continue; }
			out.push({ path: rel, hash: graphHash(content), mtime });
		}
	};
	walk(/* turbopackIgnore: true */ paths.graphDir, "");
	return out.sort((a, b) => a.path.localeCompare(b.path));
}

export function readLocalGraphFile(paths: LocalPaths, relPath: string): string | null {
	const target = graphTarget(paths, relPath);
	if (!target) return null;
	return readGraphText(target);
}

function ensureGraphParent(root: string, target: string): boolean {
	// Every existing ancestor between the graph root and the target must be a
	// real directory (never a symlink), and the target itself must not be one.
	const relative = path.relative(root, path.dirname(target));
	let current = root;
	if (relative) {
		for (const segment of relative.split(path.sep)) {
			current = path.join(/* turbopackIgnore: true */ current, segment);
			try {
				const stat = fs.lstatSync(/* turbopackIgnore: true */ current);
				if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
				return false;
			}
		}
	}
	try {
		const stat = fs.lstatSync(/* turbopackIgnore: true */ target);
		if (stat.isSymbolicLink() || !stat.isFile()) return false;
	} catch { /* absent is fine */ }
	return true;
}

export function applyLocalGraph(paths: LocalPaths, writes: GraphApplyWrite[]): ApplyResult[] {
	const results: ApplyResult[] = [];
	const root = path.resolve(/* turbopackIgnore: true */ paths.graphDir);
	let changed = false;
	for (const write of writes) {
		const key = String(write?.path ?? "");
		try {
			const target = graphTarget(paths, write.path);
			if (!target) { results.push({ key, applied: false, conflict: true }); continue; }
			if (!ensureGraphParent(root, target)) { results.push({ key, applied: false, conflict: true }); continue; }
			let currentContent: string | null = null;
			let exists = false;
			try {
				const stat = fs.lstatSync(/* turbopackIgnore: true */ target);
				exists = true;
				if (stat.isSymbolicLink() || !stat.isFile()) { results.push({ key, applied: false, conflict: true }); continue; }
				currentContent = readGraphText(target);
				if (currentContent === null) { results.push({ key, applied: false, conflict: true }); continue; }
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			const currentHash = currentContent === null ? null : graphHash(currentContent);
			if (currentHash !== (write.baseHash ?? null)) { results.push({ key, applied: false, conflict: true }); continue; }
			if (write.deleted) {
				if (exists) fs.unlinkSync(/* turbopackIgnore: true */ target);
				results.push({ key, applied: true });
				if (exists) changed = true;
				continue;
			}
			if (typeof write.content !== "string" || Buffer.byteLength(write.content, "utf8") > GRAPH_MAX_FILE_BYTES || !isTextualGraphContent(write.content)) {
				results.push({ key, applied: false, conflict: true });
				continue;
			}
			fs.mkdirSync(/* turbopackIgnore: true */ path.dirname(/* turbopackIgnore: true */ target), { recursive: true });
			writeFileAtomicSync(/* turbopackIgnore: true */ target, write.content, { allowInPlaceFallback: true });
			results.push({ key, applied: true });
			changed = true;
		} catch (error) {
			throw localIo(error, "failed to apply graph write");
		}
	}
	if (changed) emit("sources-changed", {});
	return results;
}

// ── auth.json API-key map (vault plaintext source) ─────────────────────────

const EMPTY_SECRETS_HASH = sha256(stableStringify({}));

function readAuthRawStrict(file: string): { exists: boolean; raw: Record<string, unknown> | null } {
	let text: string;
	try { text = fs.readFileSync(/* turbopackIgnore: true */ file, "utf8"); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, raw: null };
		throw new AccountError("local_io", "authorization store unreadable");
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (!isObject(parsed)) throw new Error("not an object");
		return { exists: true, raw: parsed };
	} catch {
		// Never overwrite an unreadable/corrupt secrets file as if it were empty.
		throw new AccountError("local_io", "authorization store is not valid JSON");
	}
}

export function readLocalSecrets(paths: LocalPaths): LocalSecretsSnapshot {
	let raw: Record<string, unknown> | null = null;
	let exists = false;
	try {
		const read = readAuthRawStrict(paths.authFile);
		raw = read.raw;
		exists = read.exists;
	} catch (error) {
		if (error instanceof AccountError) throw error;
	}
	const keys = extractVaultKeys(raw);
	let updatedAt = new Date(0).toISOString();
	try { updatedAt = fs.statSync(/* turbopackIgnore: true */ paths.authFile).mtime.toISOString(); } catch { /* absent */ }
	return { exists: exists && Object.keys(keys).length > 0, keys, hash: sha256(stableStringify(keys)), updatedAt };
}

/** Merge decrypted vault keys into auth.json (adds/overwrites; unrelated
 *  entries are preserved; unknown platform keys not matching the desktop
 *  API-key naming stay only in the vault). With `removeMissing`, vault-domain
 *  keys absent from `keys` are removed too (vault-wide LWW applies removals
 *  made on another device); non-API-key entries (OAuth bindings, custom STT
 *  credentials, unknown reserved records) are never touched. Guarded by the
 *  base key-map hash. */
export function applyLocalSecrets(paths: LocalPaths, keys: Record<string, string>, baseHash: string | null, options: { removeMissing?: boolean } = {}): ApplyResult {
	const key = "api_keys";
	const read = readAuthRawStrict(paths.authFile);
	const raw: Record<string, unknown> = read.raw ? { ...read.raw } : {};
	const currentKeys = extractVaultKeys(raw);
	const currentHash = sha256(stableStringify(currentKeys));
	const expectedBase = baseHash ?? EMPTY_SECRETS_HASH;
	if (currentHash !== expectedBase) return { key, applied: false, conflict: true };
	let changed = false;
	for (const [name, value] of Object.entries(keys)) {
		if (!isVaultKeyName(name) || typeof value !== "string") continue;
		if (raw[name] !== value) { raw[name] = value; changed = true; }
	}
	if (options.removeMissing === true) {
		for (const name of Object.keys(currentKeys)) {
			if (!(name in keys)) { delete raw[name]; changed = true; }
		}
	}
	if (!changed) return { key, applied: true };
	try {
		fs.mkdirSync(/* turbopackIgnore: true */ path.dirname(/* turbopackIgnore: true */ paths.authFile), { recursive: true });
		writeFileAtomicSync(/* turbopackIgnore: true */ paths.authFile, `${JSON.stringify(raw, null, "\t")}\n`, { mode: 0o600 });
		return { key, applied: true };
	} catch (error) {
		throw localIo(error, "failed to write authorization store");
	}
}

// ── Review queue (data/review/state.json, shared.review_*) ─────────────────
//
// The review file is account-bound local data: its items and settings feed
// the shared.review_item / shared.review_settings collections. A corrupt file
// is reported as local_io (never treated as "all items removed", which would
// tombstone the cloud copy). Each apply re-reads the file synchronously and
// checks the optimistic base, so a local review write racing a sync is never
// clobbered.

function readReviewStateForSync(paths: LocalPaths): ReviewStateData {
	try {
		return readReviewStateStrict({ stateFile: paths.reviewStateFile });
	} catch (error) {
		if (error instanceof ReviewStateUnreadableError) throw new AccountError("local_io", "review state is unreadable");
		throw error;
	}
}

function writeReviewStateForSync(paths: LocalPaths, state: ReviewStateData): void {
	try {
		writeReviewState(state, { stateFile: paths.reviewStateFile });
	} catch (error) {
		throw localIo(error, "failed to write review state");
	}
}

export async function listLocalReviewItems(paths: LocalPaths): Promise<LocalReviewItemSummary[]> {
	const state = readReviewStateForSync(paths);
	const out: LocalReviewItemSummary[] = [];
	for (const item of Object.values(state.items)) {
		out.push({ id: item.id, updatedAt: item.updatedAt, hash: await hashPayload(item) });
	}
	return out.sort((a, b) => a.id.localeCompare(b.id));
}

export function readLocalReviewItem(paths: LocalPaths, id: string): Record<string, unknown> | null {
	if (!isReviewItemId(id)) return null;
	const state = readReviewStateForSync(paths);
	const item = state.items[id];
	return item ? structuredClone(item) as unknown as Record<string, unknown> : null;
}

/** Apply remote ReviewItem v1 payloads / tombstones. Live payloads are stored
 *  AS RECEIVED (no field rewriting) so their canonical hash stays stable;
 *  tombstones remove the item, record it in suppressedIds, and drop session
 *  mappings that pointed at it. */
export function applyLocalReviewItems(paths: LocalPaths, writes: ReviewItemApplyWrite[]): ApplyResult[] {
	const results: ApplyResult[] = [];
	for (const write of writes) {
		const key = String(write?.id ?? "");
		try {
			if (!isReviewItemId(write.id)) { results.push({ key, applied: false, conflict: true }); continue; }
			const state = readReviewStateForSync(paths);
			const current = state.items[write.id];
			const currentUpdatedAt = current ? current.updatedAt : null;
			if (currentUpdatedAt !== (write.baseUpdatedAt ?? null)) { results.push({ key, applied: false, conflict: true }); continue; }
			if (write.deleted) {
				const items = { ...state.items };
				delete items[write.id];
				const sessions: typeof state.sessions = {};
				for (const [chatId, mapping] of Object.entries(state.sessions)) if (mapping.itemId !== write.id) sessions[chatId] = mapping;
				const suppressedIds = state.suppressedIds.includes(write.id) ? state.suppressedIds : [...state.suppressedIds, write.id];
				writeReviewStateForSync(paths, { ...state, items, sessions, suppressedIds });
				results.push({ key, applied: true });
				continue;
			}
			if (!validateReviewItemPayload(write.payload) || write.payload.id !== write.id) { results.push({ key, applied: false, conflict: true }); continue; }
			const items = { ...state.items, [write.id]: structuredClone(write.payload) as ReviewItem };
			const suppressedIds = state.suppressedIds.filter(id => id !== write.id);
			writeReviewStateForSync(paths, { ...state, items, suppressedIds });
			results.push({ key, applied: true });
		} catch (error) {
			if (error instanceof AccountError) throw error;
			throw localIo(error, "failed to apply review item write");
		}
	}
	return results;
}

/** Local review settings as the engine sees them: never-saved settings
 *  (settingsSavedAt === 0) are pull-only and reported as absent. */
export async function readLocalReviewSettings(paths: LocalPaths): Promise<LocalReviewSettingsSnapshot> {
	const state = readReviewStateForSync(paths);
	if (state.settingsSavedAt <= 0) return { exists: false, payload: null, hash: null, updatedAt: null };
	const payload = normalizeReviewSettings(state.settings) as unknown as Record<string, unknown>;
	return {
		exists: true,
		payload,
		hash: await hashPayload(payload),
		updatedAt: new Date(state.settingsSavedAt).toISOString(),
	};
}

/** Apply remote review settings (LWW decided by the engine). Guarded by the
 *  local settingsSavedAt; remote adoption sets settingsSavedAt to the remote
 *  client_updated_at and resets reconcileInitialized when autoEnroll turns on. */
export function applyLocalReviewSettings(paths: LocalPaths, write: ReviewSettingsApplyWrite): ApplyResult {
	const key = "settings";
	try {
		if (!isObject(write?.payload)) return { key, applied: false, conflict: true };
		const remoteMs = epochMs(write.clientUpdatedAt);
		if (remoteMs === null) return { key, applied: false, conflict: true };
		const state = readReviewStateForSync(paths);
		if (state.settingsSavedAt !== (write.baseSavedAt ?? 0)) return { key, applied: false, conflict: true };
		const previousAuto = state.settings.review.autoEnroll;
		const settings = normalizeReviewSettings(write.payload);
		writeReviewStateForSync(paths, {
			...state,
			settings,
			settingsSavedAt: remoteMs,
			reconcileInitialized: previousAuto === false && settings.review.autoEnroll === true ? false : state.reconcileInitialized,
		});
		return { key, applied: true };
	} catch (error) {
		if (error instanceof AccountError) throw error;
		throw localIo(error, "failed to apply review settings");
	}
}

/** Corrupt-recovery marker: the engine clears old review-item snapshots once. */
export function reviewResetPending(paths: LocalPaths): boolean {
	try { return readReviewStateStrict({ stateFile: paths.reviewStateFile }).syncReset === true; } catch { return false; }
}

export function ackReviewReset(paths: LocalPaths): void {
	try {
		const state = readReviewStateStrict({ stateFile: paths.reviewStateFile });
		if (!state.syncReset) return;
		const { syncReset: _reset, ...rest } = state;
		writeReviewStateForSync(paths, rest);
	} catch { /* the next pass retries the reset marker */ }
}

// ── Sync metadata + account binding ────────────────────────────────────────

function validateMeta(raw: unknown): SyncMeta {
	if (!isObject(raw) || raw.version !== 1) throw new AccountError("local_io", "sync metadata has an unexpected shape");
	const meta: SyncMeta = { version: 1, records: {} };
	if (raw.userId !== undefined) {
		if (typeof raw.userId !== "string" || !raw.userId) throw new AccountError("local_io", "sync metadata userId is invalid");
		meta.userId = raw.userId;
	}
	if (typeof raw.email === "string") meta.email = raw.email;
	if (typeof raw.boundAt === "string") meta.boundAt = raw.boundAt;
	if (typeof raw.lastSyncedAt === "string") meta.lastSyncedAt = raw.lastSyncedAt;
	if (raw.records !== undefined) {
		if (!isObject(raw.records)) throw new AccountError("local_io", "sync metadata records are invalid");
		for (const [collection, table] of Object.entries(raw.records)) {
			if (!isObject(table)) throw new AccountError("local_io", "sync metadata collection is invalid");
			const out: Record<string, { clientUpdatedAt: string; hash: string; deleted: boolean }> = {};
			for (const [recordId, entry] of Object.entries(table)) {
				if (!isObject(entry)) throw new AccountError("local_io", "sync metadata record is invalid");
				if (typeof entry.clientUpdatedAt !== "string" || typeof entry.hash !== "string" || typeof entry.deleted !== "boolean") {
					throw new AccountError("local_io", "sync metadata record is invalid");
				}
				const ms = Date.parse(entry.clientUpdatedAt);
				if (!Number.isFinite(ms)) throw new AccountError("local_io", "sync metadata timestamp is invalid");
				out[recordId] = { clientUpdatedAt: new Date(ms).toISOString(), hash: entry.hash, deleted: entry.deleted };
			}
			meta.records[collection] = out;
		}
	}
	if (isObject(raw.vault)) {
		const vault = raw.vault;
		meta.vault = {
			configured: vault.configured === true,
			...(typeof vault.lastKeysHash === "string" ? { lastKeysHash: vault.lastKeysHash } : {}),
			...(Array.isArray(vault.lastVaultNames) ? { lastVaultNames: vault.lastVaultNames.filter((name): name is string => typeof name === "string") } : {}),
			...(typeof vault.lastEnvelopeHash === "string" ? { lastEnvelopeHash: vault.lastEnvelopeHash } : {}),
			...(typeof vault.lastEnvelopeClientUpdatedAt === "string" ? { lastEnvelopeClientUpdatedAt: vault.lastEnvelopeClientUpdatedAt } : {}),
			...(typeof vault.salt === "string" ? { salt: vault.salt } : {}),
			...(typeof vault.iterations === "number" ? { iterations: vault.iterations } : {}),
		};
	}
	return meta;
}

/** Read data/.account-sync.json. Absent ⇒ null; corrupt/unreadable ⇒ throws
 *  (never silently treated as "unbound", which could upload data wrongly). */
export function readSyncState(paths: LocalPaths): SyncMeta | null {
	let text: string;
	try { text = fs.readFileSync(/* turbopackIgnore: true */ paths.syncStateFile, "utf8"); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new AccountError("local_io", "sync metadata unreadable", { cause: error });
	}
	try { return validateMeta(JSON.parse(text)); }
	catch (error) {
		if (error instanceof AccountError) throw error;
		throw new AccountError("local_io", "sync metadata is not valid JSON", { cause: error });
	}
}

export function writeSyncState(paths: LocalPaths, raw: unknown): SyncMeta {
	const meta = validateMeta(raw);
	try {
		fs.mkdirSync(/* turbopackIgnore: true */ path.dirname(/* turbopackIgnore: true */ paths.syncStateFile), { recursive: true });
		writeFileAtomicSync(/* turbopackIgnore: true */ paths.syncStateFile, `${JSON.stringify(meta, null, "\t")}\n`, { mode: 0o600 });
	} catch (error) {
		throw localIo(error, "failed to write sync metadata");
	}
	return meta;
}

export function localDataSummary(paths: LocalPaths): LocalDataSummary {
	let meta: SyncMeta | null = null;
	let metaError = false;
	try { meta = readSyncState(paths); } catch { metaError = true; }
	let hasSettings = false;
	try { hasSettings = readLocalSettings(paths).exists; } catch { hasSettings = false; }
	let hasSecrets = false;
	try { hasSecrets = Object.keys(readLocalSecrets(paths).keys).length > 0; } catch { hasSecrets = false; }
	let reviewItems = 0;
	let hasReviewSettings = false;
	let reviewUnreadable = false;
	try {
		const review = readReviewStateForSync(paths);
		reviewItems = Object.keys(review.items).length;
		hasReviewSettings = review.settingsSavedAt > 0;
	} catch { reviewUnreadable = true; }
	return {
		chats: listLocalChats(paths).length,
		graphFiles: listLocalGraph(paths).length,
		hasSettings,
		hasSecrets,
		reviewItems,
		hasReviewSettings,
		...(meta?.userId ? { boundUserId: meta.userId } : {}),
		...(meta?.email ? { boundEmail: meta.email } : {}),
		...(metaError ? { metadataUnreadable: true } : {}),
		...(reviewUnreadable ? { reviewUnreadable: true } : {}),
	} as LocalDataSummary;
}

// ── Account switch: clear account-bound local data ─────────────────────────

/**
 * Clear every piece of local data that belongs to the previously bound
 * account before another account may use this device. Called only after the
 * user explicitly confirms an account switch. Downloaded speech models
 * (data/dictation) are device caches, not account data, and stay.
 */
export function clearLocalAccountData(paths: LocalPaths): { cleared: string[] } {
	const cleared: string[] = [];
	const dataRoot = path.resolve(/* turbopackIgnore: true */ paths.dataDir);
	const removeTree = (target: string, label: string) => {
		const resolved = path.resolve(/* turbopackIgnore: true */ target);
		if (resolved !== dataRoot && !resolved.startsWith(dataRoot + path.sep)) throw new AccountError("local_io", "refusing to clear outside the data directory");
		try { fs.rmSync(/* turbopackIgnore: true */ resolved, { recursive: true, force: true }); cleared.push(label); } catch { /* best effort; reported below if still present */ }
	};
	const removeFile = (target: string, label: string) => {
		try { fs.rmSync(/* turbopackIgnore: true */ target, { force: true }); cleared.push(label); } catch { /* best effort */ }
	};
	removeTree(paths.chatsDir, "chats");
	removeTree(paths.graphDir, "graph");
	// `review` is account-bound (shared.review_*); remove it with the account.
	for (const dir of ["jobs", "prompts", "themes", "debug", "review"]) removeTree(path.join(/* turbopackIgnore: true */ dataRoot, dir), dir);
	removeFile(paths.settingsFile, "settings");
	removeFile(paths.syncStateFile, "sync metadata");
	removeFile(paths.authFile, "API keys");
	// Recreate directories the app expects to exist.
	try {
		fs.mkdirSync(/* turbopackIgnore: true */ paths.chatsDir, { recursive: true });
		fs.mkdirSync(/* turbopackIgnore: true */ paths.graphDir, { recursive: true });
	} catch { /* the stores recreate lazily */ }
	return { cleared };
}
