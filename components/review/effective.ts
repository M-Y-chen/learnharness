/**
 * Effective per-knowledge-point quiz values (SPEC §1.1): a single item's
 * override wins over the global default. Session-level overrides are applied
 * by the server when it freezes StudyConfig; the review start dialog sends
 * them separately.
 */
import type { ReviewDifficulty, ReviewItem, ReviewSettings } from "@/src/core";

export function effectivePerPointCount(item: Pick<ReviewItem, "id">, settings: ReviewSettings): number {
	return settings.overrides[item.id]?.questionCount ?? settings.quiz.perPointCount;
}

export function effectiveDifficulty(item: Pick<ReviewItem, "id">, settings: ReviewSettings): ReviewDifficulty {
	return settings.overrides[item.id]?.difficulty ?? settings.quiz.difficulty;
}

export function itemOverride(settings: ReviewSettings, itemId: string) {
	return settings.overrides[itemId];
}
