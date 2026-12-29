"use client";

/**
 * ReviewProvider (SPEC §6.1): the app-wide owner of review state + desktop
 * reminder scheduling. Mounted once inside AppShell (root layout), so every
 * page, the sidebar badge, and the settings dialog share one fetched state.
 *
 * Refresh triggers (all funnel into a coalesced GET /api/review/state):
 *   - mount, every 60 s (also while hidden — Electron sets
 *     backgroundThrottling:false), and crossing local midnight;
 *   - window focus / visibilitychange→visible / online;
 *   - `lh:review-changed` (local mutations, and GET state's reconcile marker)
 *     and `lh:review-synced` (AccountProvider applied remote / cleared data).
 * A GET whose response carries `changed:true` re-dispatches `lh:review-changed`
 * so the sync layer pushes the reconciled data; the following GET is quiet, so
 * the loop terminates.
 *
 * Reminders: with `window.lh.review` present (Electron) the runner delivers
 * the daily digest + one-shot snoozes as native notifications, deduped per
 * local day / snoozeUntil in localStorage, with startup catch-up. In a plain
 * browser there is no bridge: nothing is sent; the review page, sidebar badge
 * and tray due count are the in-app reminder.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { DEFAULT_REVIEW_SETTINGS, REVIEW_CHANGED_EVENT, REVIEW_SYNCED_EVENT, isReviewDue, isReviewOverdue, studyDay, type ReviewSettings } from "@/src/core";
import { useLocale } from "@/lib/i18n/react.tsx";
import { fetchReviewState, patchReviewItem, type ReviewStateResponse } from "./api";
import { createReminderRunner, type ReminderRunner } from "./reminder-runner";

export interface ReviewContextValue {
	state: ReviewStateResponse | null;
	/** First load in flight (no state yet). Background refreshes keep this false. */
	loading: boolean;
	/** A refresh is in flight right now. */
	refreshing: boolean;
	/** Last refresh error; previous state (if any) stays rendered. */
	error: string | null;
	/** Client-local YYYY-MM-DD (authoritative for due/overdue calculations). */
	today: string;
	/** Non-suspended items due today or overdue (matches the server count). */
	dueCount: number;
	overdueCount: number;
	/** True once the Electron preload bridge was detected after mount. */
	hasElectronBridge: boolean;
	refresh: () => Promise<void>;
}

const POLL_MS = 60_000;
const CLOCK_MS = 15_000;

const ReviewContext = createContext<ReviewContextValue | null>(null);

export function useReview(): ReviewContextValue {
	const value = useContext(ReviewContext);
	if (!value) throw new Error("useReview must be used inside <ReviewProvider>");
	return value;
}

/** Optional access for components that may render outside the provider (tests,
 * isolated previews): returns null instead of throwing. */
export function useOptionalReview(): ReviewContextValue | null {
	return useContext(ReviewContext);
}

