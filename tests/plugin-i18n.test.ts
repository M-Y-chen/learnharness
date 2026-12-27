import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pluginDisplayDescription, pluginDisplayName, pluginTranslator } from "../components/plugin-display.ts";
import { translator as codingTranslator } from "../plugins/coding-questions/src/i18n.ts";
import { translator as drawingTranslator } from "../plugins/drawing-pad/src/i18n.ts";
import { translate } from "../lib/i18n/translate.ts";

/** Localized fork: built-in plugin copy follows the host locale without changing
 * manifest fields, the public plugin context or the English source output. */

const flashcards = {
	id: "flashcards",
	manifest: {
		name: "Flashcards",
		description: "Generate fact-recall cues from your knowledge graph and review them with FSRS-6. Generation uses your configured model and may incur cost. Native only; no Anki integration.",
	},
};
const community = { id: "my-community-plugin", manifest: { name: "My Community Plugin", description: "Third-party copy" } };

test("built-in manifest names and descriptions localize at the display layer", () => {
	assert.equal(pluginDisplayName(flashcards, "en"), "Flashcards");
	assert.equal(pluginDisplayName(flashcards, "zh-CN"), "闪卡");
	assert.equal(pluginDisplayDescription(flashcards, "zh-CN"), "根据你的知识图谱生成事实回忆卡片，并用 FSRS-6 进行复习。生成过程使用你配置的模型，可能产生费用。仅支持原生功能；不集成 Anki。");
	for (const [name, chinese] of [
		["Flashcards", "闪卡"],
		["Coding questions", "编程题"],
		["Drawing Pad", "画板"],
		["Rich code blocks", "富代码块"],
		["Session Notes", "会话笔记"],
	] as const) {
		const plugin = { id: name.toLowerCase().replaceAll(" ", "-"), manifest: { name, description: `${name} English description` } };
		assert.equal(pluginDisplayName(plugin, "zh-CN"), chinese);
		// Every built-in description has a Chinese entry too (checked against the real manifests below).
	}
	for (const id of ["flashcards", "coding-questions", "drawing-pad", "rich-code-blocks", "session-notes"]) {
		const manifest = JSON.parse(readFileSync(new URL(`../plugins/${id}/manifest.json`, import.meta.url), "utf8")) as { name: string; description: string };
		assert.notEqual(pluginDisplayName({ id, manifest }, "zh-CN"), manifest.name, `${id} name`);
		const description = pluginDisplayDescription({ id, manifest }, "zh-CN");
		assert.ok(description && description !== manifest.description && /[\u4e00-\u9fff]/.test(description), `${id} description`);
		// The manifest itself stays as authored.
		assert.equal(manifest.name, pluginDisplayName({ id, manifest }, "en"));
	}
});

test("community plugin names and descriptions pass through unchanged", () => {
	assert.equal(pluginDisplayName(community, "zh-CN"), "My Community Plugin");
	assert.equal(pluginDisplayDescription(community, "zh-CN"), "Third-party copy");
	assert.equal(pluginDisplayName({ id: "no-manifest" }, "zh-CN"), "no-manifest");
	assert.equal(pluginDisplayDescription({ id: "no-manifest" }, "zh-CN"), undefined);
});

test("host translator localizes plugin copy with interpolation and keeps English identity", () => {
	assert.equal(pluginTranslator("zh-CN")("Review all"), "复习全部");
	assert.equal(pluginTranslator("zh-CN")("{count} cues", { count: 3 }), "3 张线索卡");
	assert.equal(pluginTranslator("en")("{count} cues", { count: 3 }), "3 cues");
	assert.equal(pluginTranslator("zh-CN")("An unknown key stays verbatim"), "An unknown key stays verbatim");
});

test("built-in plugin translators use ctx.t when present and fall back to English without it", () => {
	const ctx = { t: (key: string, params?: Record<string, string | number>) => translate("zh-CN", key, params) };
	assert.equal(codingTranslator(ctx)("Tests passed"), "测试通过");
	assert.equal(codingTranslator(ctx)("Could not launch test process: {detail}", { detail: "ENOENT" }), "无法启动测试进程：ENOENT");
	// Older hosts omit `t`: interpolation must still match the upstream English text.
	assert.equal(codingTranslator({})("Could not launch test process: {detail}", { detail: "ENOENT" }), "Could not launch test process: ENOENT");
	assert.equal(drawingTranslator(ctx)("Drawing tools. {tool} selected.", { tool: translate("zh-CN", "Pen") }), "绘图工具。已选择画笔。");
	assert.equal(drawingTranslator(undefined)("Drawing tools. {tool} selected.", { tool: "Pen" }), "Drawing tools. Pen selected.");
});

test("representative built-in plugin UI copy is covered by the Chinese catalog", () => {
	for (const [english, chinese] of [
		["Review selected", "复习所选项"],
		["Practice mode does not change your review schedule.", "练习模式不会改变你的复习计划。"],
		["Flashcard review", "闪卡复习"],
		["Desired retention (%)", "目标保留率（%）"],
		["Generate from file…", "从文件生成…"],
		["Test output", "测试输出"],
		["Model solution", "参考解答"],
		["Drawing pad", "画板"],
		["Show question", "显示题目"],
		["Open Notes", "打开笔记"],
		["Chemical structures", "化学结构式"],
		["Use one ABC tune per block.", "每个代码块只能包含一首 ABC 乐曲。"],
	] as const) {
		assert.equal(translate("zh-CN", english), chinese);
	}
});
