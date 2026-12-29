"use client";

/**
 * Session-level quiz overrides (SPEC §1.1 / §5.1): a compact "本次出题设置"
 * popover shared by Home and /chat/new. Every field starts at "follow
 * global/knowledge-point" (empty override) and can be reset. Only the fields
 * relevant to the current mode are sent; learn sends probe/check/difficulty,
 * practice with picks sends perPointCount/difficulty, practice without picks
 * sends practiceCount/difficulty, plugin kinds send nothing.
 */
import { useEffect, useId, useRef, useState } from "react";
import { RotateCcwIcon, SlidersHorizontalIcon, XIcon } from "lucide-react";
import {
	DEFAULT_QUIZ_PREFS,
	QUIZ_LIMITS,
	REVIEW_DIFFICULTIES,
	type ReviewDifficulty,
	type ReviewQuizPrefs,
	type StudyOverrides,
} from "@/src/core";
import { useT } from "@/lib/i18n/react.tsx";
import { useOptionalReview } from "./review-provider";
import { ReviewSelect, difficultyHint, difficultyLabel } from "./ui";

export type StudyKind = "teach" | "practice";

export interface StudyOverrideDraft {
	difficulty?: ReviewDifficulty;
	probeCount?: number;
	checkCount?: number;
	perPointCount?: number;
	practiceCount?: number;
}

const integer = (value: number | undefined, min: number, max: number): number | undefined =>
	typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : undefined;

/** The exact `studyOverrides` body for POST /api/chats (undefined = send none). */
export function buildStudyOverrides(kind: StudyKind | null, hasPicks: boolean, draft: StudyOverrideDraft): StudyOverrides | undefined {
	if (!kind) return undefined;
	const out: StudyOverrides = {};
	if (draft.difficulty && (REVIEW_DIFFICULTIES as readonly string[]).includes(draft.difficulty)) out.difficulty = draft.difficulty;
	if (kind === "teach") {
		const probe = integer(draft.probeCount, QUIZ_LIMITS.probeCount[0], QUIZ_LIMITS.probeCount[1]);
		const check = integer(draft.checkCount, QUIZ_LIMITS.checkCount[0], QUIZ_LIMITS.checkCount[1]);
		if (probe !== undefined) out.probeCount = probe;
		if (check !== undefined) out.checkCount = check;
	} else if (hasPicks) {
		const perPoint = integer(draft.perPointCount, QUIZ_LIMITS.perPointCount[0], QUIZ_LIMITS.perPointCount[1]);
		if (perPoint !== undefined) out.perPointCount = perPoint;
	} else {
		const practice = integer(draft.practiceCount, QUIZ_LIMITS.practiceCount[0], QUIZ_LIMITS.practiceCount[1]);
		if (practice !== undefined) out.practiceCount = practice;
	}
	return Object.keys(out).length ? out : undefined;
}

export function hasStudyOverride(kind: StudyKind | null, hasPicks: boolean, draft: StudyOverrideDraft): boolean {
	return buildStudyOverrides(kind, hasPicks, draft) !== undefined;
}

function range(min: number, max: number): number[] {
	return Array.from({ length: max - min + 1 }, (_, index) => min + index);
}

