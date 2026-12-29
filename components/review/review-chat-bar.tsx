"use client";

/**
 * Review session bar (SPEC §5.3): shown inside a practice chat only while a
 * live review-session mapping exists for it. Displays the knowledge point,
 * target / answered counts (from the saved practice messages), difficulty and
 * "Finish & self-rate"; after rating it shows "Review completed · Next date".
 *
 * The bar never blocks the practice flow. Answer counts use the shared
 * countPracticeAnswers fold over the chat's messages (clean problem pose +
 * clean conclude; dismissed problems excluded), so the numbers match the
 * server's GET /api/review/sessions response.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BookOpenCheckIcon, CheckIcon } from "lucide-react";
import {
	REVIEW_CHANGED_EVENT,
	REVIEW_SYNCED_EVENT,
	countPracticeAnswers,
	suggestReviewRating,
	type LhMessage,
	type ReviewItem,
	type ReviewRating,
} from "@/src/core";
import { useT } from "@/lib/i18n/react.tsx";
import { fetchReviewSession, type ReviewSessionInfo } from "./api";
import { SelfRatingDialog, type SelfRatingTarget } from "./self-rating-dialog";
import { REVIEW_BTN_PRIMARY, difficultyLabel, ratingLabel } from "./ui";

export function ReviewChatBar({ chatId, messages }: { chatId: string; messages: readonly LhMessage[] }) {
	const t = useT();
	const [info, setInfo] = useState<ReviewSessionInfo | null>(null);
	const [phase, setPhase] = useState<"loading" | "ready" | "none" | "error">("loading");
	const [dialogOpen, setDialogOpen] = useState(false);
	const [completed, setCompleted] = useState<{ title: string; nextDueDay: string | null; rating?: ReviewRating } | null>(null);
	const aliveRef = useRef(true);

	const load = useCallback(async () => {
		try {
			const data = await fetchReviewSession(chatId);
			if (!aliveRef.current) return;
			if (!data || !data.session || !data.item) {
				setInfo(null);
				setPhase("none");
				return;
			}
			setInfo(data);
			setPhase("ready");
		} catch {
			// A non-review chat or a transient route error must not disturb the
			// practice surface: hide the bar (it reappears on the next event).
			if (aliveRef.current) setPhase((previous) => (previous === "ready" ? "ready" : "error"));
		}
	}, [chatId]);

	useEffect(() => {
		aliveRef.current = true;
		void load();
		const onChanged = () => void load();
		window.addEventListener(REVIEW_CHANGED_EVENT, onChanged);
		window.addEventListener(REVIEW_SYNCED_EVENT, onChanged);
		window.addEventListener("focus", onChanged);
		return () => {
			aliveRef.current = false;
			window.removeEventListener(REVIEW_CHANGED_EVENT, onChanged);
			window.removeEventListener(REVIEW_SYNCED_EVENT, onChanged);
			window.removeEventListener("focus", onChanged);
		};
	}, [load]);

	const answers = useMemo(() => countPracticeAnswers(messages), [messages]);
	const item: ReviewItem | null = info?.item ?? null;
	const session = info?.session ?? null;
	if (phase !== "ready" || !info || !item || !session) return null;

	const targetCount = info.targetCount ?? session.targetCount ?? null;
	const difficulty = info.difficulty ?? session.difficulty ?? info.study?.difficulty ?? null;
	const title = completed?.title ?? info.title ?? item.title;
	const isCompleted = completed !== null || !!session.completedAt || info.completedAt !== null;
	const nextDueDay = completed?.nextDueDay ?? info.nextDueDay ?? item.fsrs?.dueDay ?? null;
	const target: SelfRatingTarget = {
		item,
		chatId,
		answered: answers.answered,
		correctCount: answers.correct,
		targetCount,
	};
	const suggestion = suggestReviewRating({ answered: answers.answered, correctCount: answers.correct });

	return (
		<>
			<div data-testid="review-chat-bar" className="lh-no-drag border-b border-primary/25 bg-primary/5">
				<div className="mx-auto flex w-full max-w-[46rem] flex-wrap items-center gap-x-2.5 gap-y-1 px-4 py-1.5 font-ui text-xs">
					<BookOpenCheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
					{isCompleted ? (
						<>
							<span className="flex shrink-0 items-center gap-1 font-medium text-primary">
								<CheckIcon aria-hidden="true" className="size-3.5" />
								{t("Review completed")}
							</span>
							<span className="min-w-0 max-w-[16rem] truncate text-foreground" title={title}>
								{title}
							</span>
							{nextDueDay && (
								<span data-testid="review-chat-next" className="shrink-0 rounded-full border border-primary/40 px-2 py-0.5 text-[11px] text-primary">
									{t("Next review: {date}", { date: nextDueDay })}
								</span>
							)}
							{completed?.rating && <span className="shrink-0 text-[11px] text-muted-foreground">{t("Rated: {rating}", { rating: ratingLabel(t, completed.rating) })}</span>}
						</>
					) : (
						<>
							<span className="shrink-0 font-medium text-foreground">{t("Review")}</span>
							<span className="min-w-0 max-w-[16rem] truncate text-foreground" title={title}>
								{title}
							</span>
							<span data-testid="review-chat-progress" className="shrink-0 text-muted-foreground">
								{targetCount != null
									? t("Answered {answered} of {target}", { answered: answers.answered, target: targetCount })
									: t("Answered {answered}", { answered: answers.answered })}
							</span>
							{difficulty && (
								<span data-testid="review-chat-difficulty" className="shrink-0 rounded-full border border-border bg-background px-2 py-0.5 text-[10px] text-muted-foreground">
									{difficultyLabel(t, difficulty)}
								</span>
							)}
							<button
								type="button"
								data-testid="review-chat-finish"
								onClick={() => setDialogOpen(true)}
								className={`${REVIEW_BTN_PRIMARY} ml-auto`}
							>
								<CheckIcon aria-hidden="true" className="size-3.5" />
								{t("Finish & self-rate")}
							</button>
						</>
					)}
				</div>
			</div>
			<SelfRatingDialog
				open={dialogOpen}
				target={target}
				onClose={() => setDialogOpen(false)}
				onRated={({ item: ratedItem, nextDueDay: next, rating }) => {
					setCompleted({ title: ratedItem.title || title, nextDueDay: next ?? ratedItem.fsrs?.dueDay ?? null, rating });
					void load();
				}}
			/>
		</>
	);
}
