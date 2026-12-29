"use client";

/**
 * Small shared review UI primitives: rating/difficulty labels (all static
 * `t()` keys), a native select styled like the app's compact controls, and
 * the modal shell built on HostDialog (focus trap, Esc, backdrop).
 */
import type { ReactNode } from "react";
import { HostDialog } from "@/components/host-dialog";
import { useT, type TranslateFunction } from "@/lib/i18n/react.tsx";
import type { ReviewDifficulty, ReviewRating } from "@/src/core";

export const REVIEW_BTN_PRIMARY =
	"inline-flex min-h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 font-ui text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50";
export const REVIEW_BTN_SECONDARY =
	"inline-flex min-h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5 font-ui text-xs text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50";
export const REVIEW_BTN_GHOST =
	"inline-flex min-h-7 cursor-pointer items-center justify-center gap-1 rounded-md px-2 py-1.5 font-ui text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50";
export const REVIEW_BTN_DANGER =
	"inline-flex min-h-7 cursor-pointer items-center justify-center gap-1 rounded-md border border-error/40 bg-card px-2.5 py-1.5 font-ui text-xs text-error transition-colors hover:bg-error/10 disabled:cursor-not-allowed disabled:opacity-50";
export const REVIEW_CARD = "rounded-xl border border-border/80 bg-card shadow-sm";
export const REVIEW_INPUT =
	"h-7 rounded-sm border border-border bg-background px-1.5 font-ui text-xs text-foreground outline-none focus-visible:border-muted-foreground/60 focus-visible:ring-2 focus-visible:ring-primary/30";

export function difficultyLabel(t: TranslateFunction, difficulty: ReviewDifficulty | string | null | undefined): string {
	switch (difficulty) {
		case "basic":
			return t("Basic");
		case "standard":
			return t("Standard");
		case "challenge":
			return t("Challenge");
		case "adaptive":
		default:
			return t("Adaptive");
	}
}

/** The SPEC §5.2 difficulty semantics, shortened for the picker hint. */
export function difficultyHint(t: TranslateFunction, difficulty: ReviewDifficulty | string | null | undefined): string {
	switch (difficulty) {
		case "basic":
			return t("Direct recall and single-step understanding; distractors are obvious but plausible.");
		case "standard":
			return t("Understanding and application with one or two reasoning steps.");
		case "challenge":
			return t("Multi-step application and transfer, with closer distractors that stay fair and solvable.");
		case "adaptive":
		default:
			return t("Keeps the current adaptive behaviour: probing locates the level and checks adjust to performance.");
	}
}

/** Self-rating labels (SPEC §0: 忘记/模糊/记得/轻松). Distinct English keys
 *  from the Flashcards plugin's own Hard/Good/Easy wording, whose Chinese
 *  translations differ (困难/良好/简单). */
export function ratingLabel(t: TranslateFunction, rating: ReviewRating): string {
	switch (rating) {
		case 1:
			return t("Forgot");
		case 2:
			return t("Hard to recall");
		case 3:
			return t("Remembered");
		case 4:
			return t("Easy recall");
	}
}

export function ratingHint(t: TranslateFunction, rating: ReviewRating): string {
	switch (rating) {
		case 1:
			return t("I could not recall or solve it.");
		case 2:
			return t("I got there with effort or hints.");
		case 3:
			return t("I recalled or solved it correctly.");
		case 4:
			return t("It felt easy and immediate.");
	}
}

export function ReviewSelect({
	label,
	value,
	onChange,
	disabled,
	testid,
	hint,
	children,
	className,
}: {
	label: string;
	value: string;
	onChange: (value: string) => void;
	disabled?: boolean;
	testid?: string;
	hint?: string;
	children: ReactNode;
	className?: string;
}) {
	return (
		<label className={`flex min-w-0 flex-col gap-1 font-ui text-[11px] text-muted-foreground ${className ?? ""}`}>
			<span>{label}</span>
			<select
				data-testid={testid}
				value={value}
				disabled={disabled}
				onChange={(event) => onChange(event.target.value)}
				className={`${REVIEW_INPUT} w-full cursor-pointer disabled:cursor-not-allowed disabled:opacity-50`}
			>
				{children}
			</select>
			{hint && <span className="text-[11px] font-normal leading-snug text-muted-foreground/80">{hint}</span>}
		</label>
	);
}

/** Modal shell shared by review dialogs. `content` is cloned into HostDialog's
 *  focus/aria boundary; closed renders nothing (safe in SSR/tests). */
export function ReviewDialog({
	open,
	title,
	onClose,
	testid,
	children,
	widthClass = "max-w-lg",
}: {
	open: boolean;
	title: string;
	onClose: () => void;
	testid: string;
	children: ReactNode;
	widthClass?: string;
}) {
	if (!open) return null;
	const frame = (
		<div
			className={`mx-3 max-h-[88vh] w-full ${widthClass} overflow-y-auto rounded-xl border border-border bg-card p-5 shadow-xl outline-none`}
			data-testid={`${testid}-frame`}
			onClick={(event) => event.stopPropagation()}
		>
			{children}
		</div>
	);
	return (
		<HostDialog
			open
			frame={frame}
			aria-label={title}
			onClose={() => {
				onClose();
				return "closed";
			}}
			backdropProps={{
				className: "fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm",
				"data-testid": testid,
			}}
		>
			{frame.props.children}
		</HostDialog>
	);
}

export function DialogHeader({ title, subtitle, onClose }: { title: string; subtitle?: string; onClose: () => void }) {
	const t = useT();
	return (
		<div className="mb-3 flex items-start justify-between gap-3">
			<div className="min-w-0">
				<h2 className="font-title text-xl leading-tight tracking-tight">{title}</h2>
				{subtitle && <p className="mt-1 break-words font-ui text-xs text-muted-foreground">{subtitle}</p>}
			</div>
			<button type="button" onClick={onClose} aria-label={t("Close review dialog")} data-testid="review-dialog-close" className="flex size-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
				<svg viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
					<path d="M4 4l8 8M12 4l-8 8" />
				</svg>
			</button>
		</div>
	);
}