export function SessionStudyOverrides({
	kind,
	hasPicks,
	value,
	onChange,
	disabled,
	defaultsOverride,
}: {
	kind: StudyKind | null;
	hasPicks: boolean;
	value: StudyOverrideDraft;
	onChange: (next: StudyOverrideDraft) => void;
	disabled?: boolean;
	/** Test/preview seam; defaults to the provider's global quiz settings. */
	defaultsOverride?: ReviewQuizPrefs;
}) {
	const t = useT();
	const review = useOptionalReview();
	const defaults = defaultsOverride ?? review?.state?.settings.quiz ?? DEFAULT_QUIZ_PREFS;
	const [open, setOpen] = useState(false);
	// Horizontal offset that keeps the popover inside the viewport: left-0
	// aligns it with the trigger, then it slides left when it would overflow
	// the right edge (narrow browser windows with the sidebar open).
	const [shift, setShift] = useState(0);
	const wrapperRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const panelId = useId();
	const customized = hasStudyOverride(kind, hasPicks, value);

	useEffect(() => {
		if (!open) {
			setShift(0);
			return;
		}
		const place = () => {
			const trigger = triggerRef.current;
			if (!trigger) return;
			const rect = trigger.getBoundingClientRect();
			const width = Math.min(23 * 16, window.innerWidth - 40);
			const margin = 12;
			let next = 0;
			const overflowRight = rect.left + width - (window.innerWidth - margin);
			if (overflowRight > 0) next = -overflowRight;
			if (rect.left + next < margin) next = margin - rect.left;
			setShift(next);
		};
		place();
		window.addEventListener("resize", place);
		return () => window.removeEventListener("resize", place);
	}, [open]);

	useEffect(() => {
		if (!open) return;
		const onPointerDown = (event: PointerEvent) => {
			if (event.target instanceof Node && wrapperRef.current?.contains(event.target)) return;
			setOpen(false);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			setOpen(false);
			triggerRef.current?.focus();
			event.stopPropagation();
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [open]);

	if (!kind) return null;

	const setDifficulty = (raw: string) => {
		if (!raw) {
			const { difficulty: _removed, ...rest } = value;
			onChange(rest);
			return;
		}
		onChange({ ...value, difficulty: raw as ReviewDifficulty });
	};
	const setNumber = (key: "probeCount" | "checkCount" | "perPointCount" | "practiceCount", raw: string) => {
		if (!raw) {
			const next = { ...value };
			delete next[key];
			onChange(next);
			return;
		}
		const parsed = Number.parseInt(raw, 10);
		if (Number.isFinite(parsed)) onChange({ ...value, [key]: parsed });
	};
	const difficultyValue = value.difficulty ?? "";
	const effectiveDifficulty = value.difficulty ?? defaults.difficulty;
	const difficultyFirstLabel = hasPicks && kind === "practice" ? t("Follow knowledge-point or global") : t("Follow global");

	return (
		<div ref={wrapperRef} className="relative min-w-0">
			<button
				ref={triggerRef}
				type="button"
				disabled={disabled}
				data-testid="study-overrides-trigger"
				aria-expanded={open}
				aria-controls={open ? panelId : undefined}
				aria-haspopup="dialog"
				onClick={() => setOpen((current) => !current)}
				className={
					"flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1.5 font-ui text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 " +
					(customized || open
						? "border-primary/60 bg-primary/10 text-foreground"
						: "border-dashed border-border/80 bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground")
				}
			>
				<SlidersHorizontalIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
				<span className="min-w-0 truncate">{t("Quiz settings")}</span>
				{customized && (
					<span data-testid="study-overrides-custom" className="rounded-full bg-primary/15 px-1.5 py-0.5 font-ui text-[10px] uppercase tracking-wider text-primary">
						{t("Custom")}
					</span>
				)}
			</button>
			{open && (
				<div
					id={panelId}
					role="dialog"
					aria-label={t("This session's quiz settings")}
					data-testid="study-overrides-panel"
					style={{ left: shift }}
					className="absolute bottom-full z-40 mb-2 w-[min(23rem,calc(100vw-2.5rem))] rounded-xl border bg-card p-3 shadow-xl"
				>
					<div className="mb-2 flex items-start justify-between gap-2">
						<div className="min-w-0">
							<p className="font-ui text-xs font-medium text-foreground">{t("This session's quiz settings")}</p>
							<p className="mt-0.5 font-ui text-[11px] leading-snug text-muted-foreground">
								{t("Applies to this session only. Unset fields follow global defaults and per-knowledge-point overrides.")}
							</p>
						</div>
						<button
							type="button"
							data-testid="study-overrides-close"
							aria-label={t("Close quiz settings")}
							onClick={() => { setOpen(false); triggerRef.current?.focus(); }}
							className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						>
							<XIcon aria-hidden="true" className="size-3.5" />
						</button>
					</div>
					<div className="grid gap-2.5 sm:grid-cols-2">
						{kind === "teach" && (
							<>
								<ReviewSelect
									label={t("Probe questions")}
									value={value.probeCount != null ? String(value.probeCount) : ""}
									onChange={(raw) => setNumber("probeCount", raw)}
									testid="study-override-probe"
								>
									<option value="">{t("Follow global ({count})", { count: defaults.probeCount })}</option>
									{range(QUIZ_LIMITS.probeCount[0], QUIZ_LIMITS.probeCount[1]).map((count) => (
										<option key={count} value={count}>{t("{count} questions", { count })}</option>
									))}
								</ReviewSelect>
								<ReviewSelect
									label={t("Check questions per step")}
									value={value.checkCount != null ? String(value.checkCount) : ""}
									onChange={(raw) => setNumber("checkCount", raw)}
									testid="study-override-check"
								>
									<option value="">{t("Follow global ({count})", { count: defaults.checkCount })}</option>
									{range(QUIZ_LIMITS.checkCount[0], QUIZ_LIMITS.checkCount[1]).map((count) => (
										<option key={count} value={count}>{t("{count} questions", { count })}</option>
									))}
								</ReviewSelect>
							</>
						)}
						{kind === "practice" && hasPicks && (
							<ReviewSelect
								label={t("Questions per knowledge point")}
								value={value.perPointCount != null ? String(value.perPointCount) : ""}
								onChange={(raw) => setNumber("perPointCount", raw)}
								testid="study-override-per-point"
							>
								<option value="">{t("Follow knowledge-point or global settings")}</option>
								{range(QUIZ_LIMITS.perPointCount[0], QUIZ_LIMITS.perPointCount[1]).map((count) => (
									<option key={count} value={count}>{t("{count} questions", { count })}</option>
								))}
							</ReviewSelect>
						)}
						{kind === "practice" && !hasPicks && (
							<ReviewSelect
								label={t("Practice questions")}
								value={value.practiceCount != null ? String(value.practiceCount) : ""}
								onChange={(raw) => setNumber("practiceCount", raw)}
								testid="study-override-practice-count"
							>
								<option value="">{t("Follow global ({count})", { count: defaults.practiceCount })}</option>
								{range(QUIZ_LIMITS.practiceCount[0], QUIZ_LIMITS.practiceCount[1]).map((count) => (
									<option key={count} value={count}>{t("{count} questions", { count })}</option>
								))}
							</ReviewSelect>
						)}
						<ReviewSelect
							label={t("Difficulty")}
							value={difficultyValue}
							onChange={setDifficulty}
							testid="study-override-difficulty"
							hint={difficultyHint(t, effectiveDifficulty)}
						>
							<option value="">{difficultyFirstLabel}</option>
							{REVIEW_DIFFICULTIES.map((difficulty) => (
								<option key={difficulty} value={difficulty}>{difficultyLabel(t, difficulty)}</option>
							))}
						</ReviewSelect>
					</div>
					<div className="mt-3 flex flex-wrap items-center justify-between gap-2">
						<button
							type="button"
							data-testid="study-overrides-reset"
							disabled={!customized}
							onClick={() => onChange({})}
							className="inline-flex min-h-7 cursor-pointer items-center gap-1 rounded-md px-2 py-1 font-ui text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
						>
							<RotateCcwIcon aria-hidden="true" className="size-3" />
							{t("Reset to defaults")}
						</button>
						<button
							type="button"
							data-testid="study-overrides-done"
							onClick={() => { setOpen(false); triggerRef.current?.focus(); }}
							className="rounded-md bg-primary px-3 py-1.5 font-ui text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
						>
							{t("Done")}
						</button>
					</div>
					<p className="mt-2 font-ui text-[10px] leading-snug text-muted-foreground/80">
						{t("Defaults: first probe {probe}, {check} check per step, {perPoint} per knowledge point, {practice} for free practice · {difficulty}.", {
							probe: defaults.probeCount,
							check: defaults.checkCount,
							perPoint: defaults.perPointCount,
							practice: defaults.practiceCount,
							difficulty: difficultyLabel(t, defaults.difficulty),
						})}
					</p>
				</div>
			)}
		</div>
	);
}
