/**
 * Review reminder scheduling (SPEC §3.3 / §6.1) — pure plan + runner tests.
 * No React, no Electron: the bridge, storage, clock and snooze-clear are
 * injected, so the daily/snooze/dedupe/catch-up contract is tested directly.
 */
import assert from "node:assert/strict";
import { describe, it as test } from "node:test";
import {
	DEFAULT_REVIEW_PREFS,
	DEFAULT_REVIEW_SETTINGS,
	createFsrsCard,
	type ReviewItem,
	type ReviewSettings,
} from "../src/core/index.ts";
import {
	REMINDER_DAILY_KEY,
	REMINDER_SNOOZE_KEY,
	nextReminderAt,
	planReminders,
	pruneSnoozeNotified,
	readReminderMarks,
	reminderAt,
	writeDailyNotified,
	writeSnoozeNotified,
} from "../components/review/reminder.ts";
import { createReminderRunner } from "../components/review/reminder-runner.ts";

/** Local wall-clock time on 2026-12-29 (the tests are timezone-independent). */
const at = (day: number, hour: number, minute: number, month = 12, year = 2026) => new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
const iso = (ms: number) => new Date(ms).toISOString();

function makeItem(id: string, dueDay: string, extra: Partial<ReviewItem> = {}): ReviewItem {
	return {
		schemaVersion: 1,
		id: `desktop:graph:${id}`,
		origin: "desktop",
		sourceId: id,
		sourceSessionId: null,
		sourceTitle: null,
		title: `Point ${id}`,
		content: `content ${id}`,
		createdAt: "2026-12-01T00:00:00.000Z",
		updatedAt: "2026-12-01T00:00:00.000Z",
		fsrs: createFsrsCard(dueDay),
		suspended: false,
		snoozeUntil: null,
		history: [],
		...extra,
	};
}

function makeSettings(review: Partial<ReviewSettings["review"]> = {}): ReviewSettings {
	return {
		schemaVersion: 1,
		quiz: { ...DEFAULT_REVIEW_SETTINGS.quiz },
		review: { ...DEFAULT_REVIEW_PREFS, reminderEnabled: true, reminderTime: "20:00", ...review },
		overrides: {},
	};
}

function memoryStorage() {
	const map = new Map<string, string>();
	return {
		map,
		getItem: (key: string) => map.get(key) ?? null,
		setItem: (key: string, value: string) => {
			map.set(key, value);
		},
	};
}

type Bridge = { notify: (payload: { title: string; body: string; kind: "digest" | "snooze" }) => Promise<{ ok: boolean; reason?: string }> };

function runnerFor(input: {
	items: ReviewItem[];
	settings?: ReviewSettings;
	bridge?: Bridge | null;
	storage?: ReturnType<typeof memoryStorage> | null;
	failClear?: boolean;
	locale?: "en" | "zh-CN";
}) {
	const storage = input.storage === undefined ? memoryStorage() : input.storage;
	const calls: { title: string; body: string; kind: "digest" | "snooze" }[] = [];
	const defaultBridge: Bridge = { notify: async (payload) => { calls.push(payload); return { ok: true }; } };
	const bridge = input.bridge === null ? undefined : input.bridge ?? defaultBridge;
	const cleared: string[] = [];
	let clearAttempts = 0;
	let refreshes = 0;
	const items = input.items;
	const settings = input.settings ?? makeSettings();
	const runner = createReminderRunner({
		getItems: () => items,
		getSettings: () => settings,
		getLocale: () => input.locale ?? "en",
		getBridge: () => bridge,
		getStorage: () => storage,
		clearSnooze: async (itemId) => {
			clearAttempts++;
			if (input.failClear) throw new Error("patch failed");
			const item = items.find((entry) => entry.id === itemId);
			if (item) item.snoozeUntil = null;
			cleared.push(itemId);
		},
		refresh: async () => {
			refreshes++;
		},
	});
	return {
		runner,
		calls,
		cleared,
		storage,
		items,
		settings,
		get clearAttempts() { return clearAttempts; },
		get refreshes() { return refreshes; },
	};
}

