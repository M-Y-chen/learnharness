import type { Locale } from "@/lib/i18n/locale.ts";
import { translate, translateKnown } from "@/lib/i18n/translate.ts";

/**
 * Localized background-job activity line. The job record stores English
 * progress text; fixed values live in the catalog (common.json). Two shapes
 * carry a technical payload — own prefixes are translated, the payload
 * (page number, tool name) stays as stored. Tool-call progress such as
 * `web_search: "query"` or `web_fetch: host` is technical and passes through.
 */
const RENDERING_PAGE = /^rendering page (\d+)$/;
const TOOL_PREFIX = "tool: ";

export function activityLabel(activity: string, locale: Locale): string {
	if (!activity) return activity;
	const page = RENDERING_PAGE.exec(activity);
	if (page) return translate(locale, "rendering page {n}", { n: page[1]! });
	if (activity.startsWith(TOOL_PREFIX)) return translate(locale, "tool: {name}", { name: activity.slice(TOOL_PREFIX.length) });
	return translateKnown(locale, activity);
}
