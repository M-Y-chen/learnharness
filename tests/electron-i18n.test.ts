/**
 * Electron-main localization: the CJS helper resolves the same saved
 * language as the renderer, keeps English as the key/fallback, and its
 * generated catalog stays in sync with the TypeScript source catalog.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const i18n = require(path.join(root, "electron", "i18n.cjs"));

describe("electron main i18n", () => {
	it("keeps English output identical and translates the Chinese catalog", () => {
		assert.equal(i18n.translate("en", "Check for Updates…"), "Check for Updates…");
		assert.equal(i18n.translate("en", "About {app}", { app: "LearnHarness 非官方二创版" }), "About LearnHarness 非官方二创版");
		assert.equal(i18n.translate("zh-CN", "Check for Updates…"), "检查更新…");
		assert.equal(i18n.translate("zh-CN", "About {app}", { app: "LearnHarness 非官方二创版" }), "关于 LearnHarness 非官方二创版");
		assert.equal(i18n.translate("zh-CN", "Untranslated key"), "Untranslated key");
		assert.equal(i18n.translate("zh-CN", "Quit {app}", { app: "LearnHarness 非官方二创版" }), "退出 LearnHarness 非官方二创版");
		// The OAuth callback page is user-visible: the display name replaces the retired brand.
		const callback = "Return to LearnHarness 非官方二创版 to view the sign-in result. You may close this tab.";
		assert.equal(i18n.translate("en", callback), callback);
		assert.equal(i18n.translate("zh-CN", callback), "请返回 LearnHarness 非官方二创版查看登录结果，可以关闭此标签页。");
	});

	it("createT binds a locale", () => {
		const t = i18n.createT("zh-CN");
		assert.equal(t("Zoom In"), "放大");
		assert.equal(t("Zoom Out"), "缩小");
		assert.equal(t("No Spelling Suggestions"), "没有拼写建议");
	});

	it("resolves a saved general.language and falls back to the build default", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-electron-i18n-"));
		try {
			assert.equal(i18n.readLocale(dir, { NODE_ENV: "production" }), "zh-CN", "production default");
			assert.equal(i18n.readLocale(dir, { NODE_ENV: "test" }), "en", "test default");
			fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ version: 1, general: { language: "en" } }));
			assert.equal(i18n.readLocale(dir, { NODE_ENV: "production" }), "en");
			fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ version: 1, general: { language: "zh-CN" } }));
			assert.equal(i18n.readLocale(dir, { NODE_ENV: "development", LH_DEFAULT_LOCALE: "en" }), "zh-CN", "saved choice wins");
			fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ version: 1, general: {} }));
			assert.equal(i18n.readLocale(dir, { NODE_ENV: "development", LH_DEFAULT_LOCALE: "en" }), "en");
			fs.writeFileSync(path.join(dir, "settings.json"), "{broken");
			assert.equal(i18n.readLocale(dir, { NODE_ENV: "production" }), "zh-CN", "corrupt record keeps the default");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("generated electron/i18n-zh.json matches the electron.source catalog", () => {
		const source = JSON.parse(fs.readFileSync(path.join(root, "lib", "i18n", "zh-CN", "electron.json"), "utf8"));
		const generated = JSON.parse(fs.readFileSync(path.join(root, "electron", "i18n-zh.json"), "utf8"));
		const sorted = Object.fromEntries(Object.entries(source).sort(([a], [b]) => a.localeCompare(b)));
		assert.deepEqual(generated, sorted);
	});
});
