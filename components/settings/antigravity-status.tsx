"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { ANTIGRAVITY_MINIMUM_VERSION, type AntigravityStatus, type UserSettings } from "@/src/core";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { checkAntigravityStatus } from "@/components/model-catalog";
import { Button } from "@/components/ui/button";
import type { Locale } from "@/lib/i18n/locale.ts";
import { useLocale, useT } from "@/lib/i18n/react.tsx";
import { translate, translateKnown } from "@/lib/i18n/translate.ts";
import { Toggle } from "./controls";

export function antigravityStatusLabel(status: AntigravityStatus | null, locale: Locale = "en"): string {
	switch (status?.state) {
		case "not-found": return translate(locale, "Not found");
		case "meets-minimum": {
			if (status.modelCount === undefined) return translate(locale, "Version {version} · meets minimum", { version: String(status.version) });
			return status.modelCount === 1
				? translate(locale, "Version {version} · {count} model discovered", { version: String(status.version), count: status.modelCount })
				: translate(locale, "Version {version} · {count} models discovered", { version: String(status.version), count: status.modelCount });
		}
		case "update-required": return translate(locale, "Version {version} · update required", { version: String(status.version) });
		default: return translate(locale, "Version could not be checked");
	}
}

export function AntigravityInstallationStatus() {
	const t = useT();
	const locale = useLocale();
	const [enabled, setEnabled] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<AntigravityStatus | null>(null);
	const [busy, setBusy] = useState(false);
	const request = useRef<AbortController | null>(null);
	const settingsRead = useRef<AbortController | null>(null);
	const settingsWrite = useRef<AbortController | null>(null);

	const read = useCallback(async () => {
		settingsRead.current?.abort();
		const controller = new AbortController();
		settingsRead.current = controller;
		setLoaded(false);
		try {
			const response = await fetch("/api/settings", { cache: "no-store", signal: controller.signal });
			if (!response.ok) throw new Error("settings unavailable");
			const body = await response.json() as { settings: UserSettings | null };
			if (!controller.signal.aborted) {
				setEnabled(body.settings?.antigravity?.enabled === true);
				setLoaded(true);
				setError(null);
			}
		} catch {
			if (!controller.signal.aborted) setError(t("Could not load Antigravity settings."));
		}
	}, [t]);
	useEffect(() => {
		void read();
		return () => { settingsRead.current?.abort(); settingsWrite.current?.abort(); };
	}, [read]);
	useSettingsSaved((section) => { if (section === "antigravity") void read(); });

	const save = async (next: boolean) => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/settings/antigravity", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: next }),
				signal: controller.signal,
			});
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			if (typeof body.settings?.antigravity?.enabled !== "boolean") throw new Error("invalid settings response");
			if (!controller.signal.aborted) {
				setEnabled(body.settings.antigravity.enabled);
				notifySettingsSaved("antigravity");
			}
		} catch {
			if (!controller.signal.aborted) setError(t("Could not save Antigravity settings."));
		} finally {
			if (!controller.signal.aborted) setSaving(false);
		}
	};

	const refresh = useCallback(async (explicit = false) => {
		if (!enabled) return;
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		setBusy(true);
		try {
			const value = await checkAntigravityStatus(explicit);
			if (!controller.signal.aborted) setStatus(value);
		} catch {
			if (!controller.signal.aborted) setStatus(null);
		} finally {
			if (!controller.signal.aborted) setBusy(false);
		}
	}, [enabled]);
	useEffect(() => {
		if (enabled) void refresh();
		else { request.current?.abort(); setStatus(null); setBusy(false); }
		return () => request.current?.abort();
	}, [enabled, refresh]);

	return <div className="space-y-2" data-testid="antigravity-installation">
		<div className="flex items-center gap-3">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">Antigravity (ACP)</span>
			<Toggle label="Antigravity (ACP)" checked={enabled} disabled={!loaded || saving} onChange={(next) => void save(next)} />
		</div>
		{error && <p role="alert" className="text-xs text-error">{error}</p>}
		{enabled && <>
			<div className="flex flex-wrap items-center gap-3">
				<span role="status" className="text-xs text-muted-foreground">{busy ? t("Checking…") : antigravityStatusLabel(status, locale)}</span>
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={busy} onClick={() => void refresh(true)} data-testid="antigravity-check-again">{t("Check again")}</Button>
			</div>
			{!busy && status?.catalogError && <p role="alert" className="text-xs text-error">{translateKnown(locale, status.catalogError)}</p>}
			<p className="text-xs leading-relaxed text-muted-foreground"><strong className="font-medium">{t("Install and sign in to Antigravity CLI (agy) in your terminal, then select a model in Models.")}</strong>{" "}{t("This unofficial build starts it on demand; no background process required.")}</p>
			<p className="text-xs leading-relaxed text-muted-foreground">{t("Checks version and discovers models without inference—not a guarantee of quota or successful inference. Antigravity controls billing. Requires v{version}+. {link}", { version: ANTIGRAVITY_MINIMUM_VERSION, link: <a href="https://antigravity.google/docs/getting-started" target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">{t("Setup ↗")}</a> })}</p>
			<p className="text-xs leading-relaxed text-muted-foreground">{t("Antigravity uses its native tool permissions. Actions already allowed by the CLI may not request this unofficial build’s approval.")}</p>
		</>}
	</div>;
}
