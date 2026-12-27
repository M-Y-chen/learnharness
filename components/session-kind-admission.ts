import type { Locale } from "@/lib/i18n/locale.ts";
import { translate } from "@/lib/i18n/translate.ts";

/** Chat owns the current saved-kind status; delivery paths read it at POST time. */
export interface SessionKindAdmission {
	readOnlyReason(): string | null;
	/** Capture availability ordering immediately before posting; settle a typed refusal with the returned callback. */
	beginPost(): (reason: string) => void;
}

/** This 409 is a definitive refusal, not contention with another turn. */
export async function sessionKindRefusal(response: Response, locale: Locale = "en"): Promise<string | null> {
	if (response.status !== 409) return null;
	const body = await response.clone().json().catch(() => null) as { code?: unknown; error?: unknown } | null;
	if (body?.code !== "session-kind-unavailable") return null;
	return typeof body.error === "string" && body.error ? body.error : translate(locale, "The saved session kind is unavailable.");
}
