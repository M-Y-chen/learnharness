/**
 * AI output-language policy coverage (localized fork audit, task-12).
 *
 * Chinese mode must append the Simplified Chinese output rule to EVERY
 * learner-facing model call, as the FINAL instruction. English mode must
 * leave every prompt byte-for-byte identical to upstream. These tests drive
 * the real prompt builders with scripted faux engines (and real offline
 * fixtures for the native Claude Code / Antigravity ACP paths) and capture
 * the system prompt that actually reaches the model transport.
 *
 * Locale resolution is process-wide (lib/i18n/ai-locale.ts); each helper sets
 * a resolver and always restores it, so English assertions run with an
 * explicit `"en"` resolver rather than relying on NODE_ENV.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it, test, type TestContext } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, fauxText, type FauxResponseStep, type ToolCall } from "@earendil-works/pi-ai";
import { normalizeContext, getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";

import type { PiEngine } from "../src/agent/models.ts";
import type { RunClaude } from "../src/agent/claude-code/stream.ts";
import type { RunAcpBinary } from "../src/agent/antigravity/acp-agent.ts";
import type { GraphChain, GraphNode, NotesSource, SessionCheckpoint, CoverageEntry, ExtractionRunUsage, SessionFindings } from "../src/core/contracts.ts";
import type { CoverageLedger, GraphStore } from "../src/core/ports.ts";

// Isolate every config/store read from the real data directory BEFORE the
// app modules (which evaluate config.ts at load) are imported dynamically.
const DATA_DIR = mkdtempSync(join(tmpdir(), "lh-ai-language-policy-"));
process.env.LH_DATA_DIR = DATA_DIR;
process.env.LH_AUTH_FILE = join(DATA_DIR, "auth.json");

const { PATHS } = await import("../config.ts");
const { withLanguagePolicy, outputLanguagePolicy, ZH_OUTPUT_LANGUAGE_POLICY } = await import("../lib/i18n/language-policy.ts");
const { setAiLocaleResolver } = await import("../lib/i18n/ai-locale.ts");
const teacherAgent = await import("../src/agent/teacher-agent.ts");
const { composeSideChatInstructions, streamSideAnswer } = await import("../src/agent/side-chat.ts");
const { runResearcherAgent } = await import("../src/agent/subagents/researcher.ts");
const { runDemoBuilder } = await import("../src/agent/subagents/demo-builder.ts");
const { runVisualMaker } = await import("../src/agent/subagents/visual-maker.ts");
const { runPdfReaderAgent } = await import("../src/agent/subagents/pdf-reader.ts");
const { createExtractionPipeline, EXTRACTOR_INSTRUCTIONS, NOTES_EXTRACTOR_INSTRUCTIONS } = await import("../src/agent/subagents/extraction.ts");
const { createPluginInference } = await import("../src/server/plugin-inference.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { newUserMessage } = await import("../src/core/native-messages.ts");
const { readTool } = await import("../src/agent/tools/read.ts");
const { runPiTurn } = await import("../src/server/pi/ui-stream.ts");
const { modelFromAntigravityOffer } = await import("../src/agent/antigravity/catalog.ts");
const { rejectAntigravityStream } = await import("../src/agent/antigravity/provider.ts");
const { closeLiveAcpSession } = await import("../src/agent/antigravity/acp-agent.ts");
const { createClaudeCodeStreamFunction } = await import("../src/agent/claude-code/stream.ts");
const { CLAUDE_CODE_MODELS } = await import("../src/agent/claude-code/provider.ts");
const { AssistantMessageEventStream } = await import("@earendil-works/pi-ai/utils/event-stream");

const SEPARATOR = "\n\n---\n\n";
const FAKE_CLAUDE = fileURLToPath(new URL("./fixtures/claude-code/fake-claude.mjs", import.meta.url));
const CLAUDE_TEXT_SCENARIO = fileURLToPath(new URL("./fixtures/claude-code/text.jsonl", import.meta.url));
const FIXTURE_PDF = fileURLToPath(new URL("./fixtures/sample-3page.pdf", import.meta.url));

after(() => {
	rmSync(DATA_DIR, { recursive: true, force: true });
});

/** Run `fn` with an explicit AI output locale and always restore the resolver. */
async function inLocale<T>(locale: "en" | "zh-CN", fn: () => T | Promise<T>): Promise<T> {
	setAiLocaleResolver(() => locale);
	try {
		return await fn();
	} finally {
		setAiLocaleResolver(null);
	}
}

