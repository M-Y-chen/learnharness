/**
 * Publisher-funded free LLM tier — server-side enable/status (2026-12-29).
 *
 * Reuses the existing custom OpenAI-compatible provider for transport: the
 * app stores only the public proxy base URL + a random installation id, and
 * authMode is keyless (no upstream credential reaches the client). The proxy
 * (Supabase Edge Function free-llm) holds the provider key and enforces
 * anonymous daily device/IP/global limits.
 *
 * Auto mode is the "default free model" path: it activates only when no
 * non-custom provider key/subscription is configured and no non-free custom
 * endpoint exists. Existing BYOK users are never switched. An explicit
 * "enable" can add the free endpoint alongside existing providers, filling
 * only model slots that are not already pinned.
 */
import { randomBytes } from "node:crypto";
import embeddedPublicConfig from "../../lib/account/public-config.json";
import { normalizeSupabaseUrl } from "../../lib/account/config.ts";
import type { ModelsSettings, ModelSlot, UserSettings } from "../core/settings.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import { persistCustomAuth } from "./custom-provider-auth.ts";
import { syncCustomProvider } from "./custom-provider.ts";
import { anyNonCustomProviderConfigured } from "./model-catalog.ts";
import {
	FREE_TIER_MODEL_ID,
	buildFreeTierBaseUrl,
	freeTierInstallId,
	isFreeTierCustomProvider,
} from "./free-tier.ts";

export type FreeTierMode = "auto" | "enable";

export interface FreeTierResult {
	enabled: boolean;
	reason: "enabled" | "already_enabled" | "provider_configured" | "custom_endpoint_configured" | "unavailable" | "failed";
	model: string;
}

const INSTALL_ID = /^[a-f0-9]{32}$/;

function publisherSupabaseUrl(): string {
	return normalizeSupabaseUrl((embeddedPublicConfig as { url?: string }).url);
}

function freeSlot(): ModelSlot {
	return { model: { provider: "custom", id: FREE_TIER_MODEL_ID }, thinkingLevel: "off" };
}

function modelSlots(record: UserSettings | null): ModelsSettings {
	return record?.models ?? {};
}

function installIdFor(record: UserSettings | null): string | undefined {
	const existing = freeTierInstallId(record?.customProvider?.baseUrl);
	return existing && INSTALL_ID.test(existing) ? existing : undefined;
}

/** Add free slots without overwriting explicit user model choices. */
function mergeFreeSlots(record: UserSettings | null, overwrite: boolean): ModelsSettings {
	const current = modelSlots(record);
	const next: ModelsSettings = { ...current };
	for (const slot of ["strong", "cheap", "vision"] as const) {
		const pinned = current[slot]?.model;
		if (overwrite || !pinned) next[slot] = freeSlot();
	}
	return next;
}

export function freeTierStatus(): { available: boolean; enabled: boolean; model: string } {
	const record = readSettings();
	const cp = record?.customProvider;
	const available = Boolean(publisherSupabaseUrl());
	const enabled = available && isFreeTierCustomProvider(cp);
	return { available, enabled, model: FREE_TIER_MODEL_ID };
}

let enabling: Promise<FreeTierResult> | undefined;

/**
 * Enable (or verify) the free tier. Serialized in-process so concurrent
 * /api/models reads cannot mint two install ids. Never throws.
 */
export function ensureFreeTier(mode: FreeTierMode = "auto"): Promise<FreeTierResult> {
	if (enabling) return enabling;
	enabling = enableFreeTier(mode).finally(() => { enabling = undefined; });
	return enabling;
}

async function enableFreeTier(mode: FreeTierMode): Promise<FreeTierResult> {
	const supabaseUrl = publisherSupabaseUrl();
	if (!supabaseUrl) return { enabled: false, reason: "unavailable", model: FREE_TIER_MODEL_ID };
	const record = readSettings();
	const cp = record?.customProvider;

	// Already pointing at the free proxy: repair the keyless binding and any
	// missing slots, then report enabled. This also recovers after a partial
	// settings/auth write.
	const existingId = installIdFor(record);
	if (existingId && cp && isFreeTierCustomProvider(cp)) {
		const baseUrl = buildFreeTierBaseUrl(supabaseUrl, existingId);
		const bindingId = cp.credentialBindingId ?? randomBytes(16).toString("hex");
		const nextCustom = { ...cp, baseUrl, authMode: "keyless" as const, credentialBindingId: bindingId };
		const nextModels = mode === "auto"
			? mergeFreeSlots(record, true)
			: mergeFreeSlots(record, false);
		try {
			if (cp.credentialBindingId !== bindingId || cp.baseUrl !== baseUrl) {
				persistCustomAuth({ version: 1, id: bindingId, baseUrl, authMode: "keyless" }, undefined);
			} else {
				// Ensure a readable binding exists (e.g. settings restored without auth.json).
				persistCustomAuth({ version: 1, id: bindingId, baseUrl, authMode: "keyless" }, undefined);
			}
			if (!record || JSON.stringify(record.models ?? {}) !== JSON.stringify(nextModels) || cp.credentialBindingId !== bindingId || cp.baseUrl !== baseUrl) {
				writeSettings({ ...(record ?? { version: 1 }), customProvider: nextCustom, models: nextModels });
			}
			syncCustomProvider();
			return { enabled: true, reason: "already_enabled", model: FREE_TIER_MODEL_ID };
		} catch {
			return { enabled: false, reason: "failed", model: FREE_TIER_MODEL_ID };
		}
	}

	// A user-configured non-free custom endpoint is never overwritten.
	if (cp?.baseUrl && !isFreeTierCustomProvider(cp)) {
		return { enabled: false, reason: "custom_endpoint_configured", model: FREE_TIER_MODEL_ID };
	}
	// Default bootstrap: existing BYOK/subscription installs keep their setup.
	if (mode === "auto" && anyNonCustomProviderConfigured()) {
		return { enabled: false, reason: "provider_configured", model: FREE_TIER_MODEL_ID };
	}

	const installId = randomBytes(16).toString("hex");
	const bindingId = randomBytes(16).toString("hex");
	const baseUrl = buildFreeTierBaseUrl(supabaseUrl, installId);
	const customProvider = {
		baseUrl,
		authMode: "keyless" as const,
		credentialBindingId: bindingId,
		models: [{ id: FREE_TIER_MODEL_ID, context: 128000, maxTokens: 4096 }],
		manualModels: [FREE_TIER_MODEL_ID],
		overrides: {},
	};
	const nextModels = mergeFreeSlots(record, mode === "auto");
	try {
		persistCustomAuth({ version: 1, id: bindingId, baseUrl, authMode: "keyless" }, undefined);
		writeSettings({ ...(record ?? { version: 1 }), customProvider, models: nextModels });
		syncCustomProvider();
		return { enabled: true, reason: "enabled", model: FREE_TIER_MODEL_ID };
	} catch {
		return { enabled: false, reason: "failed", model: FREE_TIER_MODEL_ID };
	}
}
