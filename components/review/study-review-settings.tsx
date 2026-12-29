"use client";

/**
 * Settings → "Study & review" (SPEC §1.1–1.3 / §6.1): quiz defaults, review
 * defaults, per-knowledge-point overrides, Electron device options (close to
 * tray / launch at login), test notification, and the sync/limits notes.
 *
 * The section loads GET /api/review/state itself (the dialog may open before
 * the provider's first fetch resolves), saves through PUT /api/review/settings
 * with the full normalized payload, and dispatches `lh:review-changed` so the
 * provider + sync layer pick the change up. `initial` is the SSR/test seam.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CircleAlertIcon, LoaderCircleIcon, RotateCcwIcon } from "lucide-react";
import {
	DAILY_NEW_LIMIT_RANGE,
	OVERRIDE_COUNT_RANGE,
	QUIZ_LIMITS,
	REVIEW_CHANGED_EVENT,
	REVIEW_DIFFICULTIES,
	normalizeReviewSettings,
	type ReviewDifficulty,
	type ReviewItem,
	type ReviewOverride,
	type ReviewQuizPrefs,
	type ReviewSettings,
} from "@/src/core";
import { useT } from "@/lib/i18n/react.tsx";
import type { ReviewDevicePrefs } from "@/types/review-desktop";
import { SettingsGroup, SettingsRow, SettingsSection, Toggle } from "@/components/settings/controls.tsx";
import { fetchReviewState, reviewErrorMessage, saveReviewSettings } from "./api";
import { REVIEW_BTN_PRIMARY, REVIEW_BTN_SECONDARY, REVIEW_INPUT, difficultyHint, difficultyLabel } from "./ui";

function announceChanged() {
	try {
		window.dispatchEvent(new CustomEvent(REVIEW_CHANGED_EVENT));
	} catch {
		/* no window in isolated renders */
	}
}

function range(min: number, max: number): number[] {
	return Array.from({ length: max - min + 1 }, (_, index) => min + index);
}

function bridgeNow() {
	try {
		return typeof window !== "undefined" ? window.lh?.review : undefined;
	} catch {
		return undefined;
	}
}

function ControlSelect({
	label,
	value,
	onChange,
	testid,
	disabled,
	children,
}: {
	label: string;
	value: string;
	onChange: (value: string) => void;
	testid?: string;
	disabled?: boolean;
	children: React.ReactNode;
}) {
	return (
		<select
			aria-label={label}
			data-testid={testid}
			value={value}
			disabled={disabled}
			onChange={(event) => onChange(event.target.value)}
			className={`${REVIEW_INPUT} w-auto max-w-[11rem] cursor-pointer disabled:cursor-not-allowed disabled:opacity-50`}
		>
			{children}
		</select>
	);
}