/** The system prompt of a model-facing context, whether it is still a
 *  `Context.systemPrompt` or already folded into the leading system message. */
function systemPromptOf(context: { systemPrompt?: string; messages?: unknown }): string {
	if (typeof context.systemPrompt === "string") return context.systemPrompt;
	return getCurrentSystemPrompt((context.messages ?? []) as never);
}

/** A scripted pi engine that records every system prompt it is handed. */
function capturingEngine(steps: FauxResponseStep[] = [() => fauxAssistantMessage("ok")]) {
	const faux = createFauxCore({});
	faux.setResponses(steps);
	const prompts: string[] = [];
	const engine: PiEngine = {
		model: faux.getModel(),
		streamFn: (model, context, options) => {
			prompts.push(systemPromptOf(context as never));
			return faux.streamSimple(model, context, options);
		},
	};
	return { engine, prompts };
}

/** A tool-call submission engine (the extractor/auditor deliverable shape). */
function submitEngine(name: string, input: unknown): { engine: PiEngine; prompts: string[] } {
	return capturingEngine([
		() => fauxAssistantMessage([fauxToolCall(name, input as ToolCall["arguments"], { id: `${name}-call` })], { stopReason: "toolUse" }),
	]);
}

function hasPolicy(text: string): boolean {
	return text.endsWith(ZH_OUTPUT_LANGUAGE_POLICY);
}

