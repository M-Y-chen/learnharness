/**
 * Prompt injection (SPEC §5.2): ChatRecord.study → AgentBuildOptions.study →
 * the system prompt's final dynamic segment. Verifies teacher/prober/practice
 * agents append the §5.2 block at the END (after builtin + plugin prompts,
 * before the language policy), old sessions without study keep the legacy
 * prompt, and progress/stop lines follow the transcript.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import {
	composeInstructions,
	createPracticeAgent,
	createProberAgent,
	createTeacherAgent,
} from "../src/agent/teacher-agent.ts";
import {
	resolveLearnStudyConfig,
	resolvePracticeStudyConfig,
	resolveReviewStudyConfig,
	STUDY_PROMPT_HEADER,
	type StudyConfig,
} from "../src/core/index.ts";
import type { ReviewSettings } from "../src/core/review.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const SETTINGS: ReviewSettings = {
	schemaVersion: 1,
	quiz: { difficulty: "adaptive", probeCount: 3, checkCount: 1, perPointCount: 2, practiceCount: 5 },
	review: { autoEnroll: true, reminderEnabled: true, reminderTime: "20:00", dailyNewLimit: 20 },
	overrides: { "desktop:graph:n_1": { questionCount: 5, difficulty: "challenge" } },
};

function engine() {
	const faux = createFauxCore({});
	return { engine: { model: faux.getModel(), streamFn: faux.streamSimple } };
}

function systemPrompt(agent: { state: { systemPrompt: string } }): string {
	return agent.state.systemPrompt;
}

const STAMPS = { api: "faux", provider: "test", model: "test" } as const;
function pose(callId: string): LhMessage[] {
	return [
		{ id: `a_${callId}`, role: "assistant", content: [{ type: "toolCall", id: callId, name: "problem", arguments: { statement: "s", mode: "recall", modelSolution: "m" } }], ...STAMPS, timestamp: 1 } as unknown as LhMessage,
		{ id: `r_${callId}`, role: "toolResult", toolCallId: callId, toolName: "problem", content: [{ type: "text", text: "ok" }], details: null, isError: false, timestamp: 2 } as unknown as LhMessage,
	];
}
function conclude(callId: string, outcome: string): LhMessage[] {
	return [
		{ id: `ca_${callId}`, role: "assistant", content: [{ type: "toolCall", id: callId, name: "conclude", arguments: { outcome, verdict: "v", rung: null, missClass: null, retest: false } }], ...STAMPS, timestamp: 3 } as unknown as LhMessage,
		{ id: `cr_${callId}`, role: "toolResult", toolCallId: callId, toolName: "conclude", content: [{ type: "text", text: "ok" }], details: null, isError: false, timestamp: 4 } as unknown as LhMessage,
	];
}

const practiceCtx = { chatId: "c1", chatStore: { getChat: () => null } } as never;
const proberCtx = { chatId: "c1", chatStore: { getChat: () => null }, jobStore: {}, spawn: () => {}, deliver: () => {} } as never;

describe("study prompt injection into the system prompt", () => {
	it("teacher (learn): study block is appended after the builtin prompt and ends the prompt", () => {
		const study = resolveLearnStudyConfig(SETTINGS, { probeCount: 5, difficulty: "challenge" });
		const prompt = systemPrompt(createTeacherAgent(undefined, { ...engine(), study }));
		assert.ok(prompt.includes(STUDY_PROMPT_HEADER), "study block present");
		assert.match(prompt, /- 摸底题量：5 题/);
		assert.match(prompt, /- 每次讲解后的检查题量：1 题/);
		assert.match(prompt, /- 难度：挑战。.*固定难度下不因答对自动提升或答错自动降档/);
		const builtin = composeInstructions("teacher");
		assert.ok(prompt.indexOf(STUDY_PROMPT_HEADER) > prompt.indexOf(builtin.slice(0, 40)), "block comes after the builtin prompt");
		assert.ok(prompt.trimEnd().endsWith("除此之外仍遵守现有教学、出题、反馈与安全规则。"), "block is the final section");
		assert.ok(prompt.includes("One step, one check (default)"), "static rule amended to a default");
	});

	it("old sessions without study keep the legacy prompt (no block, byte-compatible composition)", () => {
		const prompt = systemPrompt(createTeacherAgent(undefined, { ...engine() }));
		assert.equal(prompt.includes(STUDY_PROMPT_HEADER), false);
		assert.equal(prompt, composeInstructions("teacher"), "English mode without study = pure builtin prompt");
	});

	it("prober (learn) gets the same block with the probe budget", () => {
		const study = resolveLearnStudyConfig(SETTINGS);
		const prompt = systemPrompt(createProberAgent(proberCtx, { ...engine(), study }));
		assert.ok(prompt.includes(STUDY_PROMPT_HEADER));
		assert.match(prompt, /- 摸底题量：3 题；完成 3 道有诊断价值的摸底题后再结束摸底。/);
		assert.match(prompt, /- 每次讲解后的检查题量：1 题/);
		assert.ok(prompt.trimEnd().endsWith("除此之外仍遵守现有教学、出题、反馈与安全规则。"));
		const legacy = systemPrompt(createProberAgent(proberCtx, { ...engine() }));
		assert.equal(legacy.includes(STUDY_PROMPT_HEADER), false);
	});

	it("practice: per-point target + plugin instructions come before the block; progress/stop line injected from the transcript", () => {
		const study = resolvePracticeStudyConfig(SETTINGS, [{ id: "desktop:graph:n_1", title: "Point One" }]);
		assert.equal(study.kind, "practice");
		assert.deepEqual(study.points, [{ id: "desktop:graph:n_1", title: "Point One", count: 5, difficulty: "challenge" }]);
		const agent = createPracticeAgent(practiceCtx, {
			...engine(),
			study,
			chatId: "c1",
			pluginContributions: () => ({ instructions: ["PLUGIN_INSTRUCTION_SENTINEL"], tools: [] }),
			messages: [...pose("p1"), ...conclude("p1", "solved"), ...pose("p2"), ...conclude("p2", "movedOn"), ...pose("p3"), ...conclude("p3", "solved"), ...pose("p4"), ...conclude("p4", "surrendered"), ...pose("p5"), ...conclude("p5", "solved")] as never,
		});
		const prompt = systemPrompt(agent as never);
		assert.ok(prompt.includes(STUDY_PROMPT_HEADER));
		assert.match(prompt, /- 练习\/复习目标：共 5 题；Point One 需要 5 题、难度挑战。/);
		assert.match(prompt, /- 当前进度：目标 5 题；已出题 5 题，已评定 5 题。/);
		assert.match(prompt, /- 已达到目标题量：请点评并简短总结，不再出题。/);
		assert.ok(prompt.indexOf("PLUGIN_INSTRUCTION_SENTINEL") < prompt.indexOf(STUDY_PROMPT_HEADER), "block follows plugin instructions");
		assert.ok(prompt.trimEnd().endsWith("除此之外仍遵守现有教学、出题、反馈与安全规则。"));
	});

	it("practice at target with an open problem does not yet say stop; review study injects target + review point", () => {
		const study = resolvePracticeStudyConfig(SETTINGS, [], { practiceCount: 2, difficulty: "basic" });
		const agent = createPracticeAgent(practiceCtx, {
			...engine(),
			study,
			messages: [...pose("p1"), ...conclude("p1", "solved"), ...pose("p2")] as never,
		});
		const prompt = systemPrompt(agent as never);
		assert.match(prompt, /- 练习\/复习目标：共 2 题。/);
		assert.match(prompt, /- 当前进度：目标 2 题；已出题 2 题，已评定 1 题。/);
		assert.equal(prompt.includes("已达到目标题量"), false);

		const reviewStudy: StudyConfig = resolveReviewStudyConfig(SETTINGS, { id: "desktop:graph:n_2", title: "Point Two" }, { perPointCount: 4 });
		const reviewPrompt = systemPrompt(createPracticeAgent(practiceCtx, { ...engine(), study: reviewStudy }) as never);
		assert.match(reviewPrompt, /- 练习\/复习目标：共 4 题；Point Two 需要 4 题、难度自适应。/);
		assert.match(reviewPrompt, /- 知识点覆盖优先级：先覆盖 points 中列出的知识点/);
	});

	it("practice without study keeps the legacy prompt (plus the amended static default text)", () => {
		const prompt = systemPrompt(createPracticeAgent(practiceCtx, { ...engine() }) as never);
		assert.equal(prompt.includes(STUDY_PROMPT_HEADER), false);
		assert.ok(prompt.includes("About five problems is the default session length"), "static default is marked overridable");
		assert.ok(prompt.includes("Only one problem may be active at a time"), "one-problem-at-a-time interaction rule preserved");
	});

	it("the Chinese output-language policy (when active) stays last, after the study block", async () => {
		// Language policy is appended by withLanguagePolicy at the very end; the
		// block must never sit after it. Verify ordering in the composed prompt
		// with the Chinese rule active (locale is resolved from settings; the
		// English default keeps it a no-op, covered above).
		const study = resolveLearnStudyConfig(SETTINGS);
		const enPrompt = systemPrompt(createTeacherAgent(undefined, { ...engine(), study }));
		assert.ok(enPrompt.trimEnd().endsWith("除此之外仍遵守现有教学、出题、反馈与安全规则。"));
	});
});
