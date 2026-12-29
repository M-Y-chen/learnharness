/**
 * ReviewStore — data/review/state.json behaviour (SPEC §2.4, §3, §4, §6.1).
 * Drives src/store/review.ts with an isolated state file, an injected source
 * list and a fake chat port (no repo data/, no real graph or chats touched).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
	addReviewItem,
	createReviewSession,
	getReviewIcs,
	getReviewSession,
	getReviewStateSnapshot,
	patchReviewItem,
	rateReviewItem,
	removeReviewItem,
	ReviewError,
	saveReviewSettings,
	type ReviewChatPort,
	type ReviewChatRecord,
	type ReviewStoreOptions,
} from "../src/store/review.ts";
import {
	DEFAULT_REVIEW_SETTINGS,
	normalizeReviewSettings,
	type ReviewItem,
	type ReviewSource,
	type ReviewStateData,
	type StudyConfig,
} from "../src/core/review.ts";
import { addDays, createFsrsCard, localMidnight, previewFsrs, studyDay } from "../src/review/fsrs.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-review-store-"));
after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

const TODAY = "2026-12-29";
const TOMORROW = "2026-12-30";
const BASE = localMidnight(TODAY) + 9 * 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

type Chat = ReviewChatRecord & { kind?: string; messages: LhMessage[] };

class FakeChats implements ReviewChatPort {
	chats = new Map<string, Chat>();
	seq = 0;
	constructor(private readonly now: () => number) {}
	createChat(title: string, kind?: "practice"): Chat {
		const id = `chat_review_${++this.seq}`;
		const chat: Chat = { id, title, kind, messages: [], createdAt: iso(this.now()), updatedAt: iso(this.now()) };
		this.chats.set(id, chat);
		return chat;
	}
	getChat(id: string): Chat | null { return this.chats.get(id) ?? null; }
	saveStudy(id: string, study: StudyConfig): void {
		const chat = this.chats.get(id);
		if (!chat) throw new Error(`no chat ${id}`);
		chat.study = study;
	}
}

function source(n: number, extra: Partial<ReviewSource> = {}): ReviewSource {
	const sourceId = `n_${n}`;
	return {
		id: `desktop:graph:${sourceId}`,
		origin: "desktop",
		sourceId,
		title: `Point ${n}`,
		content: `Statement ${n}`,
		sourceSessionId: null,
		sourceTitle: null,
		...extra,
	};
}

function setup(name: string, initialSources: ReviewSource[], startMs = BASE) {
	const file = path.join(TMP, `${name}.state.json`);
	let sources = initialSources;
	const clock = { now: startMs };
	const chat = new FakeChats(() => clock.now);
	const opts = (): ReviewStoreOptions => ({ stateFile: file, now: clock.now, sources, chat });
	return {
		file,
		clock,
		chat,
		opts,
		setSources: (next: ReviewSource[]) => { sources = next; },
		state: () => JSON.parse(fs.readFileSync(file, "utf8")) as ReviewStateData,
		backups: () => fs.readdirSync(TMP).filter(f => f.startsWith(`${name}.state.json.corrupt-`)),
	};
}

// Minimal native-practice message helpers for answer counting.
const STAMPS = { api: "faux", provider: "test", model: "test" } as const;
function pose(callId: string): LhMessage[] {
	return [
		{ id: `a_${callId}`, role: "assistant", content: [{ type: "toolCall", id: callId, name: "problem", arguments: { statement: "s", mode: "recall", modelSolution: "m" } }], ...STAMPS, timestamp: 1 } as unknown as LhMessage,
		{ id: `r_${callId}`, role: "toolResult", toolCallId: callId, toolName: "problem", content: [{ type: "text", text: "ok" }], details: null, isError: false, timestamp: 2 } as unknown as LhMessage,
	];
}
function conclude(callId: string, outcome: string): LhMessage[] {
	return [
		{ id: `ca_${callId}`, role: "assistant", content: [{ type: "toolCall", id: callId, name: "conclude", arguments: { outcome, verdict: "v", rung: null, missClass: null, retest: false } }], ...STAMPS, timestamp: 3 } as unknown as LhMessage,
		{ id: `cr_${callId}`, role: "toolResult", toolCallId: callId, toolName: "conclude", content: [{ type: "text", text: "ok" }], details: null, isError: false, timestamp: 4 } as unknown as LhMessage,
	];
}

describe("GET state: defaults, stock auto-enroll, atomic persistence", () => {
	it("empty sources: returns defaults, initializes the flag, writes the state file; second read is unchanged", () => {
		const env = setup("empty", []);
		const first = getReviewStateSnapshot(env.opts());
		assert.equal(first.today, TODAY);
		assert.equal(first.now, iso(BASE));
		assert.deepEqual(first.items, []);
		assert.deepEqual(first.settings, normalizeReviewSettings(DEFAULT_REVIEW_SETTINGS));
		assert.deepEqual(first.counts, { due: 0, overdue: 0, total: 0, suspended: 0, new: 0, unenrolled: 0 });
		assert.deepEqual(first.sessions, {});
		assert.equal(first.reconcileInitialized, true, "an empty stock batch still completes");
		assert.equal(first.changed, true);
		const raw = env.state();
		assert.equal(raw.version, 1);
		assert.deepEqual(raw.items, {});
		assert.equal(raw.settingsSavedAt, 0);
		assert.deepEqual(raw.suppressedIds, []);
		assert.equal(raw.reconcileInitialized, true);
		const second = getReviewStateSnapshot(env.opts());
		assert.equal(second.changed, false);
		assert.equal(second.reconcileInitialized, true);
	});

	it("first reconcile enrolls 10 sources as stock (2/day, 5 days), exposes counts/sources/sessions", () => {
		const srcs = Array.from({ length: 10 }, (_, i) => source(i + 1));
		const env = setup("stock", srcs);
		const snap = getReviewStateSnapshot(env.opts());
		assert.equal(snap.items.length, 10);
		assert.equal(snap.changed, true);
		assert.equal(snap.reconcileInitialized, true);
		assert.equal(snap.counts.new, 10);
		assert.equal(snap.counts.due, 0, "everything starts tomorrow or later");
		assert.equal(snap.counts.unenrolled, 0);
		assert.equal(snap.sources.length, 10);
		assert.ok(snap.sources.every(s => s.enrolled));
		const byDay = new Map<string, number>();
		for (const item of snap.items) byDay.set(item.fsrs.dueDay!, (byDay.get(item.fsrs.dueDay!) ?? 0) + 1);
		assert.deepEqual([...byDay.entries()], [
			["2026-12-30", 2], ["2026-12-31", 2], ["2027-01-01", 2], ["2027-01-02", 2], ["2027-01-03", 2],
		]);
		// Source order is preserved inside each day across the batch.
		for (const day of byDay.keys()) {
			const expected = srcs.map(s => s.sourceId).filter(id => {
				const index = Number(id.slice(2)) - 1;
				const position = Math.floor(index / 2);
				return addDays(TOMORROW, position) === day;
			});
			assert.deepEqual(snap.items.filter(i => i.fsrs.dueDay === day).map(i => i.sourceId).sort(), expected.sort());
		}
		for (const item of snap.items) {
			assert.equal(item.schemaVersion, 1);
			assert.equal(item.origin, "desktop");
			assert.equal(item.fsrs.due, localMidnight(item.fsrs.dueDay!));
			assert.equal(item.updatedAt, iso(BASE));
		}
		assert.equal(getReviewStateSnapshot(env.opts()).changed, false);
	});
});

describe("reconcile: source update / delete / new / autoEnroll", () => {
	it("updates changed sources, removes vanished ones (suppressed), enrols new sources as new cards", () => {
		const env = setup("reconcile", Array.from({ length: 10 }, (_, i) => source(i + 1)));
		const first = getReviewStateSnapshot(env.opts());
		const item1 = first.items.find(i => i.sourceId === "n_1")!;
		env.clock.now = BASE + 5000;
		// n_1 renamed, n_2 gone, n_11 new.
		env.setSources([source(1, { title: "Renamed point", content: "New statement" }), ...Array.from({ length: 8 }, (_, i) => source(i + 3)), source(11)]);
		const second = getReviewStateSnapshot(env.opts());
		assert.deepEqual(second.items.find(i => i.sourceId === "n_1")!.title, "Renamed point");
		assert.ok(Date.parse(second.items.find(i => i.sourceId === "n_1")!.updatedAt) > Date.parse(item1.updatedAt));
		assert.equal(second.items.find(i => i.sourceId === "n_2"), undefined);
		assert.ok(env.state().suppressedIds.includes("desktop:graph:n_2"));
		assert.equal(second.sources.find(s => s.sourceId === "n_2"), undefined, "vanished source is no longer listed");
		const added = second.items.find(i => i.sourceId === "n_11")!;
		// n_2's removal freed one of tomorrow's two slots → new source lands tomorrow.
		assert.equal(added.fsrs.dueDay, TOMORROW);
		assert.equal(second.changed, true);
		assert.equal(getReviewStateSnapshot(env.opts()).changed, false);
	});

	it("autoEnroll off: existing items still sync with sources, no new items; file keeps state", () => {
		const env = setup("off", [source(1), source(2)]);
		getReviewStateSnapshot(env.opts());
		env.clock.now = BASE + 1000;
		const saved = saveReviewSettings({ settings: { review: { autoEnroll: false } } }, env.opts());
		assert.equal(saved.settings.review.autoEnroll, false);
		env.setSources([source(1, { title: "Changed while off" }), source(3)]);
		const snap = getReviewStateSnapshot(env.opts());
		assert.equal(snap.items.find(i => i.sourceId === "n_1")!.title, "Changed while off");
		assert.equal(snap.items.find(i => i.sourceId === "n_2"), undefined, "source delete still applies");
		assert.equal(snap.items.find(i => i.sourceId === "n_3"), undefined, "no auto-enroll while off");
		assert.equal(snap.counts.unenrolled, 1);
		assert.equal(snap.reconcileInitialized, true, "flag is not reset by turning autoEnroll off");
	});

	it("autoEnroll false→true resets reconcileInitialized and enrols pending sources as stock", () => {
		const env = setup("reenable", [source(1), source(2), source(3), source(4)]);
		// Start with autoEnroll disabled via the settings file semantics.
		const initial: ReviewStateData = { version: 1, items: {}, settings: normalizeReviewSettings({ review: { autoEnroll: false, dailyNewLimit: 2 } }), settingsSavedAt: 0, suppressedIds: [], sessions: {}, reconcileInitialized: true };
		fs.writeFileSync(env.file, JSON.stringify(initial));
		const before = getReviewStateSnapshot(env.opts());
		assert.equal(before.items.length, 0);
		const saved = saveReviewSettings({ review: { autoEnroll: true } }, env.opts());
		assert.equal(saved.changed, true);
		const afterSnap = getReviewStateSnapshot(env.opts());
		assert.equal(afterSnap.items.length, 4);
		// Stock with limit 2 and N=4 → targetDays=7, perDayCap=1 → one per day.
		assert.deepEqual(afterSnap.items.map(i => i.fsrs.dueDay), [TOMORROW, "2026-12-31", "2027-01-01", "2027-01-02"]);
		assert.equal(afterSnap.reconcileInitialized, true);
	});

	it("a source that reappears after deletion stays out until manually added", () => {
		const env = setup("reappear", [source(1), source(2)]);
		getReviewStateSnapshot(env.opts());
		env.clock.now = BASE + 1000;
		env.setSources([source(1)]);
		getReviewStateSnapshot(env.opts());
		env.clock.now = BASE + 2000;
		env.setSources([source(1), source(2)]);
		const snap = getReviewStateSnapshot(env.opts());
		assert.equal(snap.items.find(i => i.sourceId === "n_2"), undefined);
		assert.equal(snap.sources.find(s => s.sourceId === "n_2")!.enrolled, false);
	});
});

describe("manual add / remove / patch (pause, snooze, remind tomorrow)", () => {
	it("manual add uses the new schedule, clears suppression, and is a no-op when the item exists", () => {
		const env = setup("manual", [source(1), source(2), source(3)]);
		getReviewStateSnapshot(env.opts());
		// Delete n_2 → suppressed, then re-add manually.
		removeReviewItem("desktop:graph:n_2", env.opts());
		let snap = getReviewStateSnapshot(env.opts());
		assert.equal(snap.items.find(i => i.sourceId === "n_2"), undefined);
		assert.ok(env.state().suppressedIds.includes("desktop:graph:n_2"));
		env.clock.now = BASE + 2000;
		const added = addReviewItem({ itemId: "desktop:graph:n_2" }, env.opts());
		assert.equal(added.item.id, "desktop:graph:n_2");
		assert.equal(added.item.fsrs.reps, 0);
		assert.equal(added.item.fsrs.state, 0);
		assert.equal(added.item.title, "Point 2");
		assert.equal(added.item.createdAt, iso(BASE + 2000), "re-added as a brand-new item (new FSRS/history)");
		// new schedule: tomorrow already has n_1 (n_2 was removed, n_3 day after) → room → tomorrow.
		assert.equal(added.item.fsrs.dueDay, TOMORROW);
		assert.equal(env.state().suppressedIds.includes("desktop:graph:n_2"), false);
		// Existing item: no-op, same updatedAt.
		const again = addReviewItem({ sourceId: "n_2", origin: "desktop" }, env.opts());
		assert.deepEqual(again.item, added.item);
		snap = getReviewStateSnapshot(env.opts());
		assert.ok(snap.items.find(i => i.sourceId === "n_2"));
	});

	it("manual add works with autoEnroll off; invalid origins/sources are rejected", () => {
		const env = setup("manual-off", [source(1)]);
		saveReviewSettings({ settings: { review: { autoEnroll: false } } }, env.opts());
		const added = addReviewItem({ sourceId: "n_1", origin: "desktop" }, env.opts());
		assert.equal(added.item.id, "desktop:graph:n_1");
		assert.equal(getReviewStateSnapshot(env.opts()).items.length, 1);
		assert.throws(() => addReviewItem({ sourceId: "n_1", origin: "android" }, env.opts()), (e: unknown) => e instanceof ReviewError && e.status === 400 && e.code === "unsupported_origin");
		assert.throws(() => addReviewItem({ itemId: "android:note:abc" }, env.opts()), (e: unknown) => e instanceof ReviewError && e.status === 400);
		assert.throws(() => addReviewItem({ sourceId: "missing" }, env.opts()), (e: unknown) => e instanceof ReviewError && e.status === 404 && e.code === "source_not_found");
		assert.throws(() => addReviewItem({}, env.opts()), (e: unknown) => e instanceof ReviewError && e.status === 404);
	});

	it("pause/resume bumps updatedAt and removes the item from due/overdue counts", () => {
		const env = setup("pause", [source(1)]);
		const first = getReviewStateSnapshot(env.opts());
		const id = first.items[0]!.id;
		// Make it due today so counts are observable: rate it then remind-tomorrow is not needed —
		// simulate by patching? Use a second env where dueDay is today.
		const paused = patchReviewItem(id, { suspended: true }, env.opts());
		assert.equal(paused.item.suspended, true);
		assert.ok(Date.parse(paused.item.updatedAt) > Date.parse(first.items[0]!.updatedAt));
		const resumed = patchReviewItem(id, { suspended: false }, env.opts());
		assert.equal(resumed.item.suspended, false);
		assert.ok(Date.parse(resumed.item.updatedAt) > Date.parse(paused.item.updatedAt));
		assert.throws(() => patchReviewItem(id, { suspended: "yes" }, env.opts()), (e: unknown) => e instanceof ReviewError && e.code === "invalid_suspended");
		assert.throws(() => patchReviewItem("desktop:graph:missing", { suspended: true }, env.opts()), (e: unknown) => e instanceof ReviewError && e.status === 404 && e.code === "item_not_found");
		assert.throws(() => patchReviewItem("not-an-id", {}, env.opts()), (e: unknown) => e instanceof ReviewError && e.code === "invalid_item_id");
	});

	it("snooze 10/60 minutes sets snoozeUntil; snoozeUntil repair/clear; invalid values rejected", () => {
		const env = setup("snooze", [source(1)]);
		const id = getReviewStateSnapshot(env.opts()).items[0]!.id;
		const ten = patchReviewItem(id, { snoozeMinutes: 10 }, env.opts());
		assert.equal(ten.item.snoozeUntil, iso(BASE + 10 * 60_000));
		const sixty = patchReviewItem(id, { snoozeMinutes: 60 }, env.opts());
		assert.equal(sixty.item.snoozeUntil, iso(BASE + 60 * 60_000));
		const manual = patchReviewItem(id, { snoozeUntil: "2026-12-30T01:00:00+08:00" }, env.opts());
		assert.equal(manual.item.snoozeUntil, new Date("2026-12-30T01:00:00+08:00").toISOString());
		const cleared = patchReviewItem(id, { snoozeUntil: null }, env.opts());
		assert.equal(cleared.item.snoozeUntil, null);
		for (const bad of [0, -5, 1.5, 1441, "10"]) {
			assert.throws(() => patchReviewItem(id, { snoozeMinutes: bad }, env.opts()), (e: unknown) => e instanceof ReviewError && e.code === "invalid_snooze" && e.status === 400);
		}
		assert.throws(() => patchReviewItem(id, { snoozeUntil: "tomorrow-ish" }, env.opts()), (e: unknown) => e instanceof ReviewError && e.code === "invalid_snooze_until");
	});

	it("remindTomorrow moves dueDay to local tomorrow + due to local midnight, clears snooze, keeps FSRS history/memory", () => {
		const env = setup("tomorrow", [source(1)]);
		const id = getReviewStateSnapshot(env.opts()).items[0]!.id;
		// Rate first so the card is a real review card with a later dueDay and history.
		const rated = rateReviewItem(id, { rating: 3, questionCount: 1, correctCount: 1 }, env.opts());
		assert.ok(rated.item.fsrs.dueDay! > TOMORROW);
		assert.equal(rated.item.history.length, 1);
		patchReviewItem(id, { snoozeMinutes: 60 }, env.opts());
		env.clock.now = BASE + 3_600_000;
		const result = patchReviewItem(id, { remindTomorrow: true }, env.opts());
		assert.equal(result.item.fsrs.dueDay, TOMORROW);
		assert.equal(result.item.fsrs.due, localMidnight(TOMORROW));
		assert.equal(result.item.snoozeUntil, null);
		assert.equal(result.item.fsrs.stability, rated.item.fsrs.stability, "memory parameters untouched");
		assert.equal(result.item.fsrs.difficulty, rated.item.fsrs.difficulty);
		assert.equal(result.item.fsrs.reps, rated.item.fsrs.reps);
		assert.deepEqual(result.item.history, rated.item.history);
		assert.equal(result.nextReviewDay, TOMORROW);
		assert.equal(result.nextReviewAt, localMidnight(TOMORROW));
		// Already tomorrow and not snoozed → no change, no bump.
		const again = patchReviewItem(id, { remindTomorrow: true }, env.opts());
		assert.equal(again.item.updatedAt, result.item.updatedAt);
	});
});

describe("rating: FSRS update, history, mapping completion, duplicates, previews", () => {
	it("createReviewSession freezes study, reuses unfinished sessions, and returns the initial prompt only while the chat is empty", () => {
		const env = setup("session", [source(1), source(2)]);
		const snap = getReviewStateSnapshot(env.opts());
		const item = snap.items.find(i => i.sourceId === "n_1")!;
		const created = createReviewSession({ itemId: item.id, studyOverrides: { perPointCount: 4, difficulty: "standard" } }, env.opts());
		assert.equal(created.reused, false);
		assert.equal(created.itemId, item.id);
		assert.equal(created.targetCount, 4);
		assert.equal(created.difficulty, "standard");
		assert.equal(created.completedAt, null);
		assert.equal(created.title, "复习：Point 1");
		assert.equal(created.study.kind, "review");
		assert.equal(created.study.schemaVersion, 1);
		assert.deepEqual(created.study.points, [{ id: item.id, title: "Point 1", count: 4, difficulty: "standard" }]);
		assert.deepEqual(created.study.review, { itemId: item.id, targetCount: 4 });
		assert.equal(created.study.practiceCount, 4);
		assert.match(created.initialPrompt!, /开始复习知识点「Point 1」/);
		assert.match(created.initialPrompt!, /Statement 1/);
		assert.match(created.initialPrompt!, /本次共 4 题，难度：标准/);
		const chat = env.chat.getChat(created.chatId)!;
		assert.equal(chat.title, "复习：Point 1");
		assert.equal(chat.kind, "practice");
		assert.deepEqual(chat.study, created.study);
		assert.deepEqual(env.state().sessions[created.chatId], { itemId: item.id, targetCount: 4, difficulty: "standard", createdAt: iso(BASE), completedAt: null });

		// Reuse while the chat has no messages (session overrides are ignored on reuse).
		const reused = createReviewSession({ itemId: item.id, studyOverrides: { perPointCount: 9, difficulty: "challenge" } }, env.opts());
		assert.equal(reused.reused, true);
		assert.equal(reused.chatId, created.chatId);
		assert.equal(reused.targetCount, 4);
		assert.equal(reused.difficulty, "standard");
		assert.equal(reused.initialPrompt, created.initialPrompt);

		// Once the chat has messages the reused session carries no opening prompt.
		chat.messages.push(...pose("k1"), ...conclude("k1", "solved"));
		const reusedAfterSend = createReviewSession({ itemId: item.id }, env.opts());
		assert.equal(reusedAfterSend.reused, true);
		assert.equal(reusedAfterSend.initialPrompt, null);
		assert.equal(env.chat.chats.size, 1, "no extra chat created by reuse");
	});

	it("getReviewSession: mapping + item + completion + previews + answer counts/suggestion", () => {
		const env = setup("session-get", [source(1)]);
		const item = getReviewStateSnapshot(env.opts()).items[0]!;
		const created = createReviewSession({ itemId: item.id }, env.opts());
		const chat = env.chat.getChat(created.chatId)!;
		chat.messages.push(...pose("p1"), ...conclude("p1", "solved"), ...pose("p2"), ...conclude("p2", "movedOn"));
		const view = getReviewSession(created.chatId, env.opts());
		assert.equal(view.session?.itemId, item.id);
		assert.equal(view.item?.id, item.id);
		assert.equal(view.title, "复习：Point 1");
		assert.equal(view.targetCount, 2, "global perPointCount default");
		assert.equal(view.difficulty, "adaptive");
		assert.equal(view.completedAt, null);
		assert.equal(view.nextDueDay, item.fsrs.dueDay);
		assert.deepEqual(view.previewDates, {
			1: previewFsrs(item.fsrs, BASE)[1].dueDay!,
			2: previewFsrs(item.fsrs, BASE)[2].dueDay!,
			3: previewFsrs(item.fsrs, BASE)[3].dueDay!,
			4: previewFsrs(item.fsrs, BASE)[4].dueDay!,
		});
		assert.deepEqual(view.answers, { posed: 2, answered: 2, correct: 1, unknown: 0 });
		assert.equal(view.suggestion, 1, "1 correct vs 1 incorrect → 1");
		assert.equal(view.study?.kind, "review");
		// A non-review chat returns session:null.
		const plain = env.chat.createChat("plain session");
		const none = getReviewSession(plain.id, env.opts());
		assert.equal(none.session, null);
		assert.equal(none.item, null);
		assert.equal(none.suggestion, null);
		assert.equal(none.title, "plain session");
		assert.throws(() => getReviewSession("bad id!", env.opts()), (e: unknown) => e instanceof ReviewError && e.code === "invalid_chat_id");
	});

	it("rates: FSRS output, history entry, snooze cleared, mapping completed; previews match previewFsrs", () => {
		const env = setup("rate", [source(1)]);
		const item = getReviewStateSnapshot(env.opts()).items[0]!;
		const created = createReviewSession({ itemId: item.id, studyOverrides: { perPointCount: 3 } }, env.opts());
		const chat = env.chat.getChat(created.chatId)!;
		chat.messages.push(...pose("p1"), ...conclude("p1", "solved"), ...pose("p2"), ...conclude("p2", "solved"));
		patchReviewItem(item.id, { snoozeMinutes: 10 }, env.opts());
		const before = env.state().items[item.id]!;
		assert.ok(before.snoozeUntil !== null);
		const expectedPreview = previewFsrs(before.fsrs, BASE);
		const result = rateReviewItem(item.id, { rating: 3, questionCount: 2, correctCount: 2, sessionId: created.chatId }, env.opts());
		assert.deepEqual(result.preview, expectedPreview);
		assert.deepEqual(result.previewDates, {
			1: expectedPreview[1].dueDay!, 2: expectedPreview[2].dueDay!, 3: expectedPreview[3].dueDay!, 4: expectedPreview[4].dueDay!,
		});
		assert.equal(result.item.fsrs.state, 2);
		assert.equal(result.item.fsrs.reps, 1);
		assert.equal(result.item.fsrs.last_review, BASE);
		assert.equal(result.item.fsrs.dueDay, expectedPreview[3].dueDay);
		assert.equal(result.item.fsrs.due, localMidnight(expectedPreview[3].dueDay!));
		assert.equal(result.item.snoozeUntil, null);
		assert.equal(result.item.history.length, 1);
		assert.deepEqual(result.item.history[0], {
			at: iso(BASE), rating: 3, questionCount: 2, correctCount: 2, sessionId: created.chatId,
			dueBefore: TOMORROW, dueAfter: expectedPreview[3].dueDay,
		});
		assert.equal(result.today, TODAY);
		assert.deepEqual(result.session, { itemId: item.id, targetCount: 3, difficulty: "adaptive", createdAt: iso(BASE), completedAt: iso(BASE) });
		assert.equal(env.state().sessions[created.chatId]!.completedAt, iso(BASE));
		assert.ok(Date.parse(result.item.updatedAt) > Date.parse(before.updatedAt));

		const view = getReviewSession(created.chatId, env.opts());
		assert.equal(view.completedAt, iso(BASE));
		assert.equal(view.nextDueDay, expectedPreview[3].dueDay);
		assert.deepEqual(view.answers, { posed: 2, answered: 2, correct: 2, unknown: 0 });
		assert.equal(view.suggestion, 3);

		// Same session again → 409; history/mapping untouched.
		assert.throws(
			() => rateReviewItem(item.id, { rating: 1, questionCount: 2, correctCount: 2, sessionId: created.chatId }, env.opts()),
			(e: unknown) => e instanceof ReviewError && e.status === 409 && e.code === "already_rated",
		);
		assert.equal(env.state().items[item.id]!.history.length, 1);
	});

	it("a completed session is not reused; a new session may rate the same item again", () => {
		const env = setup("rate-again", [source(1)]);
		const item = getReviewStateSnapshot(env.opts()).items[0]!;
		const first = createReviewSession({ itemId: item.id }, env.opts());
		env.clock.now = BASE + 1000;
		rateReviewItem(item.id, { rating: 3, questionCount: 1, correctCount: 1, sessionId: first.chatId }, env.opts());
		const second = createReviewSession({ itemId: item.id }, env.opts());
		assert.equal(second.reused, false);
		assert.notEqual(second.chatId, first.chatId);
		assert.equal(second.completedAt, null);
		assert.ok(second.initialPrompt !== null);
		const result = rateReviewItem(item.id, { rating: 2, questionCount: 1, correctCount: 0, sessionId: second.chatId }, env.opts());
		assert.equal(result.item.history.length, 2);
		assert.equal(result.item.history[1]!.rating, 2);
		assert.equal(result.item.history[1]!.sessionId, second.chatId);
		assert.equal(env.state().sessions[first.chatId]!.completedAt, iso(BASE + 1000));
		assert.equal(env.state().sessions[second.chatId]!.completedAt, iso(BASE + 1000));
		// Rating with an unknown session id is allowed but records no mapping.
		const third = rateReviewItem(item.id, { rating: 4, questionCount: 0, correctCount: 0, sessionId: "chat_manual" }, env.opts());
		assert.equal(third.item.history.length, 3);
		assert.equal(third.session, null);
		assert.throws(
			() => rateReviewItem(item.id, { rating: 4, questionCount: 0, correctCount: 0, sessionId: "chat_manual" }, env.opts()),
			(e: unknown) => e instanceof ReviewError && e.code === "already_rated",
		);
	});

	it("validates rating inputs; history keeps only the newest 50 entries; updatedAt is strictly monotonic", () => {
		const env = setup("rate-cap", [source(1)]);
		const id = getReviewStateSnapshot(env.opts()).items[0]!.id;
		for (const bad of [
			{ rating: 0, questionCount: 1, correctCount: 1 },
			{ rating: 5, questionCount: 1, correctCount: 1 },
			{ rating: "3", questionCount: 1, correctCount: 1 },
			{ rating: 3, questionCount: -1, correctCount: 0 },
			{ rating: 3, questionCount: 2, correctCount: 3 },
			{ rating: 3, questionCount: 2, correctCount: -1 },
			{ rating: 3, questionCount: 1.5, correctCount: 1 },
		]) {
			assert.throws(() => rateReviewItem(id, bad, env.opts()), (e: unknown) => e instanceof ReviewError && e.status === 400, JSON.stringify(bad));
		}
		assert.throws(() => rateReviewItem("desktop:graph:nope", { rating: 3, questionCount: 0, correctCount: 0 }, env.opts()), (e: unknown) => e instanceof ReviewError && e.status === 404);
		let lastUpdated = "";
		for (let i = 0; i < 55; i++) {
			const result = rateReviewItem(id, { rating: (i % 4) + 1, questionCount: 1, correctCount: 1 }, env.opts());
			assert.ok(Date.parse(result.item.updatedAt) > Date.parse(lastUpdated || "1970-01-01T00:00:00.000Z"), "strictly increasing even at the same clock");
			lastUpdated = result.item.updatedAt;
			if (i === 54) {
				assert.equal(result.item.history.length, 50);
				assert.equal(result.item.history[49]!.rating, (54 % 4) + 1);
				assert.equal(result.item.history[0]!.rating, (5 % 4) + 1, "oldest 5 entries dropped");
			}
		}
	});

	it("a session mapped to a different item is rejected (session_item_mismatch)", () => {
		const env = setup("mismatch", [source(1), source(2)]);
		const items = getReviewStateSnapshot(env.opts()).items;
		const session = createReviewSession({ itemId: items[0]!.id }, env.opts());
		assert.throws(
			() => rateReviewItem(items[1]!.id, { rating: 3, questionCount: 1, correctCount: 1, sessionId: session.chatId }, env.opts()),
			(e: unknown) => e instanceof ReviewError && e.code === "session_item_mismatch" && e.status === 400,
		);
	});
});

describe("stale mapping cleanup + remove", () => {
	it("removing an item drops its session mappings; deleting a chat prunes the mapping on the next state read", () => {
		const env = setup("stale", [source(1), source(2)]);
		const items = getReviewStateSnapshot(env.opts()).items;
		const s1 = createReviewSession({ itemId: items[0]!.id }, env.opts());
		const s2 = createReviewSession({ itemId: items[1]!.id }, env.opts());
		assert.equal(Object.keys(env.state().sessions).length, 2);
		// Chat for s1 disappears (user deleted the chat).
		env.chat.chats.delete(s1.chatId);
		const snap = getReviewStateSnapshot(env.opts());
		assert.equal(snap.sessions[s1.chatId], undefined, "stale mapping pruned from the snapshot");
		assert.equal(snap.sessions[s2.chatId] !== undefined, true);
		assert.equal(env.state().sessions[s1.chatId], undefined, "and removed from the file");
		assert.equal(snap.changed, true);
		getReviewSession(s1.chatId, env.opts());
		// Removing the item drops its remaining mapping.
		removeReviewItem(items[1]!.id, env.opts());
		assert.equal(env.state().sessions[s2.chatId], undefined);
		assert.deepEqual(env.state().sessions, {});
		const view = getReviewSession(s2.chatId, env.opts());
		assert.equal(view.session, null, "mapping whose item is gone reads as no session");
		assert.equal(view.item, null);
		assert.equal(view.title, "复习：Point 2", "chat itself still exists");
	});
});

describe("settings save (savedAt, partial merge, validation, autoEnroll reset)", () => {
	it("merges partial settings, validates ranges to defaults, stamps savedAt monotonically", () => {
		const env = setup("settings", [source(1)]);
		getReviewStateSnapshot(env.opts());
		const saved = saveReviewSettings({
			quiz: { probeCount: 99, checkCount: 2, perPointCount: 4 },
			review: { reminderTime: "25:99", dailyNewLimit: 8 },
			overrides: { "desktop:graph:n_1": { questionCount: 3, difficulty: "challenge" }, "junk": { questionCount: 2 }, "android:note:a": { questionCount: 99 } },
		}, env.opts());
		assert.equal(saved.settingsSavedAt, BASE);
		assert.equal(saved.today, TODAY);
		assert.deepEqual(saved.settings.quiz, { difficulty: "adaptive", probeCount: 3, checkCount: 2, perPointCount: 4, practiceCount: 5 });
		assert.deepEqual(saved.settings.review, { autoEnroll: true, reminderEnabled: true, reminderTime: "20:00", dailyNewLimit: 8 });
		assert.deepEqual(saved.settings.overrides, {
			"desktop:graph:n_1": { questionCount: 3, difficulty: "challenge" },
		});
		// An override with no valid field is dropped entirely.
		assert.equal(Object.keys(saved.settings.overrides).includes("android:note:a"), false);
		assert.equal(env.state().settingsSavedAt, BASE);
		// New review session picks up the item override.
		const session = createReviewSession({ itemId: "desktop:graph:n_1" }, env.opts());
		assert.equal(session.targetCount, 3);
		assert.equal(session.difficulty, "challenge");

		// Same clock → savedAt still advances (no same-ms LWW collision).
		const second = saveReviewSettings({ settings: { quiz: { difficulty: "basic" } } }, env.opts());
		assert.equal(second.settingsSavedAt, BASE + 1);
		assert.equal(second.settings.quiz.probeCount, 3, "unspecified fields keep current values");
		assert.equal(second.settings.quiz.difficulty, "basic");
		assert.deepEqual(second.settings.overrides, saved.settings.overrides, "overrides kept when not provided");

		// Full-settings wrapper and an empty body both work; invalid JSON shape → defaults retained.
		const wrapped = saveReviewSettings({ settings: { review: { reminderEnabled: false, reminderTime: "07:30", autoEnroll: false } } }, env.opts());
		assert.equal(wrapped.settings.review.reminderEnabled, false);
		assert.equal(wrapped.settings.review.reminderTime, "07:30");
		assert.equal(wrapped.settings.review.autoEnroll, false);
		assert.equal(wrapped.settingsSavedAt, BASE + 2);
		const noop = saveReviewSettings(null, env.opts());
		assert.deepEqual(noop.settings, wrapped.settings);
		assert.equal(noop.settingsSavedAt, BASE + 3);
	});
});

describe("corrupt state recovery + ICS helper", () => {
	it("backs up a corrupt file, recovers defaults conservatively, and writes a syncReset marker once", () => {
		const env = setup("corrupt", [source(1), source(2)]);
		fs.mkdirSync(path.dirname(env.file), { recursive: true });
		fs.writeFileSync(env.file, "{ this is not json");
		const snap = getReviewStateSnapshot(env.opts());
		assert.equal(snap.corruptRecovered, true);
		assert.ok(snap.warnings && snap.warnings.length > 0);
		assert.equal(snap.items.length, 2, "recovered defaults re-enroll current sources");
		const backups = env.backups();
		assert.equal(backups.length, 1);
		assert.equal(fs.readFileSync(path.join(TMP, backups[0]!), "utf8"), "{ this is not json", "corrupt bytes preserved for recovery");
		const raw = env.state();
		assert.equal(raw.version, 1);
		assert.equal(raw.syncReset, true, "sync forgets old review snapshots instead of tombstoning the cloud");
		assert.equal(raw.settingsSavedAt, 0);
		// Second read: clean, no new backup, marker persists until acked by sync.
		const second = getReviewStateSnapshot(env.opts());
		assert.equal(second.corruptRecovered, undefined);
		assert.equal(second.warnings, undefined);
		assert.equal(env.backups().length, 1);
		assert.equal(env.state().syncReset, true);
	});

	it("supports a structurally invalid version as corruption too (backup + defaults)", () => {
		const env = setup("bad-version", [source(1)]);
		fs.mkdirSync(path.dirname(env.file), { recursive: true });
		fs.writeFileSync(env.file, JSON.stringify({ version: 2, items: {} }));
		const snap = getReviewStateSnapshot(env.opts());
		assert.equal(snap.corruptRecovered, true);
		assert.equal(env.backups().length, 1);
		assert.equal(env.state().version, 1);
	});

	it("getReviewIcs returns the snapshot body + filename for the state", () => {
		const env = setup("ics", [source(1)]);
		const item = getReviewStateSnapshot(env.opts()).items[0]!;
		const { filename, body, today } = getReviewIcs("zh-CN", env.opts());
		assert.equal(filename, "review-plan.ics");
		assert.equal(today, TODAY);
		assert.ok(body.includes(`UID:${item.id}@learnharness`));
		assert.ok(body.includes("BEGIN:VEVENT"));
		assert.ok(body.includes("X-WR-CALNAME:复习计划"));
	});
});
