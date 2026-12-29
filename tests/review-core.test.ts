/**
 * Review feature — pure core tests (SPEC §1, §3, §4, §5.2, §6.1).
 * Covers settings defaults/validation, StudyConfig precedence, stock/new
 * scheduling, source reconcile, self-rating suggestion, calendar/due grouping,
 * reminder summary, practice answer counting, the prompt block and .ics.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	buildReviewCalendar,
	buildReviewSummary,
	countNewCardsByDay,
	countPracticeAnswers,
	DEFAULT_REVIEW_SETTINGS,
	nextDailyReminderAt,
	nextSettingsSavedAt,
	nextUpdatedAtIso,
	normalizeReviewSettings,
	normalizeStudyOverrides,
	planNewSchedule,
	planStockSchedule,
	previewReviewDates,
	reconcileDesktopSources,
	reminderSummaryEligible,
	resolveLearnStudyConfig,
	resolvePracticeStudyConfig,
	resolveReviewStudyConfig,
	reviewDayTasks,
	reviewDueDayOf,
	reviewSourcesFromGraphNodes,
	sourceTitleFromContent,
	suggestReviewRating,
	validateReviewItemPayload,
	type ReviewItem,
	type ReviewSettings,
	type ReviewSource,
} from "../src/core/review.ts";
import { buildStudyPromptBlock, STUDY_PROMPT_HEADER } from "../src/core/review-prompt.ts";
import { buildReviewIcs, escapeIcsText, foldIcsLine } from "../src/core/review-ics.ts";
import { getGraph } from "../src/core/graph.ts";
import { addDays, createFsrsCard, localMidnight, previewFsrs, rateFsrs, studyDay, type FsrsCard } from "../src/review/fsrs.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const TODAY = "2026-12-29";
const TOMORROW = "2026-12-30";
// Local morning of TODAY — timezone independent (all dates are local civil days).
const NOW = localMidnight(TODAY) + 9 * 3_600_000;

function settings(overrides: Partial<ReviewSettings> = {}): ReviewSettings {
	return normalizeReviewSettings({ ...DEFAULT_REVIEW_SETTINGS, ...overrides });
}

function source(n: number): ReviewSource {
	const id = `n_${n}`;
	return {
		id: `desktop:graph:${id}`,
		origin: "desktop",
		sourceId: id,
		title: `Point ${n}`,
		content: `Statement ${n}`,
		sourceSessionId: null,
		sourceTitle: null,
	};
}

function item(id: string, dueDay: string, extra: Partial<ReviewItem> = {}): ReviewItem {
	return {
		schemaVersion: 1,
		id,
		origin: "desktop",
		sourceId: id.replace(/^desktop:graph:/, ""),
		sourceSessionId: null,
		sourceTitle: null,
		title: id,
		content: "",
		createdAt: new Date(localMidnight(TODAY)).toISOString(),
		updatedAt: new Date(localMidnight(TODAY)).toISOString(),
		fsrs: createFsrsCard(dueDay),
		suspended: false,
		snoozeUntil: null,
		history: [],
		...extra,
	};
}

// ─── §1 settings & validation ────────────────────────────────────────────────

describe("review settings: defaults, validation and precedence", () => {
	it("normalizes invalid values back to defaults and drops unknown fields", () => {
		const normalized = normalizeReviewSettings({
			schemaVersion: 99,
			unknown: true,
			quiz: { difficulty: "impossible", probeCount: 99, checkCount: 0, perPointCount: "3", practiceCount: 21, extra: 1 },
			review: { autoEnroll: "yes", reminderEnabled: false, reminderTime: "25:61", dailyNewLimit: 0, extra: true },
			overrides: {
				"desktop:graph:n_1": { questionCount: 11, difficulty: "challenge" },
				"desktop:graph:n_2": { questionCount: 5, difficulty: "nope", extra: 1 },
				"desktop:graph:n_3": { questionCount: 0 },
				"android:note:note_1": { difficulty: "basic" },
				"bad-prefix:x": { questionCount: 2 },
				"": { questionCount: 2 },
			},
		});
		assert.deepEqual(normalized.quiz, { difficulty: "adaptive", probeCount: 3, checkCount: 1, perPointCount: 2, practiceCount: 5 });
		assert.deepEqual(normalized.review, { autoEnroll: true, reminderEnabled: false, reminderTime: "20:00", dailyNewLimit: 20 });
		assert.deepEqual(normalized.overrides, {
			"android:note:note_1": { difficulty: "basic" },
			"desktop:graph:n_1": { difficulty: "challenge" },
			"desktop:graph:n_2": { questionCount: 5 },
		});
		assert.equal(normalized.schemaVersion, 1);
	});

	it("accepts valid boundary values and keeps every override prefix", () => {
		const normalized = normalizeReviewSettings({
			quiz: { difficulty: "challenge", probeCount: 8, checkCount: 5, perPointCount: 10, practiceCount: 20 },
			review: { autoEnroll: false, reminderEnabled: false, reminderTime: "00:00", dailyNewLimit: 100 },
			overrides: {
				"desktop:graph:n_1": { questionCount: 10, difficulty: "standard" },
				"android:note:note_1": { questionCount: 1 },
			},
		});
		assert.deepEqual(normalized.quiz, { difficulty: "challenge", probeCount: 8, checkCount: 5, perPointCount: 10, practiceCount: 20 });
		assert.deepEqual(normalized.review, { autoEnroll: false, reminderEnabled: false, reminderTime: "00:00", dailyNewLimit: 100 });
		assert.equal(Object.keys(normalized.overrides).length, 2);
	});

	it("learn: 本次 overrides > 全局 for difficulty/probeCount/checkCount", () => {
		const global = settings({ quiz: { difficulty: "basic", probeCount: 4, checkCount: 2, perPointCount: 2, practiceCount: 5 } });
		assert.deepEqual(resolveLearnStudyConfig(global), {
			schemaVersion: 1, kind: "learn", difficulty: "basic", probeCount: 4, checkCount: 2, points: [],
		});
		const session = resolveLearnStudyConfig(global, { difficulty: "challenge", probeCount: 6, checkCount: 3, perPointCount: 9, practiceCount: 0 });
		assert.deepEqual(session, {
			schemaVersion: 1, kind: "learn", difficulty: "challenge", probeCount: 6, checkCount: 3, points: [],
		});
		// Invalid session overrides are ignored → global wins.
		assert.deepEqual(resolveLearnStudyConfig(global, { difficulty: "insane", probeCount: 99, checkCount: -1 }), {
			schemaVersion: 1, kind: "learn", difficulty: "basic", probeCount: 4, checkCount: 2, points: [],
		});
	});

	it("practice picks: 本次统一 > 单点 override > 全局 (count and difficulty independently)", () => {
		const global = settings({
			quiz: { difficulty: "adaptive", probeCount: 3, checkCount: 1, perPointCount: 2, practiceCount: 5 },
			overrides: {
				"desktop:graph:n_1": { questionCount: 5, difficulty: "challenge" },
				"desktop:graph:n_2": { questionCount: 4 },
			},
		});
		const picks = [{ id: "desktop:graph:n_1", title: "A" }, { id: "desktop:graph:n_2", title: "B" }, { id: "desktop:graph:n_3", title: "C" }];
		const base = resolvePracticeStudyConfig(global, picks);
		assert.deepEqual(base.points, [
			{ id: "desktop:graph:n_1", title: "A", count: 5, difficulty: "challenge" },
			{ id: "desktop:graph:n_2", title: "B", count: 4, difficulty: "adaptive" },
			{ id: "desktop:graph:n_3", title: "C", count: 2, difficulty: "adaptive" },
		]);
		assert.equal(base.practiceCount, 5);
		assert.equal(base.kind, "practice");
		const session = resolvePracticeStudyConfig(global, picks, { perPointCount: 7, difficulty: "basic", practiceCount: 12 });
		assert.deepEqual(session.points.map(p => [p.count, p.difficulty]), [[7, "basic"], [7, "basic"], [7, "basic"]]);
		assert.equal(session.practiceCount, 12);
		// No picks: total = 本次.practiceCount ?? 全局.practiceCount; difficulty = 本次 ?? 全局.
		assert.deepEqual(resolvePracticeStudyConfig(global, []).points, []);
		assert.equal(resolvePracticeStudyConfig(global, []).practiceCount, 5);
		assert.equal(resolvePracticeStudyConfig(global, [], { practiceCount: 9 }).practiceCount, 9);
	});

	it("review: count/difficulty precedence and review metadata", () => {
		const global = settings({
			quiz: { difficulty: "adaptive", probeCount: 3, checkCount: 1, perPointCount: 2, practiceCount: 5 },
			overrides: { "desktop:graph:n_1": { questionCount: 6, difficulty: "challenge" } },
		});
		assert.deepEqual(resolveReviewStudyConfig(global, { id: "desktop:graph:n_1", title: "A" }), {
			schemaVersion: 1,
			kind: "review",
			difficulty: "challenge",
			practiceCount: 6,
			points: [{ id: "desktop:graph:n_1", title: "A", count: 6, difficulty: "challenge" }],
			review: { itemId: "desktop:graph:n_1", targetCount: 6 },
		});
		const session = resolveReviewStudyConfig(global, { id: "desktop:graph:n_2", title: "B" }, { perPointCount: 4, difficulty: "standard" });
		assert.equal(session.review?.targetCount, 4);
		assert.equal(session.difficulty, "standard");
		assert.deepEqual(session.points, [{ id: "desktop:graph:n_2", title: "B", count: 4, difficulty: "standard" }]);
		assert.deepEqual(normalizeStudyOverrides({ perPointCount: 0, probeCount: 9, difficulty: "x" }), {});
	});
});

// ─── §3.2 scheduling ─────────────────────────────────────────────────────────

describe("enrollment scheduling (§3.2)", () => {
	const countDays = (days: string[]) => {
		const map = new Map<string, number>();
		for (const day of days) map.set(day, (map.get(day) ?? 0) + 1);
		return map;
	};

	it("stock N=10 limit=20 → 2/day over 5 days, starting tomorrow", () => {
		const days = planStockSchedule(10, 20, new Map(), TOMORROW);
		assert.equal(days.length, 10);
		assert.deepEqual(countDays(days), new Map([["2026-12-30", 2], ["2026-12-31", 2], ["2027-01-01", 2], ["2027-01-02", 2], ["2027-01-03", 2]]));
		assert.equal(days[0], TOMORROW);
	});

	it("stock N=100 limit=20 → 15/day over 7 days", () => {
		const days = planStockSchedule(100, 20, new Map(), TOMORROW);
		assert.equal(days.length, 100);
		const counts = countDays(days);
		assert.equal(counts.size, 7);
		assert.equal(counts.get("2026-12-30"), 15);
		assert.equal(counts.get("2027-01-05"), 10, "last day takes the remainder (7 days total)");
	});

	it("stock N=200 limit=20 → 20/day over 10 days", () => {
		const counts = countDays(planStockSchedule(200, 20, new Map(), TOMORROW));
		assert.equal(counts.size, 10);
		assert.equal([...counts.values()].every(v => v === 20), true);
	});

	it("stock N=1 → tomorrow; N=0 → no work", () => {
		assert.deepEqual(planStockSchedule(1, 20, new Map(), TOMORROW), [TOMORROW]);
		assert.deepEqual(planStockSchedule(0, 20, new Map(), TOMORROW), []);
	});

	it("stock skips days whose existing new cards already fill the per-day cap", () => {
		// N=4, limit=3 → targetDays=7, perDayCap=min(3, ceil(4/7)=1)=1.
		// Tomorrow already has 2 existing new cards → room 0 at cap 1 → skipped.
		const existing = new Map([["2026-12-30", 2]]);
		const days = planStockSchedule(4, 3, existing, TOMORROW);
		assert.deepEqual(days, ["2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03"]);
	});

	it("stock respects partially used days (room = cap - existing)", () => {
		// limit=20, N=100 → 15/day. 10 existing new cards tomorrow → room 5.
		const existing = new Map([["2026-12-30", 10]]);
		const counts = countDays(planStockSchedule(100, 20, existing, TOMORROW));
		assert.equal(counts.get("2026-12-30"), 5);
		assert.equal(counts.get("2026-12-31"), 15);
		assert.equal([...counts.values()].reduce((a, b) => a + b, 0), 100);
	});

	it("new batch spreads in source order with the daily limit and existing usage", () => {
		const existing = new Map([["2026-12-30", 1]]);
		// limit=2: item 1 fills tomorrow (1+1=2), items 2-3 → day+1, item 4 → day+2.
		assert.deepEqual(planNewSchedule(4, 2, existing, TOMORROW), ["2026-12-30", "2026-12-31", "2026-12-31", "2027-01-01"]);
		// N=1 always lands tomorrow when there is room.
		assert.deepEqual(planNewSchedule(1, 20, new Map(), TOMORROW), [TOMORROW]);
	});

	it("new-card counts ignore suspended cards and reviewed cards, across origins", () => {
		const desktop = item("desktop:graph:n_1", TOMORROW);
		const android = item("android:note:a", TOMORROW, { origin: "android", sourceId: "a" });
		const suspended = item("desktop:graph:n_2", TOMORROW, { suspended: true });
		const reviewed = item("desktop:graph:n_3", TODAY, { fsrs: rateFsrs(createFsrsCard(TODAY), 3, NOW) });
		const counts = countNewCardsByDay([desktop, android, suspended, reviewed]);
		assert.deepEqual([...counts.entries()], [[TOMORROW, 2]]);
	});
});

// ─── §3.1 reconcile ──────────────────────────────────────────────────────────

describe("desktop source reconcile (§3.1)", () => {
	const baseInput = (sources: ReviewSource[], extra: Partial<Parameters<typeof reconcileDesktopSources>[0]> = {}) => ({
		items: {},
		suppressedIds: [],
		reconcileInitialized: false,
		settings: settings(),
		sources,
		nowMs: NOW,
		...extra,
	});

	it("maps graph nodes to sources: skip empty nodes, title fallback to first line / id", () => {
		const iso = new Date(NOW).toISOString();
		const sources = reviewSourcesFromGraphNodes([
			{ id: "n_1", name: "Will", statement: "The will to power.", aliases: [], createdAt: iso, provenance: [{ chatId: "c1", messageId: "m1" }] },
			{ id: "n_2", name: "", statement: "# Heading line\nmore", aliases: [], createdAt: iso, provenance: [] },
			{ id: "n_3", name: "  ", statement: "   ", aliases: [], createdAt: iso, provenance: [] },
			{ id: "n_4", name: "", statement: "only statement", aliases: [], createdAt: iso, provenance: [] },
		]);
		assert.deepEqual(sources.map(s => [s.id, s.title, s.sourceSessionId]), [
			["desktop:graph:n_1", "Will", "c1"],
			["desktop:graph:n_2", "Heading line", null],
			["desktop:graph:n_4", "only statement", null],
		]);
		assert.equal(sources[0]!.content, "The will to power.");
	});

	it("merges repeated graph-node lines with canonical getGraph semantics: first line defines title/content/provenance", () => {
		const iso = new Date(NOW).toISOString();
		const node = (extra: Partial<{ name: string; statement: string; chatId: string }> = {}) => ({
			id: "n_1", name: extra.name ?? "Will", statement: extra.statement ?? "First statement", aliases: [], createdAt: iso,
			provenance: [{ chatId: extra.chatId ?? "c1", messageId: "m1" }],
		});
		const raw = [
			node(),
			{ id: "n_2", name: "Other", statement: "Other statement", aliases: [], createdAt: iso, provenance: [{ chatId: "c2", messageId: "m2" }] },
			// A link-append: a restated name/statement plus extra provenance.
			node({ name: "Will (restated)", statement: "Appended statement", chatId: "c9" }),
		];
		const sources = reviewSourcesFromGraphNodes(raw);
		assert.deepEqual(sources.map(s => s.id), ["desktop:graph:n_1", "desktop:graph:n_2"], "one entry per node id, order preserved");
		// First line defines name/statement; provenance unions with the first point first.
		assert.equal(sources[0]!.title, "Will");
		assert.equal(sources[0]!.content, "First statement");
		assert.equal(sources[0]!.sourceSessionId, "c1");
		// Parity with the canonical derived graph (what the graph UI shows).
		const canonical = getGraph({ readNodes: () => raw, readChains: () => [] }).nodes;
		for (const source of sources) {
			const derived = canonical.find(n => n.id === source.sourceId)!;
			assert.ok(derived, `canonical node for ${source.sourceId}`);
			assert.equal(source.content, derived.statement);
			assert.equal(source.title, (derived.name.trim() || sourceTitleFromContent(derived.statement) || derived.id).slice(0, 200));
			assert.equal(source.sourceSessionId, derived.provenance[0]?.chatId ?? null);
		}
		const n1 = canonical.find(n => n.id === "n_1")!;
		assert.equal(n1.name, "Will", "the name never changes after creation");
		assert.deepEqual(n1.aliases, ["Appended statement"], "later lines only extend aliases (statements, not names)");
		assert.deepEqual(n1.provenance.map(p => p.chatId), ["c1", "c9"], "provenance unioned");
	});

	it("a node whose FIRST line has empty name/statement stays skipped even when later lines carry text (canonical node is empty)", () => {
		const iso = new Date(NOW).toISOString();
		const raw = [
			{ id: "n_e", name: "", statement: "", aliases: [], createdAt: iso, provenance: [{ chatId: "c1", messageId: "m1" }] },
			{ id: "n_e", name: "Later name", statement: "Later statement", aliases: [], createdAt: iso, provenance: [{ chatId: "c2", messageId: "m2" }] },
		];
		const derived = getGraph({ readNodes: () => raw, readChains: () => [] }).nodes;
		assert.equal(derived[0]!.name, "");
		assert.equal(derived[0]!.statement, "");
		assert.deepEqual(reviewSourcesFromGraphNodes(raw), [], "the review source rule skips nodes with empty canonical name+statement");
	});

	it("a link-append restatement does NOT rewrite an already-enrolled item (no title/content/source/timestamp churn)", () => {
		const iso = new Date(NOW).toISOString();
		const line = (extra: { name?: string; statement?: string; chatId?: string; messageId?: string } = {}) => ({
			id: "n_1", name: extra.name ?? "Original name", statement: extra.statement ?? "Original statement",
			aliases: [], createdAt: iso, provenance: [{ chatId: extra.chatId ?? "chat_a", messageId: extra.messageId ?? "m_a" }],
		});
		const firstSources = reviewSourcesFromGraphNodes([line()]);
		assert.deepEqual(firstSources.map(s => [s.title, s.content, s.sourceSessionId]), [["Original name", "Original statement", "chat_a"]]);
		const first = reconcileDesktopSources(baseInput(firstSources));
		const item = first.items["desktop:graph:n_1"]!;
		assert.equal(item.title, "Original name");
		assert.equal(item.content, "Original statement");
		assert.equal(item.sourceSessionId, "chat_a");
		// Later session link-appends a restated name/statement and new provenance.
		const secondSources = reviewSourcesFromGraphNodes([
			line(),
			line({ name: "Restated name", statement: "Restated statement", chatId: "chat_b", messageId: "m_b" }),
		]);
		assert.deepEqual(secondSources.map(s => [s.title, s.content, s.sourceSessionId]), [["Original name", "Original statement", "chat_a"]]);
		const second = reconcileDesktopSources(baseInput(secondSources, { items: first.items, reconcileInitialized: true, nowMs: NOW + 5000 }));
		assert.equal(second.changed, false, "restatement is not a source change");
		assert.equal(second.updated.length, 0);
		assert.deepEqual(second.items["desktop:graph:n_1"], item, "item keeps title/content/sourceSessionId/updatedAt unchanged");
	});

	it("first reconcile enrolls all existing sources as a stock batch and flips the flag", () => {
		const sources = Array.from({ length: 10 }, (_, i) => source(i + 1));
		const result = reconcileDesktopSources(baseInput(sources));
		assert.equal(result.created.length, 10);
		assert.equal(result.reconcileInitialized, true);
		assert.equal(result.changed, true);
		assert.equal(result.updated.length, 0);
		assert.equal(result.removed.length, 0);
		const days = Object.values(result.items).map(i => i.fsrs.dueDay);
		assert.equal(days.filter(d => d === TOMORROW).length, 2, "source order preserved: first two on tomorrow");
		for (const it of Object.values(result.items)) {
			assert.equal(it.fsrs.reps, 0);
			assert.equal(it.fsrs.state, 0);
			assert.equal(it.fsrs.due, localMidnight(it.fsrs.dueDay!));
			assert.equal(it.suspended, false);
			assert.equal(it.snoozeUntil, null);
			assert.deepEqual(it.history, []);
			assert.equal(validateReviewItemPayload(it), true);
		}
		const again = reconcileDesktopSources({ ...baseInput(sources), items: result.items, reconcileInitialized: true, suppressedIds: result.suppressedIds });
		assert.equal(again.changed, false);
		assert.equal(again.created.length, 0);
	});

	it("a new source after initialization gets the new-card schedule (earliest room ≥ tomorrow)", () => {
		const limited = settings({ review: { autoEnroll: true, reminderEnabled: true, reminderTime: "20:00", dailyNewLimit: 2 } });
		const s1 = source(1);
		const s2 = source(2);
		// Two existing new cards already fill tomorrow (limit 2).
		const items = { [s1.id]: item(s1.id, TOMORROW), [s2.id]: item(s2.id, TOMORROW) };
		const result = reconcileDesktopSources({
			items,
			suppressedIds: [],
			reconcileInitialized: true,
			settings: limited,
			sources: [s1, s2, source(3)],
			nowMs: NOW,
		});
		assert.equal(result.removed.length, 0);
		assert.deepEqual(result.created, [source(3).id]);
		assert.equal(result.items[source(3).id]!.fsrs.dueDay, "2026-12-31", "tomorrow is full → next day");
	});

	it("updates changed sources only, preserving FSRS/history/suspended/snooze, with monotonic updatedAt", () => {
		const s1 = source(1);
		const first = reconcileDesktopSources(baseInput([s1]));
		let existing = first.items[s1.id]!;
		const rated = rateFsrs(existing.fsrs, 3, NOW + 1000);
		existing = {
			...existing,
			fsrs: rated,
			suspended: true,
			snoozeUntil: new Date(NOW + 60_000).toISOString(),
			history: [{ at: new Date(NOW + 1000).toISOString(), rating: 3, questionCount: 2, correctCount: 2, sessionId: "chat_1", dueBefore: TOMORROW, dueAfter: rated.dueDay! }],
			updatedAt: new Date(NOW + 1000).toISOString(),
		};
		const changed = reconcileDesktopSources(baseInput([{ ...s1, title: "New title", content: "New content", sourceSessionId: "chat_9" }], {
			items: { [s1.id]: existing }, reconcileInitialized: true, nowMs: NOW + 5000,
		}));
		assert.equal(changed.changed, true);
		assert.deepEqual(changed.updated, [s1.id]);
		const updated = changed.items[s1.id]!;
		assert.equal(updated.title, "New title");
		assert.equal(updated.content, "New content");
		assert.equal(updated.sourceSessionId, "chat_9");
		assert.deepEqual(updated.fsrs, existing.fsrs, "FSRS preserved on source update");
		assert.deepEqual(updated.history, existing.history);
		assert.equal(updated.suspended, true);
		assert.equal(updated.snoozeUntil, existing.snoozeUntil);
		assert.ok(Date.parse(updated.updatedAt) > Date.parse(existing.updatedAt));
		// No content change → no update, no timestamp bump.
		const unchanged = reconcileDesktopSources(baseInput([{ ...s1, title: "New title", content: "New content", sourceSessionId: "chat_9" }], {
			items: changed.items, reconcileInitialized: true, nowMs: NOW + 9000,
		}));
		assert.equal(unchanged.changed, false);
		assert.equal(unchanged.items[s1.id]!.updatedAt, updated.updatedAt);
	});

	it("removes vanished desktop sources (suppressed) but never touches android items", () => {
		const s1 = source(1);
		const s2 = source(2);
		const first = reconcileDesktopSources(baseInput([s1, s2]));
		const android = item("android:note:a1", TOMORROW, { origin: "android", sourceId: "a1" });
		const result = reconcileDesktopSources(baseInput([s1], {
			items: { ...first.items, [android.id]: android },
			reconcileInitialized: true,
			suppressedIds: [],
			nowMs: NOW + 1000,
		}));
		assert.deepEqual(result.removed, [s2.id]);
		assert.equal(result.items[s2.id], undefined);
		assert.ok(result.suppressedIds.includes(s2.id));
		assert.deepEqual(result.items[android.id], android, "android items are other-device data");
	});

	it("missing source removes the item even when autoEnroll is off; no new items are added", () => {
		const s1 = source(1);
		const s2 = source(2);
		const first = reconcileDesktopSources(baseInput([s1, s2]));
		const off = settings({ review: { autoEnroll: false, reminderEnabled: true, reminderTime: "20:00", dailyNewLimit: 20 } });
		const result = reconcileDesktopSources({
			items: first.items, suppressedIds: [], reconcileInitialized: true, settings: off, sources: [s1, source(3)], nowMs: NOW + 2000,
		});
		assert.deepEqual(result.removed, [s2.id]);
		assert.equal(result.created.length, 0);
		assert.equal(result.items[source(3).id], undefined);
		assert.equal(result.items[s1.id] !== undefined, true);
	});

	it("suppressed sources are not auto-enrolled when they reappear; stock flag is initialized", () => {
		const s1 = source(1);
		const s2 = source(2);
		const first = reconcileDesktopSources(baseInput([s1, s2]));
		const removed = reconcileDesktopSources(baseInput([s1], { items: first.items, reconcileInitialized: true, nowMs: NOW + 1000 }));
		assert.ok(removed.suppressedIds.includes(s2.id));
		const reappeared = reconcileDesktopSources(baseInput([s1, s2, source(3)], {
			items: removed.items, suppressedIds: removed.suppressedIds, reconcileInitialized: true, nowMs: NOW + 2000,
		}));
		assert.equal(reappeared.items[s2.id], undefined, "suppressed source stays out");
		assert.ok(reappeared.items[source(3).id], "new source still enrols");
	});

	it("autoEnroll false→true reset: unenrolled sources are enrolled as stock", () => {
		const off = settings({ review: { autoEnroll: false, reminderEnabled: true, reminderTime: "20:00", dailyNewLimit: 2 } });
		const sources = Array.from({ length: 4 }, (_, i) => source(i + 1));
		const first = reconcileDesktopSources(baseInput(sources, { settings: off }));
		assert.equal(first.created.length, 0);
		assert.equal(first.reconcileInitialized, false);
		assert.equal(first.changed, false);
		const on = settings({ review: { autoEnroll: true, reminderEnabled: true, reminderTime: "20:00", dailyNewLimit: 2 } });
		// Flag reset to false by the settings save → this batch is stock: 1/day over 4 days.
		const stock = reconcileDesktopSources(baseInput(sources, { settings: on, reconcileInitialized: false, nowMs: NOW + 1000 }));
		assert.equal(stock.created.length, 4);
		assert.deepEqual(stock.created.map(id => stock.items[id]!.fsrs.dueDay), [TOMORROW, "2026-12-31", "2027-01-01", "2027-01-02"]);
		assert.equal(stock.reconcileInitialized, true);
	});
});

// ─── §3.3 due/calendar/reminder ──────────────────────────────────────────────

describe("due state, calendar grouping and reminder summary (§3.3)", () => {
	const i1 = item("desktop:graph:a", "2026-12-27", { title: "Overdue A" });
	const i2 = item("desktop:graph:b", "2026-12-27", { title: "Overdue B" });
	const i3 = item("desktop:graph:c", TODAY, { title: "Today C" });
	const i4 = item("desktop:graph:d", "2027-01-02", { title: "Future D" });
	const i5 = item("desktop:graph:e", TODAY, { title: "Paused E", suspended: true });
	const i6 = item("desktop:graph:f", "2026-12-27", { title: "Snoozed F", snoozeUntil: new Date(NOW + 10 * 60_000).toISOString() });
	const all = [i1, i2, i3, i4, i5, i6];

	it("dueDay falls back to studyDay(fsrs.due); due/overdue respect suspended", () => {
		assert.equal(reviewDueDayOf(i4), "2027-01-02");
		const legacy = { ...i3, fsrs: { ...i3.fsrs, dueDay: undefined } };
		assert.equal(reviewDueDayOf(legacy), TODAY);
		const r1 = reconcileDesktopSources({ items: {}, suppressedIds: [], reconcileInitialized: true, settings: settings(), sources: [], nowMs: NOW });
		assert.equal(r1.changed, false);
	});

	it("reminder eligibility: due only, active snooze excluded, elapsed snooze included", () => {
		const eligible = reminderSummaryEligible(all, TODAY, NOW).map(i => i.title);
		assert.deepEqual(eligible, ["Overdue A", "Overdue B", "Today C"]);
		const afterSnooze = reminderSummaryEligible(all, TODAY, NOW + 10 * 60_000).map(i => i.title);
		assert.ok(afterSnooze.includes("Snoozed F"));
		assert.ok(!afterSnooze.includes("Paused E"));
		assert.ok(!afterSnooze.includes("Future D"));
	});

	it("calendar: planned per dueDay, overdue folded into today, completions grouped by local history date", () => {
		const withHistory: ReviewItem = {
			...i3,
			history: [{ at: new Date(localMidnight("2026-12-28") + 3_600_000).toISOString(), rating: 3, questionCount: 2, correctCount: 2, sessionId: "chat_1", dueBefore: "2026-12-27", dueAfter: TODAY }],
		};
		const calendar = buildReviewCalendar([...all.slice(0, 2), withHistory, i4, i5], TODAY);
		assert.deepEqual(calendar["2026-12-27"]!.planned.map(i => i.title), ["Overdue A", "Overdue B"]);
		assert.deepEqual(calendar[TODAY]!.planned.map(i => i.title), ["Today C"]);
		assert.deepEqual(calendar[TODAY]!.overdue.map(i => i.title), ["Overdue A", "Overdue B"]);
		assert.equal(calendar[TODAY]!.completed.length, 0, "completion on 12-28 is not on today");
		assert.deepEqual(calendar["2026-12-28"]!.completed.map(c => c.itemId), [i3.id]);
		assert.deepEqual(calendar["2027-01-02"]!.planned.map(i => i.title), ["Future D"]);
		assert.equal(Object.values(calendar).some(day => day.planned.some(i => i.id === i5.id)), false, "suspended never planned");
		assert.equal(calendar["2026-12-27"]!.overdue.length, 0, "overdue only shown on today");
		// reviewDayTasks: today = planned due today + overdue; other days = planned only.
		assert.deepEqual(reviewDayTasks([i1, i2, withHistory, i4, i5, i6], TODAY, TODAY).tasks.map(i => i.title), ["Overdue A", "Overdue B", "Snoozed F", "Today C"]);
		assert.deepEqual(reviewDayTasks(all, "2027-01-02", TODAY).tasks.map(i => i.title), ["Future D"]);
		assert.deepEqual(reviewDayTasks(all, "2026-12-27", TODAY).tasks.map(i => i.title), ["Overdue A", "Overdue B", "Snoozed F"]);
		const done = reviewDayTasks([withHistory], "2026-12-28", TODAY).completed;
		assert.deepEqual(done.map(c => [c.itemId, c.rating]), [[i3.id, 3]]);
	});

	it("reminder summary: Chinese/English titles, 3-title cap, overdue note, null when empty", () => {
		const zh = buildReviewSummary(all, { today: TODAY, now: NOW })!;
		assert.equal(zh.dueCount, 3);
		assert.equal(zh.overdueCount, 2);
		assert.equal(zh.title, "该复习了 · 3 个知识点");
		assert.equal(zh.body, "Overdue A、Overdue B、Today C（其中 2 个已逾期）");

		const many = [...all, ...[1, 2, 3].map(n => item(`desktop:graph:x${n}`, TODAY, { title: `Extra ${n}` }))];
		const capped = buildReviewSummary(many, { today: TODAY, now: NOW })!;
		assert.equal(capped.dueCount, 6);
		assert.equal(capped.body, "Overdue A、Overdue B、Today C 等 6 个（其中 2 个已逾期）");

		const en = buildReviewSummary(all, { today: TODAY, now: NOW, locale: "en" })!;
		assert.equal(en.title, "Time to review · 3 knowledge points");
		assert.equal(en.body, "Overdue A, Overdue B, Today C (2 overdue)");
		const enMany = buildReviewSummary(many, { today: TODAY, now: NOW, locale: "en" })!;
		assert.equal(enMany.body, "Overdue A, Overdue B, Today C and 3 more (2 overdue)");

		assert.equal(buildReviewSummary([i4, i5], { today: TODAY, now: NOW }), null);
		assert.equal(buildReviewSummary([], { today: TODAY, now: NOW }), null);
		const snoozedOnly = buildReviewSummary([i6], { today: TODAY, now: NOW });
		assert.equal(snoozedOnly, null, "active snooze is not a reminder");
	});

	it("next daily reminder occurrence is local reminderTime, strictly future", () => {
		const at = nextDailyReminderAt("20:00", NOW); // 09:00 local → today 20:00
		assert.equal(at, localMidnight(TODAY) + 20 * 3_600_000);
		const after = nextDailyReminderAt("20:00", localMidnight(TODAY) + 21 * 3_600_000); // 21:00 → tomorrow 20:00
		assert.equal(after, localMidnight(addDays(TODAY, 1)) + 20 * 3_600_000);
		const exactly = nextDailyReminderAt("20:00", localMidnight(TODAY) + 20 * 3_600_000); // at the moment → tomorrow
		assert.equal(exactly, localMidnight(addDays(TODAY, 1)) + 20 * 3_600_000);
	});
});

// ─── §4 self-rating ──────────────────────────────────────────────────────────

describe("self-rating suggestion and previews (§4)", () => {
	it("no answers → no suggestion", () => {
		assert.equal(suggestReviewRating({ answered: 0, correctCount: 0 }), null);
	});
	it("all determinable correct (or mixed with unknown) → 3", () => {
		assert.equal(suggestReviewRating({ answered: 2, correctCount: 2 }), 3);
		assert.equal(suggestReviewRating({ answered: 3, correctCount: 2, unknownCount: 1 }), 3);
	});
	it("any determinable incorrect: majority correct/mixed → 2, otherwise → 1", () => {
		assert.equal(suggestReviewRating({ answered: 2, correctCount: 1 }), 1, "1 correct vs 1 incorrect is not a majority → 1");
		assert.equal(suggestReviewRating({ answered: 2, correctCount: 0 }), 1);
		assert.equal(suggestReviewRating({ answered: 3, correctCount: 2 }), 2, "2 correct vs 1 incorrect");
		assert.equal(suggestReviewRating({ answered: 3, correctCount: 1 }), 1, "1 correct vs 2 incorrect");
		assert.equal(suggestReviewRating({ answered: 4, correctCount: 2 }), 1, "tie → 1 per knownCorrect + unknown > knownIncorrect");
		assert.equal(suggestReviewRating({ answered: 4, correctCount: 1, unknownCount: 2 }), 2, "correct+unknown (3) > incorrect (1)");
		assert.equal(suggestReviewRating({ answered: 4, correctCount: 0, unknownCount: 1 }), 1);
	});
	it("previewReviewDates matches previewFsrs for all four ratings", () => {
		const card = createFsrsCard(TODAY);
		const preview = previewFsrs(card, NOW);
		const dates = previewReviewDates(card, NOW);
		assert.deepEqual(dates, { 1: preview[1].dueDay!, 2: preview[2].dueDay!, 3: preview[3].dueDay!, 4: preview[4].dueDay! });
		assert.deepEqual([dates[1], dates[2], dates[3], dates[4]], ["2026-12-30", "2026-12-30", "2026-12-31", "2027-01-06"]);
	});
	it("nextUpdatedAtIso is strictly monotonic; nextSettingsSavedAt is monotonic with 0=never", () => {
		const iso = new Date(NOW).toISOString();
		assert.equal(nextUpdatedAtIso(iso, NOW), new Date(NOW + 1).toISOString());
		assert.equal(nextUpdatedAtIso(iso, NOW + 5000), new Date(NOW + 5000).toISOString());
		assert.equal(nextUpdatedAtIso(null, NOW), iso);
		assert.equal(nextSettingsSavedAt(0, NOW), NOW);
		assert.equal(nextSettingsSavedAt(NOW, NOW), NOW + 1);
		assert.equal(nextSettingsSavedAt(NOW, NOW + 50), NOW + 50);
	});
});

// ─── §4/§5.3 practice answer counting ────────────────────────────────────────

const STAMPS = { api: "faux", provider: "test", model: "test", timestamp: 1 } as const;

function pose(id: string, callId: string, ackError = false): LhMessage[] {
	return [
		{ id: `a_${id}`, role: "assistant", content: [{ type: "toolCall", id: callId, name: "problem", arguments: { statement: "s", mode: "recall", modelSolution: "m" } }], ...STAMPS, timestamp: 1 } as unknown as LhMessage,
		{ id: `r_${id}`, role: "toolResult", toolCallId: callId, toolName: "problem", content: [{ type: "text", text: "ok" }], details: null, isError: ackError, timestamp: 2 } as unknown as LhMessage,
	];
}

function conclude(id: string, callId: string, outcome: string, ackError = false): LhMessage[] {
	return [
		{ id: `ca_${id}`, role: "assistant", content: [{ type: "toolCall", id: callId, name: "conclude", arguments: { outcome, verdict: "v", rung: null, missClass: null, retest: false } }], ...STAMPS, timestamp: 3 } as unknown as LhMessage,
		{ id: `cr_${id}`, role: "toolResult", toolCallId: callId, toolName: "conclude", content: [{ type: "text", text: "ok" }], details: null, isError: ackError, timestamp: 4 } as unknown as LhMessage,
	];
}

describe("countPracticeAnswers", () => {
	it("counts only cleanly posed and concluded native problems; solved/solvedWithHints are correct", () => {
		const messages = [
			...pose("p1", "c1"),
			...conclude("c1", "k1", "solved"),
			...pose("p2", "c2"),
			...conclude("c2", "k2", "movedOn"),
			...pose("p3", "c3"),
			...conclude("c3", "k3", "solvedWithHints"),
			...pose("p4", "c4"),
			...conclude("c4", "k4", "surrendered"),
			...pose("p5", "c5"), // still open
		];
		assert.deepEqual(countPracticeAnswers(messages), { posed: 5, answered: 4, correct: 2, unknown: 0 });
	});

	it("dismissed problems are neither posed nor answered; errored calls never happened", () => {
		const messages = [
			...pose("p1", "c1"),
			...conclude("c1", "k1", "dismissed"),
			...pose("p2", "c2", true), // refused pose
			...conclude("c2", "k2", "solved", true), // refused conclude
			...pose("p3", "c3"),
			...conclude("c3", "k3", "solved", true), // errored conclude → problem stays open
			...pose("p4", "c4"),
			...conclude("c4", "k4", "solved"),
		];
		assert.deepEqual(countPracticeAnswers(messages), { posed: 2, answered: 1, correct: 1, unknown: 0 });
	});

	it("no messages / only an open pose → answered 0", () => {
		assert.deepEqual(countPracticeAnswers([]), { posed: 0, answered: 0, correct: 0, unknown: 0 });
		const open = countPracticeAnswers(pose("p1", "c1"));
		assert.deepEqual(open, { posed: 1, answered: 0, correct: 0, unknown: 0 });
		assert.equal(suggestReviewRating({ answered: open.answered, correctCount: open.correct }), null);
	});
});

// ─── §5.2 prompt block ───────────────────────────────────────────────────────

describe("study prompt block (§5.2)", () => {
	it("returns empty for absent study (old sessions are untouched)", () => {
		assert.equal(buildStudyPromptBlock(undefined), "");
		assert.equal(buildStudyPromptBlock(null), "");
	});

	it("learn block: header, difficulty semantics, probe/check counts, override note", () => {
		const block = buildStudyPromptBlock(resolveLearnStudyConfig(settings()));
		assert.ok(block.startsWith(STUDY_PROMPT_HEADER));
		assert.match(block, /- 难度：自适应。沿用现有自适应：摸底二分定位，检查按表现调节。/);
		assert.match(block, /- 摸底题量：3 题；完成 3 道有诊断价值的摸底题后再结束摸底。/);
		assert.match(block, /- 每次讲解后的检查题量：1 题；每步讲解完成后围绕该步进行 1 道检查题，全部完成并反馈后再进入下一步。/);
		assert.match(block, /目标题量由本配置覆盖静态提示里的默认数量/);
		assert.doesNotMatch(block, /练习\/复习目标/);
		assert.doesNotMatch(block, /固定难度下/);
	});

	it("fixed difficulty adds the no-auto-adjust rule; session overrides change the counts", () => {
		const study = resolveLearnStudyConfig(settings(), { difficulty: "challenge", probeCount: 5, checkCount: 2 });
		const block = buildStudyPromptBlock(study);
		assert.match(block, /- 难度：挑战。多步应用\/迁移、易混概念辨别，干扰项更具迷惑性但仍公平可解。固定难度下不因答对自动提升或答错自动降档；可对错因补讲，再用同档题检查。/);
		assert.match(block, /- 摸底题量：5 题/);
		assert.match(block, /- 每次讲解后的检查题量：2 题/);
	});

	it("practice block: target total, per-point counts/difficulty, coverage priority, stop rule", () => {
		const global = settings({ overrides: { "desktop:graph:n_1": { questionCount: 5, difficulty: "challenge" } } });
		const study = resolvePracticeStudyConfig(global, [{ id: "desktop:graph:n_1", title: "Will to power" }, { id: "desktop:graph:n_2", title: "Eternal return" }]);
		const block = buildStudyPromptBlock(study);
		assert.match(block, /- 练习\/复习目标：共 7 题；Will to power 需要 5 题、难度挑战；Eternal return 需要 2 题、难度自适应。/);
		assert.match(block, /- 知识点覆盖优先级：先覆盖 points 中列出的知识点；不得为了凑数重复已掌握或与这些知识点无关的题。/);
		assert.match(block, /- 达到目标题量或学习者明确要求结束时：先点评最后一题并简短总结；不再出题。/);
		assert.doesNotMatch(block, /当前进度/, "no progress line without messages");
	});

	it("practice without picks: only the total, no coverage line", () => {
		const block = buildStudyPromptBlock(resolvePracticeStudyConfig(settings(), [], { practiceCount: 7, difficulty: "basic" }));
		assert.match(block, /- 练习\/复习目标：共 7 题。/);
		assert.doesNotMatch(block, /知识点覆盖优先级/);
		assert.match(block, /难度：基础。直接回忆与单步理解，干扰项明显但不荒谬。固定难度下/);
	});

	it("review block: single point + target from precedence", () => {
		const global = settings({ overrides: { "desktop:graph:n_1": { questionCount: 3, difficulty: "standard" } } });
		const block = buildStudyPromptBlock(resolveReviewStudyConfig(global, { id: "desktop:graph:n_1", title: "Point A" }));
		assert.match(block, /- 练习\/复习目标：共 3 题；Point A 需要 3 题、难度标准。/);
		assert.equal(STUDY_PROMPT_HEADER, "## 本次出题配置（App 生成；优先级高于其它默认题量/难度规则）");
	});

	it("progress line: posed/answered counts; stop line only when target reached and no problem is open", () => {
		const study = resolveReviewStudyConfig(settings(), { id: "desktop:graph:n_1", title: "A" }, { perPointCount: 2 });
		const activeAtTarget = [...pose("p1", "c1"), ...conclude("c1", "k1", "solved"), ...pose("p2", "c2")];
		const activeBlock = buildStudyPromptBlock(study, { messages: activeAtTarget });
		assert.match(activeBlock, /- 当前进度：目标 2 题；已出题 2 题，已评定 1 题。/);
		assert.doesNotMatch(activeBlock, /已达到目标题量/, "the T-th problem is still open — the agent must grade it first");

		const finished = [...activeAtTarget, ...conclude("c2", "k2", "solved")];
		const doneBlock = buildStudyPromptBlock(study, { messages: finished });
		assert.match(doneBlock, /- 当前进度：目标 2 题；已出题 2 题，已评定 2 题。/);
		assert.match(doneBlock, /- 已达到目标题量：请点评并简短总结，不再出题。/);

		const early = buildStudyPromptBlock(study, { messages: [...pose("p1", "c1"), ...conclude("c1", "k1", "movedOn")] });
		assert.match(early, /- 当前进度：目标 2 题；已出题 1 题，已评定 1 题。/);
		assert.doesNotMatch(early, /已达到目标题量/);
	});
});

// ─── §6.1 .ics ───────────────────────────────────────────────────────────────

function unfold(ics: string): string[] {
	return ics.replace(/\r\n[ \t]/g, "").split("\r\n").filter(Boolean);
}

function byteLength(text: string): number {
	return new TextEncoder().encode(text).length;
}

describe("buildReviewIcs (§6.1)", () => {
	const now = Date.UTC(2026, 11, 29, 1, 2, 3); // 20261229T010203Z
	const a = item("desktop:graph:n_1", "2026-12-30", { title: "A, B; C\\D", content: "line1\nline2; x,y" });
	const suspended = item("desktop:graph:n_2", "2026-12-30", { title: "Paused", suspended: true });
	const future = item("android:note:n3", "2027-01-05", { origin: "android", sourceId: "n3", title: "Future" });

	it("escapes RFC 5545 TEXT", () => {
		assert.equal(escapeIcsText("a,b;c\\d\ne"), "a\\,b\\;c\\\\d\\ne");
		assert.equal(escapeIcsText("a\r\nb\rc"), "a\\nb\\nc");
		assert.equal(escapeIcsText("keep\ttab"), "keep\\ttab");
	});

	it("folds at 75 octets without splitting UTF-8 code points, with CRLF + space continuations", () => {
		const long = `DESCRIPTION:${"知识点复习".repeat(20)}`;
		const folded = foldIcsLine(long);
		const parts = folded.split("\r\n");
		assert.ok(parts.length > 1);
		for (const part of parts) assert.ok(byteLength(part) <= 75, `line over 75 octets: ${byteLength(part)}`);
		for (const part of parts.slice(1)) assert.ok(part.startsWith(" "));
		assert.equal(parts.map((p, i) => i === 0 ? p : p.slice(1)).join(""), long);
	});

	it("emits all non-suspended items as all-day events with a relative VALARM at reminderTime", () => {
		const ics = buildReviewIcs([future, suspended, a], settings(), now);
		assert.equal(ics.endsWith("\r\n"), true);
		assert.equal(ics.replace(/\r\n/g, "").includes("\n"), false, "CRLF only — no bare LF");
		const lines = unfold(ics);
		assert.equal(lines.filter(l => l === "BEGIN:VEVENT").length, 2, "suspended item excluded");
		assert.equal(lines.filter(l => l === "END:VEVENT").length, 2);
		assert.ok(lines.includes("BEGIN:VCALENDAR"));
		assert.ok(lines.includes("VERSION:2.0"));
		assert.ok(lines.includes("CALSCALE:GREGORIAN"));
		assert.ok(lines.includes("X-WR-CALNAME:复习计划"));
		assert.ok(lines.includes("DTSTAMP:20261229T010203Z"));
		// Sorted by dueDay: A (12-30) before Future (01-05).
		const aIndex = lines.indexOf("UID:desktop:graph:n_1@learnharness");
		const futureIndex = lines.indexOf("UID:android:note:n3@learnharness");
		assert.ok(aIndex > 0 && futureIndex > aIndex);
		assert.ok(lines.includes("DTSTART;VALUE=DATE:20261230"));
		assert.ok(lines.includes("DTEND;VALUE=DATE:20261231"));
		assert.ok(lines.includes("SUMMARY:复习：A\\, B\\; C\\\\D"));
		assert.ok(lines.includes("DESCRIPTION:line1\\nline2\\; x\\,y"));
		assert.equal(lines.filter(l => l === "BEGIN:VALARM").length, 2);
		assert.equal(lines.filter(l => l === "ACTION:DISPLAY").length, 2);
		assert.equal(lines.filter(l => l === "TRIGGER;RELATED=START:PT20H0M0S").length, 2);
		assert.ok(lines.includes("DESCRIPTION:复习：Future"));
	});

	it("reminderEnabled=false omits VALARM; reminderTime changes the relative trigger", () => {
		const off = settings({ review: { autoEnroll: true, reminderEnabled: false, reminderTime: "20:00", dailyNewLimit: 20 } });
		const noAlarm = buildReviewIcs([a], off, now);
		assert.equal(unfold(noAlarm).some(l => l.startsWith("BEGIN:VALARM") || l.startsWith("TRIGGER")), false);
		const morning = settings({ review: { autoEnroll: true, reminderEnabled: true, reminderTime: "07:05", dailyNewLimit: 20 } });
		assert.ok(unfold(buildReviewIcs([a], morning, now)).includes("TRIGGER;RELATED=START:PT7H5M0S"));
		const midnight = settings({ review: { autoEnroll: true, reminderEnabled: true, reminderTime: "00:00", dailyNewLimit: 20 } });
		assert.ok(unfold(buildReviewIcs([a], midnight, now)).includes("TRIGGER;RELATED=START:PT0H0M0S"));
	});

	it("english locale labels the calendar/summary but keeps the UID; empty list is still a valid calendar", () => {
		const en = unfold(buildReviewIcs([a], settings(), now, "en"));
		assert.ok(en.includes("X-WR-CALNAME:Review plan"));
		assert.ok(en.includes("PRODID:-//Qingxue//Review//EN"));
		assert.ok(en.includes("SUMMARY:Review: A\\, B\\; C\\\\D"));
		assert.ok(en.includes("UID:desktop:graph:n_1@learnharness"));
		const empty = unfold(buildReviewIcs([], settings(), now));
		assert.equal(empty.filter(l => l === "BEGIN:VEVENT").length, 0);
		assert.equal(empty[0], "BEGIN:VCALENDAR");
		assert.equal(empty[empty.length - 1], "END:VCALENDAR");
	});

	it("every physical line stays within 75 octets for long Chinese titles/content", () => {
		const longItem = item("desktop:graph:long", "2026-12-30", { title: "很长的知识点标题".repeat(12), content: "内容，分号；换行\n".repeat(20) });
		const ics = buildReviewIcs([longItem], settings(), now);
		const physical = ics.split("\r\n").filter(Boolean);
		for (const line of physical) assert.ok(byteLength(line) <= 75, `over 75 octets (${byteLength(line)}): ${line}`);
		const joined = unfold(ics).join("\n");
		assert.match(joined, /SUMMARY:复习：很长的知识点标题/);
	});
});