export function StudyReviewSettings({
	initial,
}: {
	/** Preloaded state (SSR/tests); when absent the section fetches itself. */
	initial?: { items: ReviewItem[]; settings: ReviewSettings };
} = {}) {
	const t = useT();
	const [draft, setDraft] = useState<ReviewSettings | null>(initial ? normalizeReviewSettings(initial.settings) : null);
	const [saved, setSaved] = useState<ReviewSettings | null>(initial ? normalizeReviewSettings(initial.settings) : null);
	const [items, setItems] = useState<ReviewItem[]>(initial?.items ?? []);
	const [loading, setLoading] = useState(!initial);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [savedNotice, setSavedNotice] = useState(false);
	const [device, setDevice] = useState<ReviewDevicePrefs | null>(null);
	const [deviceAvailable, setDeviceAvailable] = useState(false);
	const [deviceBusy, setDeviceBusy] = useState<keyof ReviewDevicePrefs | null>(null);
	const [deviceError, setDeviceError] = useState<string | null>(null);
	const [testState, setTestState] = useState<"idle" | "sending" | "sent" | "failed">("idle");
	const [testError, setTestError] = useState<string | null>(null);
	const hadInitial = useRef(initial !== undefined);

	const load = useCallback(async () => {
		setLoading(true);
		setLoadError(null);
		try {
			const state = await fetchReviewState();
			const normalized = normalizeReviewSettings(state.settings);
			setDraft(normalized);
			setSaved(normalized);
			setItems(state.items);
		} catch (caught) {
			setLoadError(reviewErrorMessage(caught));
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		if (hadInitial.current) return;
		void load();
	}, [load]);

	// Device bridge (Electron only): prefs load once; changes apply immediately.
	useEffect(() => {
		let alive = true;
		const bridge = bridgeNow();
		if (!bridge || typeof bridge.getDevicePrefs !== "function") {
			setDeviceAvailable(false);
			return;
		}
		setDeviceAvailable(true);
		void bridge
			.getDevicePrefs()
			.then((prefs) => {
				if (alive) setDevice(prefs);
			})
			.catch(() => {
				if (alive) setDeviceError(t("Couldn't read the device settings."));
			});
		return () => {
			alive = false;
		};
	}, [t]);

	const dirty = useMemo(() => !!draft && !!saved && JSON.stringify(draft) !== JSON.stringify(saved), [draft, saved]);
	const overrideIds = useMemo(() => (draft ? Object.keys(draft.overrides).sort() : []), [draft]);
	const titleOf = useCallback((itemId: string) => items.find((item) => item.id === itemId)?.title ?? itemId, [items]);

	const setQuiz = (patch: Partial<ReviewQuizPrefs>) => {
		setDraft((previous) => (previous ? normalizeReviewSettings({ ...previous, quiz: { ...previous.quiz, ...patch } }) : previous));
		setSavedNotice(false);
	};
	const setReview = (patch: Partial<ReviewSettings["review"]>) => {
		setDraft((previous) => (previous ? normalizeReviewSettings({ ...previous, review: { ...previous.review, ...patch } }) : previous));
		setSavedNotice(false);
	};
	const setOverride = (itemId: string, patch: { questionCount?: number | null; difficulty?: ReviewDifficulty | null }) => {
		setDraft((previous) => {
			if (!previous) return previous;
			const overrides: Record<string, ReviewOverride> = { ...previous.overrides };
			const current: ReviewOverride = { ...(overrides[itemId] ?? {}) };
			if (patch.questionCount === null) delete current.questionCount;
			else if (patch.questionCount !== undefined) current.questionCount = patch.questionCount;
			if (patch.difficulty === null) delete current.difficulty;
			else if (patch.difficulty !== undefined) current.difficulty = patch.difficulty;
			if (current.questionCount === undefined && current.difficulty === undefined) delete overrides[itemId];
			else overrides[itemId] = current;
			return { ...previous, overrides };
		});
		setSavedNotice(false);
	};

	async function save() {
		if (!draft || !saved || saving || !dirty) return;
		setSaving(true);
		setSaveError(null);
		setSavedNotice(false);
		try {
			const normalized = normalizeReviewSettings(draft);
			const stored = normalizeReviewSettings(await saveReviewSettings(normalized));
			setDraft(stored);
			setSaved(stored);
			setSavedNotice(true);
			announceChanged();
		} catch (caught) {
			setSaveError(reviewErrorMessage(caught));
		} finally {
			setSaving(false);
		}
	}

	async function changeDevice(key: keyof ReviewDevicePrefs, next: boolean) {
		const bridge = bridgeNow();
		if (!bridge || deviceBusy) return;
		setDeviceBusy(key);
		setDeviceError(null);
		try {
			const stored = await bridge.setDevicePrefs({ [key]: next });
			setDevice(stored);
		} catch {
			setDeviceError(t("Couldn't update the device settings."));
		} finally {
			setDeviceBusy(null);
		}
	}

	async function sendTestNotification() {
		const bridge = bridgeNow();
		if (!bridge || testState === "sending") return;
		setTestState("sending");
		setTestError(null);
		try {
			const result = await bridge.notify({
				title: t("Test notification"),
				body: t("If you can see this, review reminders will be delivered on this device."),
				kind: "digest",
			});
			if (result?.ok) setTestState("sent");
			else {
				setTestState("failed");
				setTestError(result?.reason ?? "");
			}
		} catch {
			setTestState("failed");
			setTestError("");
		}
	}

	if (loading) {
		return (
			<SettingsSection title={t("Study & review")} testid="section-review">
				<p role="status" data-testid="review-settings-loading" className="flex items-center gap-2 font-ui text-xs text-muted-foreground">
					<LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />
					{t("Loading study & review settings…")}
				</p>
			</SettingsSection>
		);
	}

	if (loadError || !draft || !saved) {
		return (
			<SettingsSection title={t("Study & review")} testid="section-review">
				<div role="alert" data-testid="review-settings-load-error" className="flex flex-wrap items-center gap-2 rounded-sm border border-error/40 px-3 py-2 text-xs text-error">
					<CircleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
					<span className="min-w-0 flex-1">
						{t("Couldn't load study & review settings.")}
						{loadError ? ` (${loadError})` : ""}
					</span>
					<button type="button" data-testid="review-settings-retry" onClick={() => void load()} className={REVIEW_BTN_SECONDARY}>
						{t("Retry")}
					</button>
				</div>
			</SettingsSection>
		);
	}

	return (
		<SettingsSection title={t("Study & review")} hint={t("Question defaults and review plans sync with your account. Device options stay on this device.")} testid="section-review">
			<SettingsGroup label={t("Quiz defaults")} testid="group-review-quiz">
				<SettingsRow
					label={t("Default difficulty")}
					hint={t("Used when neither this session nor a knowledge-point override picks a difficulty.")}
					testid="review-default-difficulty-row"
				>
					<ControlSelect label={t("Default difficulty")} value={draft.quiz.difficulty} onChange={(raw) => { if ((REVIEW_DIFFICULTIES as readonly string[]).includes(raw)) setQuiz({ difficulty: raw as ReviewDifficulty }); }} testid="review-default-difficulty">
						{REVIEW_DIFFICULTIES.map((difficulty) => (
							<option key={difficulty} value={difficulty}>{difficultyLabel(t, difficulty)}</option>
						))}
					</ControlSelect>
				</SettingsRow>
				<p className="-mt-1 pl-0 font-ui text-[11px] text-muted-foreground/80">{difficultyHint(t, draft.quiz.difficulty)}</p>
				<SettingsRow label={t("Default probe questions")} hint={t("Diagnostic questions before the learning plan; a session can override it.")} testid="review-probe-row">
					<ControlSelect label={t("Default probe questions")} value={String(draft.quiz.probeCount)} onChange={(raw) => setQuiz({ probeCount: Number.parseInt(raw, 10) })} testid="review-default-probe">
						{range(QUIZ_LIMITS.probeCount[0], QUIZ_LIMITS.probeCount[1]).map((count) => (
							<option key={count} value={count}>{t("{count} questions", { count })}</option>
						))}
					</ControlSelect>
				</SettingsRow>
				<SettingsRow label={t("Check questions per step")} hint={t("Question count after each explanation; 1 by default.")} testid="review-check-row">
					<ControlSelect label={t("Check questions per step")} value={String(draft.quiz.checkCount)} onChange={(raw) => setQuiz({ checkCount: Number.parseInt(raw, 10) })} testid="review-default-check">
						{range(QUIZ_LIMITS.checkCount[0], QUIZ_LIMITS.checkCount[1]).map((count) => (
							<option key={count} value={count}>{t("{count} questions", { count })}</option>
						))}
					</ControlSelect>
				</SettingsRow>
				<SettingsRow label={t("Questions per knowledge point")} hint={t("Used for practice with picked knowledge points and for review sessions.")} testid="review-per-point-row">
					<ControlSelect label={t("Questions per knowledge point")} value={String(draft.quiz.perPointCount)} onChange={(raw) => setQuiz({ perPointCount: Number.parseInt(raw, 10) })} testid="review-default-per-point">
						{range(QUIZ_LIMITS.perPointCount[0], QUIZ_LIMITS.perPointCount[1]).map((count) => (
							<option key={count} value={count}>{t("{count} questions", { count })}</option>
						))}
					</ControlSelect>
				</SettingsRow>
				<SettingsRow label={t("Free practice questions")} hint={t("Total questions for a practice session without picked knowledge points.")} testid="review-practice-row">
					<ControlSelect label={t("Free practice questions")} value={String(draft.quiz.practiceCount)} onChange={(raw) => setQuiz({ practiceCount: Number.parseInt(raw, 10) })} testid="review-default-practice">
						{range(QUIZ_LIMITS.practiceCount[0], QUIZ_LIMITS.practiceCount[1]).map((count) => (
							<option key={count} value={count}>{t("{count} questions", { count })}</option>
						))}
					</ControlSelect>
				</SettingsRow>
				<p className="font-ui text-[11px] leading-snug text-muted-foreground/80">
					{t("Probe and check counts use the global or this-session setting; per-knowledge-point overrides apply to practice and review.")}
				</p>
			</SettingsGroup>

			<SettingsGroup label={t("Review defaults")} testid="group-review-review">
				<SettingsRow
					label={t("Auto-enroll new knowledge points")}
					hint={t("New knowledge points enter the queue the next day. Turning this off keeps existing items; re-enabling spreads existing points across the next seven days.")}
					testid="review-auto-enroll-row"
				>
					<Toggle checked={draft.review.autoEnroll} label={t("Auto-enroll new knowledge points")} onChange={(next) => setReview({ autoEnroll: next })} />
				</SettingsRow>
				<SettingsRow label={t("Daily new-task limit")} hint={t("Caps how many new knowledge points enter the queue per day (1–100).")} testid="review-daily-limit-row">
					<ControlSelect label={t("Daily new-task limit")} value={String(draft.review.dailyNewLimit)} onChange={(raw) => setReview({ dailyNewLimit: Number.parseInt(raw, 10) })} testid="review-daily-limit">
						{range(DAILY_NEW_LIMIT_RANGE[0], DAILY_NEW_LIMIT_RANGE[1]).map((limit) => (
							<option key={limit} value={limit}>{limit}</option>
						))}
					</ControlSelect>
				</SettingsRow>
				<SettingsRow label={t("Daily reminder")} hint={t("One summary a day at the reminder time, only when something is due. Turning this off also pauses snoozed items until reminders are back on.")} testid="review-reminder-row">
					<Toggle checked={draft.review.reminderEnabled} label={t("Daily reminder")} onChange={(next) => setReview({ reminderEnabled: next })} />
				</SettingsRow>
				<SettingsRow label={t("Reminder time")} hint={t("Local time, 24-hour clock. Default 20:00.")} testid="review-reminder-time-row">
					<input
						type="time"
						step={60}
						aria-label={t("Reminder time")}
						data-testid="review-settings-reminder-time"
						value={draft.review.reminderTime}
						onChange={(event) => {
							const value = event.target.value;
							if (/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) setReview({ reminderTime: value });
						}}
						className={`${REVIEW_INPUT} w-[7.5rem] tabular-nums`}
					/>
				</SettingsRow>
				{deviceAvailable ? (
					<SettingsRow label={t("Test notification")} hint={t("Shows a native notification now to confirm delivery on this device.")} testid="review-test-notification-row">
						<div className="flex flex-wrap items-center justify-end gap-2">
							<button type="button" data-testid="review-test-notification" onClick={() => void sendTestNotification()} disabled={testState === "sending"} className={REVIEW_BTN_SECONDARY}>
								{testState === "sending" && <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />}
								{t("Send test notification")}
							</button>
							{testState === "sent" && <span role="status" data-testid="review-test-notification-sent" className="font-ui text-[11px] text-primary">{t("Test notification sent.")}</span>}
							{testState === "failed" && <span role="status" data-testid="review-test-notification-failed" className="font-ui text-[11px] text-error">{t("Notifications are not available right now.")}{testError ? ` (${testError})` : ""}</span>}
						</div>
					</SettingsRow>
				) : (
					<p data-testid="review-notifications-unavailable" className="font-ui text-[11px] leading-snug text-muted-foreground/80">
						{t("System notifications are available in the desktop app. In a browser, reviews are shown in the app only.")}
					</p>
				)}
			</SettingsGroup>

			<SettingsGroup label={t("Per-knowledge-point overrides")} testid="group-review-overrides">
				{overrideIds.length === 0 ? (
					<p data-testid="review-overrides-empty" className="font-ui text-[11px] leading-snug text-muted-foreground/80">
						{t("No per-knowledge-point overrides yet. Set them from a task's quiz settings on the review page.")}
					</p>
				) : (
					<div className="flex flex-col gap-2" data-testid="review-overrides-list">
						{overrideIds.map((itemId) => {
							const override = draft.overrides[itemId] ?? {};
							return (
								<div key={itemId} data-testid={`review-override-${itemId}`} className="flex flex-wrap items-center gap-2 rounded-md border border-border/60 px-2.5 py-2">
									<span className="min-w-0 flex-1 break-words font-prose text-xs">{titleOf(itemId)}</span>
									<ControlSelect label={t("Questions per review")} value={override.questionCount != null ? String(override.questionCount) : ""} onChange={(raw) => setOverride(itemId, { questionCount: raw ? Number.parseInt(raw, 10) : null })} testid={`review-override-count-${itemId}`}>
										<option value="">{t("Default ({count})", { count: draft.quiz.perPointCount })}</option>
										{range(OVERRIDE_COUNT_RANGE[0], OVERRIDE_COUNT_RANGE[1]).map((count) => (
											<option key={count} value={count}>{t("{count} questions", { count })}</option>
										))}
									</ControlSelect>
									<ControlSelect label={t("Difficulty")} value={override.difficulty ?? ""} onChange={(raw) => setOverride(itemId, { difficulty: raw ? (raw as ReviewDifficulty) : null })} testid={`review-override-difficulty-${itemId}`}>
										<option value="">{t("Default ({difficulty})", { difficulty: difficultyLabel(t, draft.quiz.difficulty) })}</option>
										{REVIEW_DIFFICULTIES.map((difficulty) => (
											<option key={difficulty} value={difficulty}>{difficultyLabel(t, difficulty)}</option>
										))}
									</ControlSelect>
									<button
										type="button"
										data-testid={`review-override-clear-${itemId}`}
										aria-label={t("Clear override for {title}", { title: titleOf(itemId) })}
										onClick={() => setOverride(itemId, { questionCount: null, difficulty: null })}
										className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
									>
										<RotateCcwIcon aria-hidden="true" className="size-3.5" />
									</button>
								</div>
							);
						})}
					</div>
				)}
				<p className="font-ui text-[11px] leading-snug text-muted-foreground/80">
					{t("Overrides apply to practice and review. They only take effect after you save; the review page writes them too.")}
				</p>
			</SettingsGroup>

			{deviceAvailable && (
				<SettingsGroup label={t("Device")} testid="group-review-device">
					<SettingsRow label={t("Close window to tray")} hint={t("Closing the window keeps the app running in the tray so reminders can still fire.")} testid="review-close-to-tray-row">
						<Toggle checked={device?.closeToTray ?? true} disabled={!device || deviceBusy !== null} label={t("Close window to tray")} onChange={(next) => void changeDevice("closeToTray", next)} />
					</SettingsRow>
					<SettingsRow label={t("Launch at login")} hint={t("Start the app when you sign in to Windows. Off by default.")} testid="review-launch-at-login-row">
						<Toggle checked={device?.launchAtLogin ?? false} disabled={!device || deviceBusy !== null} label={t("Launch at login")} onChange={(next) => void changeDevice("launchAtLogin", next)} />
					</SettingsRow>
					{deviceError && <p role="alert" data-testid="review-device-error" className="font-ui text-[11px] text-error">{deviceError}</p>}
					<p className="font-ui text-[11px] leading-snug text-muted-foreground/80">
						{t("These options are stored on this device only. The tray menu can open the app or the review page and quit the app completely.")}
					</p>
				</SettingsGroup>
			)}

			<SettingsGroup label={t("Sync & limits")} testid="group-review-notes">
				<ul className="flex list-disc flex-col gap-1.5 pl-4 font-ui text-[11px] leading-relaxed text-muted-foreground">
					<li>{t("Quiz defaults, review defaults and per-knowledge-point overrides sync through your account. Device options and reminder delivery stay on this device.")}</li>
					<li>{t("Reminder summaries use the current interface language and are sent at most once per day. A snoozed item notifies once at its snooze time and then returns to the due list.")}</li>
					<li>{t("If the app is fully quit, system notifications cannot fire. The next launch catches up today's reminder when it is past the reminder time and something is due.")}</li>
					<li>{t("In a browser (not the desktop app), there are no system notifications; the review page and sidebar badge are the in-app reminder.")}</li>
					<li>{t("The existing Flashcards plugin keeps its own cards and is not part of this review queue.")}</li>
					<li>{t("Review sessions reuse practice chats: they ask open problems, not multiple-choice cards. Session settings are frozen when a session starts.")}</li>
					<li>{t("System calendar sync is not supported. The .ics export on the review page is a snapshot; export again after changes.")}</li>
					<li>{t("Per-device reminder marks (today's digest, notified snoozes) are local and never synced.")}</li>
				</ul>
			</SettingsGroup>

			<div className="flex flex-wrap items-center gap-2 pt-1">
				<button type="button" data-testid="review-settings-save" onClick={() => void save()} disabled={!dirty || saving} className={REVIEW_BTN_PRIMARY}>
					{saving && <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />}
					{t("Save study & review settings")}
				</button>
				{dirty && (
					<button
						type="button"
						data-testid="review-settings-discard"
						disabled={saving}
						onClick={() => {
							setDraft(saved);
							setSavedNotice(false);
							setSaveError(null);
						}}
						className={REVIEW_BTN_SECONDARY}
					>
						{t("Discard changes")}
					</button>
				)}
				{savedNotice && (
					<span role="status" data-testid="review-settings-saved" className="font-ui text-[11px] text-primary">
						{t("Saved.")}
					</span>
				)}
			</div>
			{saveError && (
				<p role="alert" data-testid="review-settings-save-error" className="flex items-start gap-1.5 rounded-sm border border-error/40 px-3 py-2 text-xs text-error">
					<CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
					<span className="min-w-0 break-words">
						{t("Couldn't save study & review settings.")}
						{saveError ? ` (${saveError})` : ""}
					</span>
				</p>
			)}
		</SettingsSection>
	);
}
