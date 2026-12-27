"use strict";

/**
 * Electron-main localization for the localized fork.
 *
 * The main process cannot import the TypeScript i18n module, so it reads a
 * generated copy of the electron domain catalog (lib/i18n/zh-CN/electron.json
 * -> electron/i18n-zh.json, kept in sync by scripts/sync-electron-i18n.mjs).
 * The file lives under electron/ so it is bundled into app.asar by
 * electron-builder.
 *
 * English stays the key/fallback: an unsupported or missing entry renders the
 * original English text. Locale resolution mirrors lib/i18n/locale.ts:
 *   saved general.language -> LH_DEFAULT_LOCALE -> NODE_ENV=test (en) -> zh-CN.
 */
const fs = require("node:fs");
const path = require("node:path");

let zh = {};
try {
	zh = require("./i18n-zh.json");
} catch {
	zh = {};
}

function interpolate(template, params) {
	if (!params) return template;
	return String(template).replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) =>
		Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
	);
}

function defaultLocale(env = process.env) {
	const override = env && env.LH_DEFAULT_LOCALE;
	if (override === "en" || override === "zh-CN") return override;
	if (env && env.NODE_ENV === "test") return "en";
	return "zh-CN";
}

/** Resolve the locale for Electron-native UI from the same settings record as the app. */
function readLocale(dataDir, env = process.env) {
	// Tests must stay deterministic regardless of a real data/settings.json on
	// the machine running them (English is the upstream test default).
	if (env && env.NODE_ENV === "test") return defaultLocale(env);
	try {
		const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8"));
		const saved = parsed && parsed.general && parsed.general.language;
		if (saved === "en" || saved === "zh-CN") return saved;
	} catch {
		/* absent/corrupt record follows the build default */
	}
	return defaultLocale(env);
}

function translate(locale, key, params) {
	const template = locale === "zh-CN" && Object.prototype.hasOwnProperty.call(zh, key) ? zh[key] : key;
	return interpolate(template, params);
}

/** A translator bound to one locale (kept for convenience in main.cjs). */
function createT(locale) {
	return (key, params) => translate(locale, key, params);
}

module.exports = { defaultLocale, readLocale, translate, createT };
