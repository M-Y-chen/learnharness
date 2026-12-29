/**
 * Review UI tests (SSR + pure logic): calendar grid, calendar markup,
 * self-rating dialog body, per-session study overrides, study & review
 * settings section, and the review page's provider/loading smoke.
 */
import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it as test } from "node:test";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { I18nProvider } from "../lib/i18n/react.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import {
	DEFAULT_REVIEW_PREFS,
	DEFAULT_REVIEW_SETTINGS,
	createFsrsCard,
	suggestReviewRating,
	type ReviewItem,
	type ReviewRating,
	type ReviewSettings,
} from "../src/core/index.ts";
import {
	buildMonthGrid,
	clockText,
	daysBetween,
	formatLongDate,
	formatTimeOfDay,
	monthLabel,
	parseDayKey,
	weekdayLabels,
} from "../components/review/calendar-grid.ts";
import { ReviewCalendar } from "../components/review/review-calendar.tsx";
import { SelfRatingBody } from "../components/review/self-rating-dialog.tsx";
import { buildStudyOverrides, hasStudyOverride } from "../components/review/study-overrides.tsx";
import { StudyReviewSettings } from "../components/review/study-review-settings.tsx";
import { startDraftSession } from "../components/new-session.tsx";
import { reviewSessionDefaults } from "../components/review/start-review-dialog.tsx";
import { ReviewProvider } from "../components/review/review-provider.tsx";
import { ReviewCenter } from "../components/review/review-center.tsx";

function zh(node: React.ReactNode) {
	return renderToStaticMarkup(<I18nProvider locale="zh-CN">{node}</I18nProvider>);
}
function en(node: React.ReactNode) {
	return renderToStaticMarkup(<I18nProvider locale="en">{node}</I18nProvider>);
}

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

function historyOn(year: number, month: number, day: number, extra: Partial<ReviewItem["history"][number]> = {}) {
	return {
		at: new Date(year, month - 1, day, 10, 0, 0, 0).toISOString(),
		rating: 3 as const,
		questionCount: 2,
		correctCount: 2,
		sessionId: null,
		dueBefore: "2026-12-27",
		dueAfter: "2026-12-29",
		...extra,
	};
}

describe("calendar grid + date formatting (pure)", () => {
	test("month grid is a contiguous Monday-first 6×7 window with in-month cells", () => {
		const grid = buildMonthGrid(2026, 11); // December 2026
		assert.equal(grid.length, 42);
		const first = parseDayKey("2026-12-01")!;
		const offset = (new Date(first.year, first.monthIndex, first.dayOfMonth).getDay() + 6) % 7;
		assert.equal(grid[offset]!.day, "2026-12-01");
		assert.equal(grid[offset]!.inMonth, true);
		assert.equal(grid.filter((cell) => cell.inMonth).length, 31, "December has 31 in-month cells");
		for (let index = 1; index < grid.length; index++) {
			assert.equal(daysBetween(grid[index - 1]!.day, grid[index]!.day), 1, "cells are consecutive local days");
		}
		// 2026-12-01 is a Tuesday → one leading Monday from November.
		assert.equal(offset, 1);
		assert.equal(grid[0]!.day, "2026-11-30");
		assert.equal(grid[0]!.inMonth, false);
	});

	test("daysBetween counts local calendar days across month/year boundaries", () => {
		assert.equal(daysBetween("2026-12-27", "2026-12-29"), 2);
		assert.equal(daysBetween("2026-12-29", "2026-12-27"), -2);
		assert.equal(daysBetween("2026-12-31", "2027-01-01"), 1);
		assert.equal(daysBetween("2026-12-29", "2026-12-29"), 0);
	});

	test("month, weekday and date labels localize", () => {
		assert.equal(monthLabel(2026, 11, "en"), "December 2026");
		assert.equal(monthLabel(2026, 11, "zh-CN"), "2026年12月");
		assert.equal(weekdayLabels("en")[0], "Mon");
		assert.equal(weekdayLabels("en")[6], "Sun");
		assert.equal(weekdayLabels("zh-CN").length, 7);
		assert.ok(formatLongDate("2026-12-29", "en").includes("December 29, 2026"));
		assert.ok(formatLongDate("2026-12-29", "zh-CN").includes("2026年12月29日"));
	});

	test("clock and reminder time use zero-padded local wall-clock time", () => {
		assert.equal(clockText(new Date(2026, 11, 29, 8, 5, 9)), "08:05:09");
		assert.equal(formatTimeOfDay(new Date(2026, 11, 29, 20, 5, 0).getTime()), "20:05");
	});
});

