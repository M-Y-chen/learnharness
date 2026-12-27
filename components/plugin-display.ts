import type { Locale } from "@/lib/i18n/locale.ts";
import { createTranslate } from "@/lib/i18n/react.tsx";
import { translateKnown } from "@/lib/i18n/translate.ts";
import type { PluginInfo, PluginManifest } from "@/src/core";

/** String-only translator shape handed to plugin contexts and helpers. */
export type PluginTranslator = (key: string, params?: Record<string, string | number>) => string;

/** Build a translator bound to one locale for plugin-facing helpers. */
export function pluginTranslator(locale: Locale): PluginTranslator {
	return createTranslate(locale) as unknown as PluginTranslator;
}

/** What the host needs to display a plugin's manifest copy. */
type PluginIdentity = Pick<PluginInfo, "id"> & { manifest?: Pick<PluginManifest, "name" | "description"> | null };

/**
 * Localized display copy for a plugin manifest.
 *
 * Manifest `name`/`description` stay exactly as authored (the community
 * contract, installed packages and the API never change). Only the display
 * layer swaps in the Simplified Chinese name/description for the built-in
 * plugins whose English source text is in the UI catalog. Community plugin
 * names/descriptions are third-party content and pass through unchanged.
 */
export function pluginDisplayName(plugin: PluginIdentity, locale: Locale): string {
	return translateKnown(locale, plugin.manifest?.name ?? plugin.id);
}

/** Localized plugin description, or undefined when the manifest has none. */
export function pluginDisplayDescription(plugin: PluginIdentity, locale: Locale): string | undefined {
	const description = plugin.manifest?.description;
	return description === undefined ? undefined : translateKnown(locale, description);
}
