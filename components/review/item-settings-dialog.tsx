"use client";

/**
 * Per-knowledge-point quiz settings (SPEC §1.1 `overrides`): question count
 * and difficulty for practice + review of one item. Empty fields remove the
 * override so the item follows the global defaults again. Saved through
 * PUT /api/review/settings with the full settings payload.
 */
import { useEffect, useState } from "react";
import { LoaderCircleIcon } from "lucide-react";
import {
	OVERRIDE_COUNT_RANGE,
	REVIEW_DIFFICULTIES,
	type ReviewDifficulty,
	type ReviewItem,
	type ReviewOverride,
	type ReviewSettings,
} from "@/src/core";
import { useT } from "@/lib/i18n/react.tsx";
import { reviewErrorMessage, saveReviewSettings } from "./api";
import { effectiveDifficulty, effectivePerPointCount } from "./effective";
import { DialogHeader, REVIEW_BTN_PRIMARY, REVIEW_BTN_SECONDARY, ReviewDialog, ReviewSelect, difficultyLabel } from "./ui";

export function overrideFor(itemId: string, settings: ReviewSettings, next: { count?: number; difficulty?: ReviewDifficulty }): Record<string, ReviewOverride> {
	const overrides: Record<string, ReviewOverride> = { ...settings.overrides };
	const override: ReviewOverride = {};
	if (next.count !== undefined) override.questionCount = next.count;
	if (next.difficulty !== undefined) override.difficulty = next.difficulty;
	if (override.questionCount === undefined && override.difficulty === undefined) delete overrides[itemId];
	else overrides[itemId] = override;
	return overrides;
}

export function ItemSettingsDialog({
	open,
	item,
	settings,
	onClose,
	onSaved,
}: {
	open: boolean;
	item: ReviewItem | null;
	settings: ReviewSettings | null;
	onClose: () => void;
	onSaved: (settings: ReviewSettings, itemId: string) => void;
}) {
	const t = useT();
	const [count, setCount] = useState<string>("");
	const [difficulty, setDifficulty] = useState<string>("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!open || !item || !settings) return;
		const current = settings.overrides[item.id];
		setCount(current?.questionCount != null ? String(current.questionCount) : "");
		setDifficulty(current?.difficulty ?? "");
		setBusy(false);
		setError(null);
	}, [open, item, settings]);

	async function save() {
		if (!item || !settings || busy) return;
		setBusy(true);
		setError(null);
		try {
			const parsedCount = count ? Number.parseInt(count, 10) : undefined;
			const nextOverrides = overrideFor(item.id, settings, {
				count: parsedCount !== undefined && Number.isFinite(parsedCount) ? parsedCount : undefined,
				difficulty: difficulty && (REVIEW_DIFFICULTIES as readonly string[]).includes(difficulty) ? (difficulty as ReviewDifficulty) : undefined,
			});
			const stored = await saveReviewSettings({ ...settings, overrides: nextOverrides });
			setBusy(false);
			onSaved(stored, item.id);
		} catch (caught) {
			setBusy(false);
			const detail = reviewErrorMessage(caught);
			setError(`${t("Couldn't save these quiz settings. Please try again.")}${detail ? ` (${detail})` : ""}`);
		}
	}

	const globalCount = item && settings ? settings.quiz.perPointCount : 2;
	const globalDifficulty = item && settings ? settings.quiz.difficulty : "adaptive";
	const effective = item && settings ? `${effectivePerPointCount(item, settings)} × ${difficultyLabel(t, effectiveDifficulty(item, settings))}` : "";

	return (
		<ReviewDialog open={open && item !== null && settings !== null} title={t("Quiz settings for this knowledge point")} onClose={() => { if (!busy) onClose(); }} testid="item-settings-dialog">
			{item && settings ? (
				<div data-testid="item-settings-body">
					<DialogHeader title={t("Quiz settings for this knowledge point")} subtitle={item.title} onClose={() => { if (!busy) onClose(); }} />
					<p className="font-ui text-[11px] leading-snug text-muted-foreground">
						{t("Used for practice and review of this knowledge point. Leave a field on default to follow the global settings.")}
					</p>
					<div className="mt-3 grid gap-2.5 sm:grid-cols-2">
						<ReviewSelect
							label={t("Questions per review")}
							value={count}
							onChange={setCount}
							testid="item-settings-count"
						>
							<option value="">{t("Default ({count})", { count: globalCount })}</option>
							{Array.from({ length: OVERRIDE_COUNT_RANGE[1] - OVERRIDE_COUNT_RANGE[0] + 1 }, (_, index) => OVERRIDE_COUNT_RANGE[0] + index).map((value) => (
								<option key={value} value={value}>{t("{count} questions", { count: value })}</option>
							))}
						</ReviewSelect>
						<ReviewSelect
							label={t("Difficulty")}
							value={difficulty}
							onChange={setDifficulty}
							testid="item-settings-difficulty"
						>
							<option value="">{t("Default ({difficulty})", { difficulty: difficultyLabel(t, globalDifficulty) })}</option>
							{REVIEW_DIFFICULTIES.map((value) => (
								<option key={value} value={value}>{difficultyLabel(t, value)}</option>
							))}
						</ReviewSelect>
					</div>
					<p className="mt-2 font-ui text-[11px] text-muted-foreground">
						{t("Effective for this knowledge point: {summary}", { summary: effective })}
					</p>
					{error && (
						<p role="alert" data-testid="item-settings-error" className="mt-3 rounded-md border border-error/40 px-2.5 py-2 text-xs text-error">
							{error}
						</p>
					)}
					<div className="mt-4 flex flex-wrap items-center justify-end gap-2">
						<button type="button" data-testid="item-settings-cancel" onClick={() => { if (!busy) onClose(); }} disabled={busy} className={REVIEW_BTN_SECONDARY}>
							{t("Cancel")}
						</button>
						<button type="button" data-testid="item-settings-save" onClick={() => void save()} disabled={busy} className={REVIEW_BTN_PRIMARY}>
							{busy && <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />}
							{t("Save")}
						</button>
					</div>
				</div>
			) : null}
		</ReviewDialog>
	);
}
