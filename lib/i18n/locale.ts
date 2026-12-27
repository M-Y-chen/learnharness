/**
 * UI locale identity for the localized fork.
 *
 * The app ships with Simplified Chinese as its default UI language and keeps
 * English as a switchable language. `en` is also the fallback used whenever a
 * string has no Chinese catalog entry, so an untranslated string can never
 * break the interface.
 *
 * `defaultLocale()` resolves the build/run default:
 *   - `LH_DEFAULT_LOCALE=en|zh-CN` overrides it (useful for builds/tests),
 *   - `NODE_ENV=test` keeps upstream English so existing English assertions
 *     stay valid,
 *   - otherwise this localized fork defaults to `zh-CN`.
 * A saved `general.language` in the settings record always wins over the
 * default (resolved by the server / settings UI).
 */

export type Locale = "en" | "zh-CN";

/** All UI languages offered by this fork, in display order. */
export const LOCALES = ["zh-CN", "en"] as const satisfies readonly Locale[];

export function isLocale(value: unknown): value is Locale {
	return value === "en" || value === "zh-CN";
}

/** Coerce an unknown value to a supported locale; unsupported/missing → default. */
export function resolveLocale(value: unknown): Locale {
	return isLocale(value) ? value : defaultLocale();
}

/** The build/run default when the user has not saved an explicit choice. */
export function defaultLocale(): Locale {
	const override = typeof process !== "undefined" ? process.env.LH_DEFAULT_LOCALE : undefined;
	if (isLocale(override)) return override;
	if (typeof process !== "undefined" && process.env.NODE_ENV === "test") return "en";
	return "zh-CN";
}

/** Native display name of a locale (language pickers show names in their own language). */
export function localeLabel(locale: Locale): string {
	return locale === "zh-CN" ? "简体中文" : "English";
}

/** BCP-47 tag for the `<html lang>` attribute. */
export function htmlLang(locale: Locale): string {
	return locale === "zh-CN" ? "zh-CN" : "en";
}
