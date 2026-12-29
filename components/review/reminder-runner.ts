/**
 * Reminder execution (SPEC §3.3 / §6.1): turns a reminder plan into native
 * notifications + snooze cleanup, with today/snooze dedupe persisted in
 * localStorage. Framework-free so the scheduling contract can be tested with
 * an injected bridge/storage/clock.
 */
import { buildReviewSummary, type ReviewItem, type ReviewSettings } from "@/src/core";
import type { Locale } from "@/lib/i18n/locale.ts";
import {
	planReminders,
	pruneSnoozeNotified,
	readReminderMarks,
	writeDailyNotified,
	writeSnoozeNotified,
	type ReminderMarks,
	type ReminderStorageLike,
} from "./reminder";

export interface ReminderNotifyPayload {
	title: string;
	body: string;
	kind: "digest" | "snooze";
}

export interface ReminderNotifyBridge {
	notify(payload: ReminderNotifyPayload): Promise<{ ok: boolean; reason?: string }>;
}

export interface ReminderRunResult {
	/** Next instant worth waking for (daily trigger or future snooze). */
	nextAt: number | null;
	firedDaily: boolean;
	firedSnooze: boolean;
	notifiedItems: number;
	clearedSnoozes: number;
}

export interface ReminderRunnerOptions {
	getItems: () => readonly ReviewItem[];
	getSettings: () => ReviewSettings;
	getLocale: () => Locale;
	/** Electron bridge, or undefined in a plain browser (in-app only). */
	getBridge: () => ReminderNotifyBridge | undefined;
	getStorage: () => ReminderStorageLike | null;
	/** PATCH one item's snoozeUntil to null. */
	clearSnooze: (itemId: string) => Promise<void>;
	/** Refresh review state after snoozes were cleared. */
	refresh: () => Promise<void>;
}

export interface ReminderRunner {
	/** Evaluate + deliver; calls are serialized so a slow notify/clear can
	 * never double-fire the same digest or snooze. */
	evaluate(now?: number): Promise<ReminderRunResult>;
	/** Test seam: forget the in-memory "daily slot evaluated" date. */
	resetMemory(): void;
}

export function createReminderRunner(options: ReminderRunnerOptions): ReminderRunner {
	/** Local date whose daily slot was already evaluated during this run
	 * (sent, or evaluated with nothing due → no retry later today). */
	let evaluatedDate: string | null = null;
	let queue: Promise<unknown> = Promise.resolve();

	async function runOnce(now: number): Promise<ReminderRunResult> {
		const items = options.getItems();
		const settings = options.getSettings();
		const locale = options.getLocale();
		const storage = options.getStorage();
		const today = studyDayOf(now);
		const marks = readReminderMarks(storage, today);

		const pruned = pruneSnoozeNotified(marks.snoozeNotified, items);
		if (JSON.stringify(pruned) !== JSON.stringify(marks.snoozeNotified)) {
			marks.snoozeNotified = pruned;
			writeSnoozeNotified(storage, pruned);
		}

		const plan = planReminders({
			items,
			settings,
			now,
			dailyNotified: marks.dailyNotified,
			dailyEvaluated: evaluatedDate,
			snoozeNotified: pruned,
		});

		let firedDaily = false;
		let firedSnooze = false;
		let notifiedItems = 0;
		let clearedSnoozes = 0;
		let needsRefresh = false;
		const bridge = options.getBridge();

		// Daily digest: report at most once per local day. A slot evaluated
		// with nothing due is remembered in memory only (the next day or a
		// restart re-evaluates; a browser never records a system notification).
		if (plan.daily) {
			evaluatedDate = plan.daily.dateKey;
			if (plan.daily.items.length > 0) {
				const summary = buildReviewSummary(plan.daily.items, { today: plan.today, now, locale });
				if (summary && bridge) {
					try {
						const result = await bridge.notify({ title: summary.title, body: summary.body, kind: "digest" });
						firedDaily = result?.ok === true;
					} catch {
						/* a failed notification is still "handled" for today */
					}
					// Mark on attempt (even {ok:false}): retrying every minute
					// would spam a platform that cannot show notifications. The
					// items stay due in the app.
					writeDailyNotified(storage, plan.daily.dateKey);
					if (firedDaily) notifiedItems += plan.daily.items.length;
				}
			}
		}

		// One-shot snoozes: at/after snoozeUntil notify the batch once (unless
		// the daily digest just covered the same item) and then clear every
		// expired snoozeUntil. A snooze that expired while the app was closed
		// is caught up here on launch. With the reminder switch off, snoozes
		// are paused: planReminders returns no snooze plan, and this explicit
		// guard keeps the runner silent even if a plan were produced elsewhere.
		if (plan.snooze && settings.review.reminderEnabled) {
			const dailyIds = new Set(plan.daily?.items.map(item => item.id) ?? []);
			const notify = plan.snooze.notify.filter(item => !dailyIds.has(item.id));
			if (notify.length > 0) {
				const summary = buildReviewSummary(notify, { today: plan.today, now, locale });
				if (summary && bridge) {
					try {
						const result = await bridge.notify({ title: summary.title, body: summary.body, kind: "snooze" });
						firedSnooze = result?.ok === true;
					} catch {
						/* same handled-on-attempt rule as the digest */
					}
					if (firedSnooze) notifiedItems += notify.length;
				}
			}
			// Record the exact snoozeUntil values as handled before clearing, so
			// a failed PATCH cannot trigger the same notification again.
			let changed = false;
			for (const item of plan.snooze.clear) {
				if (item.snoozeUntil && marks.snoozeNotified[item.id] !== item.snoozeUntil) {
					marks.snoozeNotified[item.id] = item.snoozeUntil;
					changed = true;
				}
			}
			if (changed) writeSnoozeNotified(storage, pruneSnoozeNotified(marks.snoozeNotified, items));
			for (const item of plan.snooze.clear) {
				try {
					await options.clearSnooze(item.id);
					clearedSnoozes++;
					needsRefresh = true;
				} catch {
					/* keep the mark; the next tick retries clearing */
				}
			}
			if (needsRefresh) {
				try {
					await options.refresh();
				} catch {
					/* refresh failures surface through the provider's own error state */
				}
			}
		}

		return { nextAt: plan.nextAt, firedDaily, firedSnooze, notifiedItems, clearedSnoozes };
	}

	return {
		evaluate(now = Date.now()) {
			const run = queue.then(() => runOnce(now));
			queue = run.catch(() => undefined);
			return run;
		},
		resetMemory() {
			evaluatedDate = null;
		},
	};
}

function studyDayOf(nowMs: number): string {
	// Local calendar day (kept local to avoid importing core's date helper just
	// for the empty-marks read above; planReminders computes its own today).
	const date = new Date(nowMs);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export type { ReminderMarks, ReminderStorageLike };
