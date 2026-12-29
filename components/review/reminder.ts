/**
 * Desktop renderer reminder scheduling (SPEC §3.3 / §6.1) — pure planning.
 *
 * A plan is computed from the current review state + local clock:
 *  - `daily`: the daily digest slot for today (items may be empty: the slot
 *    was evaluated and nothing was due, so it must not fire again today);
 *  - `snooze`: items whose one-shot snoozeUntil has arrived — notify the
 *    batch and clear every expired snoozeUntil afterwards;
 *  - `nextAt`: the next instant worth waking up for (daily trigger or the
 *    earliest future snooze), capped by the provider for long sleeps.
 *
 * Delivery/dedupe lives in reminder-runner.ts; this module is deterministic
 * and testable without a browser.
 */
import { addDays, isReviewDue, reminderSummaryEligible, reminderTimeToMs, studyDay, type ReviewItem, type ReviewSettings } from "@/src/core";

export const REMINDER_DAILY_KEY = "lh.review.daily-notified";
export const REMINDER_SNOOZE_KEY = "lh.review.snooze-notified";

export interface ReminderStorageLike {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
}

export interface ReminderMarks {
	/** Local date key of the day whose digest was sent (or attempted). */
	dailyNotified: string | null;
	/** itemId → the exact snoozeUntil ISO value already notified. */
	snoozeNotified: Record<string, string>;
}

export function readReminderMarks(storage: ReminderStorageLike | null, today: string): ReminderMarks {
	let dailyNotified: string | null = null;
	let snoozeNotified: Record<string, string> = {};
	try {
		const daily = storage?.getItem(REMINDER_DAILY_KEY);
		if (typeof daily === "string" && /^\d{4}-\d{2}-\d{2}$/.test(daily)) dailyNotified = daily === today ? daily : null;
		const raw = storage?.getItem(REMINDER_SNOOZE_KEY);
		if (raw) {
			const parsed: unknown = JSON.parse(raw);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				for (const [itemId, until] of Object.entries(parsed as Record<string, unknown>)) {
					if (typeof until === "string" && until) snoozeNotified[itemId] = until;
				}
			}
		}
	} catch {
		/* unreadable marks are treated as absent; the provider re-evaluates */
	}
	return { dailyNotified, snoozeNotified };
}

export function writeDailyNotified(storage: ReminderStorageLike | null, dateKey: string): void {
	try {
		storage?.setItem(REMINDER_DAILY_KEY, dateKey);
	} catch {
		/* storage may be unavailable; in-memory evaluation still guards the run */
	}
}

export function writeSnoozeNotified(storage: ReminderStorageLike | null, marks: Record<string, string>): void {
	try {
		storage?.setItem(REMINDER_SNOOZE_KEY, JSON.stringify(marks));
	} catch {
		/* same as above */
	}
}

/** Keep only marks whose snoozeUntil still matches the item's current value
 * (a rescheduled snooze, a rating, or a cleared snooze supersedes the mark). */
export function pruneSnoozeNotified(marks: Record<string, string>, items: readonly ReviewItem[]): Record<string, string> {
	const current = new Map(items.map(item => [item.id, item.snoozeUntil] as const));
	const out: Record<string, string> = {};
	for (const [itemId, until] of Object.entries(marks)) {
		if (current.get(itemId) === until) out[itemId] = until;
	}
	return out;
}

/** Local epoch ms for a date key + HH:MM. */
export function reminderAt(day: string, reminderTime: string): number {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
	if (!match) return Date.now() + reminderTimeToMs(reminderTime);
	const offset = reminderTimeToMs(reminderTime);
	const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0, 0);
	date.setMilliseconds(date.getMilliseconds() + offset);
	return date.getTime();
}