describe("ReviewCalendar (SSR)", () => {
	const items: ReviewItem[] = [
		makeItem("a", "2026-12-29", { history: [historyOn(2026, 12, 28)] }),
		makeItem("b", "2026-12-27"),
		makeItem("c", "2026-12-31"),
		makeItem("d", "2026-12-29", { suspended: true }),
	];

	test("today carries overdue items, completed marks and the selected state (zh-CN)", () => {
		const html = zh(<ReviewCalendar items={items} today="2026-12-29" selected="2026-12-29" onSelect={() => {}} />);
		const { document } = parseHTML(`<html><body>${html}</body></html>`);
		assert.equal(document.querySelector('[data-testid="review-calendar-month"]')!.textContent, "2026年12月");
		assert.equal(document.querySelector('[data-testid="review-calendar-today"]')!.textContent, "今天");
		assert.equal(document.querySelectorAll('[data-testid^="review-day-2026-12-"]').length >= 28, true, "every day is a button");

		const todayCell = document.querySelector('[data-testid="review-day-2026-12-29"]')!;
		assert.equal(todayCell.getAttribute("aria-pressed"), "true");
		assert.equal(todayCell.getAttribute("data-due"), "2", "due today + one overdue; the paused item is not counted");
		assert.equal(todayCell.getAttribute("data-today"), "true");
		const todayAria = todayCell.getAttribute("aria-label")!;
		assert.ok(todayAria.includes("2026年12月29日"));
		assert.ok(todayAria.includes("2 个待复习"));
		assert.ok(todayAria.includes("0 个已完成"));

		const overdueCell = document.querySelector('[data-testid="review-day-2026-12-27"]')!;
		assert.equal(overdueCell.getAttribute("data-overdue"), "true");
		assert.equal(overdueCell.getAttribute("data-due"), "1");
		assert.equal(overdueCell.getAttribute("aria-pressed"), "false");

		const completedCell = document.querySelector('[data-testid="review-day-2026-12-28"]')!;
		assert.equal(completedCell.getAttribute("data-completed"), "1");
		assert.ok(completedCell.querySelector('[data-testid="review-day-completed-2026-12-28"]'));
		assert.equal(completedCell.getAttribute("data-overdue"), null);

		const futureCell = document.querySelector('[data-testid="review-day-2026-12-31"]')!;
		assert.equal(futureCell.getAttribute("data-due"), "1");
		assert.equal(futureCell.getAttribute("data-overdue"), null);

		const emptyCell = document.querySelector('[data-testid="review-day-2026-12-30"]')!;
		assert.equal(emptyCell.getAttribute("data-due"), "0");
		assert.equal(emptyCell.querySelector('[data-testid="review-day-due-2026-12-30"]'), null);
	});

	test("the same calendar localizes to English and keeps the selected day in another month visible", () => {
		const html = en(<ReviewCalendar items={items} today="2026-12-29" selected="2026-12-31" onSelect={() => {}} />);
		const { document } = parseHTML(`<html><body>${html}</body></html>`);
		assert.equal(document.querySelector('[data-testid="review-calendar-month"]')!.textContent, "December 2026");
		assert.equal(document.querySelector('[data-testid="review-calendar-today"]')!.textContent, "Today");
		assert.equal(document.querySelector('[data-testid="review-day-2026-12-31"]')!.getAttribute("aria-pressed"), "true");
		assert.equal(document.querySelector('[data-testid="review-day-2026-12-29"]')!.getAttribute("aria-pressed"), "false");
		assert.ok(document.querySelector('[data-testid="review-day-2026-12-29"]')!.getAttribute("aria-label")!.includes("2 due"));
	});
});

