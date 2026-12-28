/**
 * i18n core tests (localized fork): English key identity, Chinese catalog
 * lookups, interpolation, fallback, defaults, language policy, and the
 * settings language field round-trip.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultLocale, htmlLang, isLocale, resolveLocale } from "../lib/i18n/locale.ts";
import { interpolate, translate, translateTemplate, zhCatalog } from "../lib/i18n/translate.ts";
import { ZH_OUTPUT_LANGUAGE_POLICY, outputLanguagePolicy, withLanguagePolicy } from "../lib/i18n/language-policy.ts";
import { parseGeneralSettingsBody } from "../src/server/settings-body.ts";
import { sanitizeUserSettings } from "../src/core/settings.ts";
import { resolveUiLocale } from "../src/server/locale.ts";

describe("i18n translate core", () => {
	it("keeps English source text byte-identical in English mode", () => {
		assert.equal(translate("en", "Cancel"), "Cancel");
		assert.equal(translate("en", "Delete {name}?", { name: "Foo" }), "Delete Foo?");
		assert.equal(translate("en", "LearnHarness 非官方二创版 {version} is ready", { version: "0.9.3" }), "LearnHarness 非官方二创版 0.9.3 is ready");
		assert.equal(translateTemplate("en", "Anything at all"), "Anything at all");
	});

	it("returns Simplified Chinese for translated keys", () => {
		assert.equal(translate("zh-CN", "Cancel"), "取消");
		assert.equal(translate("zh-CN", "LearnHarness 非官方二创版 {version} is ready", { version: "0.9.3" }), "LearnHarness 非官方二创版 0.9.3 已就绪");
		assert.equal(translate("zh-CN", "Delete {name}?", { name: "Foo" }), "删除 Foo？");
	});

	it("interpolates named placeholders and leaves unknown ones verbatim", () => {
		assert.equal(interpolate("a {x} b {y}", { x: 1, y: "two" }), "a 1 b two");
		assert.equal(interpolate("a {x} b {y}", { x: 1 }), "a 1 b {y}");
		assert.equal(interpolate("no params"), "no params");
	});

	it("falls back to the English key (with interpolation) when a translation is missing", () => {
		assert.equal(translate("zh-CN", "This key does not exist {n}", { n: 3 }), "This key does not exist 3");
		assert.equal(translateTemplate("zh-CN", "This key does not exist"), "This key does not exist");
	});

	it("catalog entries are nonempty strings", () => {
		const catalog = zhCatalog();
		assert.ok(Object.keys(catalog).length > 0);
		for (const [key, value] of Object.entries(catalog)) {
			assert.equal(typeof key, "string");
			assert.ok(typeof value === "string" && value.trim().length > 0, `empty translation for ${JSON.stringify(key)}`);
		}
	});

	it("plural keys share the Chinese form while English keys are distinct", () => {
		assert.equal(translate("en", "{n} session", { n: 1 }), "1 session");
		assert.equal(translate("en", "{n} sessions", { n: 2 }), "2 sessions");
		assert.equal(translate("zh-CN", "{n} session", { n: 1 }), "1 个会话");
		assert.equal(translate("zh-CN", "{n} sessions", { n: 2 }), "2 个会话");
	});
});

describe("locale identity and defaults", () => {
	it("recognizes only en and zh-CN", () => {
		assert.equal(isLocale("en"), true);
		assert.equal(isLocale("zh-CN"), true);
		assert.equal(isLocale("zh"), false);
		assert.equal(isLocale(undefined), false);
		assert.equal(htmlLang("zh-CN"), "zh-CN");
		assert.equal(htmlLang("en"), "en");
	});

	it("keeps upstream English as the test default, with env override", () => {
		const saved = process.env.LH_DEFAULT_LOCALE;
		try {
			delete process.env.LH_DEFAULT_LOCALE;
			assert.equal(defaultLocale(), "en", "NODE_ENV=test keeps English for existing assertions");
			process.env.LH_DEFAULT_LOCALE = "zh-CN";
			assert.equal(defaultLocale(), "zh-CN");
			process.env.LH_DEFAULT_LOCALE = "zh-CN";
			assert.equal(resolveLocale("en"), "en", "a saved choice wins over the default");
			process.env.LH_DEFAULT_LOCALE = "en";
			assert.equal(resolveLocale("zh-CN"), "zh-CN");
			assert.equal(resolveLocale("bogus"), "en");
		} finally {
			if (saved === undefined) delete process.env.LH_DEFAULT_LOCALE;
			else process.env.LH_DEFAULT_LOCALE = saved;
		}
	});

	it("resolves the UI locale from the settings record", () => {
		assert.equal(resolveUiLocale({ general: { language: "zh-CN" } }), "zh-CN");
		assert.equal(resolveUiLocale({ general: { language: "en" } }), "en");
		assert.equal(resolveUiLocale({}), defaultLocale());
		assert.equal(resolveUiLocale(null), defaultLocale());
	});
});

describe("settings.language schema", () => {
	it("accepts en / zh-CN and rejects anything else", () => {
		assert.deepEqual(parseGeneralSettingsBody({ language: "zh-CN" }), { ok: true, settings: { language: "zh-CN" } });
		assert.deepEqual(parseGeneralSettingsBody({ language: "en", autoUpdate: false }), { ok: true, settings: { language: "en", autoUpdate: false } });
		const bad = parseGeneralSettingsBody({ language: "fr" });
		assert.equal(bad.ok, false);
		assert.deepEqual(parseGeneralSettingsBody({}), { ok: true, settings: {} });
	});

	it("sanitizer keeps a valid language and drops invalid values", () => {
		assert.equal(sanitizeUserSettings({ version: 1, general: { language: "zh-CN" } })?.general?.language, "zh-CN");
		assert.equal(sanitizeUserSettings({ version: 1, general: { language: "zh-CN", autoUpdate: true } })?.general?.autoUpdate, true);
		assert.equal(sanitizeUserSettings({ version: 1, general: { language: "fr" } })?.general?.language, undefined);
		assert.equal(sanitizeUserSettings({ version: 1, general: { autoUpdate: true } })?.general?.language, undefined);
	});
});

describe("AI output language policy", () => {
	it("English mode leaves prompts byte-identical", () => {
		const prompt = "You are a teacher.\n\nBe precise.";
		assert.equal(withLanguagePolicy(prompt, "en"), prompt);
		assert.equal(outputLanguagePolicy("en"), "");
	});

	it("Chinese mode appends the policy last and keeps the original prompt intact", () => {
		const prompt = "You are a teacher.\n\nBe precise.";
		const result = withLanguagePolicy(prompt, "zh-CN");
		assert.ok(result.startsWith(prompt));
		assert.ok(result.endsWith(ZH_OUTPUT_LANGUAGE_POLICY));
		assert.ok(result.includes("简体中文"));
	});

	it("an empty prompt still receives the policy in Chinese mode", () => {
		assert.equal(withLanguagePolicy("", "zh-CN"), ZH_OUTPUT_LANGUAGE_POLICY);
		assert.equal(withLanguagePolicy("", "en"), "");
	});
});
