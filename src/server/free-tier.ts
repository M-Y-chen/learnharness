/**
 * Publisher-funded free LLM tier (2026-12-29).
 *
 * The client never holds an upstream provider key. A fresh install is pointed
 * at the publisher's Supabase Edge Function (free-llm) through the existing
 * custom OpenAI-compatible provider, with a random per-install id in the URL
 * for anonymous daily quota accounting. The proxy key lives only in Supabase
 * Secrets; see free-llm.ts for the server-side enable path.
 */
import { CUSTOM_PROVIDER } from "../core/auth-keys.ts";
import type { CustomProviderSettings } from "../core/settings.ts";

/** Upstream model id used both by the proxy and by the client's custom model. */
export const FREE_TIER_MODEL_ID = "glm-4.5-flash";
export const FREE_TIER_MODEL_LABEL_ZH = "免费体验（GLM-4.5-Flash）";
export const FREE_TIER_MODEL_LABEL_EN = "Free trial (GLM-4.5-Flash)";

const FREE_PROXY_PATH = "/functions/v1/free-llm/v1/dev/";
const INSTALL_ID = /^[A-Za-z0-9_-]{16,64}$/;

/** Publisher proxy base URL for one installation (no secrets in the URL). */
export function buildFreeTierBaseUrl(supabaseUrl: string, installId: string): string {
	return `${supabaseUrl.replace(/\/+$/, "")}${FREE_PROXY_PATH}${installId}`;
}

/** Extract the install id from a custom-provider base URL, or undefined. */
export function freeTierInstallId(baseUrl: string | undefined): string | undefined {
	if (typeof baseUrl !== "string") return undefined;
	const idx = baseUrl.indexOf(FREE_PROXY_PATH);
	if (idx < 0) return undefined;
	const rest = baseUrl.slice(idx + FREE_PROXY_PATH.length);
	if (rest.includes("/") || rest.includes("?") || rest.includes("#")) return undefined;
	return INSTALL_ID.test(rest) ? rest : undefined;
}

/** True when the custom endpoint is the publisher's free-tier proxy. */
export function isFreeTierBaseUrl(baseUrl: string | undefined): boolean {
	return freeTierInstallId(baseUrl) !== undefined;
}

/** True when the stored custom provider is the free-tier endpoint. */
export function isFreeTierCustomProvider(cp: CustomProviderSettings | undefined): boolean {
	return cp?.credentialBindingId !== undefined && cp.authMode === "keyless" && isFreeTierBaseUrl(cp.baseUrl);
}

export function freeTierDisplayName(locale: string): string {
	return locale.toLowerCase().startsWith("zh") ? FREE_TIER_MODEL_LABEL_ZH : FREE_TIER_MODEL_LABEL_EN;
}

/** Provider/model labels for the catalog when the free endpoint is active. */
export function isFreeTierProvider(provider: string, cp: CustomProviderSettings | undefined): boolean {
	return provider === CUSTOM_PROVIDER.id && isFreeTierCustomProvider(cp);
}
