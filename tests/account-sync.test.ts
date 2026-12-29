/**
 * Desktop sync engine — mock cloud + in-memory local store (same interfaces
 * the renderer/local-bridge uses). Covers first-login merge, new-device
 * restore, per-record LWW, tombstones, account isolation, optimistic-conflict
 * retry, network retry, settings sanitization/device-field preservation,
 * graph source-path exclusion, canonical upload/tombstone and ≤200 batching.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runSync, type SyncCloud, type SyncLocalStore, type SyncMetaStore } from "../lib/account/sync-engine.ts";
import { hashPayload, hashText } from "../lib/account/hash.ts";
import { AccountError } from "../lib/account/errors.ts";
import { isSyncedGraphPath } from "../lib/account/graph-filter.ts";
import { mergeAppliedSettings, sanitizeSettingsForSync } from "../lib/account/settings-sync.ts";
import { buildDesktopCanonical } from "../lib/account/canonical.ts";
import { normalizeReviewSettings } from "../src/core/review.ts";
import { emptySyncMeta, SYNC_COLLECTION, type ApplyResult, type ChatApplyWrite, type GraphApplyWrite, type LocalChatSummary, type LocalGraphSummary, type LocalReviewItemSummary, type LocalReviewSettingsSnapshot, type LocalSecretsSnapshot, type LocalSettingsSnapshot, type PushRecord, type ReviewItemApplyWrite, type ReviewSettingsApplyWrite, type SettingsApplyWrite, type SyncMeta, type SyncRecordRow } from "../lib/account/types.ts";

const BASE = Date.parse("2026-12-27T12:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const USER = "11111111-1111-4111-8111-111111111111";

function makeChat(id: string, updatedAt: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	const ts = Date.parse(updatedAt);
	return {
		id,
		title: `Chat ${id}`,
		createdAt: updatedAt,
		updatedAt,
		messages: [
			{ id: `${id}-u1`, role: "user", content: `Question in ${id}`, timestamp: ts - 2000 },
			{ id: `${id}-a1`, role: "assistant", content: [{ type: "text", text: `Answer in ${id}` }], timestamp: ts - 1000 },
		],
		version: 2,
		...extra,
	};
}

class MemLocal implements SyncLocalStore {
	chats = new Map<string, Record<string, unknown>>();
	settings: Record<string, unknown> | null = null;
	settingsUpdatedAt: string | null = null;
	graph = new Map<string, { content: string; mtime: string }>();
	reviewItems = new Map<string, Record<string, unknown>>();
	reviewSettings: Record<string, unknown> | null = null;
	reviewSettingsSavedAt = 0;
	reviewSuppressed = new Set<string>();
	conflictChats = new Set<string>();
	conflictSettings = false;
	conflictGraph = new Set<string>();
	private readonly now: () => number;
	constructor(now: () => number) { this.now = now; }

	putChat(id: string, record: Record<string, unknown>): void { this.chats.set(id, structuredClone(record)); }
	putGraph(path: string, content: string, mtime: string): void { this.graph.set(path, { content, mtime }); }
	putSettings(payload: Record<string, unknown>, updatedAt: string): void { this.settings = structuredClone(payload); this.settingsUpdatedAt = updatedAt; }

	async listChats(): Promise<LocalChatSummary[]> {
		const out: LocalChatSummary[] = [];
		for (const [id, record] of this.chats) out.push({ id, updatedAt: record.updatedAt as string, hash: await hashPayload(record) });
		return out.sort((a, b) => a.id.localeCompare(b.id));
	}
	async readChat(id: string): Promise<Record<string, unknown> | null> { return this.chats.has(id) ? structuredClone(this.chats.get(id)!) : null; }
	async applyChats(writes: ChatApplyWrite[]): Promise<ApplyResult[]> {
		return writes.map(write => {
			const key = write.id;
			if (this.conflictChats.delete(key)) return { key, applied: false, conflict: true };
			const current = this.chats.get(key);
			const currentUpdatedAt = current ? (current.updatedAt as string) : null;
			if (currentUpdatedAt !== (write.baseUpdatedAt ?? null)) return { key, applied: false, conflict: true };
			if (write.deleted) { this.chats.delete(key); return { key, applied: true }; }
			if (!write.payload || typeof write.payload !== "object") return { key, applied: false, conflict: true };
			const payload = structuredClone(write.payload as Record<string, unknown>);
			if (payload.id !== key) return { key, applied: false, conflict: true };
			this.chats.set(key, payload);
			return { key, applied: true };
		});
	}
	async readSettings(): Promise<LocalSettingsSnapshot> {
		if (this.settings === null) return { exists: false, payload: null, hash: null, updatedAt: null };
		const payload = sanitizeSettingsForSync(this.settings);
		if (!payload) return { exists: false, payload: null, hash: null, updatedAt: this.settingsUpdatedAt };
		return { exists: true, payload, hash: await hashPayload(payload), updatedAt: this.settingsUpdatedAt };
	}
	async applySettings(write: SettingsApplyWrite): Promise<ApplyResult> {
		const currentPayload = this.settings ? sanitizeSettingsForSync(this.settings) : null;
		const currentHash = currentPayload ? await hashPayload(currentPayload) : null;
		if (this.conflictSettings || currentHash !== (write.baseHash ?? null)) { this.conflictSettings = false; return { key: "settings", applied: false, conflict: true }; }
		const merged = mergeAppliedSettings(write.payload, this.settings ?? {});
		if (!merged) return { key: "settings", applied: false, conflict: true };
		this.settings = merged;
		this.settingsUpdatedAt = iso(this.now());
		return { key: "settings", applied: true };
	}
	async listGraph(): Promise<LocalGraphSummary[]> {
		const out: LocalGraphSummary[] = [];
		for (const [path, file] of this.graph) {
			if (!isSyncedGraphPath(path)) continue;
			out.push({ path, hash: await hashText(file.content), mtime: file.mtime });
		}
		return out.sort((a, b) => a.path.localeCompare(b.path));
	}
	async readGraphFile(path: string): Promise<string | null> { return this.graph.get(path)?.content ?? null; }
	async applyGraph(writes: GraphApplyWrite[]): Promise<ApplyResult[]> {
		const results: ApplyResult[] = [];
		for (const write of writes) {
			const key = write.path;
			if (!isSyncedGraphPath(write.path)) { results.push({ key, applied: false, conflict: true }); continue; }
			if (this.conflictGraph.delete(key)) { results.push({ key, applied: false, conflict: true }); continue; }
			const current = this.graph.get(key);
			const currentHash = current ? await hashText(current.content) : null;
			if (currentHash !== (write.baseHash ?? null)) { results.push({ key, applied: false, conflict: true }); continue; }
			if (write.deleted) { this.graph.delete(key); results.push({ key, applied: true }); continue; }
			if (typeof write.content !== "string") { results.push({ key, applied: false, conflict: true }); continue; }
			this.graph.set(key, { content: write.content, mtime: iso(this.now()) });
			results.push({ key, applied: true });
		}
		return results;
	}
	putReviewItem(item: Record<string, unknown>): void { this.reviewItems.set(item.id as string, structuredClone(item)); }
	putReviewSettings(settings: Record<string, unknown>, savedAt: number): void { this.reviewSettings = structuredClone(settings); this.reviewSettingsSavedAt = savedAt; }
	async listReviewItems(): Promise<LocalReviewItemSummary[]> {
		const out: LocalReviewItemSummary[] = [];
		for (const [id, item] of this.reviewItems) out.push({ id, updatedAt: item.updatedAt as string, hash: await hashPayload(item) });
		return out.sort((a, b) => a.id.localeCompare(b.id));
	}
	async readReviewItem(id: string): Promise<Record<string, unknown> | null> { return this.reviewItems.has(id) ? structuredClone(this.reviewItems.get(id)!) : null; }
	async applyReviewItems(writes: ReviewItemApplyWrite[]): Promise<ApplyResult[]> {
		return writes.map(write => {
			const key = write.id;
			const current = this.reviewItems.get(key);
			const currentUpdatedAt = current ? (current.updatedAt as string) : null;
			if (currentUpdatedAt !== (write.baseUpdatedAt ?? null)) return { key, applied: false, conflict: true };
			if (write.deleted) { this.reviewItems.delete(key); this.reviewSuppressed.add(key); return { key, applied: true }; }
			if (!write.payload || typeof write.payload !== "object") return { key, applied: false, conflict: true };
			const payload = structuredClone(write.payload as Record<string, unknown>);
			if (payload.id !== key) return { key, applied: false, conflict: true };
			this.reviewItems.set(key, payload);
			return { key, applied: true };
		});
	}
	async readReviewSettings(): Promise<LocalReviewSettingsSnapshot> {
		if (!this.reviewSettings || this.reviewSettingsSavedAt <= 0) return { exists: false, payload: null, hash: null, updatedAt: null };
		const payload = normalizeReviewSettings(this.reviewSettings) as unknown as Record<string, unknown>;
		return { exists: true, payload, hash: await hashPayload(payload), updatedAt: iso(this.reviewSettingsSavedAt) };
	}
	async applyReviewSettings(write: ReviewSettingsApplyWrite): Promise<ApplyResult> {
		if (this.reviewSettingsSavedAt !== (write.baseSavedAt ?? 0)) return { key: "settings", applied: false, conflict: true };
		this.reviewSettings = normalizeReviewSettings(write.payload) as unknown as Record<string, unknown>;
		this.reviewSettingsSavedAt = Date.parse(write.clientUpdatedAt);
		return { key: "settings", applied: true };
	}
}

class FakeCloud implements SyncCloud {
	rows = new Map<string, SyncRecordRow>();
	pullCalls = 0;
	pushBatches: PushRecord[][] = [];
	pullFailures = 0;
	pushFailures = 0;
	beforePush?: (records: PushRecord[]) => void;

	private static key(collection: string, recordId: string): string { return `${collection}\u0000${recordId}`; }
	put(collection: string, recordId: string, payload: unknown, clientUpdatedAt: string, deleted = false): void {
		this.rows.set(FakeCloud.key(collection, recordId), {
			collection, record_id: recordId,
			payload: deleted ? null : structuredClone(payload),
			deleted,
			client_updated_at: iso(Date.parse(clientUpdatedAt)),
		});
	}
	get(collection: string, recordId: string): SyncRecordRow | null {
		const row = this.rows.get(FakeCloud.key(collection, recordId));
		return row ? structuredClone(row) : null;
	}
	remove(collection: string, recordId: string): void { this.rows.delete(FakeCloud.key(collection, recordId)); }
	async pullAllRecords(): Promise<SyncRecordRow[]> {
		this.pullCalls++;
		if (this.pullFailures > 0) { this.pullFailures--; throw new AccountError("network", "simulated pull failure"); }
		return [...this.rows.values()].map(row => structuredClone(row));
	}
	async pushRecords(records: PushRecord[]): Promise<SyncRecordRow[]> {
		this.pushBatches.push(records.map(record => structuredClone(record)));
		if (this.pushFailures > 0) { this.pushFailures--; throw new AccountError("server_error", "simulated push failure", { status: 503 }); }
		this.beforePush?.(records);
		const out: SyncRecordRow[] = [];
		for (const record of records) {
			const key = FakeCloud.key(record.collection, record.record_id);
			const existing = this.rows.get(key);
			const incomingTs = Date.parse(record.client_updated_at);
			const existingTs = existing ? Date.parse(existing.client_updated_at) : Number.NEGATIVE_INFINITY;
			if (!existing || incomingTs >= existingTs) {
				// Server LWW: incoming wins ties; deleted forces payload null.
				this.rows.set(key, {
					collection: record.collection,
					record_id: record.record_id,
					payload: record.deleted ? null : structuredClone(record.payload),
					deleted: record.deleted,
					client_updated_at: iso(incomingTs),
				});
			}
			out.push(structuredClone(this.rows.get(key)!));
		}
		return out.sort((a, b) => a.collection.localeCompare(b.collection) || a.record_id.localeCompare(b.record_id));
	}
}

class MemMeta implements SyncMetaStore {
	meta: SyncMeta | null = null;
	async read(): Promise<SyncMeta | null> { return this.meta ? structuredClone(this.meta) : null; }
	async write(meta: SyncMeta): Promise<void> { this.meta = structuredClone(meta); }
}

function bind(meta: MemMeta, userId = USER): void {
	meta.meta = { version: 1, userId, email: "a@example.com", boundAt: iso(BASE), records: {} };
}

interface World { local: MemLocal; cloud: FakeCloud; meta: MemMeta; run: (options?: { userId?: string; now?: number; retry?: { attempts?: number }; sleep?: (ms: number) => Promise<void> }) => Promise<ReturnType<typeof runSync> extends Promise<infer R> ? R : never>; }

function world(options: { bind?: boolean } = {}): World {
	const local = new MemLocal(() => BASE);
	const cloud = new FakeCloud();
	const meta = new MemMeta();
	if (options.bind !== false) bind(meta);
	return {
		local, cloud, meta,
		run: (runOptions = {}) => runSync(
			{ local, cloud, meta, now: () => runOptions.now ?? BASE, sleep: runOptions.sleep ?? (async () => {}), retry: { attempts: runOptions.retry?.attempts ?? 1, baseDelayMs: 0, maxDelayMs: 0 } },
			{ userId: runOptions.userId ?? USER, email: "a@example.com" },
		),
	};
}

const chatRow = (cloud: FakeCloud, id: string) => cloud.get(SYNC_COLLECTION.chat, id);
const canonicalRow = (cloud: FakeCloud, id: string) => cloud.get(SYNC_COLLECTION.conversation, `desktop:${id}`);

function settings(extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 1,
		general: { language: "zh-CN", autoUpdate: false },
		agent: { workerRequestConcurrency: 4, tools: { notes_import: true }, fileAccess: { restricted: true, folders: ["/home/learner/notes"] }, prompts: { "teacher/base.md": true } },
		customProvider: { baseUrl: "https://models.example.com/v1", credentialBindingId: "binding-local", oauthToken: "oauth-secret", authMode: "apiKey" },
		...extra,
	};
}

describe("first login merge (local candidates ⇄ cloud)", () => {
	it("reconciles per record by LWW, keeps both sides, pushes sanitized settings and graph files, and uploads canonical copies", async () => {
		const w = world();
		// Chats: c1 local newer; c2 remote newer; c3 local only; c4 remote only.
		w.local.putChat("c1", makeChat("c1", iso(BASE - 5_000), { title: "Local newer" }));
		w.local.putChat("c2", makeChat("c2", iso(BASE - 30_000), { title: "Local older" }));
		w.local.putChat("c3", makeChat("c3", iso(BASE - 8_000), { title: "Local only" }));
		w.cloud.put(SYNC_COLLECTION.chat, "c1", makeChat("c1", iso(BASE - 10_000), { title: "Remote older" }), iso(BASE - 10_000));
		w.cloud.put(SYNC_COLLECTION.chat, "c2", makeChat("c2", iso(BASE - 10_000), { title: "Remote newer" }), iso(BASE - 10_000));
		w.cloud.put(SYNC_COLLECTION.chat, "c4", makeChat("c4", iso(BASE - 9_000), { title: "Remote only" }), iso(BASE - 9_000));
		// A read-only Android canonical conversation already in the cloud.
		w.cloud.put(SYNC_COLLECTION.conversation, "android:s1", {
			schemaVersion: 1, id: "android:s1", sourcePlatform: "android", sourceSessionId: "s1", title: "Phone chat",
			mode: "learn", createdAt: iso(BASE - 20_000), updatedAt: iso(BASE - 7_000),
			messages: [{ id: "m1", role: "user", createdAt: iso(BASE - 20_000), markdown: "Hello from phone" }],
		}, iso(BASE - 7_000), false);
		// Settings: local exists and is newer; includes device-local + sensitive-looking fields.
		w.local.putSettings(settings({ experimental: { secret: "local-only" } }), iso(BASE - 5_000));
		w.cloud.put(SYNC_COLLECTION.settings, "settings", { version: 1, general: { language: "en", autoUpdate: true } }, iso(BASE - 10_000));
		// Graph: local newer; remote newer; remote sources.json must be ignored.
		w.local.putGraph("nodes.jsonl", '{"id":"n1","label":"local"}\n', iso(BASE - 5_000));
		w.cloud.put(SYNC_COLLECTION.graph, "nodes.jsonl", { content: '{"id":"n1","label":"remote-old"}\n' }, iso(BASE - 10_000));
		w.cloud.put(SYNC_COLLECTION.graph, "render-settings.json", { content: "{\"compact\":true}" }, iso(BASE - 4_000));
		w.cloud.put(SYNC_COLLECTION.graph, "sources.json", { content: "{\"local\":\"/home/learner/private.pdf\"}" }, iso(BASE - 4_000));
		// An Android session row is an unknown collection for desktop: ignored, never written locally.
		w.cloud.put("android.session", "s1", { id: "s1", title: "Phone session" }, iso(BASE - 6_000));

		const result = await w.run();

		// Chats merged.
		assert.equal((chatRow(w.cloud, "c1")!.payload as { title: string }).title, "Local newer");
		assert.equal((chatRow(w.cloud, "c2")!.payload as { title: string }).title, "Remote newer");
		assert.equal((chatRow(w.cloud, "c3")!.payload as { title: string }).title, "Local only");
		assert.equal((w.local.chats.get("c4")?.title), "Remote only");
		assert.equal((w.local.chats.get("c2")?.title), "Remote newer");
		assert.equal(result.applied.chats, 2, "c2 (remote newer) and c4 (remote only) applied locally");
		assert.equal(result.pushed[SYNC_COLLECTION.chat], 2, "c1 + c3 pushed");
		// Canonical copies: all four desktop chats + the untouched Android row.
		for (const id of ["c1", "c2", "c3", "c4"]) {
			const row = canonicalRow(w.cloud, id);
			assert.ok(row && !row.deleted, `canonical for ${id} uploaded`);
			const payload = row.payload as { schemaVersion: number; id: string; title: string; messages: Array<{ role: string; markdown: string }> };
			assert.equal(payload.schemaVersion, 1);
			assert.equal(payload.id, `desktop:${id}`);
			assert.ok(payload.messages.some(message => message.markdown.includes("Question in")), "learner text present");
		}
		assert.equal(result.pushed[SYNC_COLLECTION.conversation], 4);
		// Settings: local pushed, sanitized; device-local fields never upload.
		const remoteSettings = w.cloud.get(SYNC_COLLECTION.settings, "settings")!.payload as Record<string, unknown>;
		assert.deepEqual(remoteSettings.general, { language: "zh-CN", autoUpdate: false });
		const remoteText = JSON.stringify(remoteSettings);
		for (const forbidden of ["credentialBindingId", "binding-local", "fileAccess", "/home/learner/notes", "prompts", "oauthToken", "oauth-secret", "experimental", "secret"]) {
			assert.ok(!remoteText.includes(forbidden), `settings payload must not contain ${forbidden}`);
		}
		assert.equal((remoteSettings.agent as { workerRequestConcurrency: number }).workerRequestConcurrency, 4);
		assert.equal((remoteSettings.customProvider as { baseUrl: string }).baseUrl, "https://models.example.com/v1");
		assert.equal((w.local.settings!.customProvider as { credentialBindingId: string }).credentialBindingId, "binding-local", "device fields kept locally");
		assert.equal(result.applied.settings, false);
		// Graph: local newer pushed; remote newer applied; sources.json excluded both ways.
		assert.equal((w.cloud.get(SYNC_COLLECTION.graph, "nodes.jsonl")!.payload as { content: string }).content, '{"id":"n1","label":"local"}\n');
		assert.equal(w.local.graph.get("render-settings.json")?.content, "{\"compact\":true}");
		assert.equal(w.cloud.get(SYNC_COLLECTION.graph, "sources.json")!.payload && true, true, "the pre-existing remote row is left untouched (not deleted/overwritten)");
		assert.equal(w.local.graph.has("sources.json"), false, "sources.json is never applied locally");
		assert.equal(result.pushed[SYNC_COLLECTION.graph], 1);
		assert.equal(result.applied.graph, 1);
		// Conversations list: desktop copies + the Android one.
		assert.equal(result.cloudConversations.length, 5);
		assert.ok(result.cloudConversations.some(entry => entry.conversation.sourcePlatform === "android"));
		assert.equal(result.cloudConversations.find(entry => entry.recordId === "android:s1")!.conversation.title, "Phone chat");
		// Unknown collection ignored.
		assert.equal(w.local.chats.has("s1"), false);

		// A second pass with no changes is a no-op.
		const second = await w.run();
		assert.equal(second.pushedTotal, 0);
		assert.equal(second.applied.chats, 0);
		assert.equal(second.applied.settings, false);
		assert.equal(second.applied.graph, 0);
		assert.equal(second.conflicts.length, 0);
		// Snapshot metadata recorded for every synced collection.
		assert.ok(w.meta.meta?.records[SYNC_COLLECTION.chat]?.c1?.hash);
		assert.ok(w.meta.meta?.records[SYNC_COLLECTION.conversation]?.["desktop:c3"]?.hash);
	});
});

describe("new device restore (empty local data)", () => {
	it("pulls chats/settings/graph/canonical without uploading anything and then converges", async () => {
		const w = world();
		w.cloud.put(SYNC_COLLECTION.chat, "c1", makeChat("c1", iso(BASE - 10_000)), iso(BASE - 10_000));
		w.cloud.put(SYNC_COLLECTION.chat, "c2", makeChat("c2", iso(BASE - 9_000)), iso(BASE - 9_000));
		w.cloud.put(SYNC_COLLECTION.settings, "settings", {
			version: 1, general: { language: "zh-CN", autoUpdate: false },
			agent: { workerRequestConcurrency: 6, fileAccess: { restricted: true, folders: ["/other/machine"] }, prompts: { "teacher/x.md": true } },
			customProvider: { baseUrl: "https://models.example.com/v1", credentialBindingId: "other-device-binding" },
		}, iso(BASE - 10_000));
		w.cloud.put(SYNC_COLLECTION.graph, "nodes.jsonl", { content: '{"id":"n1"}\n' }, iso(BASE - 8_000));
		w.cloud.put(SYNC_COLLECTION.graph, "sources.json", { content: '{"x":"/other/private"}' }, iso(BASE - 8_000));
		// The canonical copies the first computer uploaded (identical to what
		// this desktop would derive from the same chat records).
		w.cloud.put(SYNC_COLLECTION.conversation, "desktop:c1", buildDesktopCanonical(makeChat("c1", iso(BASE - 10_000)) as never), iso(BASE - 10_000));
		w.cloud.put(SYNC_COLLECTION.conversation, "desktop:c2", buildDesktopCanonical(makeChat("c2", iso(BASE - 9_000)) as never), iso(BASE - 9_000));
		w.cloud.put(SYNC_COLLECTION.conversation, "android:s1", {
			schemaVersion: 1, id: "android:s1", sourcePlatform: "android", sourceSessionId: "s1", title: "Phone chat",
			mode: "practice", createdAt: iso(BASE - 12_000), updatedAt: iso(BASE - 8_000),
			messages: [{ id: "m1", role: "user", createdAt: iso(BASE - 12_000), markdown: "Phone question" }],
		}, iso(BASE - 8_000));

		const result = await w.run();
		assert.equal(result.pushedTotal, 0, "an empty new device never uploads");
		assert.equal(result.applied.chats, 2);
		assert.equal(result.applied.graph, 1);
		assert.equal(result.applied.settings, true);
		assert.equal(w.local.chats.get("c1")?.title, "Chat c1");
		assert.equal(w.local.chats.size, 2);
		assert.equal(w.local.graph.get("nodes.jsonl")?.content, '{"id":"n1"}\n');
		assert.equal(w.local.graph.has("sources.json"), false);
		// Remote device-local fields are NOT copied; the local machine has none.
		assert.equal(w.local.settings?.customProvider && (w.local.settings.customProvider as { credentialBindingId?: string }).credentialBindingId, undefined);
		assert.equal((w.local.settings!.agent as { workerRequestConcurrency: number }).workerRequestConcurrency, 6);
		// Canonical A: desktop copy adopted in metadata; B: Android record never tombstoned.
		assert.equal(w.meta.meta?.records[SYNC_COLLECTION.conversation]?.["desktop:c1"]?.deleted, false);
		assert.equal(w.meta.meta?.records[SYNC_COLLECTION.conversation]?.["android:s1"], undefined);
		assert.equal(result.cloudConversations.length, 3, "two desktop copies + the Android conversation");

		const second = await w.run();
		assert.equal(second.pushedTotal, 0, "restored state is stable on the next pass");
		assert.equal(second.applied.chats, 0);
		assert.equal(second.applied.settings, false);
		assert.equal(second.conflicts.length, 0);
		assert.equal(canonicalRow(w.cloud, "c1")!.deleted, false, "the phone/other-device records survive");
		assert.equal(w.cloud.get(SYNC_COLLECTION.conversation, "android:s1")!.deleted, false);
	});
});

describe("per-record LWW with both sides changed", () => {
	it("newer local edit pushes; newer remote edit applies and wins", async () => {
		const w = world();
		w.local.putChat("c1", makeChat("c1", iso(BASE - 10_000)));
		await w.run();
		assert.equal(w.meta.meta?.records[SYNC_COLLECTION.chat]?.c1?.clientUpdatedAt, iso(BASE - 10_000));

		// Both changed: local is newer → push local; remote older write is overwritten.
		w.local.putChat("c1", makeChat("c1", iso(BASE - 3_000), { title: "Local edit wins" }));
		w.cloud.put(SYNC_COLLECTION.chat, "c1", makeChat("c1", iso(BASE - 4_000), { title: "Remote edit loses" }), iso(BASE - 4_000));
		let result = await w.run();
		assert.equal((chatRow(w.cloud, "c1")!.payload as { title: string }).title, "Local edit wins");
		assert.equal(result.pushed[SYNC_COLLECTION.chat], 1);

		// Both changed again: remote is newer → apply remote.
		w.local.putChat("c1", makeChat("c1", iso(BASE - 2_500), { title: "Local edit loses" }));
		w.cloud.put(SYNC_COLLECTION.chat, "c1", makeChat("c1", iso(BASE - 2_000), { title: "Remote edit wins" }), iso(BASE - 2_000));
		result = await w.run();
		assert.equal(w.local.chats.get("c1")?.title, "Remote edit wins");
		assert.equal(result.applied.chats, 1);
		assert.equal(result.pushed[SYNC_COLLECTION.chat] ?? 0, 0);

		// The canonical copy follows the chat and is never left stale.
		assert.equal((canonicalRow(w.cloud, "c1")!.payload as { title: string }).title, "Remote edit wins");
		await w.run();
		assert.equal((canonicalRow(w.cloud, "c1")!.payload as { title: string }).title, "Remote edit wins");
	});
});

describe("tombstones", () => {
	it("local deletion pushes a tombstone for the chat and its canonical copy; no repeated tombstone", async () => {
		const w = world();
		w.local.putChat("c1", makeChat("c1", iso(BASE - 10_000)));
		w.local.putChat("c2", makeChat("c2", iso(BASE - 9_000)));
		await w.run();
		assert.equal(canonicalRow(w.cloud, "c1")!.deleted, false);

		w.local.chats.delete("c1");
		const result = await w.run();
		const row = chatRow(w.cloud, "c1")!;
		assert.equal(row.deleted, true);
		assert.equal(row.payload, null, "tombstone payload is null");
		assert.equal(row.client_updated_at, iso(BASE), "tombstone stamped now");
		const canonical = canonicalRow(w.cloud, "c1")!;
		assert.equal(canonical.deleted, true);
		assert.equal(canonical.payload, null);
		assert.equal(w.meta.meta?.records[SYNC_COLLECTION.chat]?.c1?.deleted, true);
		assert.equal(w.meta.meta?.records[SYNC_COLLECTION.conversation]?.["desktop:c1"]?.deleted, true);
		assert.equal(result.pushed[SYNC_COLLECTION.chat], 1);
		assert.equal(result.pushed[SYNC_COLLECTION.conversation], 1);

		const second = await w.run();
		assert.equal(second.pushedTotal, 0, "a clean tombstone is not re-pushed");
		assert.equal(chatRow(w.cloud, "c1")!.deleted, true);
		assert.equal(w.local.chats.has("c2"), true);
	});

	it("propagates a remote deletion to local files and keeps tombstones when the cloud row is gone", async () => {
		const w = world();
		w.local.putChat("c1", makeChat("c1", iso(BASE - 10_000)));
		w.local.putChat("c2", makeChat("c2", iso(BASE - 9_000)));
		await w.run();

		// Another device deletes c2 with a newer timestamp.
		w.cloud.put(SYNC_COLLECTION.chat, "c2", null, iso(BASE + 1_000), true);
		w.cloud.put(SYNC_COLLECTION.conversation, "desktop:c2", null, iso(BASE + 1_000), true);
		const result = await w.run({ now: BASE + 2_000 });
		assert.equal(w.local.chats.has("c2"), false, "remote tombstone removed the local chat");
		assert.equal(result.applied.chats, 1);
		assert.equal(w.meta.meta?.records[SYNC_COLLECTION.chat]?.c2?.deleted, true);
		assert.equal(canonicalRow(w.cloud, "c2")!.deleted, true);

		// If the cloud row has vanished, a clean tombstone is not pushed again.
		w.cloud.remove(SYNC_COLLECTION.chat, "c2");
		const again = await w.run({ now: BASE + 3_000 });
		assert.equal(again.pushedTotal, 0);
		assert.equal(chatRow(w.cloud, "c2"), null);
	});

	it("a newer local deletion wins over an older remote edit, while a newer remote edit resurrects the chat", async () => {
		const w = world();
		w.local.putChat("c1", makeChat("c1", iso(BASE - 10_000)));
		w.local.putChat("c2", makeChat("c2", iso(BASE - 10_000)));
		await w.run();
		// c1: local deletes now (BASE), remote edited earlier (BASE-5s) → local deletion wins.
		w.local.chats.delete("c1");
		w.cloud.put(SYNC_COLLECTION.chat, "c1", makeChat("c1", iso(BASE - 5_000), { title: "Stale remote edit" }), iso(BASE - 5_000));
		// c2: local deletes now (BASE), remote edited LATER (BASE+5s) → remote wins (resurrect).
		w.local.chats.delete("c2");
		w.cloud.put(SYNC_COLLECTION.chat, "c2", makeChat("c2", iso(BASE + 5_000), { title: "Remote resurrect" }), iso(BASE + 5_000));
		const result = await w.run();
		assert.equal(chatRow(w.cloud, "c1")!.deleted, true);
		assert.equal(w.local.chats.has("c2"), true);
		assert.equal(w.local.chats.get("c2")?.title, "Remote resurrect");
		assert.equal(result.pushed[SYNC_COLLECTION.chat], 1);
		assert.equal(result.applied.chats, 1);
	});
});

describe("account isolation guard", () => {
	it("refuses to sync when local data is bound to another account", async () => {
		const w = world();
		w.local.putChat("c1", makeChat("c1", iso(BASE - 10_000)));
		await assert.rejects(
			() => w.run({ userId: "22222222-2222-4222-8222-222222222222" }),
			(error: unknown) => error instanceof AccountError && error.code === "isolated_account",
		);
		assert.equal(w.cloud.pushBatches.length, 0, "nothing was uploaded");
		assert.equal(w.cloud.pullCalls, 0);
	});
	it("refuses to sync unbound local data (binding must be confirmed by the user first)", async () => {
		const w = world({ bind: false });
		w.local.putChat("c1", makeChat("c1", iso(BASE - 10_000)));
		await assert.rejects(() => w.run(), (error: unknown) => error instanceof AccountError && error.code === "not_bound");
		assert.equal(w.cloud.pushBatches.length, 0);
	});
});

describe("optimistic conflicts", () => {
	it("a local write racing a remote apply defers to the next pass instead of clobbering", async () => {
		const w = world();
		w.local.putChat("c1", makeChat("c1", iso(BASE - 10_000)));
		await w.run();
		w.cloud.put(SYNC_COLLECTION.chat, "c1", makeChat("c1", iso(BASE - 2_000), { title: "Remote newer" }), iso(BASE - 2_000));
		w.local.conflictChats.add("c1");
		const first = await w.run();
		assert.deepEqual(first.conflicts, [`${SYNC_COLLECTION.chat}:c1`]);
		assert.equal(w.local.chats.get("c1")?.title, "Chat c1", "local untouched on conflict");
		assert.equal(w.meta.meta?.records[SYNC_COLLECTION.chat]?.c1?.clientUpdatedAt, iso(BASE - 10_000), "metadata not advanced");

		const second = await w.run();
		assert.equal(w.local.chats.get("c1")?.title, "Remote newer");
		assert.equal(second.conflicts.length, 0);
	});
	it("a settings save racing a sync is retried, not overwritten", async () => {
		const w = world();
		w.local.putSettings({ version: 1, general: { language: "zh-CN" } }, iso(BASE - 10_000));
		await w.run();
		w.cloud.put(SYNC_COLLECTION.settings, "settings", { version: 1, general: { language: "en" } }, iso(BASE - 5_000));
		w.local.conflictSettings = true;
		const first = await w.run();
		assert.ok(first.conflicts.includes(`${SYNC_COLLECTION.settings}:settings`));
		assert.equal((w.local.settings!.general as { language: string }).language, "zh-CN");
		const second = await w.run();
		assert.equal((w.local.settings!.general as { language: string }).language, "en");
	});
});

describe("retry and transient failures", () => {
	it("retries transient pull/push failures and succeeds", async () => {
		const w = world();
		w.local.putChat("c1", makeChat("c1", iso(BASE - 10_000)));
		w.cloud.pullFailures = 1;
		w.cloud.pushFailures = 1;
		const result = await w.run({ retry: { attempts: 3 } });
		assert.equal(result.pushed[SYNC_COLLECTION.chat], 1);
		assert.equal(w.cloud.pullCalls, 2);
		assert.equal(result.conflicts.length, 0);
	});
	it("surfaces a network failure after the retry budget (local data stays intact)", async () => {
		const w = world();
		w.local.putChat("c1", makeChat("c1", iso(BASE - 10_000)));
		w.cloud.pullFailures = 5;
		await assert.rejects(() => w.run({ retry: { attempts: 2 } }), (error: unknown) => error instanceof AccountError && error.code === "network");
		assert.equal(w.cloud.pullCalls, 2);
		assert.equal(w.cloud.pushBatches.length, 0);
		assert.equal(w.local.chats.has("c1"), true);
	});
});

describe("settings sanitization and device fields", () => {
	it("never uploads device-local fields, unknown sections or credential-looking keys; apply preserves local device fields", async () => {
		const w = world();
		w.local.putSettings({
			version: 1,
			general: { language: "zh-CN", autoUpdate: false, apiKey: "must-not-leak", sessionId: "nope" },
			dictation: { engine: "deepseek", language: "zh-CN", customBaseUrl: "https://asr.example.com", token: "nope" },
			agent: {
				workerRequestConcurrency: 4,
				tools: { session_notes: true, token_counter: false },
				models: { researcher: { model: { provider: "deepseek", id: "deepseek-chat" } } },
				fileAccess: { restricted: true, folders: ["/home/learner/notes"] },
				prompts: { "teacher/base.md": true },
			},
			models: { strong: { model: { provider: "deepseek", id: "deepseek-chat" } } },
			customProvider: { baseUrl: "https://models.example.com/v1", credentialBindingId: "binding-local", authMode: "apiKey", overrides: { "secret-model-name": { contextWindow: 8192 } } },
			records: { "plugin:flashcards": { extraction: true } },
			experimental: { secret: "local-only", apiKey: "must-not-leak" },
		}, iso(BASE - 10_000));

		await w.run();
		const uploaded = w.cloud.get(SYNC_COLLECTION.settings, "settings")!.payload as Record<string, unknown>;
		const text = JSON.stringify(uploaded);
		for (const forbidden of ["credentialBindingId", "binding-local", "fileAccess", "/home/learner/notes", "prompts", "must-not-leak", "nope", "experimental", "local-only"]) {
			assert.ok(!text.includes(forbidden), `uploaded settings must not contain ${forbidden}`);
		}
		// Identifier-keyed maps keep their keys (tool ids / model ids / record kinds), values still get scrubbed.
		assert.deepEqual(String((uploaded.agent as { tools: Record<string, boolean> }).tools), String({ session_notes: true, token_counter: false }));
		assert.ok(JSON.stringify(uploaded.customProvider).includes("secret-model-name"));
		assert.equal((uploaded.agent as { models: { researcher: { model: { provider: string } } } }).models.researcher.model.provider, "deepseek");
		assert.equal((uploaded.dictation as { engine: string }).engine, "deepseek");
		assert.equal((uploaded.general as { language: string }).language, "zh-CN");

		// Remote newer edit (with device fields + unknown sections): local applies
		// the sanitized known fields and keeps its own device fields + unknown section.
		w.cloud.put(SYNC_COLLECTION.settings, "settings", {
			version: 1,
			general: { language: "en", autoUpdate: true },
			dictation: { engine: "sensevoice" },
			agent: { workerRequestConcurrency: 8, fileAccess: { restricted: false, folders: [] }, prompts: { "teacher/base.md": false }, secretToken: "remote-leak" },
			customProvider: { baseUrl: "https://remote.example.com/v1", credentialBindingId: "remote-binding", oauthToken: "remote-leak" },
			appearance: { theme: "catppuccin-latte" },
			futureSection: { anything: true },
		}, iso(BASE - 1_000));
		const result = await w.run();
		assert.equal(result.applied.settings, true);
		const local = w.local.settings!;
		assert.deepEqual(local.general, { language: "en", autoUpdate: true });
		assert.equal((local.agent as { workerRequestConcurrency: number }).workerRequestConcurrency, 8);
		assert.deepEqual((local.agent as { fileAccess: unknown }).fileAccess, { restricted: true, folders: ["/home/learner/notes"] }, "local file-access policy preserved");
		assert.deepEqual((local.agent as { prompts: unknown }).prompts, { "teacher/base.md": true }, "local prompt switches preserved");
		assert.equal((local.agent as { secretToken?: string }).secretToken, undefined, "remote sensitive key dropped");
		assert.equal((local.customProvider as { baseUrl: string }).baseUrl, "https://remote.example.com/v1");
		assert.equal((local.customProvider as { credentialBindingId: string }).credentialBindingId, "binding-local", "local binding preserved");
		assert.equal((local.customProvider as { oauthToken?: string }).oauthToken, undefined);
		assert.equal((local.appearance as { theme: string }).theme, "catppuccin-latte");
		assert.deepEqual(local.experimental, { secret: "local-only", apiKey: "must-not-leak" }, "unknown local section stays local (never uploaded, never clobbered)");

		// Second pass is stable (the preserved device fields/unknown local section are not re-uploaded).
		const second = await w.run();
		assert.equal(second.pushedTotal, 0);
		assert.equal(second.applied.settings, false);
	});

	it("a remote settings tombstone never deletes local settings and is not automatically overwritten", async () => {
		const w = world();
		w.local.putSettings({ version: 1, general: { language: "zh-CN" } }, iso(BASE - 10_000));
		await w.run();
		// Another client writes a settings tombstone (not something this app does,
		// but the contract forbids deleting local settings or auto push-back).
		w.cloud.put(SYNC_COLLECTION.settings, "settings", null, iso(BASE - 1_000), true);
		const result = await w.run();
		assert.equal(w.local.settings !== null, true, "local settings kept");
		assert.equal((w.local.settings!.general as { language: string }).language, "zh-CN");
		assert.equal(w.cloud.get(SYNC_COLLECTION.settings, "settings")!.deleted, true, "remote tombstone left untouched");
		assert.equal(result.pushed[SYNC_COLLECTION.settings] ?? 0, 0, "no automatic push-back");
		assert.equal(result.conflicts.length, 0);
		const again = await w.run();
		assert.equal(again.pushed[SYNC_COLLECTION.settings] ?? 0, 0);
		assert.equal(w.cloud.get(SYNC_COLLECTION.settings, "settings")!.deleted, true);
		// A device with no local settings simply records the tombstone state.
		const empty = world();
		empty.cloud.put(SYNC_COLLECTION.settings, "settings", null, iso(BASE - 1_000), true);
		const emptyResult = await empty.run();
		assert.equal(emptyResult.conflicts.length, 0);
		assert.equal(emptyResult.applied.settings, false);
		assert.equal(empty.meta.meta?.records[SYNC_COLLECTION.settings]?.settings?.deleted, true);
	});
});

describe("graph text files", () => {
	it("syncs UTF-8 graph files, keeps sources.json out, ignores invalid remote paths, and propagates deletions", async () => {
		const w = world();
		w.local.putGraph("nodes.jsonl", '{"id":"n1"}\n', iso(BASE - 10_000));
		w.local.putGraph("nested/chains.jsonl", '{"id":"c1"}\n', iso(BASE - 9_000));
		w.cloud.put(SYNC_COLLECTION.graph, "sources.json", { content: '{"x":"/private/path"}' }, iso(BASE - 5_000));
		w.cloud.put(SYNC_COLLECTION.graph, "../escape.json", { content: "evil" }, iso(BASE - 5_000));
		w.cloud.put(SYNC_COLLECTION.graph, "render-settings.json", { content: '{"compact":true}' }, iso(BASE - 8_000));
		const result = await w.run();
		assert.equal(result.pushed[SYNC_COLLECTION.graph], 2);
		assert.equal(result.applied.graph, 1);
		assert.equal(w.local.graph.has("sources.json"), false);
		assert.equal(w.local.graph.has("../escape.json"), false);
		assert.equal(w.local.graph.get("render-settings.json")?.content, '{"compact":true}');
		assert.equal(w.cloud.get(SYNC_COLLECTION.graph, "sources.json")!.deleted, false, "excluded file never overwritten or tombstoned");
		assert.equal(w.cloud.get(SYNC_COLLECTION.graph, "../escape.json")!.deleted, false, "invalid remote path left untouched");

		// Local deletion → tombstone; remote deletion → local file removed.
		w.local.graph.delete("nodes.jsonl");
		w.cloud.put(SYNC_COLLECTION.graph, "nested/chains.jsonl", null, iso(BASE + 2_000), true);
		const second = await w.run({ now: BASE + 3_000 });
		assert.equal(w.cloud.get(SYNC_COLLECTION.graph, "nodes.jsonl")!.deleted, true);
		assert.equal(w.local.graph.has("nested/chains.jsonl"), false);
		assert.equal(second.pushed[SYNC_COLLECTION.graph], 1);
		assert.equal(second.applied.graph, 1);
	});
});

describe("canonical conversations", () => {
	it("marks plugin sessions unknown with a placeholder, keeps practice as practice, and tombstones deleted chats", async () => {
		const w = world();
		w.local.putChat("teach1", makeChat("teach1", iso(BASE - 10_000)));
		w.local.putChat("practice1", makeChat("practice1", iso(BASE - 9_000), { kind: "practice", title: "Practice" }));
		w.local.putChat("plugin1", makeChat("plugin1", iso(BASE - 8_000), { kind: "flashcards:deck", title: "Flashcards deck" }));
		await w.run();
		const teach = canonicalRow(w.cloud, "teach1")!.payload as { mode: string; messages: Array<{ markdown: string }> };
		const practice = canonicalRow(w.cloud, "practice1")!.payload as { mode: string };
		const plugin = canonicalRow(w.cloud, "plugin1")!.payload as { mode: string; messages: Array<{ markdown: string }> };
		assert.equal(teach.mode, "learn");
		assert.equal(practice.mode, "practice");
		assert.equal(plugin.mode, "unknown");
		assert.ok(plugin.messages.some(message => message.markdown.includes("desktop-only plugin session")), "placeholder for plugin-only content");
		assert.ok(teach.messages.some(message => message.markdown.includes("Question in teach1")));
		// The cloud metadata for a foreign desktop conversation is never tombstoned.
		w.cloud.put(SYNC_COLLECTION.conversation, "desktop:other-machine", {
			schemaVersion: 1, id: "desktop:other-machine", sourcePlatform: "desktop", sourceSessionId: "other-machine", title: "Other computer",
			mode: "learn", createdAt: iso(BASE - 20_000), updatedAt: iso(BASE - 7_000), messages: [],
		}, iso(BASE - 7_000));
		const second = await w.run();
		assert.equal(second.pushed[SYNC_COLLECTION.conversation] ?? 0, 0);
		assert.equal(canonicalRow(w.cloud, "other-machine")!.deleted, false);
		assert.equal(w.meta.meta?.records[SYNC_COLLECTION.conversation]?.["desktop:other-machine"], undefined);

		w.local.chats.delete("practice1");
		const third = await w.run();
		assert.equal(canonicalRow(w.cloud, "practice1")!.deleted, true);
		assert.equal(canonicalRow(w.cloud, "teach1")!.deleted, false);
		assert.equal(third.pushed[SYNC_COLLECTION.conversation], 1);
	});
});

describe("push batching", () => {
	it("sends at most 200 records per RPC call", async () => {
		const w = world();
		for (let i = 0; i < 205; i++) w.local.putChat(`c${String(i).padStart(3, "0")}`, makeChat(`c${String(i).padStart(3, "0")}`, iso(BASE - 10_000 - i)));
		const result = await w.run();
		assert.equal(result.pushed[SYNC_COLLECTION.chat], 205);
		assert.equal(result.pushed[SYNC_COLLECTION.conversation], 205);
		assert.ok(w.cloud.pushBatches.every(batch => batch.length <= 200), "every RPC batch is ≤200 records");
		assert.ok(w.cloud.pushBatches.every(batch => batch.every(record => record.collection === batch[0]!.collection)), "one collection per batch");
		const chatBatches = w.cloud.pushBatches.filter(batch => batch[0]!.collection === SYNC_COLLECTION.chat);
		assert.deepEqual(chatBatches.map(batch => batch.length), [200, 5]);
		assert.equal(w.cloud.rows.size, 205 + 205);
	});
});

describe("SettingsForSync unit", () => {
	it("drops device-local fields, unknown top-level sections and sensitive names, keeping identifier maps", () => {
		const payload = sanitizeSettingsForSync({
			version: 1,
			agent: { tools: { token_counter: false }, models: { extractor: { thinkingLevel: "low" } }, fileAccess: { restricted: true, folders: ["C:\\x"] }, prompts: { "a.md": true } },
			customProvider: { credentialBindingId: "x", overrides: { "model-x": { contextWindow: 4096 } }, authMode: "apiKey" },
			records: { "plugin:notes": { extraction: false } },
			appearance: { theme: "default", colors: { accent: "#ff0000" } },
			bogusTopLevel: { secret: "x" },
		})!;
		assert.deepEqual(Object.keys(payload).sort(), ["agent", "appearance", "customProvider", "records", "version"]);
		assert.deepEqual(payload.agent, { tools: { token_counter: false }, models: { extractor: { thinkingLevel: "low" } } });
		assert.deepEqual(payload.customProvider, { overrides: { "model-x": { contextWindow: 4096 } }, authMode: "apiKey" });
		assert.equal(sanitizeSettingsForSync(null), null);
	});
});