describe("SelfRatingBody (SSR)", () => {
	const previewDates: Record<ReviewRating, string> = {
		1: "2026-12-30",
		2: "2026-12-30",
		3: "2026-12-31",
		4: "2027-01-06",
	};
	const base = {
		itemTitle: "Point a",
		targetCount: 2,
		suggestion: 3 as ReviewRating,
		previewDates,
		onSelect: () => {},
		onConfirm: () => {},
		onCancel: () => {},
	};

	test("suggestion pre-selection, preview dates and the four ratings (zh-CN)", () => {
		const html = zh(
			<SelfRatingBody {...base} answered={2} correctCount={2} selected={3} busy={false} error={null} done={null} />,
		);
		const { document } = parseHTML(`<html><body>${html}</body></html>`);
		const group = document.querySelector('[role="radiogroup"]')!;
		assert.equal(group.getAttribute("aria-label"), "自评");
		const options = [...group.querySelectorAll('[role="radio"]')];
		assert.deepEqual(options.map((option) => option.textContent?.includes("忘记") || option.textContent?.includes("模糊") || option.textContent?.includes("记得") || option.textContent?.includes("轻松")), [true, true, true, true]);
		assert.ok(options[0]!.textContent!.includes("忘记"));
		assert.ok(options[1]!.textContent!.includes("模糊"));
		assert.ok(options[2]!.textContent!.includes("记得"));
		assert.ok(options[3]!.textContent!.includes("轻松"));
		assert.equal(options[2]!.getAttribute("aria-checked"), "true");
		assert.ok(document.querySelector('[data-testid="review-rating-suggested-3"]'), "suggested badge on the pre-selected rating");
		assert.equal(document.querySelector('[data-testid="review-rating-suggested-1"]'), null);
		assert.equal(document.querySelector('[data-testid="review-rating-next-3"]')!.textContent, "下次：2026-12-31");
		assert.equal(document.querySelector('[data-testid="review-rating-next-4"]')!.textContent, "下次：2027-01-06");
		assert.ok(document.querySelector('[data-testid="self-rating-progress"]')!.textContent!.includes("已答 2 / 2"));
		assert.ok(html.includes("答对 2 题"));
		assert.ok(html.includes("已达目标题量"));
		assert.ok(!document.querySelector('[data-testid="self-rating-confirm"]')!.hasAttribute("disabled"), "two answered questions allow confirming");
		assert.equal(document.querySelector('[data-testid="self-rating-min-answer"]'), null);
	});

	test("zero answered questions disables rating + confirm and explains why", () => {
		const html = zh(
			<SelfRatingBody {...base} answered={0} correctCount={0} suggestion={null} selected={null} busy={false} error={null} done={null} />,
		);
		const { document } = parseHTML(`<html><body>${html}</body></html>`);
		assert.ok(document.querySelector('[data-testid="self-rating-min-answer"]')!.textContent!.includes("至少答一题才能自评"));
		const confirm = document.querySelector('[data-testid="self-rating-confirm"]')!;
		assert.ok(confirm.hasAttribute("disabled"));
		for (const option of document.querySelectorAll('[role="radio"]')) assert.ok(option.hasAttribute("disabled"));
		assert.equal(document.querySelector('[data-testid^="review-rating-suggested-"]'), null);
	});

	test("English labels and the completed state with the next date", () => {
		const html = en(
			<SelfRatingBody {...base} answered={1} correctCount={0} suggestion={1} selected={1} busy={false} error={null} done={null} />,
		);
		for (const label of ["Forgot", "Hard to recall", "Remembered", "Easy recall", "Suggested", "Next: 2026-12-30", "Confirm self-rating"]) {
			assert.ok(html.includes(label), label);
		}
		assert.ok(html.includes("Answered 1 of 2"));
		const done = zh(
			<SelfRatingBody {...base} answered={2} correctCount={2} selected={3} busy={false} error={null} done={{ rating: 3, nextDueDay: "2026-12-31" }} />,
		);
		const { document } = parseHTML(`<html><body>${done}</body></html>`);
		assert.equal(document.querySelector('[data-testid="self-rating-next-date"]')!.textContent, "下次复习：2026-12-31");
		assert.ok(done.includes("复习已完成"));
		assert.ok(done.includes("自评：记得"));
		assert.equal(document.querySelector('[data-testid="self-rating-confirm"]'), null);
		assert.ok(document.querySelector('[data-testid="self-rating-close"]'));
		assert.equal(document.querySelector('[data-testid="self-rating-error"]'), null);
	});

	test("suggestion inputs follow the SPEC pre-selection rules used by the dialog", () => {
		assert.equal(suggestReviewRating({ answered: 0, correctCount: 0 }), null);
		assert.equal(suggestReviewRating({ answered: 2, correctCount: 2 }), 3);
		assert.equal(suggestReviewRating({ answered: 2, correctCount: 1 }), 1, "1 right + 1 wrong is a tie → forgot");
		assert.equal(suggestReviewRating({ answered: 3, correctCount: 2 }), 2, "more right than wrong → hard");
		assert.equal(suggestReviewRating({ answered: 3, correctCount: 0 }), 1);
	});

	test("an error is announced and keeps retry available", () => {
		const html = zh(
			<SelfRatingBody {...base} answered={2} correctCount={2} selected={3} busy={false} error="这次复习已经自评过了。" done={null} />,
		);
		const { document } = parseHTML(`<html><body>${html}</body></html>`);
		assert.equal(document.querySelector('[data-testid="self-rating-error"]')!.getAttribute("role"), "alert");
		assert.ok(document.querySelector('[data-testid="self-rating-error"]')!.textContent!.includes("已经自评过了"));
		assert.ok(!document.querySelector('[data-testid="self-rating-confirm"]')!.hasAttribute("disabled"));
	});
});

