/**
 * The AI language policy appended to learner-facing model instructions in
 * Chinese mode. English mode returns the upstream prompt byte-for-byte.
 *
 * The policy asks for Simplified Chinese in natural-language output while
 * preserving everything a machine, tool or protocol depends on. It is
 * deliberately appended LAST, after builtin, plugin and session-kind
 * instructions, so it governs the output language without rewriting any
 * upstream prompt text.
 *
 * `withLanguagePolicy` is idempotent and keeps the rule last: a prompt that
 * already carries the policy keeps it byte-for-byte when nothing follows it,
 * and a later-added instruction (for example an external agent's tool
 * guidance) moves the existing block back to the very end instead of
 * duplicating or burying it.
 */
import { currentAiLocale } from "./ai-locale.ts";
import type { Locale } from "./locale.ts";

export const ZH_OUTPUT_LANGUAGE_POLICY = `## 输出语言：简体中文

当前界面语言为简体中文。所有直接呈现给学习者的自然语言内容必须使用简体中文，包括讲解、提问、选项、反馈、标题、要点、总结、研究简报、演示说明、图示标注、知识图谱节点及其说明等。

以下内容保持原样、不要翻译或改写：代码、命令、公式、标识符、文件路径、URL、工具名及其参数名、JSON 字段名与键名、JSON 中协议规定的取值（如枚举与状态码）、协议标记、HTML/Markdown/LaTeX 语法、以及任何任务要求的既定输出格式。若任务给出了固定模板或结构化协议，严格按该格式输出，只把其中的自然语言文本写成简体中文；不要翻译 JSON 键名、工具名或协议规定的取值。用户明确要求保留原文的引用、术语或内容除外。`;

export function outputLanguagePolicy(locale: Locale = currentAiLocale()): string {
	return locale === "zh-CN" ? ZH_OUTPUT_LANGUAGE_POLICY : "";
}

/** The separator used around composed prompt blocks and the appended policy. */
const POLICY_SEPARATOR = "\n\n---\n\n";

/** Append the Chinese output-language policy LAST; English mode is a no-op.
 *  Idempotent: an already-appended policy is never duplicated, and if more
 *  instructions were composed after it, the single policy block is moved to
 *  the end so it remains the final instruction. */
export function withLanguagePolicy(prompt: string, locale: Locale = currentAiLocale()): string {
	const policy = outputLanguagePolicy(locale);
	if (!policy) return prompt;
	const body = prompt.trimEnd();
	if (!body) return policy;
	// Already the final block: keep it byte-for-byte.
	if (body === policy || body.endsWith(`${POLICY_SEPARATOR}${policy}`)) return body;
	// An earlier policy block followed by more text: move it back to the end.
	const earlier = body.indexOf(policy);
	if (earlier >= 0) {
		const before = body.slice(0, earlier).replace(/(?:\n\n---\n\n)+$/, "").trimEnd();
		const after = body.slice(earlier + policy.length).replace(/^(?:\n\n---\n\n)+/, "").trim();
		const rest = [before, after].filter(Boolean).join(POLICY_SEPARATOR);
		return rest ? `${rest}${POLICY_SEPARATOR}${policy}` : policy;
	}
	return `${body}${POLICY_SEPARATOR}${policy}`;
}
