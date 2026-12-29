/**
 * GET  /api/free-llm — current publisher free-tier status.
 * POST /api/free-llm — enable the free tier (mode "auto" is the default
 * bootstrap used by GET /api/models; "enable" can add it alongside BYOK).
 *
 * The endpoint never returns or accepts an upstream provider key. The free
 * proxy URL contains only a random installation id; quota is enforced by the
 * Supabase Edge Function.
 */
import { ensureFreeTier, freeTierStatus, type FreeTierMode } from "@/src/server/free-llm";

export const dynamic = "force-dynamic";

export async function GET() {
	return Response.json(freeTierStatus(), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
	const body = await request.json().catch(() => null) as { mode?: unknown } | null;
	const mode: FreeTierMode = body?.mode === "enable" ? "enable" : "auto";
	const result = await ensureFreeTier(mode);
	return Response.json(result, { headers: { "Cache-Control": "no-store" } });
}
