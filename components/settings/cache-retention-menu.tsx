"use client";

import type { CacheRetention } from "@earendil-works/pi-ai";
import type { Locale } from "@/lib/i18n/locale.ts";
import { useT, type TranslateFunction } from "@/lib/i18n/react.tsx";
import { translate } from "@/lib/i18n/translate.ts";

const OPTIONS = [
	{ value: undefined },
	{ value: "none" },
	{ value: "short" },
	{ value: "long" },
] as const;

/** The label and description for one retention choice (static keys so the
 *  coverage script sees every translatable string). */
function cacheRetentionCopy(t: TranslateFunction, value: CacheRetention | undefined): { label: string; description: string } {
	switch (value) {
		case "none": return { label: t("Don’t request caching"), description: t("Pass Pi’s native none preference. Providers may still cache automatically.") };
		case "short": return { label: t("Short retention"), description: t("Pass Pi’s native short preference. The duration depends on the provider and model.") };
		case "long": return { label: t("Long retention"), description: t("Pass Pi’s native long preference. Cache-write costs may be higher.") };
		default: return { label: t("Pi default"), description: t("Leave the option unset. Pi’s normal behavior and environment override apply.") };
	}
}

export function cacheRetentionLabel(value: CacheRetention | undefined, locale: Locale = "en"): string {
	switch (value) {
		case "none": return translate(locale, "Cache: not requested");
		case "short": return translate(locale, "Cache: short");
		case "long": return translate(locale, "Cache: long");
		default: return translate(locale, "Cache: default");
	}
}

export function CacheRetentionMenu({ value, onPick }: {
	value: CacheRetention | undefined;
	onPick: (value: CacheRetention | undefined) => void;
}) {
	const t = useT();
	return <>
		<div className="border-b border-border px-2 pb-2">
			<p className="text-card-foreground">{t("Cache retention")}</p>
			<p className="mt-1 text-muted-foreground">{t("Controls the cache-retention preference sent to Pi. Support and duration depend on the provider and model. This does not guarantee a cache hit.")}</p>
		</div>
		{OPTIONS.map((option) => {
			const copy = cacheRetentionCopy(t, option.value);
			return <button
				key={option.value ?? "default"}
				type="button"
				data-testid={`cache-retention-option-${option.value ?? "default"}`}
				aria-pressed={value === option.value}
				onClick={() => onPick(option.value)}
				className={`rounded-lg px-2 py-2 text-left transition-colors hover:bg-muted ${value === option.value ? "bg-muted/60" : ""}`}
			>
				<span className="flex justify-between gap-2 text-card-foreground"><span>{copy.label}</span>{value === option.value && <span aria-hidden>✓</span>}</span>
				<span className="mt-1 block text-muted-foreground">{copy.description}</span>
			</button>;
		})}
	</>;
}
