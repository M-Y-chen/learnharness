/**
 * Account cloud — desktop sync engine.
 *
 * Local-first, per-record last-writer-wins sync:
 *   1. Pull every cloud row (paginated, limit 500).
 *   2. For each collection (chats → settings → graph → canonical) compare
 *      local state, the last-synced snapshot in data/.account-sync.json and
 *      the remote row; apply newer remote rows locally (optimistic base
 *      guards), queue newer local rows/tombstones for push.
 *   3. Push in batches of ≤200 through the RPC; the server returns the current
 *      row for every pushed key. A returned row that differs means the server
 *      kept a newer remote row: it is applied locally too.
 *
 * The engine refuses to run unless data/.account-sync.json is bound to the
 * signed-in user id (`isolated_account` / `not_bound`), so a previous
 * account's local data can never be uploaded to a new account. Binding is
 * written by the account provider only after the user confirms a first-login
 * merge or an account-switch wipe.
 *
 * The vault (`account.secrets`) is deliberately NOT merged here: it needs the
 * sync passphrase / derived key and is handled by vault-controller.ts.
 */
import { AccountError } from "./errors.ts";
import { DELETED_HASH, hashPayload, hashText } from "./hash.ts";
import { decideMerge, epochMs, localState as computeLocalState, pushAccepted, settledMeta, snapshotState, type LocalState, type RemoteState } from "./merge.ts";
import { withRetry, DEFAULT_RETRY } from "./retry.ts";
import { buildDesktopCanonical, parseCanonicalConversation } from "./canonical.ts";
import { isSyncedGraphPath } from "./graph-filter.ts";
import { sanitizeSettingsForSync } from "./settings-sync.ts";
import { normalizeReviewSettings, validateReviewItemPayload } from "../../src/core/review.ts";
import {
	DESKTOP_COLLECTIONS,
	SYNC_BATCH_LIMIT,
	SYNC_COLLECTION,
	emptySyncMeta,
	type ApplyResult,
	type CanonicalConversation,
	type ChatApplyWrite,
	type CloudConversationEntry,
	type GraphApplyWrite,
	type LocalChatSummary,
	type LocalGraphSummary,
	type LocalSettingsSnapshot,
	type LocalReviewItemSummary,
	type LocalReviewSettingsSnapshot,
	type PushRecord,
	type ReviewItemApplyWrite,
	type ReviewSettingsApplyWrite,
	type SettingsApplyWrite,
	type SyncMeta,
	type SyncRecordMeta,
	type SyncRecordRow,
} from "./types.ts";

export interface SyncLocalStore {
	listChats(): Promise<LocalChatSummary[]>;
	readChat(id: string): Promise<Record<string, unknown> | null>;
	applyChats(writes: ChatApplyWrite[]): Promise<ApplyResult[]>;
	readSettings(): Promise<LocalSettingsSnapshot>;
	applySettings(write: SettingsApplyWrite): Promise<ApplyResult>;
	listGraph(): Promise<LocalGraphSummary[]>;
	readGraphFile(path: string): Promise<string | null>;
	applyGraph(writes: GraphApplyWrite[]): Promise<ApplyResult[]>;
	/** Local review queue items (shared.review_item). */
	listReviewItems(): Promise<LocalReviewItemSummary[]>;
	readReviewItem(id: string): Promise<Record<string, unknown> | null>;
	applyReviewItems(writes: ReviewItemApplyWrite[]): Promise<ApplyResult[]>;
	/** Local review settings; exists only when explicitly saved (savedAt > 0). */
	readReviewSettings(): Promise<LocalReviewSettingsSnapshot>;
	applyReviewSettings(write: ReviewSettingsApplyWrite): Promise<ApplyResult>;
	/** Present when the local review file was recovered from corruption: the
	 *  engine forgets old review-item snapshots first (pull = restore) instead
	 *  of tombstoning cloud items. Optional for in-memory fakes. */
	reviewResetPending?(): Promise<boolean>;
	ackReviewReset?(): Promise<void>;
}

export interface SyncMetaStore {
	read(): Promise<SyncMeta | null>;
	write(meta: SyncMeta): Promise<void>;
}

export interface SyncCloud {
	pullAllRecords(): Promise<SyncRecordRow[]>;
	pushRecords(records: PushRecord[]): Promise<SyncRecordRow[]>;
}

export interface SyncEngineDeps {
	local: SyncLocalStore;
	meta: SyncMetaStore;
	cloud: SyncCloud;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	retry?: { attempts?: number; baseDelayMs?: number; maxDelayMs?: number };
}

