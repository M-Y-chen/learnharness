/**
 * Review sync (SPEC §2) — the REAL sync engine + REAL local-store review
 * bridge (data/review/state.json) against an in-memory LWW cloud. Covers:
 * first-login local→cloud push, new-device restore, per-record LWW, settings
 * savedAt gate, tombstones + suppression, no resurrection, corrupt recovery,
 * unknown schema versions, account summary/clear and corrupt-file conservatism.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { runSync, type SyncCloud, type SyncLocalStore, type SyncMetaStore } from "../lib/account/sync-engine.ts";
import { hashPayload } from "../lib/account/hash.ts";
import { AccountError } from "../lib/account/errors.ts";
import {
	ackReviewReset,
	applyLocalReviewItems,
	applyLocalReviewSettings,
	applyLocalChats,
	applyLocalGraph,
	applyLocalSettings,
	clearLocalAccountData,
	listLocalChats,
	listLocalGraph,
	listLocalReviewItems,
	localDataSummary,
	localPaths,
	readLocalChat,
	readLocalGraphFile,
	readLocalReviewItem,
	readLocalReviewSettings,
	readLocalSettings,
	reviewResetPending,
	type LocalPaths,
} from "../lib/account/local-store.ts";
import { SYNC_COLLECTION, type PushRecord, type SyncMeta, type SyncRecordRow } from "../lib/account/types.ts";
import {
	getReviewStateSnapshot,
	readReviewStateStrict,
	writeReviewState,
} from "../src/store/review.ts";
import {
	DEFAULT_REVIEW_SETTINGS,
	normalizeReviewSettings,
	parseReviewState,
	type ReviewItem,
	type ReviewSettings,
	type ReviewStateData,
} from "../src/core/review.ts";
import { createFsrsCard, localMidnight } from "../src/review/fsrs.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-review-sync-"));
after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

const USER = "11111111-1111-4111-8111-111111111111";
const BASE = localMidnight("2026-12-29") + 9 * 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
let dirSeq = 0;

function makePaths(): LocalPaths {
	const dataDir = path.join(TMP, `device-${++dirSeq}`);
	const paths = localPaths({
		dataDir,
		chatsDir: path.join(dataDir, "chats"),
		graphDir: path.join(dataDir, "graph"),
		settingsFile: path.join(dataDir, "settings.json"),
		authFile: path.join(dataDir, "auth.json"),
	});
	fs.mkdirSync(paths.chatsDir, { recursive: true });
	fs.mkdirSync(paths.graphDir, { recursive: true });
	return paths;
}

function makeItem(id: string, updatedAtIso: string, extra: Partial<ReviewItem> = {}): ReviewItem {
	return {
		schemaVersion: 1,
		id,
		origin: "desktop",
		sourceId: id.replace(/^desktop:graph:/, ""),
		sourceSessionId: null,
		sourceTitle: null,
		title: `Item ${id}`,
		content: "content",
		createdAt: updatedAtIso,
		updatedAt: updatedAtIso,
		fsrs: createFsrsCard("2026-12-30"),
		suspended: false,
		snoozeUntil: null,
		history: [],
		...extra,
	};
}

function reviewSettings(extra: { dailyNewLimit?: number; autoEnroll?: boolean } = {}): ReviewSettings {
	return normalizeReviewSettings({
		...DEFAULT_REVIEW_SETTINGS,
		review: { ...DEFAULT_REVIEW_SETTINGS.review, ...(extra.dailyNewLimit !== undefined ? { dailyNewLimit: extra.dailyNewLimit } : {}), ...(extra.autoEnroll !== undefined ? { autoEnroll: extra.autoEnroll } : {}) },
	});
}

// ── in-memory LWW cloud (same semantics as Supabase push_sync_records) ──────

class Cloud implements SyncCloud {
	rows = new Map<string, SyncRecordRow>();
	private static key(collection: string, recordId: string): string { return `${collection}\u0000${recordId}`; }
	put(collection: string, recordId: string, payload: unknown, clientUpdatedAt: string, deleted = false): void {
		this.rows.set(Cloud.key(collection, recordId), {
			collection, record_id: recordId,
			payload: deleted ? null : structuredClone(payload),
			deleted,
			client_updated_at: iso(Date.parse(clientUpdatedAt)),
		});
	}
	get(collection: string, recordId: string): SyncRecordRow | null {
		const row = this.rows.get(Cloud.key(collection, recordId));
		return row ? structuredClone(row) : null;
	}
	async pullAllRecords(): Promise<SyncRecordRow[]> {
		return [...this.rows.values()].map(row => structuredClone(row));
	}
	async pushRecords(records: PushRecord[]): Promise<SyncRecordRow[]> {
		const out: SyncRecordRow[] = [];
		for (const record of records) {
			const key = Cloud.key(record.collection, record.record_id);
			const existing = this.rows.get(key);
			const incomingTs = Date.parse(record.client_updated_at);
			const existingTs = existing ? Date.parse(existing.client_updated_at) : Number.NEGATIVE_INFINITY;
			if (!existing || incomingTs >= existingTs) {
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
		return out;
	}
}

class Meta implements SyncMetaStore {
	meta: SyncMeta | null = null;
	async read(): Promise<SyncMeta | null> { return this.meta ? structuredClone(this.meta) : null; }
	async write(meta: SyncMeta): Promise<void> { this.meta = structuredClone(meta); }
}

function bind(meta: Meta): void {
	meta.meta = { version: 1, userId: USER, email: "a@example.com", boundAt: iso(BASE), records: {} };
}

function adapterFor(paths: LocalPaths): SyncLocalStore {
	return {
		listChats: async () => listLocalChats(paths),
		readChat: async (id) => readLocalChat(paths, id),
		applyChats: async (writes) => applyLocalChats(paths, writes),
		readSettings: async () => readLocalSettings(paths),
		applySettings: async (write) => applyLocalSettings(paths, write),
		listGraph: async () => listLocalGraph(paths),
		readGraphFile: async (p) => readLocalGraphFile(paths, p),
		applyGraph: async (writes) => applyLocalGraph(paths, writes),
		listReviewItems: () => listLocalReviewItems(paths),
		readReviewItem: async (id) => readLocalReviewItem(paths, id),
		applyReviewItems: async (writes) => applyLocalReviewItems(paths, writes),
		readReviewSettings: () => readLocalReviewSettings(paths),
		applyReviewSettings: async (write) => applyLocalReviewSettings(paths, write),
		reviewResetPending: async () => reviewResetPending(paths),
		ackReviewReset: async () => ackReviewReset(paths),
	};
}

interface Device { paths: LocalPaths; meta: Meta; }

async function run(device: Device, cloud: Cloud, nowMs = BASE, userId = USER) {
	return runSync(
		{ local: adapterFor(device.paths), cloud, meta: device.meta, now: () => nowMs, sleep: async () => {}, retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 } },
		{ userId, email: "a@example.com" },
	);
}

function newDevice(): Device {
	const device = { paths: makePaths(), meta: new Meta() };
	bind(device.meta);
	return device;
}

function readState(device: Device): ReviewStateData {
	return readReviewStateStrict({ stateFile: device.paths.reviewStateFile });
}

function writeState(device: Device, state: ReviewStateData): void {
	writeReviewState(state, { stateFile: device.paths.reviewStateFile });
}

function putLocalItem(device: Device, item: ReviewItem): void {
	const state = readState(device);
	writeState(device, { ...state, items: { ...state.items, [item.id]: item } });
}

function putLocalSettings(device: Device, settings: ReviewSettings, savedAt: number): void {
	const state = readState(device);
	writeState(device, { ...state, settings, settingsSavedAt: savedAt });
}

const itemRow = (cloud: Cloud, id: string) => cloud.get(SYNC_COLLECTION.reviewItem, id);
const settingsRow = (cloud: Cloud) => cloud.get(SYNC_COLLECTION.reviewSettings, "settings");

describe("first sync: local review queue + settings → cloud", () => {
	it("pushes full ReviewItem v1 payloads (explicit nulls, updatedAt = client_updated_at) and saved settings", async () => {
		const device = newDevice();
		const cloud = new Cloud();
		const a = makeItem("desktop:graph:a", iso(BASE + 1000), {
			history: [{ at: iso(BASE + 900), rating: 3, questionCount: 2, correctCount: 2, sessionId: null, dueBefore: "2026-12-29", dueAfter: "2026-12-31" }],
			fsrs: { ...createFsrsCard("2026-12-31"), state: 2, reps: 1, last_review: BASE + 900 },
		});
		putLocalItem(device, a);
		putLocalSettings(device, reviewSettings({ dailyNewLimit: 8 }), BASE + 2000);
		const result = await run(device, cloud, BASE + 3000);
		assert.equal(result.pushed[SYNC_COLLECTION.reviewItem], 1);
		assert.equal(result.pushed[SYNC_COLLECTION.reviewSettings], 1);
		assert.equal(result.applied.reviewItems, 0);
		assert.equal(result.applied.reviewSettings, false);
		const row = itemRow(cloud, a.id)!;
		assert.deepEqual(row.payload, a, "payload stored as-is");
		assert.equal(row.client_updated_at, iso(BASE + 1000));
		assert.equal(row.deleted, false);
		const rawPayload = row.payload as unknown as Record<string, unknown>;
		assert.equal(rawPayload.sourceSessionId, null);
		assert.equal(rawPayload.sourceTitle, null);
		assert.equal(rawPayload.snoozeUntil, null);
		assert.equal((rawPayload.fsrs as Record<string, unknown>).last_review, BASE + 900);
		assert.equal((rawPayload.history as Record<string, unknown>[])[0]!.sessionId, null);
		const srow = settingsRow(cloud)!;
		assert.equal(srow.client_updated_at, iso(BASE + 2000), "client_updated_at = settingsSavedAt");
		assert.deepEqual(srow.payload, reviewSettings({ dailyNewLimit: 8 }));
		assert.equal("savedAt" in (srow.payload as object), false);
		assert.equal("settingsSavedAt" in (srow.payload as object), false);
		// Second sync: nothing to do.
		const second = await run(device, cloud, BASE + 4000);
		assert.equal(second.pushedTotal, 0);
		assert.equal(second.conflicts.length, 0);
	});

	it("never pushes unsaved local settings (savedAt=0); they stay pull-only", async () => {
		const device = newDevice();
		const cloud = new Cloud();
		putLocalItem(device, makeItem("desktop:graph:a", iso(BASE)));
		const result = await run(device, cloud, BASE + 1000);
		assert.equal(result.pushed[SYNC_COLLECTION.reviewItem], 1);
		assert.equal(result.pushed[SYNC_COLLECTION.reviewSettings] ?? 0, 0);
		assert.equal(settingsRow(cloud), null);
		const second = await run(device, cloud, BASE + 2000);
		assert.equal(second.pushedTotal, 0);
	});
});

describe("new device restore + remote payload preservation", () => {
	it("pulls cloud review items and settings; remote items are stored as received (extra fields preserved, hash stable)", async () => {
		const cloud = new Cloud();
		const remoteA = makeItem("android:note:a", iso(BASE + 1000), { origin: "android", sourceId: "a", sourceTitle: "Android session" });
		const remoteB = { ...makeItem("desktop:graph:b", iso(BASE + 2000)), futureField: "kept-as-received" } as unknown as ReviewItem;
		cloud.put(SYNC_COLLECTION.reviewItem, remoteA.id, remoteA, iso(BASE + 1000));
		cloud.put(SYNC_COLLECTION.reviewItem, remoteB.id, remoteB, iso(BASE + 2000));
		cloud.put(SYNC_COLLECTION.reviewSettings, "settings", reviewSettings({ dailyNewLimit: 7 }), iso(BASE + 3000));
		const device = newDevice();
		const result = await run(device, cloud, BASE + 4000);
		assert.equal(result.applied.reviewItems, 2);
		assert.equal(result.applied.reviewSettings, true);
		assert.equal(result.pushedTotal, 0);
		const state = readState(device);
		assert.deepEqual(state.items[remoteA.id], remoteA);
		assert.deepEqual(state.items[remoteB.id], remoteB, "remote payload kept byte-for-byte (unknown field included)");
		assert.deepEqual(state.settings, reviewSettings({ dailyNewLimit: 7 }));
		assert.equal(state.settingsSavedAt, BASE + 3000, "remote adoption stamps settingsSavedAt = client_updated_at");
		assert.equal(state.reconcileInitialized, false, "local queue state untouched by sync");
		// Stable: the next pass neither re-applies nor pushes.
		const second = await run(device, cloud, BASE + 5000);
		assert.equal(second.applied.reviewItems, 0);
		assert.equal(second.applied.reviewSettings, false);
		assert.equal(second.pushedTotal, 0);
		assert.equal(second.conflicts.length, 0);
	});

	it("a corrupt review file blocks the sync (local_io) instead of tombstoning the cloud queue", async () => {
		const device = newDevice();
		const cloud = new Cloud();
		putLocalItem(device, makeItem("desktop:graph:a", iso(BASE)));
		await run(device, cloud, BASE + 1000);
		fs.writeFileSync(device.paths.reviewStateFile, "{ corrupt");
		await assert.rejects(() => run(device, cloud, BASE + 2000), (error: unknown) => error instanceof AccountError && error.code === "local_io");
		assert.equal(itemRow(cloud, "desktop:graph:a")!.deleted, false, "cloud item untouched");
		assert.equal(localDataSummary(device.paths).reviewUnreadable, true);
		await assert.rejects(() => listLocalReviewItems(device.paths), (error: unknown) => error instanceof AccountError && error.code === "local_io");
		await assert.rejects(() => readLocalReviewSettings(device.paths), (error: unknown) => error instanceof AccountError && error.code === "local_io");
	});
});

describe("settings LWW + savedAt gate", () => {
	it("unsaved local settings do not overwrite a remote saved settings row; remote is adopted", async () => {
		const device = newDevice();
		const cloud = new Cloud();
		cloud.put(SYNC_COLLECTION.reviewSettings, "settings", reviewSettings({ dailyNewLimit: 9 }), iso(BASE + 1000));
		// Local file exists with defaults but was never explicitly saved.
		putLocalSettings(device, reviewSettings(), 0);
		const result = await run(device, cloud, BASE + 2000);
		assert.equal(result.applied.reviewSettings, true);
		assert.equal(result.pushedTotal, 0);
		assert.deepEqual(readState(device).settings, reviewSettings({ dailyNewLimit: 9 }));
		assert.equal(readState(device).settingsSavedAt, BASE + 1000);
		assert.equal(settingsRow(cloud)!.client_updated_at, iso(BASE + 1000), "cloud row untouched");
	});

	it("newer local saved settings push; newer remote settings are adopted; ties prefer the dirty local save", async () => {
		const device = newDevice();
		const cloud = new Cloud();
		putLocalSettings(device, reviewSettings({ dailyNewLimit: 5 }), BASE + 1000);
		let result = await run(device, cloud, BASE + 1500);
		assert.equal(result.pushed[SYNC_COLLECTION.reviewSettings], 1);
		assert.equal(settingsRow(cloud)!.client_updated_at, iso(BASE + 1000));
		// Remote newer (other device saved at BASE+3000): adopted, savedAt = remote time.
		cloud.put(SYNC_COLLECTION.reviewSettings, "settings", reviewSettings({ dailyNewLimit: 11 }), iso(BASE + 3000));
		result = await run(device, cloud, BASE + 4000);
		assert.equal(result.applied.reviewSettings, true);
		assert.deepEqual(readState(device).settings, reviewSettings({ dailyNewLimit: 11 }));
		assert.equal(readState(device).settingsSavedAt, BASE + 3000);
		// Local saves again at BASE+5000 → pushed.
		putLocalSettings(device, reviewSettings({ dailyNewLimit: 12 }), BASE + 5000);
		result = await run(device, cloud, BASE + 6000);
		assert.equal(result.pushed[SYNC_COLLECTION.reviewSettings], 1);
		assert.deepEqual(settingsRow(cloud)!.payload, reviewSettings({ dailyNewLimit: 12 }));
		assert.equal(settingsRow(cloud)!.client_updated_at, iso(BASE + 5000));
		// Stable afterwards.
		result = await run(device, cloud, BASE + 7000);
		assert.equal(result.pushedTotal, 0);
		assert.equal(result.applied.reviewSettings, false);
	});

	it("a remote review-settings tombstone is ignored: local saved settings survive and are not overwritten", async () => {
		const device = newDevice();
		const cloud = new Cloud();
		putLocalSettings(device, reviewSettings({ dailyNewLimit: 6 }), BASE + 1000);
		await run(device, cloud, BASE + 1500);
		const metaBefore = structuredClone(device.meta.meta!.records[SYNC_COLLECTION.reviewSettings]);
		cloud.put(SYNC_COLLECTION.reviewSettings, "settings", null, iso(BASE + 9000), true);
		const result = await run(device, cloud, BASE + 10_000);
		assert.deepEqual(readState(device).settings, reviewSettings({ dailyNewLimit: 6 }));
		assert.equal(readState(device).settingsSavedAt, BASE + 1000);
		assert.equal(result.pushedTotal, 0, "no push against the tombstone");
		assert.equal(result.applied.reviewSettings, false);
		assert.deepEqual(device.meta.meta!.records[SYNC_COLLECTION.reviewSettings], metaBefore, "local metadata untouched");
		// No local saved settings + remote tombstone: remember the snapshot only, never push.
		const fresh = newDevice();
		const result2 = await run(fresh, cloud, BASE + 10_000);
		assert.equal(result2.pushedTotal, 0);
		assert.equal(fresh.meta.meta!.records[SYNC_COLLECTION.reviewSettings]!.settings!.deleted, true);
		assert.equal(readState(fresh).settingsSavedAt, 0);
	});

	it("adopting remote settings that turn autoEnroll on resets reconcileInitialized (stock re-enrol pending sources)", async () => {
		const device = newDevice();
		const cloud = new Cloud();
		putLocalSettings(device, reviewSettings({ autoEnroll: false }), BASE + 1000);
		const state = readState(device);
		writeState(device, { ...state, reconcileInitialized: true });
		cloud.put(SYNC_COLLECTION.reviewSettings, "settings", reviewSettings({ autoEnroll: true }), iso(BASE + 3000));
		const result = await run(device, cloud, BASE + 4000);
		assert.equal(result.applied.reviewSettings, true);
		assert.equal(readState(device).reconcileInitialized, false);
		assert.equal(readState(device).settings.review.autoEnroll, true);
	});
});

describe("review item LWW, tombstones and suppression", () => {
	it("local edits push when newer; a newer remote edit is adopted as-is", async () => {
		const cloud = new Cloud();
		const device = newDevice();
		const local = makeItem("desktop:graph:a", iso(BASE + 1000));
		putLocalItem(device, local);
		await run(device, cloud, BASE + 1500);
		assert.deepEqual(itemRow(cloud, local.id)!.payload, local);

		// Remote edit from another device (newer) wins over a local edit made earlier.
		const localEdit = { ...local, title: "local edit", updatedAt: iso(BASE + 2000) };
		putLocalItem(device, localEdit);
		const remoteEdit = { ...local, title: "remote edit", updatedAt: iso(BASE + 5000), suspended: true };
		cloud.put(SYNC_COLLECTION.reviewItem, local.id, remoteEdit, iso(BASE + 5000));
		let result = await run(device, cloud, BASE + 6000);
		assert.equal(result.applied.reviewItems, 1);
		assert.deepEqual(readState(device).items[local.id], remoteEdit, "remote newer payload applied verbatim");
		assert.equal(itemRow(cloud, local.id)!.client_updated_at, iso(BASE + 5000));
		assert.equal(result.pushed[SYNC_COLLECTION.reviewItem] ?? 0, 0);

		// Local edit newer than the snapshot → pushed.
		const localNewer = { ...remoteEdit, title: "local newer", updatedAt: iso(BASE + 7000) };
		putLocalItem(device, localNewer);
		result = await run(device, cloud, BASE + 8000);
		assert.equal(result.pushed[SYNC_COLLECTION.reviewItem], 1);
		assert.deepEqual(itemRow(cloud, local.id)!.payload, localNewer);
		assert.equal(itemRow(cloud, local.id)!.client_updated_at, iso(BASE + 7000));

		// Remote update to a different field (FSRS/history) is adopted too.
		const remoteGraded: ReviewItem = {
			...localNewer,
			updatedAt: iso(BASE + 9000),
			fsrs: { ...localNewer.fsrs, state: 2, reps: 1, last_review: BASE + 9000 },
			history: [{ at: iso(BASE + 9000), rating: 3, questionCount: 1, correctCount: 1, sessionId: "android-session", dueBefore: "2026-12-30", dueAfter: "2027-01-01" }],
		};
		cloud.put(SYNC_COLLECTION.reviewItem, local.id, remoteGraded, iso(BASE + 9000));
		result = await run(device, cloud, BASE + 9500);
		assert.equal(result.applied.reviewItems, 1);
		assert.deepEqual(readState(device).items[local.id], remoteGraded);
	});

	it("local deletion pushes a tombstone once; repeated passes do not re-tombstone", async () => {
		const cloud = new Cloud();
		const device = newDevice();
		const item = makeItem("desktop:graph:a", iso(BASE + 1000));
		putLocalItem(device, item);
		await run(device, cloud, BASE + 1500);
		// Manual delete: remove the item + suppress locally (what removeReviewItem does).
		const state = readState(device);
		const items = { ...state.items };
		delete items[item.id];
		writeState(device, { ...state, items, suppressedIds: [item.id] });
		const result = await run(device, cloud, BASE + 5000);
		assert.equal(result.pushed[SYNC_COLLECTION.reviewItem], 1);
		const row = itemRow(cloud, item.id)!;
		assert.equal(row.deleted, true);
		assert.equal(row.payload, null);
		assert.equal(row.client_updated_at, iso(BASE + 5000), "tombstone stamped at deletion sync time");
		const second = await run(device, cloud, BASE + 9000);
		assert.equal(second.pushedTotal, 0, "no repeated tombstone");
		assert.equal(itemRow(cloud, item.id)!.deleted, true);
		// The local suppression is kept (local config, never synced).
		assert.ok(readState(device).suppressedIds.includes(item.id));
	});

	it("remote tombstone adoption removes the local item, suppresses it, drops its session mapping, and is not resurrected", async () => {
		const cloud = new Cloud();
		const device = newDevice();
		const item = makeItem("desktop:graph:a", iso(BASE + 1000));
		putLocalItem(device, item);
		await run(device, cloud, BASE + 1500);
		// A local unfinished review session mapping points at the item.
		const state = readState(device);
		writeState(device, { ...state, sessions: { chat_review_1: { itemId: item.id, targetCount: 2, difficulty: "adaptive", createdAt: iso(BASE + 1200), completedAt: null } } });
		// Another device deletes the item (newer tombstone).
		cloud.put(SYNC_COLLECTION.reviewItem, item.id, null, iso(BASE + 7000), true);
		const result = await run(device, cloud, BASE + 8000);
		assert.equal(result.applied.reviewItems, 1);
		const after = readState(device);
		assert.equal(after.items[item.id], undefined);
		assert.ok(after.suppressedIds.includes(item.id));
		assert.deepEqual(after.sessions, {}, "session mapping for the deleted item is gone");
		assert.equal(device.meta.meta!.records[SYNC_COLLECTION.reviewItem]![item.id]!.deleted, true);
		// Stable: nothing is pushed back (no resurrection of a deleted-yet-seen item).
		const second = await run(device, cloud, BASE + 9000);
		assert.equal(second.pushedTotal, 0);
		assert.equal(itemRow(cloud, item.id)!.deleted, true);
		assert.equal(readState(device).items[item.id], undefined);
	});

	it("first contact with a remote tombstone (no local snapshot) records it + suppresses, and never pushes", async () => {
		const cloud = new Cloud();
		cloud.put(SYNC_COLLECTION.reviewItem, "desktop:graph:gone", null, iso(BASE + 2000), true);
		const device = newDevice();
		const result = await run(device, cloud, BASE + 3000);
		assert.equal(result.pushedTotal, 0, "tombstone never pushed back");
		assert.equal(result.applied.reviewItems, 1, "adoption of the tombstone snapshot counted");
		const state = readState(device);
		assert.equal(state.items["desktop:graph:gone"], undefined);
		assert.ok(state.suppressedIds.includes("desktop:graph:gone"));
		assert.equal(device.meta.meta!.records[SYNC_COLLECTION.reviewItem]!["desktop:graph:gone"]!.deleted, true);
		const second = await run(device, cloud, BASE + 4000);
		assert.equal(second.pushedTotal, 0);
		assert.equal(second.applied.reviewItems, 0);
	});

	it("local newer live item wins over an older remote tombstone (resurrect); an older local edit loses to a newer tombstone", async () => {
		const cloud = new Cloud();
		const device = newDevice();
		const item = makeItem("desktop:graph:a", iso(BASE + 1000));
		putLocalItem(device, item);
		await run(device, cloud, BASE + 1500);
		// Remote tombstone at BASE+2000; local edit at BASE+4000 → local wins and resurrects.
		cloud.put(SYNC_COLLECTION.reviewItem, item.id, null, iso(BASE + 2000), true);
		putLocalItem(device, { ...item, title: "still alive", updatedAt: iso(BASE + 4000) });
		const result = await run(device, cloud, BASE + 5000);
		assert.equal(result.pushed[SYNC_COLLECTION.reviewItem], 1);
		assert.equal(itemRow(cloud, item.id)!.deleted, false);
		assert.equal((itemRow(cloud, item.id)!.payload as ReviewItem).title, "still alive");
		assert.equal(readState(device).items[item.id]!.title, "still alive");
		// Now a remote tombstone newer than the local item: adoption wins.
		cloud.put(SYNC_COLLECTION.reviewItem, item.id, null, iso(BASE + 9000), true);
		putLocalItem(device, { ...readState(device).items[item.id]!, title: "old local", updatedAt: iso(BASE + 6000) });
		const result2 = await run(device, cloud, BASE + 10_000);
		assert.equal(result2.applied.reviewItems, 1);
		assert.equal(readState(device).items[item.id], undefined);
		assert.ok(readState(device).suppressedIds.includes(item.id));
	});

	it("unknown/newer review schema versions are ignored (never applied, never overwritten)", async () => {
		const cloud = new Cloud();
		const device = newDevice();
		cloud.put(SYNC_COLLECTION.reviewItem, "desktop:graph:a", { ...makeItem("desktop:graph:a", iso(BASE + 5000)), schemaVersion: 2 }, iso(BASE + 5000));
		let result = await run(device, cloud, BASE + 6000);
		assert.equal(result.applied.reviewItems, 0);
		assert.equal(result.pushedTotal, 0);
		assert.equal(readState(device).items["desktop:graph:a"], undefined);
		assert.deepEqual(device.meta.meta!.records[SYNC_COLLECTION.reviewItem], {}, "no snapshot recorded for an ignored schema version");
		// A local v1 record can't overwrite a newer-schema remote row: the server keeps v2 → conflict, local intact.
		putLocalItem(device, makeItem("desktop:graph:a", iso(BASE + 1000)));
		result = await run(device, cloud, BASE + 7000);
		assert.ok(result.conflicts.includes(`${SYNC_COLLECTION.reviewItem}:desktop:graph:a`));
		assert.equal((itemRow(cloud, "desktop:graph:a")!.payload as { schemaVersion: number }).schemaVersion, 2);
		assert.equal(readState(device).items["desktop:graph:a"]!.schemaVersion, 1);
	});
});

describe("corrupt-recovery handshake (reviewReset)", () => {
	it("a recovered state file forgets old snapshots and re-pulls the cloud queue instead of tombstoning it", async () => {
		const cloud = new Cloud();
		const device = newDevice();
		const item = makeItem("desktop:graph:a", iso(BASE + 1000));
		putLocalItem(device, item);
		await run(device, cloud, BASE + 1500);
		assert.equal(itemRow(cloud, item.id)!.deleted, false);
		// Corrupt the state file, then recover through the app read path (GET state).
		fs.writeFileSync(device.paths.reviewStateFile, "{ broken");
		const snap = getReviewStateSnapshot({ stateFile: device.paths.reviewStateFile, sources: [], now: BASE + 2000 });
		assert.equal(snap.corruptRecovered, true);
		assert.equal(reviewResetPending(device.paths), true, "recovered file carries the local syncReset marker");
		const backups = fs.readdirSync(path.dirname(device.paths.reviewStateFile)).filter(f => f.includes(".corrupt-"));
		assert.equal(backups.length, 1);
		// Sync: old snapshots forgotten, cloud item re-pulled; no tombstone pushed.
		const result = await run(device, cloud, BASE + 3000);
		assert.equal(result.pushedTotal, 0, "recovered empty queue must not tombstone the cloud");
		assert.equal(itemRow(cloud, item.id)!.deleted, false);
		assert.equal(result.applied.reviewItems, 1);
		assert.deepEqual(readState(device).items[item.id], item, "queue restored from the cloud");
		assert.equal(reviewResetPending(device.paths), false, "marker acknowledged");
		assert.equal(readState(device).syncReset, undefined);
		// Normal sync resumes.
		const second = await run(device, cloud, BASE + 4000);
		assert.equal(second.pushedTotal, 0);
		assert.equal(second.applied.reviewItems, 0);
	});
});

describe("account isolation: summary, clear-local and review bridge guards", () => {
	it("localDataSummary counts review items/saved settings; clearLocalAccountData removes data/review", async () => {
		const device = newDevice();
		const paths = device.paths;
		putLocalItem(device, makeItem("desktop:graph:a", iso(BASE)));
		putLocalSettings(device, reviewSettings(), BASE + 1000);
		const state = readState(device);
		writeState(device, { ...state, sessions: { chat_review_1: { itemId: "desktop:graph:a", targetCount: 2, difficulty: "adaptive", createdAt: iso(BASE), completedAt: null } } });
		let summary = localDataSummary(paths);
		assert.equal(summary.reviewItems, 1);
		assert.equal(summary.hasReviewSettings, true);
		assert.notEqual(summary.reviewUnreadable, true);
		const cleared = clearLocalAccountData(paths);
		assert.ok(cleared.cleared.includes("review"));
		assert.equal(fs.existsSync(path.join(paths.dataDir, "review")), false, "review state is account-bound local data");
		summary = localDataSummary(paths);
		assert.equal(summary.reviewItems, 0);
		assert.equal(summary.hasReviewSettings, false);
		assert.equal(readLocalReviewItem(paths, "desktop:graph:a"), null);
		assert.deepEqual(await readLocalReviewSettings(paths), { exists: false, payload: null, hash: null, updatedAt: null });
		assert.equal(readReviewStateStrict({ stateFile: paths.reviewStateFile }).items["desktop:graph:a"], undefined);
	});

	it("apply writes obey the optimistic base (stale local review edits conflict instead of being clobbered)", async () => {
		const device = newDevice();
		const paths = device.paths;
		const item = makeItem("desktop:graph:a", iso(BASE + 1000));
		putLocalItem(device, item);
		// Stale base → conflict, local untouched.
		const stale = applyLocalReviewItems(paths, [{ id: item.id, payload: { ...item, title: "remote" }, deleted: false, clientUpdatedAt: iso(BASE + 2000), baseUpdatedAt: iso(BASE) }]);
		assert.deepEqual(stale, [{ key: item.id, applied: false, conflict: true }]);
		assert.equal(readState(device).items[item.id]!.title, item.title);
		// Correct base → applied.
		const ok = applyLocalReviewItems(paths, [{ id: item.id, payload: { ...item, title: "remote" }, deleted: false, clientUpdatedAt: iso(BASE + 2000), baseUpdatedAt: iso(BASE + 1000) }]);
		assert.deepEqual(ok, [{ key: item.id, applied: true }]);
		assert.equal(readState(device).items[item.id]!.title, "remote");
		// Invalid payload → conflict, never stored.
		const bad = applyLocalReviewItems(paths, [{ id: "desktop:graph:b", payload: { id: "desktop:graph:b" }, deleted: false, clientUpdatedAt: iso(BASE + 2000), baseUpdatedAt: null }]);
		assert.deepEqual(bad, [{ key: "desktop:graph:b", applied: false, conflict: true }]);
		// Settings apply checks baseSavedAt.
		putLocalSettings(device, reviewSettings({ dailyNewLimit: 4 }), BASE + 3000);
		const staleSettings = applyLocalReviewSettings(paths, { payload: reviewSettings({ dailyNewLimit: 10 }) as unknown as Record<string, unknown>, clientUpdatedAt: iso(BASE + 4000), baseSavedAt: 0 });
		assert.deepEqual(staleSettings, { key: "settings", applied: false, conflict: true });
		assert.equal(readState(device).settingsSavedAt, BASE + 3000);
		const okSettings = applyLocalReviewSettings(paths, { payload: reviewSettings({ dailyNewLimit: 10 }) as unknown as Record<string, unknown>, clientUpdatedAt: iso(BASE + 4000), baseSavedAt: BASE + 3000 });
		assert.deepEqual(okSettings, { key: "settings", applied: true });
		assert.equal(readState(device).settingsSavedAt, BASE + 4000);
		assert.deepEqual(readState(device).settings, reviewSettings({ dailyNewLimit: 10 }));
	});

	it("account switch cannot upload another account's review data (isolation guard runs first)", async () => {
		const device = newDevice();
		const cloud = new Cloud();
		putLocalItem(device, makeItem("desktop:graph:a", iso(BASE)));
		await assert.rejects(
			() => run(device, cloud, BASE + 1000, "22222222-2222-4222-8222-222222222222"),
			(error: unknown) => error instanceof AccountError && error.code === "isolated_account",
		);
		assert.equal(cloud.rows.size, 0, "nothing uploaded to the other account");
	});

	it("parseReviewState keeps valid state and drops malformed items with warnings", () => {
		const valid = makeItem("desktop:graph:a", iso(BASE));
		const parsed = parseReviewState({
			version: 1,
			items: { [valid.id]: valid, "desktop:graph:bad": { id: "desktop:graph:bad", schemaVersion: 1 } },
			settings: { quiz: { probeCount: 99 } },
			settingsSavedAt: 123,
			suppressedIds: [valid.id, valid.id, "junk"],
			sessions: { chat_ok: { itemId: valid.id, targetCount: 2, difficulty: "adaptive", createdAt: iso(BASE), completedAt: null }, "bad id!": { itemId: valid.id, targetCount: 2, difficulty: "adaptive", createdAt: iso(BASE), completedAt: null } },
			reconcileInitialized: true,
		})!;
		assert.equal(Object.keys(parsed.state.items).length, 1);
		assert.ok(parsed.warnings.some(w => w.includes("desktop:graph:bad")));
		assert.equal(parsed.state.settingsSavedAt, 123);
		assert.deepEqual(parsed.state.suppressedIds, [valid.id]);
		assert.deepEqual(Object.keys(parsed.state.sessions), ["chat_ok"]);
		assert.equal(parsed.state.reconcileInitialized, true);
		assert.equal(parseReviewState({ version: 2 }), null);
		assert.equal(parseReviewState("nope"), null);
	});
});