describe("reminder marks storage", () => {
	test("a digest mark from another day is ignored; snooze marks are read as a map", () => {
		const storage = memoryStorage();
		writeDailyNotified(storage, "2026-12-28");
		writeSnoozeNotified(storage, { "desktop:graph:a": "2026-12-29T12:10:00.000Z" });
		const marks = readReminderMarks(storage, "2026-12-29");
		assert.equal(marks.dailyNotified, null);
		assert.deepEqual(marks.snoozeNotified, { "desktop:graph:a": "2026-12-29T12:10:00.000Z" });
		writeDailyNotified(storage, "2026-12-29");
		assert.equal(readReminderMarks(storage, "2026-12-29").dailyNotified, "2026-12-29");
	});

	test("corrupt storage falls back to empty marks", () => {
		const storage = memoryStorage();
		storage.map.set(REMINDER_SNOOZE_KEY, "{not json");
		storage.map.set(REMINDER_DAILY_KEY, "yesterday");
		const marks = readReminderMarks(storage, "2026-12-29");
		assert.equal(marks.dailyNotified, null);
		assert.deepEqual(marks.snoozeNotified, {});
	});

	test("snooze marks are pruned once the item's snoozeUntil changes or clears", () => {
		const items = [makeItem("a", "2026-12-29", { snoozeUntil: iso(at(29, 20, 10)) }), makeItem("b", "2026-12-29")];
		const marks = {
			"desktop:graph:a": iso(at(29, 20, 10)),
			"desktop:graph:b": iso(at(29, 20, 10)),
			"desktop:graph:gone": iso(at(29, 20, 10)),
		};
		assert.deepEqual(pruneSnoozeNotified(marks, items), { "desktop:graph:a": iso(at(29, 20, 10)) });
	});
});

