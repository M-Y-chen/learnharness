/**
 * Pure translation core (safe in server, client and tests).
 *
 * The English source text is the key. A key is never mangled for Chinese:
 *
 *   translate("zh-CN", "Delete session?")              → "删除会话？"
 *   translate("en", "Delete {name}?", { name: "Foo" }) → "Delete Foo?"
 *   translate("zh-CN", "Delete {name}?", { name: "Foo" }) → "删除 Foo？"
 *
 * Interpolation uses `{name}` placeholders. A missing Chinese entry falls
 * back to the English key (with interpolation still applied), which keeps
 * the UI usable while a catalog entry is pending. Coverage is enforced by
 * scripts/check-i18n.mjs rather than by throwing at runtime.
 */
import type { Locale } from "./locale.ts";
import zhCN from "./zh-CN/index.ts";

export type TranslationParams = Record<string, string | number>;

const ZH_CN: Record<string, string> = zhCN;

/** The un-interpolated template for a key in a locale (English key = fallback). */
export function translateTemplate(locale: Locale, key: string): string {
	if (locale !== "zh-CN") return key;
	return Object.prototype.hasOwnProperty.call(ZH_CN, key) ? ZH_CN[key]! : key;
}

/** Replace `{name}` placeholders; unknown placeholders stay verbatim. */
export function interpolate(template: string, params?: TranslationParams): string {
	if (!params) return template;
	return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) =>
		Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
	);
}

/** Translate a key to a string (server, helpers, tests). */
export function translate(locale: Locale, key: string, params?: TranslationParams): string {
	return interpolate(translateTemplate(locale, key), params);
}

/**
 * Translate a value that is not a static key at the call site (theme names,
 * constant labels, messages received from the Electron main process, …).
 * The value is looked up in the catalog; unknown values pass through
 * unchanged (English brand names stay as-is). Interpolation still applies.
 * Static source strings should use translate()/t() so the coverage script can
 * see them; this helper is for dynamic-but-known text.
 */
export function translateKnown(locale: Locale, text: string, params?: TranslationParams): string {
	if (!text) return text;
	const translated = locale === "zh-CN" && Object.prototype.hasOwnProperty.call(ZH_CN, text) ? ZH_CN[text]! : text;
	return interpolate(translated, params);
}

/** Every translated key, for coverage scripts and tests. */
export function zhCatalog(): Readonly<Record<string, string>> {
	return ZH_CN;
}
