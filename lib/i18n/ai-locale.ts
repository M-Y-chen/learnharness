/**
 * Process-wide "current AI output locale" for the localized fork.
 *
 * Learner-facing model calls live in the agent layer, which may not import the
 * server/settings store (architecture: agents receive dependencies via
 * injected options). The server registers a resolver here once when its
 * locale module loads; agent prompt builders read the same saved-setting
 * truth through it. In isolated tests (no server import) or when no resolver
 * is registered, `defaultLocale()` applies: English under NODE_ENV=test,
 * zh-CN in production.
 */
import { defaultLocale, type Locale } from "./locale.ts";

let resolver: (() => Locale) | null = null;

/** Register the server's locale resolver (last registration wins). */
export function setAiLocaleResolver(fn: (() => Locale) | null): void {
	resolver = fn;
}

/** The locale learner-facing AI output should use right now. */
export function currentAiLocale(): Locale {
	try {
		return resolver?.() ?? defaultLocale();
	} catch {
		return defaultLocale();
	}
}
