"use client";

/**
 * The review centre (SPEC §6.1): current local clock, next reminder, month
 * calendar, today/selected-day tasks (overdue included on today), every
 * knowledge point + un-enrolled sources, reminder settings, start-review
 * settings, self-rating and removal dialogs, and the .ics snapshot export.
 *
 * All data comes from the shared ReviewProvider; mutations go through the
 * `/api/review/*` routes and are followed by `refresh()` + the
 * `lh:review-changed` event (sync layer + other listeners).
 */
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
	AlarmClockIcon,
	BellIcon,
	BookOpenCheckIcon,
	CheckIcon,
	CircleAlertIcon,
	ClockIcon,
	DownloadIcon,
	LoaderCircleIcon,
	PauseIcon,
	PlayIcon,
	PlusIcon,
	RefreshCwIcon,
	SettingsIcon,
	SlidersHorizontalIcon,
	Trash2Icon,
	XIcon,
} from "lucide-react";
import {
	REVIEW_CHANGED_EVENT,
	buildReviewIcs,
	reviewDayTasks,
	reviewIcsFileName,
	reviewDueDayOf,
	localDateOfIso,
	type ReviewItem,
	type ReviewSessionMapping,
} from "@/src/core";
import { useT, useLocale } from "@/lib/i18n/react.tsx";
import { SidebarToggle } from "@/components/sidebar";
import { useSettingsDialog } from "@/components/settings/settings-dialog.tsx";
import { Toggle } from "@/components/settings/controls.tsx";
import { stashOpeningPrompt } from "@/components/opening-prompt";
import {
	addReviewItem,
	fetchReviewSession,
	patchReviewItem,
	removeReviewItem,
	reviewErrorMessage,
	saveReviewSettings,
	type ReviewStateSource,
	type CreateReviewSessionResponse,
} from "./api";
import { clockText, daysBetween, formatLongDate, formatTimeOfDay } from "./calendar-grid";
import { nextReminderAt } from "./reminder";
import { useReview } from "./review-provider";
import { ReviewCalendar } from "./review-calendar";
import { SelfRatingDialog, type SelfRatingTarget } from "./self-rating-dialog";
import { StartReviewDialog, reviewSessionDefaults } from "./start-review-dialog";
import { ItemSettingsDialog } from "./item-settings-dialog";
import { effectiveDifficulty, effectivePerPointCount } from "./effective";
import {
	DialogHeader,
	REVIEW_BTN_DANGER,
	REVIEW_BTN_GHOST,
	REVIEW_BTN_PRIMARY,
	REVIEW_BTN_SECONDARY,
	REVIEW_CARD,
	REVIEW_INPUT,
	ReviewDialog,
	difficultyLabel,
	ratingLabel,
} from "./ui";
import type { ReviewPrefs } from "@/src/core";

function announceChanged() {
	try {
		window.dispatchEvent(new CustomEvent(REVIEW_CHANGED_EVENT));
	} catch {
		/* no window in isolated renders */
	}
}

