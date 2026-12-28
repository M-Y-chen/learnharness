/**
 * Local data bridge — real filesystem adapters against temp directories.
 * These functions are what /api/account/local/* routes call: the same
 * validation, path guards, optimistic base checks, sanitization, graph
 * exclusions (sources.json/temp/binary/symlink) and account-switch wipe.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import {
	applyLocalChats,
	applyLocalGraph,
	applyLocalSecrets,
	applyLocalSettings,
	clearLocalAccountData,
	listLocalChats,
	listLocalGraph,
	localDataSummary,
	localPaths,
	readLocalChat,
	readLocalGraphFile,
	readLocalSecrets,
	readLocalSettings,
	readSyncState,
	writeSyncState,
	type LocalPaths,
} from "../lib/account/local-store.ts";
import { hashPayload, hashText } from "../lib/account/hash.ts";
import { extractVaultKeys } from "../lib/account/vault-crypto.ts";
import { AccountError } from "../lib/account/errors.ts";
import { emptySyncMeta, SYNC_COLLECTION } from "../lib/account/types.ts";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "qingxue-account-local-"));
const DATA = path.join(ROOT, "data");
const AUTH = path.join(ROOT, "auth.json");
const paths: LocalPaths = localPaths({
	dataDir: DATA,
	chatsDir: path.join(DATA, "chats"),
	graphDir: path.join(DATA, "graph"),
	settingsFile: path.join(DATA, "settings.json"),
	authFile: AUTH,
});

function writeJson(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(value, null, "\t"));
}

function makeChat(id: string, updatedAt: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { id, title: `Chat ${id}`, createdAt: updatedAt, updatedAt, messages: [], version: 2, ...extra };
}

beforeEach(() => {
	fs.rmSync(DATA, { recursive: true, force: true });
	fs.rmSync(AUTH, { force: true });
	fs.mkdirSync(path.join(DATA, "chats"), { recursive: true });
	fs.mkdirSync(path.join(DATA, "graph"), { recursive: true });
});

after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

describe("chats bridge", () => {
	it("lists valid chats with stable payload hashes and skips junk/temp files", async () => {
		writeJson(path.join(paths.chatsDir, "c1.json"), makeChat("c1", "2026-12-27T10:00:00.000Z"));
		writeJson(path.join(paths.chatsDir, "c2.json"), makeChat("c2", "2026-12-27T09:00:00.000Z", { title: "Second" }));
		fs.writeFileSync(path.join(paths.chatsDir, "bad.json"), "{not json");
		fs.writeFileSync(path.join(paths.chatsDir, "wrongid.json"), JSON.stringify(makeChat("other", "2026-12-27T09:00:00.000Z")));
		fs.writeFileSync(path.join(paths.chatsDir, "c3.json.tmp-abc"), JSON.stringify(makeChat("c3", "2026-12-27T09:00:00.000Z")));
		fs.writeFileSync(path.join(paths.chatsDir, "notes.txt"), "x");
		const list = listLocalChats(paths);
		assert.deepEqual(list.map(item => item.id), ["c1", "c2"]);
		assert.equal(list[0]!.hash, await hashPayload(makeChat("c1", "2026-12-27T10:00:00.000Z")));
		assert.deepEqual(readLocalChat(paths, "c1"), makeChat("c1", "2026-12-27T10:00:00.000Z"));
		assert.equal(readLocalChat(paths, "missing"), null);
		await assert.rejects(() => Promise.resolve().then(() => readLocalChat(paths, "../escape")), (error: unknown) => error instanceof AccountError && error.code === "local_io");
	});

	it("applies create/update/delete with optimistic base checks and emits events", async () => {
		const record = makeChat("c1", "2026-12-27T10:00:00.000Z");
		let events = 0;
		const { subscribe } = await import("../src/core/events.ts");
		const off = subscribe(() => { events++; });
		try {
			// Create (no local file).
			assert.deepEqual(applyLocalChats(paths, [{ id: "c1", payload: record, deleted: false, clientUpdatedAt: "2026-12-27T10:00:00.000Z", baseUpdatedAt: null }]), [{ key: "c1", applied: true }]);
			assert.ok(fs.existsSync(path.join(paths.chatsDir, "c1.json")));
			// Stale base → conflict, file untouched.
			const remoteNewer = makeChat("c1", "2026-12-27T11:00:00.000Z", { title: "Remote" });
			assert.deepEqual(applyLocalChats(paths, [{ id: "c1", payload: remoteNewer, deleted: false, clientUpdatedAt: "2026-12-27T11:00:00.000Z", baseUpdatedAt: "2026-12-27T09:00:00.000Z" }]), [{ key: "c1", applied: false, conflict: true }]);
			assert.equal(readLocalChat(paths, "c1")?.title, "Chat c1");
			// Matching base → update.
			assert.deepEqual(applyLocalChats(paths, [{ id: "c1", payload: remoteNewer, deleted: false, clientUpdatedAt: "2026-12-27T11:00:00.000Z", baseUpdatedAt: "2026-12-27T10:00:00.000Z" }]), [{ key: "c1", applied: true }]);
			assert.equal(readLocalChat(paths, "c1")?.title, "Remote");
			// Invalid payload → conflict, nothing written.
			assert.deepEqual(applyLocalChats(paths, [{ id: "c1", payload: { id: "c1", title: "x", createdAt: "a", updatedAt: "b", messages: "nope" } as never, deleted: false, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseUpdatedAt: "2026-12-27T11:00:00.000Z" }]), [{ key: "c1", applied: false, conflict: true }]);
			// Unsafe / mismatched ids rejected.
			assert.equal(applyLocalChats(paths, [{ id: "../evil", payload: remoteNewer, deleted: true, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseUpdatedAt: null }])[0]!.applied, false);
			assert.equal(applyLocalChats(paths, [{ id: "c1", payload: makeChat("c2", "2026-12-27T12:00:00.000Z"), deleted: false, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseUpdatedAt: "2026-12-27T11:00:00.000Z" }])[0]!.applied, false);
			// Delete with matching base; second delete is an idempotent no-op.
			assert.deepEqual(applyLocalChats(paths, [{ id: "c1", payload: null, deleted: true, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseUpdatedAt: "2026-12-27T11:00:00.000Z" }]), [{ key: "c1", applied: true }]);
			assert.equal(fs.existsSync(path.join(paths.chatsDir, "c1.json")), false);
			assert.deepEqual(applyLocalChats(paths, [{ id: "c1", payload: null, deleted: true, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseUpdatedAt: null }]), [{ key: "c1", applied: true }]);
			assert.ok(events > 0, "chat apply emitted server events for open views");
		} finally {
			off();
		}
	});
});

describe("settings bridge", () => {
	const BINDING = "0123456789abcdef0123456789abcdef";
	const rawSettings = {
		version: 1,
		general: { language: "zh-CN", autoUpdate: false, apiKey: "must-not-sync" },
		agent: { workerRequestConcurrency: 4, fileAccess: { restricted: true, folders: ["/home/me"] }, prompts: { "teacher/a.md": true }, tools: { notes_import: true } },
		customProvider: { baseUrl: "https://models.example.com/v1", credentialBindingId: BINDING },
		experimental: { localOnly: true },
	};

	it("reads the sanitized sync payload (device fields, unknown sections and sensitive names excluded) with the file mtime", async () => {
		writeJson(paths.settingsFile, rawSettings);
		const snapshot = readLocalSettings(paths);
		assert.equal(snapshot.exists, true);
		assert.equal(snapshot.payload && Object.keys(snapshot.payload).includes("experimental"), false);
		assert.equal(JSON.stringify(snapshot.payload).includes("must-not-sync"), false);
		assert.equal(snapshot.payload && JSON.stringify(snapshot.payload).includes(BINDING), false);
		assert.equal(snapshot.hash, await hashPayload(snapshot.payload));
		assert.ok(snapshot.updatedAt && Number.isFinite(Date.parse(snapshot.updatedAt)));
		// No settings file → no upload candidate (new-device defaults never overwrite the cloud).
		fs.rmSync(paths.settingsFile);
		assert.deepEqual(readLocalSettings(paths), { exists: false, payload: null, hash: null, updatedAt: null });
	});

	it("applies the remote payload only when the base hash matches, preserving local device fields and unknown sections", async () => {
		writeJson(paths.settingsFile, rawSettings);
		const before = readLocalSettings(paths);
		const remote = { version: 1, general: { language: "en", autoUpdate: true }, agent: { workerRequestConcurrency: 8, fileAccess: { restricted: false, folders: [] }, prompts: {}, token: "remote-secret" }, customProvider: { baseUrl: "https://remote.example.com/v1", credentialBindingId: "remote-binding" }, futureSection: { x: 1 } };
		const conflict = applyLocalSettings(paths, { payload: remote, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseHash: "wrong" });
		assert.deepEqual(conflict, { key: "settings", applied: false, conflict: true });
		assert.equal(JSON.parse(fs.readFileSync(paths.settingsFile, "utf8")).general.language, "zh-CN", "unchanged on conflict");

		const applied = applyLocalSettings(paths, { payload: remote, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseHash: before.hash });
		assert.deepEqual(applied, { key: "settings", applied: true });
		const stored = JSON.parse(fs.readFileSync(paths.settingsFile, "utf8"));
		assert.deepEqual(stored.general, { language: "en", autoUpdate: true });
		assert.equal(stored.agent.workerRequestConcurrency, 8);
		assert.deepEqual(stored.agent.fileAccess, { restricted: true, folders: ["/home/me"] }, "local file-access policy kept");
		assert.deepEqual(stored.agent.prompts, { "teacher/a.md": true });
		assert.equal(stored.agent.token, undefined, "remote sensitive key dropped");
		assert.equal(stored.customProvider.baseUrl, "https://remote.example.com/v1");
		assert.equal(stored.customProvider.credentialBindingId, BINDING);
		assert.equal(stored.futureSection, undefined, "unknown remote top-level section not applied");
		assert.deepEqual(stored.experimental, { localOnly: true }, "unknown local top-level section preserved locally");
		// The file written back re-reads to the same sync payload as the remote sanitized payload.
		const after = readLocalSettings(paths);
		const remoteSanitized = { version: 1, general: { language: "en", autoUpdate: true }, agent: { workerRequestConcurrency: 8 }, customProvider: { baseUrl: "https://remote.example.com/v1" } };
		assert.equal(after.hash, await hashPayload(remoteSanitized));
	});

	it("repairs a corrupt local settings file into a blocked file-access policy when applying remote settings", () => {
		fs.mkdirSync(path.dirname(paths.settingsFile), { recursive: true });
		fs.writeFileSync(paths.settingsFile, "{corrupt");
		const applied = applyLocalSettings(paths, { payload: { version: 1, general: { language: "en" } }, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseHash: null });
		assert.deepEqual(applied, { key: "settings", applied: true });
		const stored = JSON.parse(fs.readFileSync(paths.settingsFile, "utf8"));
		assert.deepEqual(stored.agent.fileAccess, { restricted: true, folders: [] });
		assert.equal(stored.general.language, "en");
	});
});

describe("graph bridge", () => {
	it("lists only syncable UTF-8 graph files (nested ok) and excludes sources.json, temp/hidden files, binaries and symlinks", async () => {
		fs.writeFileSync(path.join(paths.graphDir, "nodes.jsonl"), '{"id":"n1"}\n');
		fs.mkdirSync(path.join(paths.graphDir, "sub"), { recursive: true });
		fs.writeFileSync(path.join(paths.graphDir, "sub", "chains.jsonl"), '{"id":"c1"}\n');
		fs.writeFileSync(path.join(paths.graphDir, "sources.json"), '{"local":"/private"}');
		fs.writeFileSync(path.join(paths.graphDir, "render-settings.json"), '{"compact":true}');
		fs.writeFileSync(path.join(paths.graphDir, "nodes.jsonl.tmp-1234abcd"), "temp");
		fs.writeFileSync(path.join(paths.graphDir, ".hidden.json"), "{}");
		fs.writeFileSync(path.join(paths.graphDir, "backup~"), "x");
		fs.writeFileSync(path.join(paths.graphDir, "binary.bin"), Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x00]));
		fs.writeFileSync(path.join(paths.graphDir, "invalid-utf8.txt"), Buffer.from([0xff, 0xfe, 0xfd]));
		let symlinkOk = false;
		const outside = path.join(ROOT, "outside-secret.txt");
		fs.writeFileSync(outside, "OUTSIDE_SECRET");
		try {
			fs.symlinkSync(outside, path.join(paths.graphDir, "link.txt"), "file");
			symlinkOk = true;
		} catch { /* Windows may lack symlink privilege; the guard is still code-reviewed. */ }
		const files = listLocalGraph(paths);
		assert.deepEqual(files.map(file => file.path), ["nodes.jsonl", "render-settings.json", "sub/chains.jsonl"]);
		const nodes = files.find(file => file.path === "nodes.jsonl")!;
		assert.equal(nodes.hash, await hashText('{"id":"n1"}\n'));
		assert.ok(Number.isFinite(Date.parse(nodes.mtime)));
		if (symlinkOk) assert.equal(files.some(file => file.path === "link.txt"), false);
		assert.equal(readLocalGraphFile(paths, "nodes.jsonl"), '{"id":"n1"}\n');
		assert.equal(readLocalGraphFile(paths, "sources.json"), null);
		assert.equal(readLocalGraphFile(paths, "../outside-secret.txt"), null);
		assert.equal(readLocalGraphFile(paths, "/etc/passwd"), null);
		assert.equal(readLocalGraphFile(paths, "binary.bin"), null);
		if (symlinkOk) assert.equal(readLocalGraphFile(paths, "link.txt"), null);
	});

	it("applies writes/deletes with base guards and refuses excluded/traversal/symlink targets", async () => {
		fs.writeFileSync(path.join(paths.graphDir, "nodes.jsonl"), '{"id":"old"}\n');
		const oldHash = await hashText('{"id":"old"}\n');
		// Wrong base → conflict.
		assert.deepEqual(applyLocalGraph(paths, [{ path: "nodes.jsonl", content: '{"id":"new"}\n', deleted: false, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseHash: "nope" }]), [{ key: "nodes.jsonl", applied: false, conflict: true }]);
		assert.equal(fs.readFileSync(path.join(paths.graphDir, "nodes.jsonl"), "utf8"), '{"id":"old"}\n');
		// Matching base → write (nested directories are created).
		assert.deepEqual(applyLocalGraph(paths, [{ path: "nested/new.jsonl", content: '{"id":"x"}\n', deleted: false, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseHash: null }]), [{ key: "nested/new.jsonl", applied: true }]);
		assert.equal(fs.readFileSync(path.join(paths.graphDir, "nested", "new.jsonl"), "utf8"), '{"id":"x"}\n');
		// Excluded / unsafe paths are refused even if a remote row asks for them.
		for (const bad of ["sources.json", "../escape.json", "/abs.json", "a/../../b.json", "dir\\file.json", ".hidden", "x.tmp-1234", "CON.json"]) {
			assert.equal(applyLocalGraph(paths, [{ path: bad, content: "{}", deleted: false, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseHash: null }])[0]!.applied, false, bad);
		}
		assert.equal(fs.existsSync(path.join(paths.graphDir, "sources.json")), false);
		// Delete with matching base; stale base refused.
		assert.deepEqual(applyLocalGraph(paths, [{ path: "nodes.jsonl", content: null, deleted: true, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseHash: oldHash }]), [{ key: "nodes.jsonl", applied: true }]);
		assert.equal(fs.existsSync(path.join(paths.graphDir, "nodes.jsonl")), false);
		// Symlink target (if creatable) is never followed or overwritten.
		let symlinkOk = false;
		const outside = path.join(ROOT, "outside-target.txt");
		fs.writeFileSync(outside, "OUTSIDE_ORIGINAL");
		try { fs.symlinkSync(outside, path.join(paths.graphDir, "link.txt"), "file"); symlinkOk = true; } catch { /* skip */ }
		if (symlinkOk) {
			assert.equal(applyLocalGraph(paths, [{ path: "link.txt", content: "OVERWRITE_ATTEMPT", deleted: false, clientUpdatedAt: "2026-12-27T12:00:00.000Z", baseHash: null }])[0]!.applied, false);
			assert.equal(fs.readFileSync(outside, "utf8"), "OUTSIDE_ORIGINAL");
		}
	});
});

