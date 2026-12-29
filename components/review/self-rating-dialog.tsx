"use client";

/**
 * Self-rating dialog (SPEC §4 / §5.3): four FSRS ratings with their next-due
 * preview dates, a suggested pre-selection from the answered questions, and a
 * hard "at least one answered question" gate. Shared by the review centre and
 * the chat review bar. Rating clears snooze, appends history and updates the
 * item; the server rejects a second rating for the same session (409).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { CheckIcon, CircleAlertIcon, LoaderCircleIcon } from "lucide-react";
import {
	REVIEW_CHANGED_EVENT,
	previewReviewDates,
	suggestReviewRating,
	type ReviewItem,
	type ReviewRating,
} from "@/src/core";
import { useT } from "@/lib/i18n/react.tsx";
import { isAlreadyRated, rateReviewItem, reviewErrorMessage } from "./api";
import { REVIEW_BTN_PRIMARY, REVIEW_BTN_SECONDARY, ReviewDialog, DialogHeader, ratingHint, ratingLabel } from "./ui";

export interface SelfRatingTarget {
	item: ReviewItem;
	/** The review chat whose answers are being rated; omitted for a bare item. */
	chatId?: string;
	answered: number;
	correctCount: number;
	targetCount?: number | null;
}

const RATINGS: readonly ReviewRating[] = [1, 2, 3, 4];

export interface SelfRatingBodyProps {
	itemTitle: string;
	answered: number;
	correctCount: number;
	targetCount?: number | null;
	suggestion: ReviewRating | null;
	previewDates: Record<ReviewRating, string>;
	selected: ReviewRating | null;
	onSelect: (rating: ReviewRating) => void;
	busy: boolean;
	error: string | null;
	done: { rating: ReviewRating; nextDueDay: string } | null;
	onConfirm: () => void;
	onCancel: () => void;
}