/** Live local wall clock for the review header (updates every second). */
function ReviewClock() {
	const locale = useLocale();
	const [now, setNow] = useState<Date | null>(null);
	useEffect(() => {
		setNow(new Date());
		const id = window.setInterval(() => setNow(new Date()), 1_000);
		return () => window.clearInterval(id);
	}, []);
	return (
		<div className="flex min-w-0 items-center gap-2" data-testid="review-clock-wrap">
			<ClockIcon aria-hidden="true" className="size-4 shrink-0 text-primary" />
			<span data-testid="review-clock" className="font-ui text-lg tabular-nums leading-none tracking-tight" aria-live="off">
				{now ? clockText(now) : "--:--:--"}
			</span>
			<span className="hidden min-w-0 truncate font-ui text-[11px] text-muted-foreground sm:inline">
				{now ? formatLongDate(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`, locale) : ""}
			</span>
		</div>
	);
}

function countdown(t: ReturnType<typeof useT>, ms: number): string {
	const totalMinutes = Math.max(1, Math.ceil(ms / 60_000));
	if (totalMinutes < 60) return t("in {minutes} min", { minutes: totalMinutes });
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (hours < 24) return t("in {hours} h {minutes} min", { hours, minutes });
	const days = Math.floor(hours / 24);
	return t("in {days} d {hours} h", { days, hours: hours % 24 });
}

function nextReminderText(t: ReturnType<typeof useT>, locale: ReturnType<typeof useLocale>, at: number, now: number, today: string): { when: string; hint: string } {
	const day = `${new Date(at).getFullYear()}-${String(new Date(at).getMonth() + 1).padStart(2, "0")}-${String(new Date(at).getDate()).padStart(2, "0")}`;
	const time = formatTimeOfDay(at);
	const when = day === today ? t("Today {time}", { time }) : t("{date} {time}", { date: formatLongDate(day, locale), time });
	return { when, hint: countdown(t, at - now) };
}

export function ReviewCenter() {
	const t = useT();
	const locale = useLocale();
	const router = useRouter();
	const { open: openSettings } = useSettingsDialog();
	const review = useReview();
	const { state, loading, refreshing, error, today, dueCount, overdueCount, refresh } = review;

	const [mounted, setMounted] = useState(false);
	const [selectedDay, setSelectedDay] = useState("");
	const [now, setNow] = useState(0);
	const [opBusy, setOpBusy] = useState<string | null>(null);
	const [opError, setOpError] = useState<string | null>(null);
	const [completion, setCompletion] = useState<{ title: string; nextDueDay: string } | null>(null);
	const [startItem, setStartItem] = useState<ReviewItem | null>(null);
	const [settingsItem, setSettingsItem] = useState<ReviewItem | null>(null);
	const [ratingTarget, setRatingTarget] = useState<SelfRatingTarget | null>(null);
	const [removeTarget, setRemoveTarget] = useState<ReviewItem | null>(null);
	const [reminderEdits, setReminderEdits] = useState<Partial<ReviewPrefs> | null>(null);
	const [savingReminder, setSavingReminder] = useState(false);
	const [reminderSaved, setReminderSaved] = useState(false);

	useEffect(() => {
		setMounted(true);
		setNow(Date.now());
		const id = window.setInterval(() => setNow(Date.now()), 30_000);
		return () => window.clearInterval(id);
	}, []);

	const day = selectedDay || today;
	const taskView = useMemo(() => (state ? reviewDayTasks(state.items, day, today) : { tasks: [], completed: [] }), [state, day, today]);
	const tasks = taskView.tasks;
	const completedMarks = taskView.completed;
	const unenrolledSources = useMemo(() => {
		if (!state) return [] as ReviewStateSource[];
		const ids = new Set(state.items.map((item) => item.id));
		return state.sources.filter((source) => !ids.has(source.id));
	}, [state]);
	const activeSessionByItem = useMemo(() => {
		const map = new Map<string, { chatId: string; mapping: ReviewSessionMapping }>();
		for (const [chatId, mapping] of Object.entries(state?.sessions ?? {})) {
			if (mapping.completedAt) continue;
			const previous = map.get(mapping.itemId);
			if (!previous || String(mapping.createdAt ?? "") > String(previous.mapping.createdAt ?? "")) map.set(mapping.itemId, { chatId, mapping });
		}
		return map;
	}, [state]);
	const studySettings = state?.settings ?? null;
	const reminderDraft: ReviewPrefs | null = state
		? { ...state.settings.review, ...(reminderEdits ?? {}) }
		: null;
	const reminderDirty = reminderEdits !== null;
	const nextAt = state && now ? nextReminderAt(now, state.items, state.settings) : null;
	const nextReminder = state && now && nextAt != null ? nextReminderText(t, locale, nextAt, now, today) : null;

	async function refreshAfterMutation() {
		announceChanged();
		await refresh();
	}

	async function runItemAction(itemId: string, action: () => Promise<unknown>) {
		if (opBusy) return;
		setOpBusy(itemId);
		setOpError(null);
		try {
			await action();
			await refreshAfterMutation();
		} catch (caught) {
			const detail = reviewErrorMessage(caught);
			setOpError(`${t("Couldn't update the review item. Please try again.")}${detail ? ` (${detail})` : ""}`);
		} finally {
			setOpBusy(null);
		}
	}

	const snooze = (item: ReviewItem, minutes: 10 | 60) => runItemAction(item.id, () => patchReviewItem(item.id, { snoozeMinutes: minutes }));
	const remindTomorrow = (item: ReviewItem) => runItemAction(item.id, () => patchReviewItem(item.id, { remindTomorrow: true }));
	const setSuspended = (item: ReviewItem, suspended: boolean) => runItemAction(item.id, () => patchReviewItem(item.id, { suspended }));
	const removeItem = (item: ReviewItem) => runItemAction(item.id, () => removeReviewItem(item.id));
	const addSource = (source: ReviewStateSource) => runItemAction(source.id, () => addReviewItem({ sourceId: source.sourceId, origin: "desktop" }));

	async function finishSelfRate(item: ReviewItem) {
		const active = activeSessionByItem.get(item.id);
		if (!active || opBusy) return;
		setOpBusy(item.id);
		setOpError(null);
		try {
			const info = await fetchReviewSession(active.chatId);
			if (!info.session) {
				setOpError(t("The review session for this knowledge point is no longer available."));
				await refresh();
				return;
			}
			setRatingTarget({
				item: info.item ?? item,
				chatId: active.chatId,
				answered: info.answers?.answered ?? 0,
				correctCount: info.answers?.correct ?? 0,
				targetCount: info.targetCount ?? info.session.targetCount ?? active.mapping.targetCount,
			});
		} catch (caught) {
			const detail = reviewErrorMessage(caught);
			setOpError(`${t("Couldn't load the review session. Please try again.")}${detail ? ` (${detail})` : ""}`);
		} finally {
			setOpBusy(null);
		}
	}

	function handleStarted(result: CreateReviewSessionResponse) {
		setStartItem(null);
		announceChanged();
		let target = `/chat/${encodeURIComponent(result.chatId)}`;
		if (result.initialPrompt) {
			const stashed = stashOpeningPrompt(result.chatId, result.initialPrompt, false);
			if (!stashed) target = `${target}?prompt=${encodeURIComponent(result.initialPrompt)}`;
		}
		router.push(target);
	}

	async function saveReminder() {
		if (!state || !reminderDraft || savingReminder) return;
		setSavingReminder(true);
		setOpError(null);
		try {
			const stored = await saveReviewSettings({ ...state.settings, review: reminderDraft });
			setReminderEdits(null);
			setReminderSaved(true);
			announceChanged();
			await refresh();
			void stored;
		} catch (caught) {
			const detail = reviewErrorMessage(caught);
			setOpError(`${t("Couldn't save the reminder settings. Please try again.")}${detail ? ` (${detail})` : ""}`);
		} finally {
			setSavingReminder(false);
		}
	}

	function updateReminder(patch: Partial<ReviewPrefs>) {
		setReminderSaved(false);
		setReminderEdits((previous) => ({ ...(previous ?? {}), ...patch }));
	}

	function exportIcs() {
		if (!state) return;
		try {
			const ics = buildReviewIcs(state.items, state.settings, Date.now(), locale);
			const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
			const url = URL.createObjectURL(blob);
			const anchor = document.createElement("a");
			anchor.href = url;
			anchor.download = reviewIcsFileName();
			anchor.style.display = "none";
			document.body.appendChild(anchor);
			anchor.click();
			anchor.remove();
			window.setTimeout(() => URL.revokeObjectURL(url), 2_000);
		} catch {
			setOpError(t("Couldn't export the calendar file. Please try again."));
		}
	}

	const header = (
		<header className="lh-no-drag flex flex-wrap items-center gap-x-3 gap-y-2">
			<SidebarToggle />
			<div className="flex min-w-0 items-center gap-2">
				<BookOpenCheckIcon aria-hidden="true" className="size-5 shrink-0 text-primary" />
				<h1 className="font-title text-2xl tracking-tight">{t("Review")}</h1>
			</div>
			<div className="min-w-0 flex-1">
				<ReviewClock />
			</div>
			<button
				type="button"
				data-testid="review-refresh"
				aria-label={t("Refresh review")}
				onClick={() => void refresh()}
				className="flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
			>
				<RefreshCwIcon aria-hidden="true" className={"size-3.5 " + (refreshing ? "animate-spin" : "")} />
			</button>
			<button
				type="button"
				data-testid="review-open-settings"
				onClick={() => openSettings("review")}
				className={REVIEW_BTN_SECONDARY}
			>
				<SettingsIcon aria-hidden="true" className="size-3.5" />
				{t("Settings")}
			</button>
		</header>
	);

	return (
		<div className="relative h-dvh min-w-0 overflow-y-auto" data-testid="review-page">
			{/* Window-drag strip first in DOM (same mask law as the other pages). */}
			<div className="lh-drag pointer-events-none absolute inset-x-0 top-0 h-13" aria-hidden="true" />
			<div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 pb-14 pt-4 sm:px-6">
				{header}
				{!mounted || (!state && loading) ? (
					<div role="status" data-testid="review-loading" className="flex items-center gap-2 px-1 py-10 font-ui text-sm text-muted-foreground">
						<LoaderCircleIcon aria-hidden="true" className="size-4 animate-spin" />
						{t("Loading review…")}
					</div>
				) : !state ? (
					<div role="alert" data-testid="review-load-error" className="flex flex-wrap items-center gap-3 rounded-lg border border-error/40 px-3 py-2.5 text-sm text-error">
						<CircleAlertIcon aria-hidden="true" className="size-4 shrink-0" />
						<span className="min-w-0 flex-1">
							{t("Couldn't load your review plan.")}
							{error ? <span className="ml-1 text-muted-foreground">({error})</span> : null}
						</span>
						<button type="button" onClick={() => void refresh()} className={REVIEW_BTN_SECONDARY}>
							{t("Retry")}
						</button>
					</div>
				) : (
					<>
						{opError && (
							<div role="alert" data-testid="review-error" className="flex items-start gap-2 rounded-lg border border-error/40 bg-error/5 px-3 py-2 text-xs text-error">
								<CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
								<span className="min-w-0 flex-1 break-words">{opError}</span>
								<button type="button" aria-label={t("Dismiss")} onClick={() => setOpError(null)} className="shrink-0 rounded-sm p-0.5 hover:bg-error/10">
									<XIcon aria-hidden="true" className="size-3.5" />
								</button>
							</div>
						)}
						{completion && (
							<div role="status" data-testid="review-completion" className="flex items-start gap-2 rounded-lg border border-primary/40 bg-primary/5 px-3 py-2 text-xs text-foreground">
								<CheckIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-primary" />
								<span className="min-w-0 flex-1 break-words">
									{t("Review completed · {title} · Next review: {date}", { title: completion.title, date: completion.nextDueDay })}
								</span>
								<button type="button" aria-label={t("Dismiss")} onClick={() => setCompletion(null)} className="shrink-0 rounded-sm p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground">
									<XIcon aria-hidden="true" className="size-3.5" />
								</button>
							</div>
						)}

						<div className="grid grid-cols-2 gap-2 sm:grid-cols-3" data-testid="review-stats">
							<div className={`${REVIEW_CARD} px-3 py-2.5`} data-testid="review-stat-due">
								<p className="font-ui text-[11px] uppercase tracking-wider text-muted-foreground">{t("Due today")}</p>
								<p className="mt-0.5 font-ui text-2xl tabular-nums leading-tight">{dueCount}</p>
								<p className="font-ui text-[11px] text-muted-foreground">{t("including overdue")}</p>
							</div>
							<div className={`${REVIEW_CARD} px-3 py-2.5`} data-testid="review-stat-overdue">
								<p className="font-ui text-[11px] uppercase tracking-wider text-muted-foreground">{t("Overdue")}</p>
								<p className={"mt-0.5 font-ui text-2xl tabular-nums leading-tight " + (overdueCount > 0 ? "text-error" : "")}>{overdueCount}</p>
								<p className="font-ui text-[11px] text-muted-foreground">{t("from earlier days")}</p>
							</div>
							<div className={`${REVIEW_CARD} col-span-2 px-3 py-2.5 sm:col-span-1`} data-testid="review-stat-next">
								<p className="flex items-center gap-1 font-ui text-[11px] uppercase tracking-wider text-muted-foreground">
									<AlarmClockIcon aria-hidden="true" className="size-3" />
									{t("Next reminder")}
								</p>
								<p className="mt-0.5 truncate font-ui text-sm font-medium tabular-nums" data-testid="review-next-reminder">
									{nextReminder ? nextReminder.when : t("Off")}
								</p>
								<p className="font-ui text-[11px] text-muted-foreground">
									{nextReminder ? nextReminder.hint : t("Reminders are turned off")}
								</p>
							</div>
						</div>

						<div className="grid gap-4 xl:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
							<div className="flex min-w-0 flex-col gap-4">
								<ReviewCalendar items={state.items} today={today} selected={day} onSelect={setSelectedDay} />

								<section className={`${REVIEW_CARD} p-3`} aria-label={t("Reminder settings")} data-testid="review-reminder-settings">
									<div className="mb-2 flex items-center gap-2">
										<BellIcon aria-hidden="true" className="size-3.5 text-primary" />
										<h2 className="font-ui text-sm font-medium">{t("Reminder settings")}</h2>
									</div>
									{reminderDraft && (
										<div className="flex flex-col gap-2">
											<div className="flex items-center justify-between gap-3">
												<span className="font-ui text-xs text-foreground">{t("Daily reminder")}</span>
												<Toggle
													checked={reminderDraft.reminderEnabled}
													label={t("Daily reminder")}
													onChange={(next) => updateReminder({ reminderEnabled: next })}
												/>
											</div>
											<label className="flex items-center justify-between gap-3 font-ui text-xs text-foreground">
												<span>{t("Reminder time")}</span>
												<input
													type="time"
													step={60}
													data-testid="review-reminder-time"
													aria-label={t("Reminder time")}
													value={reminderDraft.reminderTime}
													onChange={(event) => {
														const value = event.target.value;
														if (/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) updateReminder({ reminderTime: value });
													}}
													className={`${REVIEW_INPUT} w-[7.5rem] tabular-nums`}
												/>
											</label>
											<p className="font-ui text-[11px] leading-snug text-muted-foreground">
												{t("Reminders use local time. Turning reminders off also pauses snoozed items. The desktop app must be running (including minimized to tray) to show system notifications; a browser shows them in the app only.")}
											</p>
											<div className="flex flex-wrap items-center gap-2">
												<button
													type="button"
													data-testid="review-reminder-save"
													onClick={() => void saveReminder()}
													disabled={!reminderDirty || savingReminder}
													className={REVIEW_BTN_PRIMARY}
												>
													{savingReminder && <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />}
													{t("Save reminder settings")}
												</button>
												<button type="button" data-testid="review-open-settings-more" onClick={() => openSettings("review")} className={REVIEW_BTN_GHOST}>
													{t("All study & review settings")}
												</button>
											</div>
											{reminderSaved && (
												<p role="status" data-testid="review-reminder-saved" className="font-ui text-[11px] text-primary">
													{t("Reminder settings saved.")}
												</p>
											)}
											<button type="button" data-testid="review-export-ics" onClick={exportIcs} className={REVIEW_BTN_GHOST}>
												<DownloadIcon aria-hidden="true" className="size-3.5" />
												{t("Export .ics")}
											</button>
										</div>
									)}
								</section>
							</div>

							<div className="flex min-w-0 flex-col gap-4">
								<section className={`${REVIEW_CARD} flex min-w-0 flex-col p-4`} aria-label={t("Tasks")} data-testid="review-tasks">
									<div className="mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
										<h2 className="font-title text-xl tracking-tight" data-testid="review-tasks-title">
											{day === today ? t("Today") : formatLongDate(day, locale)}
										</h2>
										<span className="font-ui text-[11px] text-muted-foreground">
											{day === today && overdueCount > 0 ? t("including overdue items") : t("{count} due", { count: tasks.length })}
										</span>
									</div>
									{tasks.length === 0 ? (
										<p data-testid="review-tasks-empty" className="rounded-lg border border-dashed border-border/80 px-3 py-6 text-center font-ui text-xs text-muted-foreground">
											{day === today
												? t("Nothing is due today. Add a knowledge point below, or come back at your next reminder.")
												: t("Nothing is scheduled for this day.")}
										</p>
									) : (
										<ul className="flex flex-col gap-2" data-testid="review-task-list">
											{tasks.map((item) => {
												const dueDay = reviewDueDayOf(item);
												const overdue = dueDay < today;
												const snoozeMs = item.snoozeUntil ? Date.parse(item.snoozeUntil) : null;
												const snoozed = snoozeMs != null && Number.isFinite(snoozeMs);
												const lastReview = [...(item.history ?? [])].at(-1)?.at;
												const lastDay = lastReview ? localDateOfIso(lastReview) : null;
												const busy = opBusy === item.id;
												const hasSession = activeSessionByItem.has(item.id);
												const count = studySettings ? effectivePerPointCount(item, studySettings) : null;
												const difficulty = studySettings ? effectiveDifficulty(item, studySettings) : "adaptive";
												return (
													<li key={item.id} data-testid={`review-task-${item.id}`} className="rounded-lg border border-border/70 bg-background/60 p-3">
														<div className="flex flex-wrap items-start gap-x-2 gap-y-1">
															<h3 className="min-w-0 flex-1 break-words font-prose text-[length:var(--lh-prose-size)] font-medium leading-snug">{item.title}</h3>
															{overdue && (
																<span className="shrink-0 rounded-full bg-error/15 px-2 py-0.5 font-ui text-[10px] font-semibold uppercase tracking-wider text-error">
																	{t("Overdue")}
																</span>
															)}
															{snoozed && (
																<span data-testid={`review-snoozed-${item.id}`} className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 font-ui text-[10px] text-primary">
																	{snoozeMs! > now ? t("Snoozed until {time}", { time: formatTimeOfDay(snoozeMs!) }) : t("Snoozed")}
																</span>
															)}
														</div>
														<div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-ui text-[11px] text-muted-foreground">
															<span className={overdue ? "text-error" : ""} data-testid={`review-due-label-${item.id}`}>
																{dueDay < today
																	? t("Overdue by {count} days", { count: Math.max(1, daysBetween(dueDay, today)) })
																	: dueDay === today
																		? t("Due today")
																		: t("Due {date}", { date: formatLongDate(dueDay, locale) })}
															</span>
															<span>
																{lastDay ? t("Last reviewed {date}", { date: formatLongDate(lastDay, locale) }) : t("Not reviewed yet")}
															</span>
															{count != null && <span>{t("{count} questions", { count })}</span>}
															<span>{difficultyLabel(t, difficulty)}</span>
														</div>
														<div className="mt-2 flex flex-wrap items-center gap-1.5">
															<button
																type="button"
																data-testid={`review-start-${item.id}`}
																disabled={busy}
																onClick={() => setStartItem(item)}
																className={REVIEW_BTN_PRIMARY}
															>
																<PlayIcon aria-hidden="true" className="size-3.5" />
																{hasSession ? t("Continue review") : t("Start review")}
															</button>
															{hasSession && (
																<button
																	type="button"
																	data-testid={`review-finish-${item.id}`}
																	disabled={busy}
																	onClick={() => void finishSelfRate(item)}
																	className={REVIEW_BTN_SECONDARY}
																>
																	<CheckIcon aria-hidden="true" className="size-3.5" />
																	{t("Finish & self-rate")}
																</button>
															)}
															<button type="button" data-testid={`review-snooze-10-${item.id}`} disabled={busy} onClick={() => snooze(item, 10)} className={REVIEW_BTN_SECONDARY}>
																{t("Snooze 10 minutes")}
															</button>
															<button type="button" data-testid={`review-snooze-60-${item.id}`} disabled={busy} onClick={() => snooze(item, 60)} className={REVIEW_BTN_SECONDARY}>
																{t("Snooze 1 hour")}
															</button>
															<button type="button" data-testid={`review-tomorrow-${item.id}`} disabled={busy} onClick={() => remindTomorrow(item)} className={REVIEW_BTN_SECONDARY}>
																{t("Remind tomorrow")}
															</button>
															<button type="button" data-testid={`review-item-settings-${item.id}`} disabled={busy} onClick={() => setSettingsItem(item)} className={REVIEW_BTN_GHOST}>
																<SlidersHorizontalIcon aria-hidden="true" className="size-3.5" />
																{t("Quiz settings")}
															</button>
															<button type="button" data-testid={`review-pause-${item.id}`} disabled={busy} onClick={() => setSuspended(item, true)} className={REVIEW_BTN_GHOST}>
																<PauseIcon aria-hidden="true" className="size-3.5" />
																{t("Pause")}
															</button>
															<button type="button" data-testid={`review-remove-${item.id}`} disabled={busy} onClick={() => setRemoveTarget(item)} className={REVIEW_BTN_GHOST}>
																<Trash2Icon aria-hidden="true" className="size-3.5" />
																{t("Remove")}
															</button>
															{busy && <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin text-muted-foreground" />}
														</div>
													</li>
												);
											})}
										</ul>
									)}
									{completedMarks.length > 0 && (
										<div className="mt-3 border-t border-border/60 pt-2" data-testid="review-completed-list">
											<p className="mb-1 font-ui text-[11px] uppercase tracking-wider text-muted-foreground">{t("Completed")}</p>
											<ul className="flex flex-col gap-1">
												{completedMarks.map((mark, index) => (
													<li key={`${mark.itemId}:${mark.at}:${index}`} data-testid="review-completed-row" className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md bg-primary/5 px-2 py-1 font-ui text-[11px]">
														<CheckIcon aria-hidden="true" className="size-3 shrink-0 text-primary" />
														<span className="min-w-0 flex-1 truncate text-foreground">{mark.title}</span>
														<span className="text-muted-foreground">{ratingLabel(t, mark.rating)}</span>
														<span className="tabular-nums text-muted-foreground">{formatTimeOfDay(Date.parse(mark.at))}</span>
													</li>
												))}
											</ul>
										</div>
									)}
								</section>

								<section className={`${REVIEW_CARD} flex min-w-0 flex-col p-4`} aria-label={t("All knowledge points")} data-testid="review-all-points">
									<div className="mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
										<h2 className="font-title text-xl tracking-tight">{t("All knowledge points")}</h2>
										<span className="font-ui text-[11px] text-muted-foreground">
											{t("{count} in the queue · {sources} not enrolled", { count: state.items.length, sources: unenrolledSources.length })}
										</span>
									</div>
									{state.items.length === 0 && unenrolledSources.length === 0 ? (
										<p data-testid="review-all-empty" className="rounded-lg border border-dashed border-border/80 px-3 py-6 text-center font-ui text-xs text-muted-foreground">
											{t("No knowledge points yet. Finish a learning session and extracted knowledge points will be enrolled here.")}
										</p>
									) : (
										<>
											{state.items.length > 0 && (
												<ul className="flex max-h-80 flex-col gap-1.5 overflow-y-auto pr-0.5" data-testid="review-all-list">
													{state.items.map((item) => {
														const dueDay = reviewDueDayOf(item);
														const busy = opBusy === item.id;
														return (
															<li key={item.id} data-testid={`review-all-item-${item.id}`} className={"flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-border/60 px-2 py-1.5 " + (item.suspended ? "opacity-70" : "bg-background/50")}>
																<span className="min-w-0 flex-1 break-words font-prose text-xs leading-snug">{item.title}</span>
																{item.suspended ? (
																	<span className="shrink-0 rounded-full bg-muted px-2 py-0.5 font-ui text-[10px] text-muted-foreground">{t("Paused")}</span>
																) : dueDay < today ? (
																	<span className="shrink-0 rounded-full bg-error/15 px-2 py-0.5 font-ui text-[10px] text-error">{t("Overdue")}</span>
																) : dueDay === today ? (
																	<span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 font-ui text-[10px] text-primary">{t("Due today")}</span>
																) : (
																	<span className="shrink-0 font-ui text-[10px] tabular-nums text-muted-foreground">{formatLongDate(dueDay, locale)}</span>
																)}
																<span className="flex shrink-0 items-center gap-0.5">
																	{!item.suspended && (
																		<button type="button" data-testid={`review-all-start-${item.id}`} disabled={busy} onClick={() => setStartItem(item)} aria-label={t("Start review: {title}", { title: item.title })} className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50">
																			<PlayIcon aria-hidden="true" className="size-3.5" />
																		</button>
																	)}
																	<button
																		type="button"
																		data-testid={`review-all-pause-${item.id}`}
																		disabled={busy}
																		onClick={() => setSuspended(item, !item.suspended)}
																		aria-label={item.suspended ? t("Resume review: {title}", { title: item.title }) : t("Pause review: {title}", { title: item.title })}
																		className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
																	>
																		{item.suspended ? <PlayIcon aria-hidden="true" className="size-3.5" /> : <PauseIcon aria-hidden="true" className="size-3.5" />}
																	</button>
																	<button
																		type="button"
																		data-testid={`review-all-settings-${item.id}`}
																		disabled={busy}
																		onClick={() => setSettingsItem(item)}
																		aria-label={t("Quiz settings for {title}", { title: item.title })}
																		className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
																	>
																		<SlidersHorizontalIcon aria-hidden="true" className="size-3.5" />
																	</button>
																	<button
																		type="button"
																		data-testid={`review-all-remove-${item.id}`}
																		disabled={busy}
																		onClick={() => setRemoveTarget(item)}
																		aria-label={t("Remove review item: {title}", { title: item.title })}
																		className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-error disabled:opacity-50"
																	>
																		<Trash2Icon aria-hidden="true" className="size-3.5" />
																	</button>
																</span>
															</li>
														);
													})}
												</ul>
											)}
											{unenrolledSources.length > 0 && (
												<div className="mt-3 border-t border-border/60 pt-2" data-testid="review-unenrolled">
													<p className="mb-1 font-ui text-[11px] uppercase tracking-wider text-muted-foreground">{t("Sources not in the queue")}</p>
													<ul className="flex max-h-64 flex-col gap-1.5 overflow-y-auto pr-0.5">
														{unenrolledSources.map((source) => (
															<li key={source.id} data-testid={`review-source-${source.id}`} className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-dashed border-border/70 px-2 py-1.5">
																<span className="min-w-0 flex-1 break-words font-prose text-xs leading-snug">{source.title || source.sourceId}</span>
																<button
																	type="button"
																	data-testid={`review-source-add-${source.id}`}
																	disabled={opBusy === source.id}
																	onClick={() => void addSource(source)}
																	className={REVIEW_BTN_SECONDARY}
																>
																	{opBusy === source.id ? <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" /> : <PlusIcon aria-hidden="true" className="size-3.5" />}
																	{t("Add to review")}
																</button>
															</li>
														))}
													</ul>
												</div>
											)}
										</>
									)}
								</section>
							</div>
						</div>
					</>
				)}
			</div>

			<StartReviewDialog
				open={startItem !== null}
				item={startItem}
				settings={studySettings}
				onClose={() => setStartItem(null)}
				onStarted={handleStarted}
			/>
			<SelfRatingDialog
				open={ratingTarget !== null}
				target={ratingTarget}
				onClose={() => setRatingTarget(null)}
				onRated={({ nextDueDay }) => {
					if (ratingTarget) setCompletion({ title: ratingTarget.item.title, nextDueDay });
					void refresh();
				}}
			/>
			<ItemSettingsDialog
				open={settingsItem !== null}
				item={settingsItem}
				settings={studySettings}
				onClose={() => setSettingsItem(null)}
				onSaved={() => {
					setSettingsItem(null);
					announceChanged();
					void refresh();
				}}
			/>
			<ReviewDialog
				open={removeTarget !== null}
				title={t("Remove knowledge point?")}
				onClose={() => { if (opBusy === null) setRemoveTarget(null); }}
				testid="remove-review-dialog"
				widthClass="max-w-md"
			>
				{removeTarget && (
					<div data-testid="remove-review-body">
						<DialogHeader title={t("Remove knowledge point?")} subtitle={removeTarget.title} onClose={() => { if (opBusy === null) setRemoveTarget(null); }} />
						<p className="font-ui text-xs leading-relaxed text-muted-foreground">
							{t("It leaves the review queue together with its review history. The source knowledge point is kept, and you can add it back from the list later.")}
						</p>
						<div className="mt-4 flex flex-wrap justify-end gap-2">
							<button type="button" data-testid="remove-review-cancel" onClick={() => setRemoveTarget(null)} disabled={opBusy !== null} className={REVIEW_BTN_SECONDARY}>
								{t("Cancel")}
							</button>
							<button
								type="button"
								data-testid="remove-review-confirm"
								disabled={opBusy !== null}
								onClick={() => {
									const target = removeTarget;
									if (!target) return;
									setRemoveTarget(null);
									void removeItem(target);
								}}
								className={REVIEW_BTN_DANGER}
							>
								<Trash2Icon aria-hidden="true" className="size-3.5" />
								{t("Remove")}
							</button>
						</div>
					</div>
				)}
			</ReviewDialog>
		</div>
	);
}