describe("auth.json API-key bridge", () => {
	const rawAuth = {
		DEEPSEEK_API_KEY: "sk-deepseek",
		OPENAI_API_KEY: "sk-openai",
		LH_CUSTOM_AUTH_BINDING: '{"kind":"x"}',
		LH_CUSTOM_STT_AUTH: { baseUrl: "https://stt.example.com", key: "stt-secret" },
		__learnharness_custom_provider_binding: "binding",
		SOME_NON_KEY: "keep-me",
	};

	it("reads only API-key entries; unrelated entries stay untouched on writes; 0600 mode", async () => {
		writeJson(AUTH, rawAuth);
		const secrets = readLocalSecrets(paths);
		assert.equal(secrets.exists, true);
		assert.deepEqual(secrets.keys, { DEEPSEEK_API_KEY: "sk-deepseek", OPENAI_API_KEY: "sk-openai" });
		assert.equal(secrets.hash, await hashPayload(secrets.keys));

		// Wrong base → conflict, file byte-identical.
		const before = fs.readFileSync(AUTH, "utf8");
		assert.deepEqual(applyLocalSecrets(paths, { DEEPSEEK_API_KEY: "sk-new" }, "wrong"), { key: "api_keys", applied: false, conflict: true });
		assert.equal(fs.readFileSync(AUTH, "utf8"), before);

		const applied = applyLocalSecrets(paths, { DEEPSEEK_API_KEY: "sk-new", ZHIPU_API_KEY: "sk-zhipu", LH_CUSTOM_AUTH_BINDING: "should-not-write", weird_name: "nope" }, secrets.hash);
		assert.deepEqual(applied, { key: "api_keys", applied: true });
		const stored = JSON.parse(fs.readFileSync(AUTH, "utf8"));
		assert.equal(stored.DEEPSEEK_API_KEY, "sk-new");
		assert.equal(stored.ZHIPU_API_KEY, "sk-zhipu");
		assert.equal(stored.OPENAI_API_KEY, "sk-openai", "untouched without removeMissing");
		assert.deepEqual(stored.LH_CUSTOM_STT_AUTH, rawAuth.LH_CUSTOM_STT_AUTH, "reserved object preserved");
		assert.equal(stored.LH_CUSTOM_AUTH_BINDING, rawAuth.LH_CUSTOM_AUTH_BINDING);
		assert.equal(stored.SOME_NON_KEY, "keep-me");
		assert.equal(stored.weird_name, undefined);
		if (process.platform !== "win32") assert.equal(fs.statSync(AUTH).mode & 0o777, 0o600);

		// removeMissing drops vault-domain keys removed elsewhere but keeps reserved entries.
		const current = readLocalSecrets(paths);
		const removed = applyLocalSecrets(paths, { DEEPSEEK_API_KEY: "sk-new", ZHIPU_API_KEY: "sk-zhipu" }, current.hash, { removeMissing: true });
		assert.deepEqual(removed, { key: "api_keys", applied: true });
		const stored2 = JSON.parse(fs.readFileSync(AUTH, "utf8"));
		assert.equal(stored2.OPENAI_API_KEY, undefined);
		assert.equal(stored2.DEEPSEEK_API_KEY, "sk-new");
		assert.deepEqual(stored2.LH_CUSTOM_STT_AUTH, rawAuth.LH_CUSTOM_STT_AUTH);

		// Needs no write when nothing changes.
		const again = applyLocalSecrets(paths, { DEEPSEEK_API_KEY: "sk-new", ZHIPU_API_KEY: "sk-zhipu" }, readLocalSecrets(paths).hash, { removeMissing: true });
		assert.deepEqual(again, { key: "api_keys", applied: true });
	});

	it("a corrupt auth.json is reported (never treated as empty or overwritten)", async () => {
		fs.writeFileSync(AUTH, "{broken");
		assert.throws(() => readLocalSecrets(paths), (error: unknown) => error instanceof AccountError && error.code === "local_io");
		assert.throws(() => applyLocalSecrets(paths, { DEEPSEEK_API_KEY: "sk-new" }, null), (error: unknown) => error instanceof AccountError && error.code === "local_io");
		assert.equal(fs.readFileSync(AUTH, "utf8"), "{broken");
		// Empty keys + no file → no empty auth.json created.
		fs.rmSync(AUTH);
		assert.deepEqual(applyLocalSecrets(paths, {}, await hashPayload({})), { key: "api_keys", applied: true });
		assert.equal(fs.existsSync(AUTH), false);
	});

	it("extracts keys from a missing file as empty", () => {
		const secrets = readLocalSecrets(paths);
		assert.equal(secrets.exists, false);
		assert.deepEqual(secrets.keys, {});
		assert.deepEqual(extractVaultKeys({ DEEPSEEK_API_KEY: "x" }), { DEEPSEEK_API_KEY: "x" });
	});
});