describe("per-session study overrides (SPEC §1.1/§5.1)", () => {
	test("only the fields relevant to the mode are sent", () => {
		const draft = { difficulty: "challenge" as const, probeCount: 5, checkCount: 2, perPointCount: 9, practiceCount: 7 };
		assert.deepEqual(buildStudyOverrides("teach", false, draft), { difficulty: "challenge", probeCount: 5, checkCount: 2 });
		assert.deepEqual(buildStudyOverrides("practice", true, draft), { difficulty: "challenge", perPointCount: 9 });
		assert.deepEqual(buildStudyOverrides("practice", false, draft), { difficulty: "challenge", practiceCount: 7 });
		assert.equal(buildStudyOverrides(null, false, draft), undefined, "plugin kinds never send overrides");
	});

	test("empty and out-of-range values are dropped (defaults stay in charge)", () => {
		assert.equal(buildStudyOverrides("teach", false, {}), undefined);
		assert.equal(buildStudyOverrides("teach", false, { probeCount: 99, checkCount: 0 }), undefined);
		assert.deepEqual(buildStudyOverrides("teach", false, { probeCount: 8, checkCount: 5 }), { probeCount: 8, checkCount: 5 });
		assert.deepEqual(buildStudyOverrides("practice", true, { perPointCount: 10 }), { perPointCount: 10 });
		assert.deepEqual(buildStudyOverrides("practice", false, { practiceCount: 20 }), { practiceCount: 20 });
		assert.equal(hasStudyOverride("practice", false, { practiceCount: 21 }), false);
		assert.equal(hasStudyOverride("practice", true, { perPointCount: 2 }), true);
	});
});