export interface SyncOptions {
	/** The signed-in user id; must match the local binding. */
	userId: string;
	email?: string;
}

export interface SyncRunResult {
	userId: string;
	startedAt: string;
	finishedAt: string;
	lastSyncedAt: string;
	pulled: number;
	pushed: Record<string, number>;
	pushedTotal: number;
	applied: { chats: number; settings: boolean; graph: number; conversations: number; reviewItems: number; reviewSettings: boolean };
	conflicts: string[];
	/** Live shared.conversation rows from this pull (all platforms). */
	cloudConversations: CloudConversationEntry[];
	/** Live account.secrets/api_keys row from this pull, for the vault controller. */
	vaultRecord: SyncRecordRow | null;
}

interface RemoteEntry {
	row: SyncRecordRow;
	deleted: boolean;
	hash: string | null;
	time: number;
	iso: string;
	payload: unknown;
}

interface PushEntry {
	record: PushRecord;
	pushed: { time: number; hash: string; deleted: boolean };
	id: string;
	base: { updatedAt?: string | null; hash?: string | null; savedAt?: number };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function remoteStateOf(remote: RemoteEntry | null): RemoteState {
	return remote ? { present: true, deleted: remote.deleted, hash: remote.hash, time: remote.time } : { present: false, deleted: false, hash: null, time: 0 };
}

function metaOfRemote(remote: RemoteEntry): SyncRecordMeta {
	return { clientUpdatedAt: remote.iso, hash: remote.deleted ? DELETED_HASH : remote.hash ?? DELETED_HASH, deleted: remote.deleted };
}

function metaOfPushed(pushed: { time: number; hash: string; deleted: boolean }): SyncRecordMeta {
	return { clientUpdatedAt: new Date(pushed.time).toISOString(), hash: pushed.deleted ? DELETED_HASH : pushed.hash, deleted: pushed.deleted };
}

/** Normalize one cloud row for a synced collection. Malformed rows and
 *  unknown collections return null (ignored, never partially applied). */
async function normalizeRemote(collection: string, row: SyncRecordRow): Promise<RemoteEntry | null> {
	const time = epochMs(row.client_updated_at);
	if (time === null) return null;
	const iso = new Date(time).toISOString();
	if (row.deleted) return { row, deleted: true, hash: null, time, iso, payload: null };
	switch (collection) {
		case SYNC_COLLECTION.chat: {
			if (!isPlainObject(row.payload)) return null;
			return { row, deleted: false, hash: await hashPayload(row.payload), time, iso, payload: row.payload };
		}
		case SYNC_COLLECTION.settings: {
			const filtered = sanitizeSettingsForSync(row.payload);
			if (!filtered) return null;
			return { row, deleted: false, hash: await hashPayload(filtered), time, iso, payload: filtered };
		}
		case SYNC_COLLECTION.graph: {
			const content = isPlainObject(row.payload) && typeof row.payload.content === "string" ? row.payload.content : null;
			if (content === null) return null;
			return { row, deleted: false, hash: await hashText(content), time, iso, payload: content };
		}
		case SYNC_COLLECTION.conversation: {
			const canonical = parseCanonicalConversation(row.payload);
			if (!canonical || canonical.id !== row.record_id) return null;
			return { row, deleted: false, hash: await hashPayload(canonical), time, iso, payload: canonical };
		}
		case SYNC_COLLECTION.reviewItem: {
			// Full ReviewItem v1 payload, stored AS RECEIVED (never rewritten) so
			// the canonical hash stays identical across devices. Unknown/newer
			// schema versions and malformed rows are ignored (conservative).
			if (!validateReviewItemPayload(row.payload) || row.payload.id !== row.record_id) return null;
			return { row, deleted: false, hash: await hashPayload(row.payload), time, iso, payload: row.payload };
		}
		case SYNC_COLLECTION.reviewSettings: {
			// Settings-class record: normalize/fill defaults and drop unknown
			// fields; newer schema versions are ignored.
			if (!isPlainObject(row.payload) || row.payload.schemaVersion !== 1) return null;
			const normalized = normalizeReviewSettings(row.payload) as unknown as Record<string, unknown>;
			return { row, deleted: false, hash: await hashPayload(normalized), time, iso, payload: normalized };
		}
		default: return null;
	}
}

type RemoteMaps = Map<string, RemoteEntry>;

export async function runSync(deps: SyncEngineDeps, options: SyncOptions): Promise<SyncRunResult> {
	const userId = options.userId;
	if (typeof userId !== "string" || !userId) throw new AccountError("not_authenticated", "no signed-in user");
	const now = deps.now ?? (() => Date.now());
	const startedMs = now();
	const nowMs = startedMs;
	const retryOptions = {
		attempts: deps.retry?.attempts ?? 3,
		baseDelayMs: deps.retry?.baseDelayMs ?? DEFAULT_RETRY.baseDelayMs,
		maxDelayMs: deps.retry?.maxDelayMs ?? DEFAULT_RETRY.maxDelayMs,
		sleep: deps.sleep ?? DEFAULT_RETRY.sleep,
	};

	// ── Binding guard: never upload another account's local data ──────────
	const stored = await deps.meta.read();
	const meta: SyncMeta = stored ?? emptySyncMeta();
	if (!meta.userId) throw new AccountError("not_bound", "local data is not bound to an account yet");
	if (meta.userId !== userId) throw new AccountError("isolated_account", "local data belongs to a different account");
	meta.email = options.email ?? meta.email;

	const conflicts: string[] = [];
	const pushed: Record<string, number> = {};
	let pushedTotal = 0;
	const applied = { chats: 0, settings: false, graph: 0, conversations: 0, reviewItems: 0, reviewSettings: false };
	const chatConflicts = new Set<string>();
	let vaultRecord: SyncRecordRow | null = null;

	// ── 1. Pull everything (paginated) ─────────────────────────────────────
	const pulledRows = await withRetry(() => deps.cloud.pullAllRecords(), retryOptions);
	const remoteMaps: Record<string, RemoteMaps> = {};
	for (const collection of DESKTOP_COLLECTIONS) remoteMaps[collection] = new Map();
	for (const row of pulledRows) {
		if (row.collection === SYNC_COLLECTION.secrets) {
			if (row.record_id === "api_keys" && !row.deleted) vaultRecord = row;
			continue;
		}
		const target = remoteMaps[row.collection];
		if (!target) continue; // unknown collection (e.g. android.*, future): ignore
		if (row.collection === SYNC_COLLECTION.graph && !isSyncedGraphPath(row.record_id)) continue;
		const entry = await normalizeRemote(row.collection, row);
		if (!entry) continue;
		target.set(row.record_id, entry);
	}

	const persist = async (): Promise<void> => { await deps.meta.write(meta); };

	const applyChat = async (id: string, remote: RemoteEntry, baseUpdatedAt: string | null): Promise<boolean> => {
		const result = await deps.local.applyChats([{ id, payload: remote.deleted ? null : remote.payload, deleted: remote.deleted, clientUpdatedAt: remote.iso, baseUpdatedAt }]);
		return result[0]?.applied === true;
	};

	const pushAndResolve = async (
		collection: string,
		entries: PushEntry[],
		onRejected: (entry: PushEntry, remote: RemoteEntry) => Promise<boolean>,
	): Promise<void> => {
		if (entries.length === 0) return;
		const table = meta.records[collection] ?? (meta.records[collection] = {});
		for (let offset = 0; offset < entries.length; offset += SYNC_BATCH_LIMIT) {
			const chunk = entries.slice(offset, offset + SYNC_BATCH_LIMIT);
			const rows = await withRetry(() => deps.cloud.pushRecords(chunk.map(entry => entry.record)), retryOptions);
			const byKey = new Map<string, SyncRecordRow>();
			for (const row of rows) byKey.set(`${row.collection}\u0000${row.record_id}`, row);
			for (const entry of chunk) {
				const key = `${collection}:${entry.id}`;
				const row = byKey.get(`${collection}\u0000${entry.id}`);
				if (!row) { conflicts.push(key); continue; }
				const remote = await normalizeRemote(collection, row);
				if (!remote) { conflicts.push(key); continue; }
				if (pushAccepted(entry.pushed, remoteStateOf(remote))) {
					table[entry.id] = metaOfPushed(entry.pushed);
					pushed[collection] = (pushed[collection] ?? 0) + 1;
					pushedTotal++;
					continue;
				}
				// The server kept a newer remote row: apply that row locally too.
				if (collection === SYNC_COLLECTION.conversation) {
					table[entry.id] = metaOfRemote(remote);
					continue;
				}
				const ok = await onRejected(entry, remote);
				if (ok) table[entry.id] = metaOfRemote(remote);
				else conflicts.push(key);
			}
		}
	};

	// ── 2. Chats ───────────────────────────────────────────────────────────
	{
		const collection = SYNC_COLLECTION.chat;
		const table = meta.records[collection] ?? (meta.records[collection] = {});
		const remoteMap = remoteMaps[collection]!;
		const summaries = await deps.local.listChats();
		const byId = new Map(summaries.map(summary => [summary.id, summary]));
		const ids = new Set<string>([...byId.keys(), ...Object.keys(table), ...remoteMap.keys()]);
		const queue: PushEntry[] = [];
		for (const id of [...ids].sort()) {
			const summary = byId.get(id);
			const snapshot = snapshotState(table[id]);
			const remote = remoteMap.get(id) ?? null;
			if (!summary && !snapshot && !remote) { delete table[id]; continue; }
			const localTime = summary ? epochMs(summary.updatedAt) : null;
			const localState = computeLocalState(summary && localTime !== null ? { hash: summary.hash, time: localTime } : null, snapshot, nowMs);
			const remoteState = remoteStateOf(remote);
			const action = decideMerge(localState, remoteState, snapshot);
			if (action === "none") {
				const next = settledMeta(localState, remoteState, snapshot);
				if (next) table[id] = next; else delete table[id];
				continue;
			}
			if (action === "apply-remote" && remote) {
				const ok = await applyChat(id, remote, summary?.updatedAt ?? null);
				if (ok) { table[id] = metaOfRemote(remote); applied.chats++; }
				else { chatConflicts.add(id); conflicts.push(`${collection}:${id}`); }
				continue;
			}
			if (action === "push" && localState) {
				let payload: unknown = null;
				let hash = localState.hash ?? DELETED_HASH;
				if (!localState.deleted) {
					const record = await deps.local.readChat(id);
					if (!record) { chatConflicts.add(id); conflicts.push(`${collection}:${id}`); continue; }
					const recordHash = await hashPayload(record);
					if (recordHash !== localState.hash) { chatConflicts.add(id); conflicts.push(`${collection}:${id}`); continue; }
					payload = record;
					hash = recordHash;
				}
				const pushed = { time: localState.time, hash, deleted: localState.deleted };
				queue.push({
					record: { collection, record_id: id, payload: localState.deleted ? null : payload, deleted: localState.deleted, client_updated_at: new Date(pushed.time).toISOString() },
					pushed,
					id,
					base: { updatedAt: summary?.updatedAt ?? null },
				});
			}
		}
		await pushAndResolve(collection, queue, async (entry, remote) => {
			const ok = await applyChat(entry.id, remote, entry.base.updatedAt ?? null);
			if (ok && remote.deleted) { /* deletion applied */ }
			return ok;
		});
		await persist();
	}

	// ── 3. Settings ────────────────────────────────────────────────────────
	{
		const collection = SYNC_COLLECTION.settings;
		const table = meta.records[collection] ?? (meta.records[collection] = {});
		const remoteMap = remoteMaps[collection]!;
		const localSettings = await deps.local.readSettings();
		const id = "settings";
		const snapshot = snapshotState(table[id]);
		const remote = remoteMap.get(id) ?? null;
		const remoteState = remoteStateOf(remote);
		const applyRemoteSettings = async (remoteEntry: RemoteEntry, baseHash: string | null): Promise<boolean> => {
			if (remoteEntry.deleted || !isPlainObject(remoteEntry.payload)) return false;
			const result = await deps.local.applySettings({ payload: remoteEntry.payload, clientUpdatedAt: remoteEntry.iso, baseHash });
			return result.applied === true;
		};
		if (remote?.deleted) {
			// desktop.settings is not deletable. A remote tombstone never deletes
			// local settings and is not overwritten automatically: keep local data
			// and its metadata untouched. With no local record there is nothing to
			// protect, so just remember the tombstone snapshot.
			if (!localSettings.exists || !localSettings.payload || !localSettings.hash) table[id] = metaOfRemote(remote);
		} else if (!localSettings.exists || !localSettings.payload || !localSettings.hash) {
			// No local settings record (new device / first boot defaults are not
			// stored): pull only. Remote missing → nothing to remember.
			if (remote) {
				const ok = await applyRemoteSettings(remote, null);
				if (ok) { table[id] = metaOfRemote(remote); applied.settings = true; }
				else conflicts.push(`${collection}:${id}`);
			} else {
				delete table[id];
			}
		} else {
			const localTime = epochMs(localSettings.updatedAt) ?? nowMs;
			const localState = computeLocalState({ hash: localSettings.hash, time: localTime }, snapshot, nowMs);
			const action = decideMerge(localState, remoteState, snapshot);
			if (action === "none") {
				const next = settledMeta(localState, remoteState, snapshot);
				if (next) table[id] = next;
			} else if (action === "apply-remote" && remote) {
				const ok = await applyRemoteSettings(remote, localSettings.hash);
				if (ok) { table[id] = metaOfRemote(remote); applied.settings = true; }
				else conflicts.push(`${collection}:${id}`);
			} else if (action === "push" && localState && !localState.deleted) {
				const pushed = { time: localState.time, hash: localSettings.hash, deleted: false };
				await pushAndResolve(collection, [{
					record: { collection, record_id: id, payload: localSettings.payload, deleted: false, client_updated_at: new Date(pushed.time).toISOString() },
					pushed,
					id,
					base: { hash: localSettings.hash },
				}], async (entry, remoteEntry) => {
					const ok = await applyRemoteSettings(remoteEntry, entry.base.hash ?? null);
					if (ok) applied.settings = true;
					return ok;
				});
			}
		}
		await persist();
	}

	// ── 3b. Review queue items (shared.review_item, both ends LWW) ─────────
	{
		const collection = SYNC_COLLECTION.reviewItem;
		// Corrupt-recovery: forget the old snapshots once so the cloud queue is
		// re-pulled instead of tombstoned by a freshly recovered empty file.
		const resetPending = (await deps.local.reviewResetPending?.()) === true;
		if (resetPending) meta.records[collection] = {};
		const table = meta.records[collection] ?? (meta.records[collection] = {});
		const remoteMap = remoteMaps[collection]!;
		const summaries = await deps.local.listReviewItems();
		const byId = new Map(summaries.map(summary => [summary.id, summary]));
		const ids = new Set<string>([...byId.keys(), ...Object.keys(table), ...remoteMap.keys()]);
		const queue: PushEntry[] = [];
		const applyReviewItem = async (id: string, remote: RemoteEntry, baseUpdatedAt: string | null): Promise<boolean> => {
			const result = await deps.local.applyReviewItems([{
				id,
				payload: remote.deleted ? null : remote.payload,
				deleted: remote.deleted,
				clientUpdatedAt: remote.iso,
				baseUpdatedAt,
			}]);
			return result[0]?.applied === true;
		};
		for (const id of [...ids].sort()) {
			const summary = byId.get(id);
			const snapshot = snapshotState(table[id]);
			const remote = remoteMap.get(id) ?? null;
			if (!summary && !snapshot && !remote) { delete table[id]; continue; }
			const localTime = summary ? epochMs(summary.updatedAt) : null;
			const localState = computeLocalState(summary && localTime !== null ? { hash: summary.hash, time: localTime } : null, snapshot, nowMs);
			const remoteState = remoteStateOf(remote);
			const action = decideMerge(localState, remoteState, snapshot);
			if (action === "none") {
				const next = settledMeta(localState, remoteState, snapshot);
				if (next) table[id] = next; else delete table[id];
				continue;
			}
			if (action === "apply-remote" && remote) {
				const ok = await applyReviewItem(id, remote, summary?.updatedAt ?? null);
				if (ok) { table[id] = metaOfRemote(remote); applied.reviewItems++; }
				else conflicts.push(`${collection}:${id}`);
				continue;
			}
			if (action === "push" && localState) {
				let payload: unknown = null;
				let hash = localState.hash ?? DELETED_HASH;
				if (!localState.deleted) {
					const item = await deps.local.readReviewItem(id);
					if (!item) { conflicts.push(`${collection}:${id}`); continue; }
					const itemHash = await hashPayload(item);
					if (itemHash !== localState.hash) { conflicts.push(`${collection}:${id}`); continue; }
					payload = item;
					hash = itemHash;
				}
				const pushed = { time: localState.time, hash, deleted: localState.deleted };
				queue.push({
					record: { collection, record_id: id, payload: localState.deleted ? null : payload, deleted: localState.deleted, client_updated_at: new Date(pushed.time).toISOString() },
					pushed,
					id,
					base: { updatedAt: summary?.updatedAt ?? null },
				});
			}
		}
		await pushAndResolve(collection, queue, async (entry, remote) => {
			const ok = await applyReviewItem(entry.id, remote, entry.base.updatedAt ?? null);
			if (ok) applied.reviewItems++;
			return ok;
		});
		await persist();
		if (resetPending) await deps.local.ackReviewReset?.();
	}

	// ── 3c. Review settings (shared.review_settings, settings-class) ───────
	{
		const collection = SYNC_COLLECTION.reviewSettings;
		const table = meta.records[collection] ?? (meta.records[collection] = {});
		const remoteMap = remoteMaps[collection]!;
		const localSettings = await deps.local.readReviewSettings();
		const id = "settings";
		const snapshot = snapshotState(table[id]);
		const remote = remoteMap.get(id) ?? null;
		const remoteState = remoteStateOf(remote);
		const hasLocal = localSettings.exists && localSettings.payload !== null && localSettings.hash !== null;
		const applyRemoteSettings = async (remoteEntry: RemoteEntry, baseSavedAt: number): Promise<boolean> => {
			if (remoteEntry.deleted || !isPlainObject(remoteEntry.payload)) return false;
			const result = await deps.local.applyReviewSettings({ payload: remoteEntry.payload, clientUpdatedAt: remoteEntry.iso, baseSavedAt });
			return result.applied === true;
		};
		if (remote?.deleted) {
			// Review settings are never deleted: a remote tombstone is ignored
			// and never overwrites local settings. With no local record there
			// is nothing to protect — remember the tombstone snapshot only.
			if (!hasLocal) table[id] = metaOfRemote(remote);
		} else if (!hasLocal) {
			// Never explicitly saved locally → pull only, never push.
			if (remote) {
				const ok = await applyRemoteSettings(remote, 0);
				if (ok) { table[id] = metaOfRemote(remote); applied.reviewSettings = true; }
				else conflicts.push(`${collection}:${id}`);
			} else {
				delete table[id];
			}
		} else {
			const localTime = epochMs(localSettings.updatedAt) ?? 0;
			if (localTime <= 0) {
				conflicts.push(`${collection}:${id}`);
			} else {
				const localState = computeLocalState({ hash: localSettings.hash!, time: localTime }, snapshot, nowMs);
				const action = decideMerge(localState, remoteState, snapshot);
				if (action === "none") {
					const next = settledMeta(localState, remoteState, snapshot);
					if (next) table[id] = next; else delete table[id];
				} else if (action === "apply-remote" && remote) {
					const ok = await applyRemoteSettings(remote, localTime);
					if (ok) { table[id] = metaOfRemote(remote); applied.reviewSettings = true; }
					else conflicts.push(`${collection}:${id}`);
				} else if (action === "push" && localState && !localState.deleted) {
					const pushed = { time: localState.time, hash: localSettings.hash!, deleted: false };
					await pushAndResolve(collection, [{
						record: { collection, record_id: id, payload: localSettings.payload, deleted: false, client_updated_at: new Date(pushed.time).toISOString() },
						pushed,
						id,
						base: { savedAt: localTime },
					}], async (entry, remoteEntry) => {
						const ok = await applyRemoteSettings(remoteEntry, entry.base.savedAt ?? 0);
						if (ok) applied.reviewSettings = true;
						return ok;
					});
				}
			}
		}
		await persist();
	}

	// ── 4. Knowledge-graph text files ──────────────────────────────────────
	{
		const collection = SYNC_COLLECTION.graph;
		const table = meta.records[collection] ?? (meta.records[collection] = {});
		const remoteMap = remoteMaps[collection]!;
		const localFiles = await deps.local.listGraph();
		const byPath = new Map(localFiles.map(file => [file.path, file]));
		const paths = new Set<string>([...byPath.keys(), ...Object.keys(table), ...remoteMap.keys()]);
		const queue: PushEntry[] = [];
		for (const relPath of [...paths].sort()) {
			if (!isSyncedGraphPath(relPath)) { delete table[relPath]; continue; }
			const local = byPath.get(relPath);
			const snapshot = snapshotState(table[relPath]);
			const remote = remoteMap.get(relPath) ?? null;
			if (!local && !snapshot && !remote) { delete table[relPath]; continue; }
			const localTime = local ? epochMs(local.mtime) ?? nowMs : null;
			const localState = computeLocalState(local && localTime !== null ? { hash: local.hash, time: localTime } : null, snapshot, nowMs);
			const remoteState = remoteStateOf(remote);
			const action = decideMerge(localState, remoteState, snapshot);
			if (action === "none") {
				const next = settledMeta(localState, remoteState, snapshot);
				if (next) table[relPath] = next; else delete table[relPath];
				continue;
			}
			if (action === "apply-remote" && remote) {
				const result = await deps.local.applyGraph([{
					path: relPath,
					content: remote.deleted || typeof remote.payload !== "string" ? null : remote.payload,
					deleted: remote.deleted,
					clientUpdatedAt: remote.iso,
					baseHash: local?.hash ?? null,
				}]);
				if (result[0]?.applied === true) { table[relPath] = metaOfRemote(remote); applied.graph++; }
				else conflicts.push(`${collection}:${relPath}`);
				continue;
			}
			if (action === "push" && localState) {
				let payload: unknown = null;
				let hash = localState.hash ?? DELETED_HASH;
				if (!localState.deleted) {
					const content = await deps.local.readGraphFile(relPath);
					if (content === null) { conflicts.push(`${collection}:${relPath}`); continue; }
					const contentHash = await hashText(content);
					if (contentHash !== localState.hash) { conflicts.push(`${collection}:${relPath}`); continue; }
					payload = { content };
					hash = contentHash;
				}
				const pushed = { time: localState.time, hash, deleted: localState.deleted };
				queue.push({
					record: { collection, record_id: relPath, payload: localState.deleted ? null : payload, deleted: localState.deleted, client_updated_at: new Date(pushed.time).toISOString() },
					pushed,
					id: relPath,
					base: { hash: local?.hash ?? null },
				});
			}
		}
		await pushAndResolve(collection, queue, async (entry, remote) => {
			const result = await deps.local.applyGraph([{
				path: entry.id,
				content: remote.deleted || typeof remote.payload !== "string" ? null : remote.payload,
				deleted: remote.deleted,
				clientUpdatedAt: remote.iso,
				baseHash: entry.base.hash ?? null,
			}]);
			if (result[0]?.applied === true && remote.deleted) applied.graph++;
			return result[0]?.applied === true;
		});
		await persist();
	}

	// ── 5. Canonical read-only conversations (desktop → shared.conversation) ─
	{
		const collection = SYNC_COLLECTION.conversation;
		const table = meta.records[collection] ?? (meta.records[collection] = {});
		const remoteMap = remoteMaps[collection]!;
		const freshChats = new Map((await deps.local.listChats()).map(summary => [summary.id, summary]));
		const keys = new Set<string>();
		for (const chatId of freshChats.keys()) keys.add(`desktop:${chatId}`);
		for (const key of Object.keys(table)) if (key.startsWith("desktop:")) keys.add(key);
		for (const key of remoteMap.keys()) {
			if (!key.startsWith("desktop:")) continue;
			if (table[key] || freshChats.has(key.slice("desktop:".length))) keys.add(key);
		}
		const queue: PushEntry[] = [];
		for (const recordId of [...keys].sort()) {
			const chatId = recordId.slice("desktop:".length);
			const chat = freshChats.get(chatId);
			const snapshot = snapshotState(table[recordId]);
			const remote = remoteMap.get(recordId) ?? null;
			const remoteState = remoteStateOf(remote);
			let cached: { payload: CanonicalConversation; hash: string; time: number } | null = null;
			const build = async (): Promise<{ payload: CanonicalConversation; hash: string; time: number } | null> => {
				if (cached) return cached;
				const record = await deps.local.readChat(chatId);
				if (!record) return null;
				const payload = buildDesktopCanonical(record as unknown as Parameters<typeof buildDesktopCanonical>[0]);
				const time = epochMs(record.updatedAt) ?? nowMs;
				cached = { payload, hash: await hashPayload(payload), time };
				return cached;
			};
			let localState: LocalState | null;
			if (chat) {
				const chatTime = epochMs(chat.updatedAt);
				if (snapshot && !snapshot.deleted && chatTime !== null && snapshot.time === chatTime) {
					localState = { present: true, deleted: false, hash: snapshot.hash, time: snapshot.time, dirty: false };
				} else {
					const built = await build();
					if (!built) { conflicts.push(`${collection}:${recordId}`); continue; }
					localState = computeLocalState({ hash: built.hash, time: built.time }, snapshot, nowMs);
				}
			} else if (snapshot) {
				localState = computeLocalState(null, snapshot, nowMs);
			} else {
				// A desktop conversation that only exists in the cloud (another
				// computer's chat): never tombstone it from here; the reader shows it.
				continue;
			}

			const queueTombstone = (time: number): void => {
				const pushed = { time, hash: DELETED_HASH, deleted: true };
				queue.push({
					record: { collection, record_id: recordId, payload: null, deleted: true, client_updated_at: new Date(time).toISOString() },
					pushed,
					id: recordId,
					base: {},
				});
			};

			// Chat deletion is the source of truth: a canonical record whose
			// chat is gone is tombstoned even if the cloud row looks "newer"
			// (the chat merge above already decided whether the chat itself is
			// resurrected; a chat conflict defers this record to the next pass).
			if (localState?.deleted && remote && !remote.deleted) {
				if (chatConflicts.has(chatId)) { conflicts.push(`${collection}:${recordId}`); continue; }
				queueTombstone(localState.time);
				continue;
			}
			const action = decideMerge(localState, remoteState, snapshot);
			if (action === "none") {
				const next = settledMeta(localState, remoteState, snapshot);
				if (next) table[recordId] = next;
				continue;
			}
			if (action === "apply-remote" && remote) {
				table[recordId] = metaOfRemote(remote);
				continue;
			}
			if (action === "push" && localState) {
				if (localState.deleted) { queueTombstone(localState.time); continue; }
				const built = await build();
				if (!built) { conflicts.push(`${collection}:${recordId}`); continue; }
				if (built.hash !== localState.hash) {
					// The clean snapshot hash was stale (canonical format changed
					// under the same chat timestamp): re-decide with the real hash.
					const actual = computeLocalState({ hash: built.hash, time: built.time }, snapshot, nowMs);
					const actualAction = decideMerge(actual, remoteState, snapshot);
					if (actualAction === "apply-remote" && remote) { table[recordId] = metaOfRemote(remote); continue; }
					if (actualAction === "none") { const next = settledMeta(actual, remoteState, snapshot); if (next) table[recordId] = next; continue; }
					if (actualAction !== "push") { conflicts.push(`${collection}:${recordId}`); continue; }
				}
				const pushed = { time: localState.time, hash: built.hash, deleted: false };
				queue.push({
					record: { collection, record_id: recordId, payload: built.payload, deleted: false, client_updated_at: new Date(pushed.time).toISOString() },
					pushed,
					id: recordId,
					base: {},
				});
			}
		}
		await pushAndResolve(collection, queue, async () => true);
		await persist();
	}

	// ── 6. Result: cloud conversations + last sync stamp ───────────────────
	const conversationEntries = new Map<string, CloudConversationEntry>();
	for (const [recordId, entry] of remoteMaps[SYNC_COLLECTION.conversation] ?? []) {
		if (entry.deleted || !isPlainObject(entry.payload)) continue;
		const conversation = entry.payload as unknown as CanonicalConversation;
		conversationEntries.set(recordId, { conversation, recordId, clientUpdatedAt: entry.iso });
	}
	// Conversations this pass uploaded (or refreshed) are not in the pull above.
	// Include the locally derived copies when the metadata says they are live,
	// so the reader shows this device's sessions right after the first sync.
	{
		const table = meta.records[SYNC_COLLECTION.conversation] ?? {};
		const freshChats = new Map((await deps.local.listChats()).map(summary => [summary.id, summary]));
		for (const [recordId, entry] of Object.entries(table)) {
			if (!recordId.startsWith("desktop:") || entry.deleted || conversationEntries.has(recordId)) continue;
			const chatId = recordId.slice("desktop:".length);
			const summary = freshChats.get(chatId);
			if (!summary) continue;
			if (epochMs(summary.updatedAt) !== epochMs(entry.clientUpdatedAt)) continue;
			const record = await deps.local.readChat(chatId);
			if (!record) continue;
			const payload = buildDesktopCanonical(record as unknown as Parameters<typeof buildDesktopCanonical>[0]);
			if (await hashPayload(payload) !== entry.hash) continue;
			conversationEntries.set(recordId, { conversation: payload, recordId, clientUpdatedAt: entry.clientUpdatedAt });
		}
	}
	const cloudConversations = [...conversationEntries.values()];
	cloudConversations.sort((a, b) => (epochMs(b.conversation.updatedAt) ?? 0) - (epochMs(a.conversation.updatedAt) ?? 0) || a.recordId.localeCompare(b.recordId));

	const finishedMs = now();
	const finishedAt = new Date(finishedMs).toISOString();
	meta.lastSyncedAt = finishedAt;
	await persist();

	return {
		userId,
		startedAt: new Date(startedMs).toISOString(),
		finishedAt,
		lastSyncedAt: finishedAt,
		pulled: pulledRows.length,
		pushed,
		pushedTotal,
		applied,
		conflicts,
		cloudConversations,
		vaultRecord,
	};
}