describe("sync metadata + account binding", () => {
	it("round-trips metadata; absent is null; corrupt/unreadable throws instead of looking unbound", () => {
		assert.equal(readSyncState(paths), null);
		const meta = { version: 1 as const, userId: "user-1", email: "a@example.com", boundAt: "2026-12-27T10:00:00.000Z", lastSyncedAt: "2026-12-27T10:05:00.000Z", records: { [SYNC_COLLECTION.chat]: { c1: { clientUpdatedAt: "2026-12-27T10:00:00.000Z", hash: "abc", deleted: false } } }, vault: { configured: true, lastKeysHash: "h", lastVaultNames: ["DEEPSEEK_API_KEY"], salt: "s", iterations: 600000 } };
		const written = writeSyncState(paths, meta);
		assert.deepEqual(readSyncState(paths), written);
		if (process.platform !== "win32") assert.equal(fs.statSync(paths.syncStateFile).mode & 0o777, 0o600);
		// Timestamps normalized to UTC; unknown-version / invalid shapes rejected.
		const normalized = writeSyncState(paths, { ...meta, records: { [SYNC_COLLECTION.chat]: { c1: { clientUpdatedAt: "2026-12-27T18:00:00+08:00", hash: "abc", deleted: false } } } });
		assert.equal(normalized.records[SYNC_COLLECTION.chat]!.c1!.clientUpdatedAt, "2026-12-27T10:00:00.000Z");
		for (const bad of [{ version: 2, records: {} }, { version: 1, records: [] }, { version: 1, records: { x: { y: { clientUpdatedAt: "bad", hash: "h", deleted: false } } } }, { version: 1, records: {}, userId: 42 }]) {
			assert.throws(() => writeSyncState(paths, bad), (error: unknown) => error instanceof AccountError && error.code === "local_io");
		}
		fs.writeFileSync(paths.syncStateFile, "{corrupt");
		assert.throws(() => readSyncState(paths), (error: unknown) => error instanceof AccountError && error.code === "local_io");
	});

	it("summarizes local data with the binding", async () => {
		writeJson(path.join(paths.chatsDir, "c1.json"), makeChat("c1", "2026-12-27T10:00:00.000Z"));
		fs.writeFileSync(path.join(paths.graphDir, "nodes.jsonl"), "{}\n");
		writeJson(paths.settingsFile, { version: 1, general: { language: "zh-CN" } });
		writeJson(AUTH, { DEEPSEEK_API_KEY: "sk" });
		writeSyncState(paths, { ...emptySyncMeta(), userId: "user-1", email: "a@example.com", boundAt: "2026-12-27T10:00:00.000Z" });
		const summary = localDataSummary(paths);
		assert.equal(summary.chats, 1);
		assert.equal(summary.graphFiles, 1);
		assert.equal(summary.hasSettings, true);
		assert.equal(summary.hasSecrets, true);
		assert.equal(summary.boundUserId, "user-1");
		assert.equal(summary.boundEmail, "a@example.com");
		assert.equal(summary.metadataUnreadable, undefined);
		fs.writeFileSync(paths.syncStateFile, "{bad");
		const broken = localDataSummary(paths);
		assert.equal(broken.boundUserId, undefined);
		assert.equal(broken.metadataUnreadable, true);
	});
});