describe("planReminders", () => {
	test("before the reminder time: no digest, next wake is today's trigger", () => {
		const items = [makeItem("a", "2026-12-29"), makeItem("b", "2026-12-27")];
		const plan = planReminders({ items, settings: makeSettings(), now: at(29, 19, 0), dailyNotified: null, dailyEvaluated: null, snoozeNotified: {} });
		assert.equal(plan.today, "2026-12-29");
		assert.equal(plan.daily, null);
		assert.equal(plan.snooze, null);
		assert.equal(plan.nextAt, at(29, 20, 0));
	});

	test("at the trigger: today's due + overdue items, excluding paused and future-snoozed ones", () => {
		const due1 = makeItem("a", "2026-12-29");
		const overdue = makeItem("b", "2026-12-27");
		const future = makeItem("c", "2026-12-30");
		const paused = makeItem("d", "2026-12-29", { suspended: true });
		const snoozed = makeItem("e", "2026-12-29", { snoozeUntil: iso(at(29, 20, 10)) });
		const plan = planReminders({
			items: [due1, overdue, future, paused, snoozed],
			settings: makeSettings(),
			now: at(29, 20, 0),
			dailyNotified: null,
			dailyEvaluated: null,
			snoozeNotified: {},
		});
		assert.equal(plan.daily?.dateKey, "2026-12-29");
		assert.deepEqual(new Set(plan.daily?.items.map((item) => item.id)), new Set([due1.id, overdue.id]));
		// The future snooze wake is earlier than tomorrow's daily trigger.
		assert.equal(plan.nextAt, at(29, 20, 10));
	});

	test("an already-sent or already-evaluated day never fires again; next is tomorrow", () => {
		const items = [makeItem("a", "2026-12-29")];
		for (const input of [
			{ dailyNotified: "2026-12-29", dailyEvaluated: null },
			{ dailyNotified: null, dailyEvaluated: "2026-12-29" },
		]) {
			const plan = planReminders({ items, settings: makeSettings(), now: at(29, 21, 0), snoozeNotified: {}, ...input });
			assert.equal(plan.daily, null);
			assert.equal(plan.nextAt, at(30, 20, 0));
		}
	});

	test("a reminder disabled in settings has no daily slot and no trigger", () => {
		const plan = planReminders({
			items: [makeItem("a", "2026-12-29")],
			settings: makeSettings({ reminderEnabled: false }),
			now: at(29, 21, 0),
			dailyNotified: null,
			dailyEvaluated: null,
			snoozeNotified: {},
		});
		assert.equal(plan.daily, null);
		assert.equal(plan.nextAt, null);
	});

	test("with reminders off, snoozes are paused too: no notify, no clear, no wake, no next-reminder label", () => {
		const until = iso(at(29, 20, 10));
		const expired = makeItem("a", "2026-12-29", { snoozeUntil: until });
		const future = makeItem("b", "2026-12-29", { snoozeUntil: iso(at(29, 23, 0)) });
		const off = makeSettings({ reminderEnabled: false });
		const expiredPlan = planReminders({ items: [expired], settings: off, now: at(29, 20, 11), dailyNotified: null, dailyEvaluated: null, snoozeNotified: {} });
		assert.equal(expiredPlan.daily, null);
		assert.equal(expiredPlan.snooze, null, "an expired snooze is neither notified nor cleared while reminders are off");
		assert.equal(expiredPlan.nextAt, null);
		const futurePlan = planReminders({ items: [future], settings: off, now: at(29, 20, 11), dailyNotified: null, dailyEvaluated: null, snoozeNotified: {} });
		assert.equal(futurePlan.nextAt, null, "a future snooze must not wake the scheduler while reminders are off");
		assert.equal(nextReminderAt(at(29, 20, 11), [expired, future], off), null, "the next-reminder card shows Off, not a snooze time");

		// Enabled again: the still-expired, never-notified snooze is a normal
		// catch-up candidate once (desktop's expired-snooze rule), not before.
		const enabled = planReminders({ items: [expired], settings: makeSettings(), now: at(29, 20, 11), dailyNotified: "2026-12-29", dailyEvaluated: "2026-12-29", snoozeNotified: {} });
		assert.deepEqual(enabled.snooze?.notify.map((entry) => entry.id), [expired.id]);
	});

	test("no due items still returns the daily slot with an empty set", () => {
		const plan = planReminders({
			items: [makeItem("future", "2026-12-30")],
			settings: makeSettings(),
			now: at(29, 20, 0),
			dailyNotified: null,
			dailyEvaluated: null,
			snoozeNotified: {},
		});
		assert.deepEqual(plan.daily, { dateKey: "2026-12-29", items: [] });
		assert.equal(plan.nextAt, at(30, 20, 0));
	});

	test("an expired snooze becomes a snooze notification + clear; an un-notified one stays", () => {
		const dueDay = "2026-12-29";
		const until = iso(at(29, 20, 10));
		const item = makeItem("a", dueDay, { snoozeUntil: until });
		const expired = planReminders({
			items: [item],
			settings: makeSettings(),
			now: at(29, 20, 11),
			dailyNotified: "2026-12-29",
			dailyEvaluated: "2026-12-29",
			snoozeNotified: {},
		});
		assert.deepEqual(expired.snooze?.notify.map((entry) => entry.id), [item.id]);
		assert.deepEqual(expired.snooze?.clear.map((entry) => entry.id), [item.id]);
		const already = planReminders({
			items: [item],
			settings: makeSettings(),
			now: at(29, 20, 11),
			dailyNotified: "2026-12-29",
			dailyEvaluated: "2026-12-29",
			snoozeNotified: { [item.id]: until },
		});
		assert.deepEqual(already.snooze?.notify, []);
		assert.deepEqual(already.snooze?.clear.map((entry) => entry.id), [item.id]);
	});

	test("reminderAt builds local wall-clock times and nextReminderAt accounts for snoozes", () => {
		assert.equal(reminderAt("2026-12-29", "20:00"), at(29, 20, 0));
		const settings = makeSettings();
		const snoozed = makeItem("a", "2026-12-29", { snoozeUntil: iso(at(29, 18, 0)) });
		assert.equal(nextReminderAt(at(29, 17, 0), [snoozed], settings), at(29, 18, 0));
		assert.equal(nextReminderAt(at(29, 19, 0), [], settings), at(29, 20, 0));
		assert.equal(nextReminderAt(at(29, 21, 0), [], settings), at(30, 20, 0));
		assert.equal(nextReminderAt(at(29, 21, 0), [], makeSettings({ reminderEnabled: false })), null);
	});
});

