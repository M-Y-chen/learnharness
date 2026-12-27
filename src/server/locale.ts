/**
 * Server-side UI locale resolution for the localized fork.
 *
 * A saved `general.language` always wins; otherwise the build/run default
 * applies (zh-CN in production, English under NODE_ENV=test so upstream
 * English assertions keep passing, or LH_DEFAULT_LOCALE). This is the single
 * place the server decides which language the chrome and learner-facing AI
 * output should use. The pure identity lives in lib/i18n/locale.ts.
 */
import { defaultLocale, isLocale, type Locale } from "../../lib/i18n/locale.ts";
import { setAiLocaleResolver } from "../../lib/i18n/ai-locale.ts";
import { readSettings } from "../store/settings.ts";

export { defaultLocale, htmlLang, isLocale, localeLabel, LOCALES, resolveLocale, type Locale } from "../../lib/i18n/locale.ts";

/** Resolve the effective locale from a settings record (or a loaded snapshot). */
export function resolveUiLocale(record: { general?: { language?: unknown } } | null | undefined): Locale {
	const saved = record?.general?.language;
	return isLocale(saved) ? saved : defaultLocale();
}

/** Resolve against the current on-disk settings record. */
export function currentUiLocale(): Locale {
	try {
		return resolveUiLocale(readSettings());
	} catch {
		return defaultLocale();
	}
}

// The agent layer cannot import the server/store; it reads the same saved
// setting through this registered resolver when composing learner-facing
// model instructions. Registering on module load keeps locale changes live
// without threading a locale through every background job factory.
setAiLocaleResolver(currentUiLocale);
