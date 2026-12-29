"use client";

/**
 * "Start this review" settings dialog (SPEC §5.1 / §6.1): pick the session's
 * question count + difficulty. Defaults come from the knowledge point's own
 * override, then the global defaults. The values are sent as studyOverrides
 * to POST /api/review/sessions; the parent stashes the returned initialPrompt
 * and navigates to the practice chat.
 */
import { useEffect, useMemo, useState } from "react";
import { LoaderCircleIcon, PlayIcon } from "lucide-react";
import {
	OVERRIDE_COUNT_RANGE,
	REVIEW_DIFFICULTIES,
	type ReviewDifficulty,
	type ReviewItem,
	type ReviewSettings,
} from "@/src/core";
import { useT } from "@/lib/i18n/react.tsx";
import { createReviewSession, reviewErrorMessage, type CreateReviewSessionResponse } from "./api";
import { effectiveDifficulty, effectivePerPointCount } from "./effective";
import { DialogHeader, REVIEW_BTN_PRIMARY, REVIEW_BTN_SECONDARY, ReviewDialog, ReviewSelect, difficultyHint, difficultyLabel } from "./ui";

export function reviewSessionDefaults(item: ReviewItem, settings: ReviewSettings): { count: number; difficulty: ReviewDifficulty } {
	return { count: effectivePerPointCount(item, settings), difficulty: effectiveDifficulty(item, settings) };
}

export function StartReviewDialog({
	open,
	item,
	settings,
	onClose,
	onStarted,
}: {
	open: boolean;
	item: ReviewItem | null;
	settings: ReviewSettings | null;
	onClose: () => void;
	onStarted: (result: CreateReviewSessionResponse) => void;
}) {
	const t = useT();
	const defaults = useMemo(() => (item && settings ? reviewSessionDefaults(item, settings) : { count: 2, difficulty: "adaptive" as ReviewDifficulty }), [item, settings]);
	const [count, setCount] = useState(defaults.count);
	const [difficulty, setDifficulty] = useState<ReviewDifficulty>(defaults.difficulty);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!open || !item) return;
		setCount(defaults.count);
		setDifficulty(defaults.difficulty);
		setBusy(false);
		setError(null);
	}, [open, item, defaults.count, defaults.difficulty]);

	async function start() {
		if (!item || busy) return;
		setBusy(true);
		setError(null);
		try {
			const result = await createReviewSession({ itemId: item.id, studyOverrides: { perPointCount: count, difficulty } });
			if (!result || typeof result.chatId !== "string" || !result.chatId) throw new Error("The review session did not return a chat.");
			setBusy(false);
			onStarted(result);
		} catch (caught) {
			setBusy(false);
			const detail = reviewErrorMessage(caught);
			setError(`${t("Couldn't start the review session. Please try again.")}${detail ? ` (${detail})` : ""}`);
		}
	}

	return (
		<ReviewDialog open={open && item !== null} title={t("Start review")} onClose={() => { if (!busy) onClose(); }} testid="start-review-dialog">
			{item && settings ? (
				<div data-testid="start-review-body">
					<DialogHeader title={t("Start review")} subtitle={item.title} onClose={() => { if (!busy) onClose(); }} />
					<p className="font-ui text-[11px] leading-snug text-muted-foreground">
						{t("Defaults follow this knowledge point's override, then the global settings. Changes here apply to this session only.")}
					</p>
					<div className="mt-3 grid gap-2.5 sm:grid-cols-2">
						<ReviewSelect
							label={t("Questions this session")}
							value={String(count)}
							onChange={(raw) => {
								const parsed = Number.parseInt(raw, 10);
								if (Number.isFinite(parsed)) setCount(parsed);
							}}
							testid="start-review-count"
						>
							{Array.from({ length: OVERRIDE_COUNT_RANGE[1] - OVERRIDE_COUNT_RANGE[0] + 1 }, (_, index) => OVERRIDE_COUNT_RANGE[0] + index).map((value) => (
								<option key={value} value={value}>{t("{count} questions", { count: value })}</option>
							))}
						</ReviewSelect>
						<ReviewSelect
							label={t("Difficulty")}
							value={difficulty}
							onChange={(raw) => {
								if ((REVIEW_DIFFICULTIES as readonly string[]).includes(raw)) setDifficulty(raw as ReviewDifficulty);
							}}
							testid="start-review-difficulty"
							hint={difficultyHint(t, difficulty)}
						>
							{REVIEW_DIFFICULTIES.map((value) => (
								<option key={value} value={value}>{difficultyLabel(t, value)}</option>
							))}
						</ReviewSelect>
					</div>
					<p className="mt-3 rounded-md border border-border/70 bg-background px-2.5 py-2 font-ui text-[11px] leading-snug text-muted-foreground">
						{t("Review sessions reuse practice chats: one session covers one knowledge point. If an unfinished review chat for this point already exists, it will be reopened.")}
					</p>
					{error && (
						<p role="alert" data-testid="start-review-error" className="mt-3 rounded-md border border-error/40 px-2.5 py-2 text-xs text-error">
							{error}
						</p>
					)}
					<div className="mt-4 flex flex-wrap items-center justify-end gap-2">
						<button type="button" data-testid="start-review-cancel" onClick={() => { if (!busy) onClose(); }} disabled={busy} className={REVIEW_BTN_SECONDARY}>
							{t("Cancel")}
						</button>
						<button type="button" data-testid="start-review-confirm" onClick={() => void start()} disabled={busy} className={REVIEW_BTN_PRIMARY}>
							{busy ? <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" /> : <PlayIcon aria-hidden="true" className="size-3.5" />}
							{busy ? t("Starting…") : t("Start review")}
						</button>
					</div>
				</div>
			) : null}
		</ReviewDialog>
	);
}