describe("reminder runner (injected bridge/storage)", () => {
	test("catch-up after the reminder time sends one digest and records today", async () => {
		const due = makeItem("a", "2026-12-29");
		const overdue = makeItem("b", "2026-12-27");
		const ctx = runnerFor({ items: [due, overdue] });
		const result = await ctx.runner.evaluate(at(29, 21, 0));
		assert.equal(result.firedDaily, true);
		assert.equal(ctx.calls.length, 1);
		assert.equal(ctx.calls[0]!.kind, "digest");
		assert.equal(ctx.calls[0]!.title, "Time to review · 2 knowledge points");
		assert.match(ctx.calls[0]!.body, /Point b/);
		assert.match(ctx.calls[0]!.body, /Point a/);
		assert.match(ctx.calls[0]!.body, /\(1 overdue\)/);
		assert.equal(ctx.storage!.map.get(REMINDER_DAILY_KEY), "2026-12-29");
		assert.equal(result.nextAt, at(30, 20, 0));

		const again = await ctx.runner.evaluate(at(29, 21, 5));
		assert.equal(again.firedDaily, false);
		assert.equal(ctx.calls.length, 1, "a second evaluation the same day must not re-send");

		// Simulated restart: the persisted mark still suppresses today's digest.
		const restarted = runnerFor({ items: [due, overdue], storage: ctx.storage });
		await restarted.runner.evaluate(at(29, 21, 10));
		assert.equal(restarted.calls.length, 0);
	});

	test("nothing due at the trigger: evaluate once, do not retry later that day, fire tomorrow", async () => {
		const items: ReviewItem[] = [];
		const ctx = runnerFor({ items });
		const first = await ctx.runner.evaluate(at(29, 20, 0));
		assert.equal(first.firedDaily, false);
		assert.equal(ctx.calls.length, 0);
		assert.equal(ctx.storage!.map.get(REMINDER_DAILY_KEY), undefined, "no notification → no persisted sent mark");

		items.push(makeItem("late", "2026-12-29"));
		const sameDay = await ctx.runner.evaluate(at(29, 22, 0));
		assert.equal(sameDay.firedDaily, false);
		assert.equal(ctx.calls.length, 0, "tasks appearing after the trigger wait for tomorrow");

		const nextDay = await ctx.runner.evaluate(at(30, 20, 1));
		assert.equal(nextDay.firedDaily, true);
		assert.equal(ctx.calls.length, 1);
		assert.equal(ctx.storage!.map.get(REMINDER_DAILY_KEY), "2026-12-30");
	});

	test("a plain browser (no bridge) never sends and never records a system digest", async () => {
		const ctx = runnerFor({ items: [makeItem("a", "2026-12-29")], bridge: null });
		const result = await ctx.runner.evaluate(at(29, 21, 0));
		assert.equal(result.firedDaily, false);
		assert.equal(ctx.calls.length, 0);
		assert.equal(ctx.storage!.map.get(REMINDER_DAILY_KEY), undefined);
		// Re-evaluating after a reload still sends nothing (still no bridge).
		await ctx.runner.evaluate(at(29, 21, 30));
		assert.equal(ctx.calls.length, 0);
	});

	test("expired snooze after launch: one snooze notification, snoozeUntil cleared, state refreshed", async () => {
		const until = iso(at(29, 20, 10));
		const item = makeItem("a", "2026-12-29", { snoozeUntil: until });
		const storage = memoryStorage();
		writeDailyNotified(storage, "2026-12-29");
		const ctx = runnerFor({ items: [item], storage });
		const result = await ctx.runner.evaluate(at(29, 20, 11));
		assert.equal(result.firedSnooze, true);
		assert.equal(result.clearedSnoozes, 1);
		assert.equal(ctx.calls.length, 1);
		assert.equal(ctx.calls[0]!.kind, "snooze");
		assert.equal(ctx.calls[0]!.title, "Time to review · 1 knowledge point");
		assert.deepEqual(ctx.cleared, [item.id]);
		assert.equal(item.snoozeUntil, null);
		assert.equal(ctx.refreshes, 1);
		assert.deepEqual(JSON.parse(ctx.storage!.map.get(REMINDER_SNOOZE_KEY) ?? "{}"), { [item.id]: until });

		const again = await ctx.runner.evaluate(at(29, 20, 12));
		assert.equal(again.firedSnooze, false);
		assert.equal(ctx.calls.length, 1);
		assert.equal(ctx.cleared.length, 1);
	});

	test("a failed snooze PATCH is retried on the next tick without re-notifying", async () => {
		const until = iso(at(29, 20, 10));
		const item = makeItem("a", "2026-12-29", { snoozeUntil: until });
		const storage = memoryStorage();
		writeDailyNotified(storage, "2026-12-29");
		const ctx = runnerFor({ items: [item], storage, failClear: true });
		await ctx.runner.evaluate(at(29, 20, 11));
		assert.equal(ctx.calls.length, 1);
		assert.equal(ctx.clearAttempts, 1);
		await ctx.runner.evaluate(at(29, 20, 12));
		assert.equal(ctx.calls.length, 1, "already notified for this snoozeUntil");
		assert.equal(ctx.clearAttempts, 2, "clear is retried");
		assert.equal(item.snoozeUntil, until, "still set until the PATCH succeeds");
	});

	test("snooze landing on the daily trigger is covered by the digest only (no double notification)", async () => {
		const item = makeItem("a", "2026-12-29", { snoozeUntil: iso(at(29, 20, 0)) });
		const ctx = runnerFor({ items: [item] });
		const result = await ctx.runner.evaluate(at(29, 20, 0));
		assert.equal(result.firedDaily, true);
		assert.equal(result.firedSnooze, false);
		assert.equal(ctx.calls.length, 1, "digest covers the item; the snooze batch skips it");
		assert.equal(ctx.calls[0]!.kind, "digest");
		assert.equal(ctx.cleared.length, 1, "the expired snooze is still cleared");
		assert.equal(item.snoozeUntil, null);
	});

	test("a snoozed item is excluded from the digest before its snooze time and notified at it", async () => {
		const item = makeItem("a", "2026-12-29", { snoozeUntil: iso(at(29, 20, 10)) });
		const ctx = runnerFor({ items: [item], settings: makeSettings({ reminderTime: "20:00" }) });
		// 20:00: the digest evaluates with nothing due (the only item is snoozed).
		const onTime = await ctx.runner.evaluate(at(29, 20, 0));
		assert.equal(onTime.firedDaily, false);
		assert.equal(ctx.calls.length, 0);
		assert.equal(onTime.nextAt, at(29, 20, 10));
		// 20:10: the one-shot snooze fires and clears.
		const later = await ctx.runner.evaluate(at(29, 20, 10));
		assert.equal(later.firedSnooze, true);
		assert.equal(ctx.calls.length, 1);
		assert.equal(ctx.calls[0]!.kind, "snooze");
		assert.equal(item.snoozeUntil, null);
	});

	test("turning reminders off pauses a due snooze; turning them back on catches it up once", async () => {
		const until = iso(at(29, 20, 10));
		const item = makeItem("a", "2026-12-29", { snoozeUntil: until });
		// 22:00 daily trigger: at 20:11 only the expired snooze could notify.
		const ctx = runnerFor({ items: [item], settings: makeSettings({ reminderTime: "22:00" }) });
		ctx.settings.review.reminderEnabled = false;
		const off = await ctx.runner.evaluate(at(29, 20, 11));
		assert.equal(off.firedSnooze, false);
		assert.equal(off.clearedSnoozes, 0);
		assert.equal(off.nextAt, null);
		assert.equal(ctx.calls.length, 0, "no native notification while the reminder switch is off");
		assert.equal(ctx.clearAttempts, 0, "the snooze is not cleared while reminders are off");
		assert.equal(ctx.cleared.length, 0);
		assert.equal(ctx.refreshes, 0);
		assert.equal(item.snoozeUntil, until, "snooze data is preserved for a later re-enable");
		assert.equal(ctx.storage!.map.get(REMINDER_SNOOZE_KEY), undefined, "no snooze mark is written");
		// Another tick while still off changes nothing.
		const offAgain = await ctx.runner.evaluate(at(29, 21, 0));
		assert.equal(offAgain.firedSnooze, false);
		assert.equal(ctx.calls.length, 0);
		assert.equal(ctx.clearAttempts, 0);

		// Re-enabled after the snooze time: the preserved expired snooze is
		// caught up exactly once (and cleared), before the 22:00 daily trigger.
		ctx.settings.review.reminderEnabled = true;
		const backOn = await ctx.runner.evaluate(at(29, 20, 12));
		assert.equal(backOn.firedSnooze, true);
		assert.equal(ctx.calls.length, 1);
		assert.equal(ctx.calls[0]!.kind, "snooze");
		assert.deepEqual(ctx.cleared, [item.id]);
		assert.equal(item.snoozeUntil, null);
		assert.equal(backOn.nextAt, at(29, 22, 0), "the next wake is the daily trigger");
		const after = await ctx.runner.evaluate(at(29, 20, 13));
		assert.equal(after.firedSnooze, false);
		assert.equal(ctx.calls.length, 1, "never re-notified after the snooze was cleared");
	});

	test("a Chinese-locale digest uses the localized title/body", async () => {
		const ctx = runnerFor({ items: [makeItem("a", "2026-12-29")], locale: "zh-CN" });
		await ctx.runner.evaluate(at(29, 21, 0));
		assert.equal(ctx.calls[0]!.title, "该复习了 · 1 个知识点");
		assert.match(ctx.calls[0]!.body, /Point a/);
	});
});