describe("account switch — clearLocalAccountData", () => {
	it("clears chats, graph, jobs, prompts, themes, debug, settings, sync metadata and auth.json; keeps downloaded speech models", () => {
		writeJson(path.join(paths.chatsDir, "c1.json"), makeChat("c1", "2026-12-27T10:00:00.000Z"));
		fs.writeFileSync(path.join(paths.graphDir, "nodes.jsonl"), "{}\n");
		writeJson(paths.settingsFile, { version: 1, general: { language: "zh-CN" } });
		writeJson(AUTH, { DEEPSEEK_API_KEY: "sk-old-account" });
		writeSyncState(paths, { ...emptySyncMeta(), userId: "old-user", boundAt: "2026-12-27T10:00:00.000Z" });
		for (const dir of ["jobs", "prompts", "themes", "debug"]) writeJson(path.join(DATA, dir, "x.json"), { a: 1 });
		writeJson(path.join(DATA, "dictation", "models", "sensevoice", "model.int8.onnx"), { keep: true });
		writeJson(path.join(DATA, "graph", "sources.json"), { local: "/private" });

		const result = clearLocalAccountData(paths);
		assert.ok(result.cleared.includes("chats"));
		for (const gone of [path.join(paths.chatsDir, "c1.json"), path.join(paths.graphDir, "nodes.jsonl"), path.join(paths.graphDir, "sources.json"), paths.settingsFile, paths.syncStateFile, AUTH, path.join(DATA, "jobs"), path.join(DATA, "prompts"), path.join(DATA, "themes"), path.join(DATA, "debug")]) {
			assert.equal(fs.existsSync(gone), false, `${gone} cleared`);
		}
		assert.equal(fs.existsSync(path.join(DATA, "dictation", "models", "sensevoice", "model.int8.onnx")), true, "speech model cache is device data, not account data");
		assert.equal(fs.existsSync(paths.chatsDir), true, "chats dir recreated for the next account");
		assert.equal(fs.existsSync(paths.graphDir), true);
		assert.equal(readSyncState(paths), null, "the old binding is gone before the new account binds");
		assert.equal(localDataSummary(paths).chats, 0);
	});
});