describe("POST /api/chats studyOverrides (draft create path)", () => {
	test("native teach/practice carry the session overrides; plugin kinds and empty overrides omit the field", async () => {
		const original = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
		const data = new Map<string, string>();
		Object.defineProperty(globalThis, "sessionStorage", {
			configurable: true,
			value: {
				getItem: (key: string) => data.get(key) ?? null,
				setItem: (key: string, value: string) => { data.set(key, value); },
				removeItem: (key: string) => { data.delete(key); },
			},
		});
		try {
			const bodies: Record<string, unknown>[] = [];
			const fetchLike = (async (_url: string, init?: RequestInit) => {
				bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
				return Response.json({ id: `chat_${bodies.length}`, title: "t" });
			}) as typeof fetch;
			const picks = [{ id: "n_1", name: "Parity", statement: "Odd + odd = even." }];
			await startDraftSession("teach me", fetchLike, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { probeCount: 6, difficulty: "challenge" });
			await startDraftSession("drill me", fetchLike, "practice", picks, undefined, undefined, undefined, undefined, true, { perPointCount: 3, difficulty: "standard" });
			await startDraftSession("free practice", fetchLike, "practice", undefined, undefined, undefined, undefined, undefined, undefined, { practiceCount: 8 });
			await startDraftSession("plugin drill", fetchLike, "lang:drill", picks, undefined, undefined, undefined, undefined, true, { probeCount: 6 });
			await startDraftSession("defaults", fetchLike, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {});
			assert.deepEqual(bodies[0], { title: "teach me", studyOverrides: { probeCount: 6, difficulty: "challenge" } });
			assert.deepEqual(bodies[1], { title: "drill me", kind: "practice", graphContext: { propositions: picks }, studyOverrides: { perPointCount: 3, difficulty: "standard" } });
			assert.deepEqual(bodies[2], { title: "free practice", kind: "practice", studyOverrides: { practiceCount: 8 } });
			assert.deepEqual(bodies[3], { title: "plugin drill", kind: "lang:drill", graphContext: { propositions: picks } }, "plugin kinds never send studyOverrides");
			assert.deepEqual(bodies[4], { title: "defaults" }, "empty overrides are omitted so the server resolves defaults");
		} finally {
			if (original) Object.defineProperty(globalThis, "sessionStorage", original);
			else Reflect.deleteProperty(globalThis, "sessionStorage");
		}
	});
});

describe("review session defaults", () => {
	const item = makeItem("n1", "2026-12-29");
	test("an item override wins over the global default; otherwise the global value is used", () => {
		const global = { ...DEFAULT_REVIEW_SETTINGS, quiz: { ...DEFAULT_REVIEW_SETTINGS.quiz, perPointCount: 4, difficulty: "standard" as const }, overrides: {} };
		assert.deepEqual(reviewSessionDefaults(item, global), { count: 4, difficulty: "standard" });
		const overridden: ReviewSettings = { ...global, overrides: { [item.id]: { questionCount: 6, difficulty: "challenge" } } };
		assert.deepEqual(reviewSessionDefaults(item, overridden), { count: 6, difficulty: "challenge" });
		const partial: ReviewSettings = { ...global, overrides: { [item.id]: { questionCount: 3 } } };
		assert.deepEqual(reviewSessionDefaults(item, partial), { count: 3, difficulty: "standard" });
	});
});