describe("output-language policy text and appender", () => {
	it("asks for Simplified Chinese in learner-facing natural language and exempts code, formulas, JSON and protocol", () => {
		const policy = ZH_OUTPUT_LANGUAGE_POLICY;
		assert.match(policy, /简体中文/);
		assert.match(policy, /自然语言/);
		assert.match(policy, /代码/);
		assert.match(policy, /公式/);
		assert.match(policy, /JSON 字段名与键名/);
		assert.match(policy, /工具名及其参数名/);
		assert.match(policy, /协议标记/);
		assert.match(policy, /不要翻译 JSON 键名、工具名或协议规定的取值/);
		assert.equal(outputLanguagePolicy("en"), "");
		assert.equal(outputLanguagePolicy("zh-CN"), policy);
	});

	it("English mode is a byte-identical no-op, including for prompts that already carry the policy", () => {
		const prompt = "You are a teacher.\n\nBe precise.";
		assert.equal(withLanguagePolicy(prompt, "en"), prompt);
		assert.equal(withLanguagePolicy("", "en"), "");
		const wrapped = withLanguagePolicy(prompt, "zh-CN");
		assert.equal(withLanguagePolicy(wrapped, "en"), wrapped);
	});

	it("Chinese mode appends the policy once, after the trimmed prompt", () => {
		const prompt = "You are a teacher.\n\nBe precise.";
		const result = withLanguagePolicy(prompt, "zh-CN");
		assert.equal(result, `${prompt}${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
		assert.ok(result.endsWith(ZH_OUTPUT_LANGUAGE_POLICY));
		assert.equal(withLanguagePolicy("", "zh-CN"), ZH_OUTPUT_LANGUAGE_POLICY);
		assert.equal(withLanguagePolicy("  \n\t", "zh-CN"), ZH_OUTPUT_LANGUAGE_POLICY);
		assert.equal(withLanguagePolicy("Only one line \n", "zh-CN"), `Only one line${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
	});

	it("is idempotent and keeps the policy last even when instructions were appended after it", () => {
		const base = "You are a teacher.";
		const once = withLanguagePolicy(base, "zh-CN");
		// Calling it again on an already-wrapped prompt does not duplicate the rule.
		assert.equal(withLanguagePolicy(once, "zh-CN"), once);
		assert.equal(once.split("## 输出语言：简体中文").length - 1, 1);
		// A later instruction (e.g. ACP tool guidance) forces the rule back to the end.
		const withGuidance = `${once}\n\nGUIDANCE BLOCK`;
		const moved = withLanguagePolicy(withGuidance, "zh-CN");
		assert.equal(moved, `${base}${SEPARATOR}GUIDANCE BLOCK${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
		assert.equal(moved.split("## 输出语言：简体中文").length - 1, 1);
		// The same holds when the guidance was joined without the separator.
		assert.equal(withLanguagePolicy(`${once}\n\nGUIDANCE BLOCK`, "zh-CN"), moved);
		// A different locale never rewrites Chinese content into English.
		assert.equal(withLanguagePolicy(once, "en"), once);
	});
});

describe("teacher / buildAppAgent", () => {
	it("English keeps the upstream prompt byte-identical; Chinese appends the policy last", async () => {
		const base = teacherAgent.composeInstructions("teacher");
		// The system prompt is composed when the agent is built, so the locale
		// resolver must be active for construction + prompt alike.
		const enPrompts = await inLocale("en", async () => {
			const en = capturingEngine();
			await teacherAgent.createTeacherAgent(undefined, { engine: en.engine }).prompt("Teach me about derivatives.");
			return en.prompts;
		});
		assert.equal(enPrompts.length, 1);
		assert.equal(enPrompts[0], base);
		assert.ok(!enPrompts[0]!.includes("输出语言"));

		const zhPrompts = await inLocale("zh-CN", async () => {
			const zh = capturingEngine([() => fauxAssistantMessage("好的，我们从导数开始。")]);
			await teacherAgent.createTeacherAgent(undefined, { engine: zh.engine }).prompt("教我导数。");
			return zh.prompts;
		});
		assert.equal(zhPrompts.length, 1);
		assert.equal(zhPrompts[0], withLanguagePolicy(base, "zh-CN"));
		assert.ok(zhPrompts[0]!.startsWith(base));
		assert.ok(hasPolicy(zhPrompts[0]!));
	});

	it("keeps the policy after plugin instructions (plugin rule is not the final block)", async () => {
		const base = teacherAgent.composeInstructions("teacher");
		const pluginRule = "PLUGIN OUTPUT RULE ALPHA";

		const enPrompts = await inLocale("en", async () => {
			const en = capturingEngine();
			await teacherAgent.createTeacherAgent(undefined, {
				engine: en.engine, chatId: "policy-plugin-en",
				pluginContributions: () => ({ instructions: [pluginRule], tools: [] }),
			}).prompt("Teach me.");
			return en.prompts;
		});
		assert.equal(enPrompts[0], `${base}${SEPARATOR}${pluginRule}`);

		const zhPrompts = await inLocale("zh-CN", async () => {
			const zh = capturingEngine([() => fauxAssistantMessage("好的。")]);
			await teacherAgent.createTeacherAgent(undefined, {
				engine: zh.engine, chatId: "policy-plugin-zh",
				pluginContributions: () => ({ instructions: [pluginRule], tools: [] }),
			}).prompt("教我。");
			return zh.prompts;
		});
		const captured = zhPrompts[0]!;
		assert.ok(captured.startsWith(base));
		assert.ok(captured.includes(pluginRule));
		assert.equal(captured, `${base}${SEPARATOR}${pluginRule}${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
		assert.ok(hasPolicy(captured));
	});

	it("keeps the policy after a session-kind prompt override", async () => {
		const kindRule = "KIND OUTPUT RULE BETA";
		const kind = { id: "lang:lesson" as const, prompts: { teacher: kindRule } };
		const expectedBase = teacherAgent.composeSessionKindInstructions("teacher", kindRule, {}, { enabled: false, toolDelta: undefined });
		assert.ok(expectedBase.includes(kindRule));

		const enPrompts = await inLocale("en", async () => {
			const en = capturingEngine();
			await teacherAgent.createTeacherAgent(undefined, { engine: en.engine, sessionKind: kind }).prompt("Teach me.");
			return en.prompts;
		});
		assert.equal(enPrompts[0], expectedBase);
		assert.ok(!enPrompts[0]!.includes("输出语言"));

		const zhPrompts = await inLocale("zh-CN", async () => {
			const zh = capturingEngine([() => fauxAssistantMessage("好的。")]);
			await teacherAgent.createTeacherAgent(undefined, { engine: zh.engine, sessionKind: kind }).prompt("教我。");
			return zh.prompts;
		});
		const captured = zhPrompts[0]!;
		assert.ok(captured.startsWith(expectedBase));
		assert.ok(captured.includes(kindRule));
		assert.equal(captured, `${expectedBase}${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
		assert.ok(hasPolicy(captured));
	});
});

describe("side-chat", () => {
	it("English composition equals the raw prompt segments; Chinese appends the policy last", async () => {
		// Independent byte-identity check: mirror the documented segment order
		// from the repository prompt sources (no policy involved).
		const read = (rel: string) => readFileSync(join(PATHS.root, "src", "agent", "prompts", ...rel.split("/")), "utf-8");
		const raw = [
			read("side-chat/00-base.md"),
			read("shared/10-voice.md"),
			read("shared/15-accuracy.md"),
			read("shared/40-formatting.md"),
			read("side-chat/90-style.md"),
		].map((s) => s.trim()).filter(Boolean).join(SEPARATOR);

		const en = await inLocale("en", () => composeSideChatInstructions({}));
		assert.equal(en, raw);
		assert.ok(!en.includes("输出语言"));

		const zh = await inLocale("zh-CN", () => composeSideChatInstructions({}));
		assert.equal(zh, `${raw}${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
		assert.ok(hasPolicy(zh));
	});

	it("streams one-shot side answers with the policy in the captured system prompt", async () => {
		const turns = [{ role: "user" as const, text: "Why is the derivative a rate?" }];
		for (const locale of ["en", "zh-CN"] as const) {
			const instructions = await inLocale(locale, () => composeSideChatInstructions({}));
			const cap = capturingEngine([() => fauxAssistantMessage("Because it measures change.")]);
			await inLocale(locale, () => streamSideAnswer({ engine: cap.engine, instructions, turns }));
			assert.equal(cap.prompts.length, 1);
			assert.equal(cap.prompts[0], instructions);
			assert.equal(hasPolicy(cap.prompts[0]!), locale === "zh-CN");
		}
	});
});

describe("subagents", () => {
	it("researcher appends the policy last in Chinese, byte-identical in English", async () => {
		const en = capturingEngine([() => fauxAssistantMessage("Sources found.")]);
		await inLocale("en", () => runResearcherAgent("Find sources.", { engine: en.engine }));
		assert.equal(en.prompts.length, 1);
		assert.ok(!en.prompts[0]!.includes("输出语言"));

		const zh = capturingEngine([() => fauxAssistantMessage("已找到来源。")]);
		await inLocale("zh-CN", () => runResearcherAgent("查找来源。", { engine: zh.engine }));
		assert.equal(zh.prompts[0], `${en.prompts[0]}${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
		assert.ok(hasPolicy(zh.prompts[0]!));
	});

	it("demo-builder appends the policy last in Chinese, byte-identical in English", async () => {
		const headless = { unavailableReason: () => null } as never;
		const en = capturingEngine([() => fauxAssistantMessage("Built and tested.")]);
		await inLocale("en", () => runDemoBuilder({ title: "Derivative demo", brief: "Show the slope." }, { engine: en.engine, headless }));
		assert.equal(en.prompts.length, 1);
		assert.ok(!en.prompts[0]!.includes("输出语言"));

		const zh = capturingEngine([() => fauxAssistantMessage("已构建并测试。")]);
		await inLocale("zh-CN", () => runDemoBuilder({ title: "导数演示", brief: "展示斜率。" }, { engine: zh.engine, headless }));
		assert.equal(zh.prompts[0], `${en.prompts[0]}${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
		assert.ok(hasPolicy(zh.prompts[0]!));
	});

	it("visual-maker appends the policy last after the base and image/PDF instructions", async () => {
		const headless = { unavailableReason: () => null, renderSvg: async () => Buffer.alloc(0) } as never;
		const en = capturingEngine([() => fauxAssistantMessage("Notes.")]);
		await inLocale("en", () => runVisualMaker({ brief: "Draw a parabola." }, { engine: en.engine, headless }));
		assert.equal(en.prompts.length, 1);
		assert.ok(!en.prompts[0]!.includes("输出语言"));

		const zh = capturingEngine([() => fauxAssistantMessage("说明。")]);
		await inLocale("zh-CN", () => runVisualMaker({ brief: "画一条抛物线。" }, { engine: zh.engine, headless }));
		assert.equal(zh.prompts[0], `${en.prompts[0]}${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
		assert.ok(hasPolicy(zh.prompts[0]!));
	});

	it("pdf-reader appends the policy last in Chinese (non-ACP and ACP branches both wrap INSTRUCTIONS)", async () => {
		const headless = {
			available: () => true, unavailableReason: () => null,
			runDemo: async () => { throw new Error("unused"); },
			renderSvg: async () => { throw new Error("unused"); },
			renderPdfPages: async () => [],
		} as never;
		const step = () => fauxAssistantMessage([fauxText("Read the requested document (p. 1).")]);
		const en = capturingEngine([step(), step()]);
		await inLocale("en", () => runPdfReaderAgent({ path: FIXTURE_PDF, question: "Read page 1" }, { engine: en.engine, headless }));
		assert.ok(en.prompts.length >= 1);
		assert.ok(!en.prompts[0]!.includes("输出语言"));

		const zh = capturingEngine([step(), step()]);
		await inLocale("zh-CN", () => runPdfReaderAgent({ path: FIXTURE_PDF, question: "阅读第 1 页" }, { engine: zh.engine, headless }));
		assert.ok(zh.prompts.length >= 1);
		assert.equal(zh.prompts[0], `${en.prompts[0]}${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
		assert.ok(hasPolicy(zh.prompts[0]!));
	});
});

// ── extraction: minimal in-memory ledgers (same shape as tests/extraction.test.ts) ──
function memoryLedgers() {
	const nodes: GraphNode[] = [];
	const chains: GraphChain[] = [];
	const checkpoints: SessionCheckpoint[] = [];
	const coverage: CoverageEntry[] = [];
	const sources = new Map<string, NotesSource>();
	const positions = new Map<string, { x: number; y: number }>();
	const coverageLedger: CoverageLedger = {
		append: (e) => void coverage.push({ ...e }),
		read: () => coverage.map((e) => ({ ...e })),
		rewrite: (next) => void coverage.splice(0, coverage.length, ...next.map((e) => ({ ...e }))),
	};
	const graphStore = {
		appendNode: (n: GraphNode) => void nodes.push(n),
		readNodes: () => nodes.map((n) => ({ ...n })),
		appendChain: (c: GraphChain) => void chains.push(c),
		readChains: () => chains.map((c) => ({ ...c, premises: [...c.premises], provenance: [...c.provenance] })),
		appendCheckpoint: (c: SessionCheckpoint) => void checkpoints.push(c),
		readCheckpoints: () => checkpoints.map((c) => ({ ...c })),
		upsertSource: (s: NotesSource) => {
			const prev = sources.get(s.id);
			sources.set(s.id, { ...s, extractions: [...(prev?.extractions ?? [])] });
		},
		readSources: () => [...sources.values()].map((s) => ({ ...s, extractions: [...(s.extractions ?? [])] })),
		deleteSources: (ids: ReadonlySet<string>) => [...ids].reduce((count, id) => count + Number(sources.delete(id)), 0),
		appendSourceUsage: (id: string, entry: ExtractionRunUsage) => {
			const source = sources.get(id);
			if (!source) return;
			if (!source.extractions?.some((r) => r.startedAt === entry.startedAt)) {
				source.extractions = [...(source.extractions ?? []), entry];
			}
		},
		readPositions: () => Object.fromEntries([...positions].map(([id, p]) => [id, { ...p }])),
		writePositions: (next: Record<string, { x: number; y: number }>) => {
			positions.clear();
			for (const [id, p] of Object.entries(next)) positions.set(id, { x: p.x, y: p.y });
		},
		rewriteLedgers: (next: { nodes?: GraphNode[]; chains?: GraphChain[]; checkpoints?: SessionCheckpoint[] }) => {
			if (next.nodes) nodes.splice(0, nodes.length, ...next.nodes.map((n) => ({ ...n, provenance: [...n.provenance], aliases: [...n.aliases] })));
			if (next.chains) chains.splice(0, chains.length, ...next.chains.map((c) => ({ ...c, premises: [...c.premises], provenance: [...c.provenance] })));
			if (next.checkpoints) checkpoints.splice(0, checkpoints.length, ...next.checkpoints.map((c) => ({ ...c })));
		},
	} satisfies GraphStore;
	return { graphStore, coverage: coverageLedger };
}

const FINDINGS: SessionFindings = {
	propositions: [
		{ id: "p1", name: "Derivative", statement: "The derivative measures how fast a function changes", aliases: [], messageId: "a2" },
		{ id: "p2", name: "Chain rule", statement: "The chain rule differentiates composed functions by multiplying local rates.", aliases: [], messageId: "a1" },
	],
	chains: [{ premises: ["p1"], conclusion: "p2" }],
};

function extractionFixtureChat(): string {
	const chat = chatStore.createChat("Policy coverage fixture");
	const now = Date.now();
	const assistant = (id: string, text: string) => [
		{
			id, role: "assistant", timestamp: now,
			content: [{ type: "text", text }],
			api: "openai-completions", provider: "openrouter", model: "test",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop",
		} as never,
	];
	chatStore.saveMessages(chat.id, [
		{ id: "u1", role: "user", content: "teach me the chain rule", timestamp: now } as never,
		...assistant("a1", "The chain rule composes rates of change along a path."),
		{ id: "u2", role: "user", content: "go on", timestamp: now } as never,
		...assistant("a2", "The derivative measures how fast a function changes."),
		{ id: "u3", role: "user", content: "check me", timestamp: now } as never,
	]);
	return chat.id;
}

describe("extraction (extractor / notes extractor / auditor)", () => {
	it("English prompts equal the raw instructions; Chinese prompts carry the policy last on all three stages", async () => {
		const created: string[] = [];
		try {
			// English: chat extraction → extractor + auditor with no policy.
			const chatIdEn = extractionFixtureChat();
			created.push(chatIdEn);
			const enExtractor = submitEngine("submit_findings", FINDINGS);
			const enAuditor = submitEngine("submit_review", { links: [] });
			const enPipeline = createExtractionPipeline({ chatStore, ...memoryLedgers(), extractor: enExtractor.engine, auditor: enAuditor.engine });
			await inLocale("en", () => enPipeline.runExtraction(chatIdEn));
			assert.equal(enExtractor.prompts[0], EXTRACTOR_INSTRUCTIONS);
			assert.ok(!enExtractor.prompts[0]!.includes("输出语言"));
			assert.ok(enAuditor.prompts[0]!.includes("You reconcile newly extracted knowledge"));
			assert.ok(!enAuditor.prompts[0]!.includes("输出语言"));

			// Chinese: chat extraction → extractor + auditor end with the policy.
			const chatIdZh = extractionFixtureChat();
			created.push(chatIdZh);
			const zhExtractor = submitEngine("submit_findings", FINDINGS);
			const zhAuditor = submitEngine("submit_review", { links: [] });
			const zhPipeline = createExtractionPipeline({ chatStore, ...memoryLedgers(), extractor: zhExtractor.engine, auditor: zhAuditor.engine });
			await inLocale("zh-CN", () => zhPipeline.runExtraction(chatIdZh));
			assert.equal(zhExtractor.prompts[0], `${EXTRACTOR_INSTRUCTIONS}${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
			assert.ok(hasPolicy(zhExtractor.prompts[0]!));
			assert.ok(zhAuditor.prompts[0]!.includes("You reconcile newly extracted knowledge"));
			assert.equal(zhAuditor.prompts[0], `${enAuditor.prompts[0]}${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
			assert.ok(hasPolicy(zhAuditor.prompts[0]!));

			// Chinese: notes import → notes extractor + auditor end with the policy.
			const notesExtractor = submitEngine("submit_findings", FINDINGS);
			const notesAuditor = submitEngine("submit_review", { links: [] });
			const notesPipeline = createExtractionPipeline({ chatStore, ...memoryLedgers(), extractor: notesExtractor.engine, auditor: notesAuditor.engine });
			await inLocale("zh-CN", () => notesPipeline.importNotes({ filePath: join(DATA_DIR, "notes.md"), text: "Derivative notes: the derivative is a rate." }));
			assert.equal(notesExtractor.prompts[0], `${NOTES_EXTRACTOR_INSTRUCTIONS}${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
			assert.ok(hasPolicy(notesExtractor.prompts[0]!));
			assert.ok(hasPolicy(notesAuditor.prompts[0]!));
		} finally {
			for (const id of created) {
				try { unlinkSync(join(PATHS.chats, `${id}.json`)); } catch { /* already gone */ }
			}
		}
	});
});

describe("plugin inference (host-mediated)", () => {
	it("appends the policy last to the plugin's own instructions; English stays byte-identical", async () => {
		const directory = mkdtempSync(join(tmpdir(), "lh-policy-plugin-inference-"));
		const controller = new AbortController();
		try {
			const spec = { provider: "fixture", id: "explicit-model", thinkingLevel: "medium" } as const;
			const listing = {
				models: [{ provider: spec.provider, id: spec.id, name: "Explicit fixture model", reasoning: true, input: ["text"], supportedLevels: ["off", "medium"], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
				providers: [{ id: spec.provider, envVar: "FIXTURE_KEY", keyPresent: true }],
				defaults: { model: spec },
				rolePins: { researcher: { model: spec }, demoBuilder: null, visualMaker: null, extractor: null, auditor: null, sideQuestion: null },
				slots: { strong: { model: spec }, cheap: null, vision: null },
			};
			const contexts: { messages: { role: string; content: unknown }[] }[] = [];
			const adapter = createPluginInference({ signal: controller.signal, dataDirectory: directory }, {
				catalog: () => listing as never,
				providerKeyPresent: () => true,
				engineForSpec: (pin) => ({
					model: { api: "fixture", provider: pin.provider, id: pin.id } as never,
					level: pin.thinkingLevel ?? "medium",
					streamFn: (_model, context) => {
						contexts.push(context as never);
						const message = {
							role: "assistant", api: "fixture", provider: pin.provider, model: pin.id, timestamp: 1,
							usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 } },
							stopReason: "stop", content: [{ type: "text", text: "Done" }],
						};
						const stream = new AssistantMessageEventStream();
						stream.push({ type: "start", partial: message as never });
						stream.push({ type: "done", reason: "stop", message: message as never });
						stream.end();
						return stream;
					},
				}),
			});
			const request = () => ({
				model: spec, purpose: "background" as const,
				context: { systemPrompt: "Plugin task instructions", messages: [{ role: "user" as const, content: "Explicit task", timestamp: 1 }] },
			});
			const systemOf = (index: number) => {
				const system = contexts[index]?.messages.find((message) => message.role === "system");
				assert.ok(system, "normalizeContext folds the system prompt into a leading system message");
				return String(system.content);
			};

			await inLocale("en", () => adapter.inference.complete(request()));
			assert.equal(systemOf(0), "Plugin task instructions");

			await inLocale("zh-CN", () => adapter.inference.complete(request()));
			assert.equal(systemOf(1), `Plugin task instructions${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
			assert.ok(hasPolicy(systemOf(1)));
		} finally {
			controller.abort();
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

/** Offline Antigravity ACP fixture that records the append prompt sent to `session/new`. */
function acpPolicyFixture(capturePath: string): RunAcpBinary {
	const script = `
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const sessionId = "policy-session";
let server;
rl.on("line", async (line) => {
	const request = JSON.parse(line);
	if (request.method === "initialize") reply(request.id, { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.28" }, agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {} } } });
	else if (request.method === "session/new" || request.method === "session/resume") {
		fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ method: request.method, meta: request.params._meta || {} }));
		server = request.params.mcpServers && request.params.mcpServers[0];
		if (server) await fetch(server.url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: server.headers[0].value }, body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list", params: {} }) });
		reply(request.id, { sessionId, configOptions: [{ id: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini Neon" }] }] });
	} else if (request.method === "session/set_model" || request.method === "session/close") reply(request.id, {});
	else if (request.method === "session/prompt") {
		send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Native answer." } } } });
		reply(request.id, { stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 2 } });
	}
});
`;
	return (_args, options) => spawn(process.execPath, ["-e", script], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
}

describe("ACP: Antigravity native frontend", () => {
	const antigravityEngine = () => ({
		model: modelFromAntigravityOffer({ id: "gemini-4-neon", name: "Gemini Neon" }),
		level: "off" as const,
		streamFn: rejectAntigravityStream,
	});

	for (const locale of ["en", "zh-CN"] as const) {
		it(`teacher with learner-file tools sends the policy as the final append block (${locale})`, { timeout: 20_000 }, async () => {
			const capturePath = join(DATA_DIR, `agy-acp-${locale}.json`);
			const chatId = `policy-agy-${locale}`;
			const runAcp = acpPolicyFixture(capturePath);
			try {
				await inLocale(locale, async () => {
					// The system prompt is composed when the agent is built; the locale
					// resolver must be active here too.
					const agent = teacherAgent.createTeacherAgent(undefined, {
						chatId, engine: antigravityEngine(), messages: [newUserMessage("Start")],
						// An explicit read tool makes the ACP frontend append its file-tool
						// guidance — the ordering case this suite pins.
						tools: { read: readTool }, runAcp,
					});
					const handle = runPiTurn({ agent, onFinish: () => {} });
					await new Response(handle.subscribe()).text();
					await agent.waitForIdle();
				});
				const meta = JSON.parse(readFileSync(capturePath, "utf8")) as { meta?: { antigravity?: { systemPrompt?: { append?: string } } } };
				const append = meta.meta?.antigravity?.systemPrompt?.append;
				assert.ok(typeof append === "string" && append.length > 0, "session/new carries an append system prompt");
				const base = teacherAgent.composeInstructions("teacher");
				const guidance = "For learner files, use the LearnHarness file tools. If no LearnHarness file tool can read it or the result is unreadable, tell the learner what happened and ask for the file in a supported format. Don’t use a shell command to work around it.";
				assert.ok(append.includes(guidance), "file-tool guidance is present for read/pdf tools");
				if (locale === "en") {
					assert.equal(append, `${base}\n\n${guidance}`);
					assert.ok(!append.includes("输出语言"));
				} else {
					// The policy is the FINAL block: tool guidance precedes it.
					assert.equal(append, `${base}${SEPARATOR}${guidance}${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
					assert.ok(hasPolicy(append));
				}
			} finally {
				await closeLiveAcpSession(chatId);
			}
		});
	}
});

describe("ACP: Claude Code CLI", () => {
	it("writes the captured --system-prompt-file unchanged in English and policy-last in Chinese", { timeout: 20_000 }, async (t: TestContext) => {
		const dir = mkdtempSync(join(tmpdir(), "lh-policy-claude-"));
		const scenarioFile = join(dir, "scenario.jsonl");
		writeFileSync(scenarioFile, readFileSync(CLAUDE_TEXT_SCENARIO));
		const children: ChildProcessWithoutNullStreams[] = [];
		let lastSystemPrompt = "";
		const runClaude: RunClaude = (args, options) => {
			const systemFile = args[args.indexOf("--system-prompt-file") + 1];
			assert.ok(systemFile, "--system-prompt-file is passed to the CLI");
			lastSystemPrompt = readFileSync(systemFile, "utf8");
			const child = spawn(process.execPath, [FAKE_CLAUDE, ...args], {
				cwd: options.cwd,
				env: { ...options.env, FAKE_CLAUDE_SCENARIO: scenarioFile },
				stdio: ["pipe", "pipe", "pipe", "ipc"],
			}) as ChildProcessWithoutNullStreams;
			children.push(child);
			return child;
		};
		t.after(() => {
			for (const child of children) child.kill("SIGKILL");
			rmSync(dir, { recursive: true, force: true });
		});
		const model = CLAUDE_CODE_MODELS[0]!;
		const run = async (locale: "en" | "zh-CN", systemPrompt: string, sessionId: string) => {
			const context = normalizeContext({ systemPrompt, messages: [{ role: "user", content: "hi", timestamp: 0 }], tools: [] });
			const stream = await inLocale(locale, () => createClaudeCodeStreamFunction(runClaude)(model, context, { sessionId }));
			for await (const _event of stream) { /* drain to completion */ }
			return lastSystemPrompt;
		};

		// English: the prompt reaches the CLI file byte-for-byte (no policy added).
		const plain = "You are a tutor.\n\nBe precise.";
		assert.equal(await run("en", plain, "policy-claude-en"), plain);

		// Chinese: an unwrapped prompt gets the policy appended last.
		const zhPlain = await run("zh-CN", plain, "policy-claude-zh");
		assert.equal(zhPlain, `${plain}${SEPARATOR}${ZH_OUTPUT_LANGUAGE_POLICY}`);
		assert.ok(hasPolicy(zhPlain));

		// Chinese: an already-wrapped builder prompt is not duplicated; the rule
		// stays the final block after any trailing guidance.
		const wrapped = await inLocale("zh-CN", () => composeSideChatInstructions({}));
		assert.equal(await run("zh-CN", wrapped, "policy-claude-zh-wrapped"), wrapped);
		assert.ok(hasPolicy(await run("zh-CN", `${wrapped}${SEPARATOR}TRAILING GUIDANCE`, "policy-claude-zh-moved")));
		assert.equal((await run("zh-CN", `${wrapped}${SEPARATOR}TRAILING GUIDANCE`, "policy-claude-zh-moved")).split("## 输出语言：简体中文").length - 1, 1);
	});
});