export interface ReminderPlan {
	today: string;
	/** The daily slot has been reached and not yet handled today. `items` may
	 * be empty (evaluated with nothing due → do not retry today). */
	daily: { dateKey: string; items: ReviewItem[] } | null;
	/** Expired snoozes: notify these (not yet notified for this value) and
	 * clear snoozeUntil for every item in `clear`. */
	snooze: { notify: ReviewItem[]; clear: ReviewItem[] } | null;
	/** Next instant to wake up for (daily trigger or future snooze), or null. */
	nextAt: number | null;
}

export function planReminders(input: {
	items: readonly ReviewItem[];
	settings: ReviewSettings;
	now: number;
	dailyNotified: string | null;
	/** Local date key whose daily slot was already evaluated this run
	 * (sent or skipped because nothing was due). */
	dailyEvaluated: string | null;
	snoozeNotified: Record<string, string>;
}): ReminderPlan {
	const { items, settings, now, dailyNotified, dailyEvaluated, snoozeNotified } = input;
	const today = studyDay(now);
	const prefs = settings.review;

	let daily: ReminderPlan["daily"] = null;
	let nextDaily: number | null = null;
	if (prefs.reminderEnabled) {
		const todayTrigger = reminderAt(today, prefs.reminderTime);
		const tomorrowTrigger = reminderAt(addDays(today, 1), prefs.reminderTime);
		const handled = dailyNotified === today || dailyEvaluated === today;
		if (handled) {
			nextDaily = tomorrowTrigger;
		} else if (now >= todayTrigger) {
			// Snapshot the due set at the trigger moment: today's due + overdue,
			// minus items snoozed into the future (the shared core rule).
			daily = { dateKey: today, items: reminderSummaryEligible(items, today, now) };
			nextDaily = tomorrowTrigger;
		} else {
			nextDaily = todayTrigger;
		}
	}

	// Snoozes are reminders too: with the daily reminder switch off nothing is
	// notified, no snooze is cleared and no snooze time wakes the scheduler
	// (Android cancels both the daily and every snooze alarm in that state).
	// The snoozeUntil data is left untouched; if reminders are turned back on
	// after a snooze expired, the desktop catch-up rule fires it once and
	// clears it, matching an expired snooze missed while the app was closed.
	const snoozeNotify: ReviewItem[] = [];
	const snoozeClear: ReviewItem[] = [];
	let nextSnooze: number | null = null;
	if (prefs.reminderEnabled) {
		for (const item of items) {
			if (item.suspended || !item.snoozeUntil) continue;
			const until = Date.parse(item.snoozeUntil);
			if (!Number.isFinite(until)) {
				snoozeClear.push(item);
				continue;
			}
			if (until <= now) {
				snoozeClear.push(item);
				if (isReviewDue(item, today) && snoozeNotified[item.id] !== item.snoozeUntil) snoozeNotify.push(item);
			} else if (nextSnooze === null || until < nextSnooze) {
				nextSnooze = until;
			}
		}
	}

	const candidates = [nextDaily, nextSnooze].filter((value): value is number => value !== null);
	return {
		today,
		daily,
		snooze: snoozeClear.length ? { notify: snoozeNotify, clear: snoozeClear } : null,
		nextAt: candidates.length ? Math.min(...candidates) : null,
	};
}

/** Human label for the next reminder, computed from a plan-independent view
 * of the same rules (used by the review page's "next reminder" card). */
export function nextReminderAt(now: number, items: readonly ReviewItem[], settings: ReviewSettings): number | null {
	// With reminders off there is no next reminder to show, even if an item
	// still carries a snoozeUntil from before the switch was turned off.
	if (!settings.review.reminderEnabled) return null;
	const today = studyDay(now);
	const candidates: number[] = [];
	const todayTrigger = reminderAt(today, settings.review.reminderTime);
	candidates.push(now < todayTrigger ? todayTrigger : reminderAt(addDays(today, 1), settings.review.reminderTime));
	for (const item of items) {
		if (item.suspended || !item.snoozeUntil) continue;
		const until = Date.parse(item.snoozeUntil);
		if (Number.isFinite(until) && until > now) candidates.push(until);
	}
	return candidates.length ? Math.min(...candidates) : null;
}