describe("StudyReviewSettings section (SSR with preloaded state)", () => {
	const item = makeItem("n1", "2026-12-29");
	const settings: ReviewSettings = {
		schemaVersion: 1,
		quiz: { difficulty: "challenge", probeCount: 4, checkCount: 2, perPointCount: 3, practiceCount: 7 },
		review: { ...DEFAULT_REVIEW_PREFS, autoEnroll: false, reminderEnabled: false, reminderTime: "07:30", dailyNewLimit: 12 },
		overrides: { [item.id]: { questionCount: 4, difficulty: "standard" } },
	};

	test("renders every group and reflects the saved values (English)", () => {
		const html = en(<StudyReviewSettings initial={{ items: [item], settings }} />);
		const { document } = parseHTML(`<html><body>${html}</body></html>`);
		assert.ok(document.querySelector('[data-testid="section-review"]'));
		const text = document.body.textContent ?? "";
		for (const label of ["Study & review", "Quiz defaults", "Review defaults", "Per-knowledge-point overrides", "Sync & limits"]) {
			assert.ok(text.includes(label), label);
		}
		assert.equal(document.querySelector<HTMLSelectElement>('[data-testid="review-default-difficulty"]')!.value, "challenge");
		assert.equal(document.querySelector<HTMLSelectElement>('[data-testid="review-default-probe"]')!.value, "4");
		assert.equal(document.querySelector<HTMLSelectElement>('[data-testid="review-default-check"]')!.value, "2");
		assert.equal(document.querySelector<HTMLSelectElement>('[data-testid="review-default-per-point"]')!.value, "3");
		assert.equal(document.querySelector<HTMLSelectElement>('[data-testid="review-default-practice"]')!.value, "7");
		assert.equal(document.querySelector<HTMLSelectElement>('[data-testid="review-daily-limit"]')!.value, "12");
		assert.equal(document.querySelector<HTMLInputElement>('[data-testid="review-settings-reminder-time"]')!.value, "07:30");
		assert.equal(document.querySelector('[data-testid="toggle-auto-enroll-new-knowledge-points"]')!.getAttribute("aria-checked"), "false");
		assert.equal(document.querySelector('[data-testid="toggle-daily-reminder"]')!.getAttribute("aria-checked"), "false");
		assert.ok(document.querySelector(`[data-testid="review-override-${item.id}"]`));
		assert.equal(document.querySelector<HTMLSelectElement>(`[data-testid="review-override-count-${item.id}"]`)!.value, "4");
		assert.equal(document.querySelector<HTMLSelectElement>(`[data-testid="review-override-difficulty-${item.id}"]`)!.value, "standard");
		// Not dirty → save disabled; no bridge in SSR → browser note, no device group.
		assert.ok(document.querySelector('[data-testid="review-settings-save"]')!.hasAttribute("disabled"));
		assert.equal(document.querySelector('[data-testid="review-settings-saved"]'), null);
		assert.ok(document.querySelector('[data-testid="review-notifications-unavailable"]')!.textContent!.includes("desktop app"));
		assert.equal(document.querySelector('[data-testid="group-review-device"]'), null);
		assert.ok(text.includes("Flashcards"));
		assert.ok(text.includes("fully quit"), "quit limitation is stated");
	});

	test("zh-CN labels and the empty-overrides hint", () => {
		const html = zh(<StudyReviewSettings initial={{ items: [item], settings: { ...settings, overrides: {} } }} />);
		for (const label of ["复习与出题", "出题默认", "复习默认", "知识点单独覆盖", "同步与限制", "自动收录新知识点", "每日新任务上限", "每日提醒", "提醒时间"]) {
			assert.ok(html.includes(label), label);
		}
		assert.ok(html.includes("尚无知识点单独覆盖"));
		assert.equal(html.includes("Quiz defaults"), false, "no untranslated English group labels in zh-CN");
		assert.ok(html.includes("完全退出应用后无法发送系统通知"));
	});
});

describe("ReviewCenter page shell (SSR through the providers)", () => {
	test("an unloaded provider renders the header + loading state without touching window.lh", () => {
		const router = { bfcacheId: "fixture", back() {}, forward() {}, refresh() {}, hmrRefresh() {}, push() {}, replace() {}, async prefetch() {} };
		const html = renderToStaticMarkup(
			<AppRouterContext.Provider value={router}>
				<I18nProvider locale="en">
					<InteractionLayersProvider>
						<ReviewProvider>
							<ReviewCenter />
						</ReviewProvider>
					</InteractionLayersProvider>
				</I18nProvider>
			</AppRouterContext.Provider>,
		);
		const { document } = parseHTML(`<html><body>${html}</body></html>`);
		assert.ok(document.querySelector('[data-testid="review-page"]'));
		assert.ok(document.querySelector('[data-testid="review-clock"]'));
		assert.ok(document.querySelector('[data-testid="review-loading"]'));
		assert.ok(html.includes("Loading review…"));
		assert.ok(document.querySelector('[data-testid="review-open-settings"]'));
	});
});
