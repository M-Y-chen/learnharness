"use client";

/**
 * Interface + AI teaching language switch (localized fork).
 *
 * The choice is saved as `general.language` in the settings record. A reload
 * applies it to the server-rendered shell, the React tree, the Electron
 * native menus and the AI language policy together — no half-switched UI.
 */
import { useState } from "react";
import { LOCALES, localeLabel, type Locale } from "@/lib/i18n/locale.ts";
import { useLocale, useT } from "@/lib/i18n/react.tsx";
import { Button } from "@/components/ui/button";
import { SettingsRow } from "./controls.tsx";

export function LanguageSettings({
	onLanguageChange,
}: {
	onLanguageChange: (language: Locale) => Promise<boolean>;
}) {
	const t = useT();
	const current = useLocale();
	const [busy, setBusy] = useState<Locale | null>(null);
	const [failed, setFailed] = useState(false);
	const choose = async (locale: Locale) => {
		if (locale === current || busy) return;
		setBusy(locale);
		setFailed(false);
		let ok = false;
		try {
			ok = await onLanguageChange(locale);
		} catch {
			ok = false;
		}
		if (ok) {
			window.location.reload();
			return;
		}
		setBusy(null);
		setFailed(true);
	};
	return (
		<SettingsRow
			label={t("Interface language")}
			hint={
				<>
					{t("Interface and AI teaching language. Switching reloads the app.")}
					{failed && (
						<span role="alert" className="block text-destructive">
							{t("Could not save the language. Try again.")}
						</span>
					)}
				</>
			}
			testid="row-language"
		>
			<div className="flex items-center gap-1" role="group" aria-label={t("Language")}>
				{LOCALES.map((locale) => (
					<Button
						key={locale}
						type="button"
						size="xs"
						variant={locale === current ? "default" : "outline"}
						disabled={busy !== null}
						aria-pressed={locale === current}
						data-testid={`language-${locale}`}
						className="cursor-pointer"
						onClick={() => void choose(locale)}
					>
						{busy === locale ? t("Saving…") : localeLabel(locale)}
					</Button>
				))}
			</div>
		</SettingsRow>
	);
}
