/**
 * Review feature — the App-generated study configuration prompt block (§5.2).
 *
 * Appended at the END of the composed system prompt (after builtin + plugin
 * instructions, before the output-language policy) so it overrides the static
 * default question-count / difficulty rules. Pure + browser-safe.
 */
import type { LhMessage } from "./native-messages.ts";
import {
	normalizeDifficulty,
	studyTargetCount,
	type ReviewDifficulty,
	type StudyConfig,
	type StudyPoint,
} from "./review.ts";
import { countPracticeAnswers, hasOpenPracticeProblem } from "./review.ts";

export const STUDY_PROMPT_HEADER = "## 本次出题配置（App 生成；优先级高于其它默认题量/难度规则）";

export const DIFFICULTY_LABELS: Readonly<Record<ReviewDifficulty, string>> = Object.freeze({
	adaptive: "自适应",
	basic: "基础",
	standard: "标准",
	challenge: "挑战",
});

export const DIFFICULTY_SEMANTICS: Readonly<Record<ReviewDifficulty, string>> = Object.freeze({
	adaptive: "沿用现有自适应：摸底二分定位，检查按表现调节。",
	basic: "直接回忆与单步理解，干扰项明显但不荒谬。",
	standard: "理解与应用，1–2 步推理。",
	challenge: "多步应用/迁移、易混概念辨别，干扰项更具迷惑性但仍公平可解。",
});

export const FIXED_DIFFICULTY_RULE = "固定难度下不因答对自动提升或答错自动降档；可对错因补讲，再用同档题检查。";

function difficultyPhrase(difficulty: ReviewDifficulty): string {
	const label = DIFFICULTY_LABELS[difficulty];
	const semantics = DIFFICULTY_SEMANTICS[difficulty];
	return difficulty === "adaptive" ? `${label}。${semantics}` : `${label}。${semantics}${FIXED_DIFFICULTY_RULE}`;
}

function pointTarget(point: StudyPoint): string {
	return `${point.title.trim() || point.id} 需要 ${point.count} 题、难度${DIFFICULTY_LABELS[normalizeDifficulty(point.difficulty)]}`;
}

export interface StudyPromptOptions {
	/** The turn's initial transcript, used for the progress line (§5.2). */
	messages?: readonly LhMessage[];
}

/**
 * Build the §5.2 block for one frozen StudyConfig. Returns "" for an absent /
 * malformed study (old sessions keep the legacy prompt untouched).
 *
 * Coverage:
 *  - learn: difficulty + probeCount + checkCount (+ progress is not injected:
 *    the probe/check phases are driven by existing tools).
 *  - practice: difficulty + target total + per-point counts/difficulty +
 *    coverage priority + stop rule (+ progress from the transcript).
 *  - review: same as practice with the single review point.
 */
export function buildStudyPromptBlock(study: StudyConfig | null | undefined, options: StudyPromptOptions = {}): string {
	if (!study || typeof study !== "object") return "";
	if (study.kind !== "learn" && study.kind !== "practice" && study.kind !== "review") return "";
	const difficulty = normalizeDifficulty(study.difficulty);
	const lines: string[] = [STUDY_PROMPT_HEADER, `- 难度：${difficultyPhrase(difficulty)}`];

	if (study.kind === "learn") {
		const probeCount = typeof study.probeCount === "number" && Number.isFinite(study.probeCount) ? Math.max(0, Math.floor(study.probeCount)) : 0;
		const checkCount = typeof study.checkCount === "number" && Number.isFinite(study.checkCount) ? Math.max(0, Math.floor(study.checkCount)) : 0;
		if (probeCount > 0) lines.push(`- 摸底题量：${probeCount} 题；完成 ${probeCount} 道有诊断价值的摸底题后再结束摸底。`);
		if (checkCount > 0) lines.push(`- 每次讲解后的检查题量：${checkCount} 题；每步讲解完成后围绕该步进行 ${checkCount} 道检查题，全部完成并反馈后再进入下一步。`);
		lines.push("- 摸底/检查/练习的目标题量由本配置覆盖静态提示里的默认数量；除此之外仍遵守现有教学、出题、反馈与安全规则。");
		return lines.join("\n");
	}

	const points = Array.isArray(study.points) ? study.points : [];
	const target = studyTargetCount(study) ?? 0;
	if (points.length > 0) {
		lines.push(`- 练习/复习目标：共 ${target} 题；${points.map(pointTarget).join("；")}。`);
		lines.push("- 知识点覆盖优先级：先覆盖 points 中列出的知识点；不得为了凑数重复已掌握或与这些知识点无关的题。");
	} else {
		lines.push(`- 练习/复习目标：共 ${target} 题。`);
	}
	lines.push("- 达到目标题量或学习者明确要求结束时：先点评最后一题并简短总结；不再出题。");
	if (options.messages) {
		const counts = countPracticeAnswers(options.messages);
		lines.push(`- 当前进度：目标 ${target} 题；已出题 ${counts.posed} 题，已评定 ${counts.answered} 题。`);
		if (target > 0 && counts.posed >= target && !hasOpenPracticeProblem(options.messages)) {
			lines.push("- 已达到目标题量：请点评并简短总结，不再出题。");
		}
	}
	lines.push("- 摸底/检查/练习的目标题量由本配置覆盖静态提示里的默认数量；除此之外仍遵守现有教学、出题、反馈与安全规则。");
	return lines.join("\n");
}
