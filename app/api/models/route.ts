import { currentUiLocale, modelCatalogHttp, refreshConnectionCatalog, refreshModelCatalog } from "@/src/server";
import { ensureFreeTier } from "@/src/server/free-llm";
import type { ModelCatalogHttpRefreshResponse } from "@/src/core";
import { translate } from "@/lib/i18n/translate.ts";

const headers = { "Cache-Control": "no-store" };

/**
 * The model picker's data (model-control wave): pi-ai's configured-provider
 * catalog as client-safe DTOs — id/name/cost/context/modality plus each
 * model's supported thinking levels. Reads bundled and locally saved
 * metadata; the existing connection catalogs still refresh independently.
 */
export async function GET() {
	// Default free tier: a fresh or keyless install is pointed at the publisher
	// proxy before the catalog is built. Existing BYOK/subscription/custom
	// configurations are left untouched (auto mode is a no-op for them).
	await ensureFreeTier("auto").catch(() => {});
	// This response already refreshes its catalog readers. Still publish connection
	// status/authority changes, but don't invalidate the read that requested them.
	await refreshConnectionCatalog(undefined, { notifyCatalogReaders: false });
	return Response.json(modelCatalogHttp(), { headers });
}

/** Only this explicit action may contact pi.dev. The API Proxy guards it. */
export async function POST() {
	let outcome;
	try { outcome = await refreshModelCatalog(); }
	catch { return Response.json({ error: translate(currentUiLocale(), "Model catalog refresh failed") }, { status: 502, headers }); }
	return Response.json({ outcome, catalog: modelCatalogHttp() } satisfies ModelCatalogHttpRefreshResponse, { headers });
}