/** Pure dialog body (exported for SSR tests; the wrapper below owns the API). */
export function SelfRatingBody({
	itemTitle,
	answered,
	correctCount,
	targetCount,
	suggestion,
	previewDates,
	selected,
	onSelect,
	busy,
	error,
	done,
	onConfirm,
	onCancel,
}: SelfRatingBodyProps) {
	const t = useT();
	const canRate = answered >= 1 && selected !== null && !busy;
	if (done) {
		return (
			<div data-testid="self-rating-done">
				<DialogHeader title={t("Review completed")} subtitle={itemTitle} onClose={onCancel} />
				<div className="flex items-center gap-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2.5 text-sm">
					<CheckIcon aria-hidden="true" className="size-4 shrink-0 text-primary" />
					<span data-testid="self-rating-next-date">{t("Next review: {date}", { date: done.nextDueDay })}</span>
				</div>
				<p className="mt-2 font-ui text-xs text-muted-foreground">{t("Rated: {rating}", { rating: ratingLabel(t, done.rating) })}</p>
				<div className="mt-4 flex justify-end">
					<button type="button" data-testid="self-rating-close" onClick={onCancel} className={REVIEW_BTN_PRIMARY}>
						{t("Close")}
					</button>
				</div>
			</div>
		);
	}
	return (
		<div data-testid="self-rating-body">
			<DialogHeader title={t("Finish and self-rate")} subtitle={itemTitle} onClose={onCancel} />
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-ui text-xs text-muted-foreground">
				<span data-testid="self-rating-progress">
					{targetCount != null
						? t("Answered {answered} of {target}", { answered, target: targetCount })
						: t("Answered {answered}", { answered })}
				</span>
				{targetCount != null && targetCount > 0 && answered >= targetCount && (
					<span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] text-primary">{t("Target reached")}</span>
				)}
				{answered >= 1 && <span>{t("Correct: {count}", { count: correctCount })}</span>}
			</div>
			{answered < 1 && (
				<p role="status" data-testid="self-rating-min-answer" className="mt-3 flex items-start gap-1.5 rounded-md border border-primary/30 bg-primary/5 px-2.5 py-2 text-xs text-foreground">
					<CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-primary" />
					<span>{t("At least one answered question is needed to self-rate. Answer one question in the review session first.")}</span>
				</p>
			)}
			<p className="mt-3 font-ui text-[11px] text-muted-foreground">
				{t("How well did you remember it? Your rating schedules the next review; you can change the suggestion.")}
			</p>
			<div role="radiogroup" aria-label={t("Self-rating")} className="mt-2 grid gap-2 sm:grid-cols-2">
				{RATINGS.map((rating) => {
					const active = selected === rating;
					const suggested = suggestion === rating;
					return (
						<button
							key={rating}
							type="button"
							role="radio"
							aria-checked={active}
							disabled={answered < 1 || busy}
							data-testid={`review-rating-${rating}`}
							data-suggested={suggested ? "true" : undefined}
							onClick={() => onSelect(rating)}
							className={
								"flex min-w-0 flex-col gap-1 rounded-lg border px-3 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 " +
								(active
									? "border-primary bg-primary/10 text-foreground"
									: "border-border bg-background text-foreground hover:border-primary/50 hover:bg-accent")
							}
						>
							<span className="flex items-center gap-2 font-ui text-sm font-medium">
								<span className={"flex size-3.5 shrink-0 items-center justify-center rounded-full border " + (active ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/50")}>
									{active && <span className="size-1.5 rounded-full bg-primary-foreground" />}
								</span>
								<span className="min-w-0 flex-1">{ratingLabel(t, rating)}</span>
								{suggested && (
									<span data-testid={`review-rating-suggested-${rating}`} className="shrink-0 rounded-full border border-primary/40 px-1.5 py-0.5 font-ui text-[10px] uppercase tracking-wider text-primary">
										{t("Suggested")}
									</span>
								)}
							</span>
							<span className="pl-5.5 font-ui text-[11px] leading-snug text-muted-foreground">{ratingHint(t, rating)}</span>
							<span data-testid={`review-rating-next-${rating}`} className="pl-5.5 font-ui text-[11px] text-muted-foreground">
								{t("Next: {date}", { date: previewDates[rating] })}
							</span>
						</button>
					);
				})}
			</div>
			{error && (
				<p role="alert" data-testid="self-rating-error" className="mt-3 rounded-md border border-error/40 px-2.5 py-2 text-xs text-error">
					{error}
				</p>
			)}
			<div className="mt-4 flex flex-wrap items-center justify-end gap-2">
				<button type="button" data-testid="self-rating-cancel" onClick={onCancel} disabled={busy} className={REVIEW_BTN_SECONDARY}>
					{t("Cancel")}
				</button>
				<button type="button" data-testid="self-rating-confirm" onClick={onConfirm} disabled={!canRate} className={REVIEW_BTN_PRIMARY}>
					{busy && <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />}
					{t("Confirm self-rating")}
				</button>
			</div>
			<p className="mt-2 text-right font-ui text-[11px] text-muted-foreground/80">
				{t("The question count is recorded from answered problems; it does not change the FSRS interval.")}
			</p>
		</div>
	);
}

export function SelfRatingDialog({
	open,
	target,
	onClose,
	onRated,
}: {
	open: boolean;
	target: SelfRatingTarget | null;
	onClose: () => void;
	onRated?: (result: { item: ReviewItem; nextDueDay: string; rating: ReviewRating }) => void;
}) {
	const t = useT();
	const [selected, setSelected] = useState<ReviewRating | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState<{ rating: ReviewRating; nextDueDay: string } | null>(null);
	const openedFor = useRef<string | null>(null);

	const answered = target?.answered ?? 0;
	const correctCount = target?.correctCount ?? 0;
	const targetCount = target?.targetCount ?? null;
	const suggestion = useMemo(
		() => (target ? suggestReviewRating({ answered: target.answered, correctCount: target.correctCount }) : null),
		[target],
	);
	const previewDates = useMemo(
		() => (target ? previewReviewDates(target.item.fsrs, Date.now()) : null),
		[target],
	);

	// Reset selection + result when a different target/open session is shown.
	// The key guard keeps a re-rendered target object (fresh identity on every
	// provider poll) from wiping the user's choice while the dialog is open.
	const targetKey = target ? `${target.item.id}:${target.chatId ?? ""}:${target.answered}:${target.correctCount}` : null;
	useEffect(() => {
		if (!open || !target || !targetKey) {
			if (!open) openedFor.current = null;
			return;
		}
		if (openedFor.current === targetKey) return;
		openedFor.current = targetKey;
		setSelected(suggestion);
		setBusy(false);
		setError(null);
		setDone(null);
	}, [open, target, targetKey, suggestion]);

	async function confirm() {
		if (!target || !previewDates || selected === null || busy || answered < 1) return;
		setBusy(true);
		setError(null);
		try {
			const result = await rateReviewItem(target.item.id, {
				rating: selected,
				questionCount: answered,
				correctCount: Math.min(correctCount, answered),
				...(target.chatId ? { sessionId: target.chatId } : {}),
			});
			const nextDueDay = result.previewDates?.[selected] ?? result.item?.fsrs?.dueDay ?? previewDates[selected];
			setDone({ rating: selected, nextDueDay });
			setBusy(false);
			try {
				window.dispatchEvent(new CustomEvent(REVIEW_CHANGED_EVENT));
			} catch {
				/* no window in isolated renders */
			}
			onRated?.({ item: result.item, nextDueDay, rating: selected });
		} catch (caught) {
			setBusy(false);
			if (isAlreadyRated(caught)) {
				setError(t("This review has already been rated."));
				try {
					window.dispatchEvent(new CustomEvent(REVIEW_CHANGED_EVENT));
				} catch {
					/* ignore */
				}
			} else {
				const detail = reviewErrorMessage(caught);
				setError(`${t("Couldn't save your rating. Please try again.")}${detail ? ` (${detail})` : ""}`);
			}
		}
	}

	return (
		<ReviewDialog open={open && target !== null} title={t("Finish and self-rate")} onClose={() => { if (!busy) onClose(); }} testid="self-rating-dialog">
			{target && previewDates && (
				<SelfRatingBody
					itemTitle={target.item.title}
					answered={answered}
					correctCount={correctCount}
					targetCount={targetCount}
					suggestion={suggestion}
					previewDates={previewDates}
					selected={selected}
					onSelect={setSelected}
					busy={busy}
					error={error}
					done={done}
					onConfirm={() => void confirm()}
					onCancel={() => { if (!busy) onClose(); }}
				/>
			)}
		</ReviewDialog>
	);
}
