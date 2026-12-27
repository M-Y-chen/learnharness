/**
 * Server/core user-visible message localization (task-9, localized fork).
 *
 * Pure parsers/validators accept an optional locale that defaults to English,
 * so upstream English assertions stay untouched; the routes pass
 * currentUiLocale(). translateKnown() localizes dynamic-but-known messages
 * (ChatInputError, refusal envelopes, Electron errors) and passes external
 * text through unchanged.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { translateKnown } from "../lib/i18n/translate.ts";
import { parseAgentSettingsBody, parseAppearanceSettingsBody, parseSettingsBody } from "../src/server/settings-body.ts";
import { parseSourceDeletion, sessionKindUnavailableReason, validateChatSettings } from "../src/server/index.ts";
import { validateKeyShape } from "../src/core/auth-keys.ts";
import { parseFileAccessSettings } from "../src/core/file-access.ts";
import { parseThemeFile } from "../src/core/themes.ts";

describe("settings-body parsers localize their 400 messages", () => {
	it("defaults to English so existing assertions are unchanged", () => {
		assert.deepEqual(parseSettingsBody("nope"), { ok: false, error: "Invalid JSON body" });
		assert.deepEqual(parseSettingsBody({ model: { provider: 1 } }), { ok: false, error: "model must be {provider, id}" });
	});

	it("returns Chinese when the route passes the current locale", () => {
		assert.deepEqual(parseSettingsBody("nope", "zh-CN"), { ok: false, error: "JSON 请求体无效" });
		assert.deepEqual(parseSettingsBody({ thinkingLevel: 3 }, "zh-CN"), { ok: false, error: "thinkingLevel 必须是字符串" });
		const agent = parseAgentSettingsBody({ models: { bogus: {} } }, "zh-CN");
		assert.equal(agent.ok, false);
		assert.match(!agent.ok ? agent.error : "", /^未知角色 “bogus”（支持：/);
		const appearance = parseAppearanceSettingsBody({ colors: { sepia: "#000000" } }, "zh-CN");
		assert.equal(appearance.ok, false);
		assert.match(!appearance.ok ? appearance.error : "", /^未知颜色 “sepia”（支持：/);
		const width = parseAppearanceSettingsBody({ transcriptMaxWidth: 3 }, "zh-CN");
		assert.equal(width.ok, false);
		assert.match(!width.ok ? width.error : "", /transcriptMaxWidth 必须是 \d+ 到 \d+（rem）之间的偶数/);
	});
});

describe("core validators localize with an explicit locale and keep English by default", () => {
	it("catches unknown providers", () => {
		const english = validateChatSettings({ model: { provider: "no-such-provider", id: "x" } }, "en");
		assert.equal(english.ok, false);
		assert.match(!english.ok ? english.error : "", /^Unknown provider "no-such-provider" — configured: /);
		const chinese = validateChatSettings({ model: { provider: "no-such-provider", id: "x" } }, "zh-CN");
		assert.equal(chinese.ok, false);
		assert.match(!chinese.ok ? chinese.error : "", /^未知服务商 “no-such-provider” — 已配置：/);
	});

	it("localizes key shape errors with placeholders intact", () => {
		const en = validateKeyShape("TAVILY_API_KEY", "bad");
		assert.deepEqual(en, { ok: false, error: "TAVILY_API_KEY must start with \"tvly-\" (Tavily's key format)" });
		const zh = validateKeyShape("TAVILY_API_KEY", "bad", "zh-CN");
		assert.equal(zh.ok, false);
		assert.match(!zh.ok ? zh.error : "", /^TAVILY_API_KEY 必须以 "tvly-" 开头/);
		const short = validateKeyShape("BRAVE_API_KEY", "x", "zh-CN");
		assert.match(!short.ok ? short.error : "", /^BRAVE_API_KEY 至少需要 20 个字符/);
	});

	it("localizes theme, file-access and source-deletion validation", () => {
		const theme = parseThemeFile({ name: "X", mode: "blue", colors: {} }, "zh-CN");
		assert.equal(theme.ok, false);
		assert.equal(!theme.ok ? theme.error : "", "mode 必须是 \"dark\" 或 \"light\"");
		const access = parseFileAccessSettings({ folders: ["relative/path"] }, "zh-CN");
		assert.equal(access.ok, false);
		assert.match(!access.ok ? access.error : "", /fileAccess\.folders 的条目必须是绝对路径/);
		assert.throws(() => parseSourceDeletion({ sourceIds: [], folderIds: [], deleteSessions: false }, "zh-CN"), /请至少选择一个来源或文件夹。$/);
	});
});

describe("server session-kind refusals localize while codes stay stable", () => {
	type UnavailableKind = Extract<Parameters<typeof sessionKindUnavailableReason>[0], { status: "unavailable" }>;
	const unavailable = (reason: UnavailableKind["reason"], pluginName = "P"): UnavailableKind =>
		({ status: "unavailable", id: "teach", pluginId: "p", pluginName, reason });

	it("maps each known reason", () => {
		assert.equal(sessionKindUnavailableReason(unavailable("unbound"), "zh-CN"), "此旧版插件会话没有已保存的绑定。");
		assert.equal(sessionKindUnavailableReason(unavailable("session-unavailable", "Notes"), "zh-CN"), "来自“Notes”插件的会话类型不可用。");
		assert.equal(sessionKindUnavailableReason(unavailable("unbound"), "en"), "This older plugin session has no saved binding.");
	});
});

describe("translateKnown localizes dynamic-but-known server/UI messages", () => {
	it("translates known ChatInputError and refusal wording", () => {
		assert.equal(translateKnown("zh-CN", "Answer or dismiss the pending plugin question first"), "请先回答或关闭待处理的插件题目");
		assert.equal(translateKnown("zh-CN", "No model configured — set up your models first"), "尚未配置模型 — 请先完成模型设置");
		assert.equal(translateKnown("zh-CN", "No OpenAI key is set — add one in Settings → Providers"), "尚未设置 OpenAI 密钥 — 请在“设置 → 服务商”中添加");
		assert.equal(translateKnown("zh-CN", "Plugin host is not initialized"), "插件宿主尚未初始化");
	});

	it("leaves English mode and unknown/external text untouched", () => {
		assert.equal(translateKnown("en", "Answer or dismiss the pending plugin question first"), "Answer or dismiss the pending plugin question first");
		assert.equal(translateKnown("zh-CN", "fetch failed: ECONNRESET from upstream"), "fetch failed: ECONNRESET from upstream");
	});
});