export function ReviewProvider({ children }: { children: ReactNode }) {
	const router = useRouter();
	const locale = useLocale();
	const [state, setState] = useState<ReviewStateResponse | null>(null);
	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [clock, setClock] = useState(0);
	const [hasElectronBridge, setHasElectronBridge] = useState(false);

	const stateRef = useRef<ReviewStateResponse | null>(null);
	const localeRef = useRef(locale);
	localeRef.current = locale;
	const aliveRef = useRef(true);
	const inflightRef = useRef<Promise<void> | null>(null);
	const againRef = useRef(false);
	const lastFocusRefreshRef = useRef(0);

	const refresh = useCallback(async (): Promise<void> => {
		if (inflightRef.current) {
			againRef.current = true;
			return inflightRef.current;
		}
		const task = (async () => {
			do {
				againRef.current = false;
				try {
					const data = await fetchReviewState();
					if (!aliveRef.current) return;
					stateRef.current = data;
					setState(data);
					setError(null);
					setClock(Date.now());
					if (data.changed) {
						// Reconcile changed local data: let the sync layer push it.
						// The event listener below performs the quiet follow-up GET.
						window.dispatchEvent(new CustomEvent(REVIEW_CHANGED_EVENT));
					}
				} catch (caught) {
					if (aliveRef.current) setError(caught instanceof Error && caught.message ? caught.message : "Review state could not be loaded.");
				}
			} while (againRef.current && aliveRef.current);
		})();
		inflightRef.current = task;
		setRefreshing(true);
		try {
			await task;
		} finally {
			if (inflightRef.current === task) inflightRef.current = null;
			if (aliveRef.current) {
				setLoading(false);
				setRefreshing(false);
			}
		}
	}, []);

	// Lazy local bridge getter so SSR never touches window.
	const getBridge = useCallback(() => {
		try {
			return window.lh?.review;
		} catch {
			return undefined;
		}
	}, []);

	const runnerRef = useRef<ReminderRunner | null>(null);
	if (!runnerRef.current) {
		runnerRef.current = createReminderRunner({
			getItems: () => stateRef.current?.items ?? [],
			getSettings: (): ReviewSettings => stateRef.current?.settings ?? DEFAULT_REVIEW_SETTINGS,
			getLocale: () => localeRef.current,
			getBridge,
			getStorage: () => {
				try {
					return window.localStorage;
				} catch {
					return null;
				}
			},
			clearSnooze: async (itemId) => {
				await patchReviewItem(itemId, { snoozeUntil: null });
			},
			refresh: async () => {
				await refresh();
			},
		});
	}

	// Mount: initial load, polling, clock, lifecycle + review events, open-review.
	useEffect(() => {
		aliveRef.current = true;
		setHasElectronBridge(!!getBridge());
		void refresh();

		const poll = window.setInterval(() => {
			void refresh();
		}, POLL_MS);
		const tickClock = window.setInterval(() => {
			const now = Date.now();
			setClock(now);
			const previous = stateRef.current?.today;
			if (previous && previous !== studyDay(now)) void refresh();
		}, CLOCK_MS);

		const onChanged = () => {
			void refresh();
		};
		const onFocus = () => {
			const now = Date.now();
			if (now - lastFocusRefreshRef.current < 2_000) return;
			lastFocusRefreshRef.current = now;
			void refresh();
		};
		const onVisible = () => {
			if (document.visibilityState === "visible") onFocus();
		};
		const onOnline = () => {
			void refresh();
		};
		window.addEventListener(REVIEW_CHANGED_EVENT, onChanged);
		window.addEventListener(REVIEW_SYNCED_EVENT, onChanged);
		window.addEventListener("focus", onFocus);
		window.addEventListener("online", onOnline);
		document.addEventListener("visibilitychange", onVisible);

		return () => {
			aliveRef.current = false;
			window.clearInterval(poll);
			window.clearInterval(tickClock);
			window.removeEventListener(REVIEW_CHANGED_EVENT, onChanged);
			window.removeEventListener(REVIEW_SYNCED_EVENT, onChanged);
			window.removeEventListener("focus", onFocus);
			window.removeEventListener("online", onOnline);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [refresh, getBridge]);

	// Tray / notification click → open the review page (and refresh it).
	useEffect(() => {
		let off: (() => void) | undefined;
		try {
			off = getBridge()?.onOpenReview?.(() => {
				try {
					router.push("/review");
				} catch {
					/* navigation unavailable in isolated renders */
				}
				void refresh();
			});
		} catch {
			/* bridge unavailable */
		}
		return () => {
			try {
				off?.();
			} catch {
				/* ignore */
			}
		};
	}, [getBridge, refresh, router]);

	// Reminder scheduling: evaluate now, then wake at the next daily/snooze
	// instant (capped at 60 s so a long sleep never depends on setTimeout's
	// 2^31 ms ceiling and clock changes are picked up quickly).
	useEffect(() => {
		if (!state) return;
		const runner = runnerRef.current;
		if (!runner) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cycle = async () => {
			let nextAt: number | null = null;
			try {
				const result = await runner.evaluate(Date.now());
				nextAt = result.nextAt;
			} catch {
				nextAt = Date.now() + POLL_MS;
			}
			if (cancelled) return;
			const now = Date.now();
			setClock(previous => (previous && now - previous < 10_000 ? previous : now));
			const delay = nextAt == null ? POLL_MS : Math.min(POLL_MS, Math.max(500, nextAt - Date.now()));
			timer = setTimeout(() => {
				void cycle();
			}, delay);
		};
		void cycle();
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
		};
	}, [state, locale]);

	const today = clock ? studyDay(clock) : state?.today ?? "";
	const dueCount = state ? (today ? state.items.filter(item => !item.suspended && isReviewDue(item, today)).length : state.counts.due) : 0;
	const overdueCount = state ? (today ? state.items.filter(item => !item.suspended && isReviewOverdue(item, today)).length : state.counts.overdue) : 0;

	// Tray tooltip/menu label mirrors the in-app badge.
	useEffect(() => {
		try {
			void window.lh?.review?.setDueCount?.(dueCount);
		} catch {
			/* optional bridge method */
		}
	}, [dueCount]);

	const value = useMemo<ReviewContextValue>(
		() => ({ state, loading, refreshing, error, today, dueCount, overdueCount, hasElectronBridge, refresh }),
		[state, loading, refreshing, error, today, dueCount, overdueCount, hasElectronBridge, refresh],
	);

	return <ReviewContext.Provider value={value}>{children}</ReviewContext.Provider>;
}
