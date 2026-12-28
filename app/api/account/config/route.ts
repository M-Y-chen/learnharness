/**
 * GET /api/account/config — the PUBLIC Supabase config the server resolved
 * (runtime env first, embedded public-config.json second). The renderer uses
 * this only as a fallback when its build-time inlined config is empty, which
 * also proves the standalone server can read the embedded public module after
 * `next build` with a cleared environment.
 */
import { serverSupabasePublicConfig } from "@/lib/account/config.ts";

export const dynamic = "force-dynamic";

export function GET(): Response {
	const config = serverSupabasePublicConfig();
	return Response.json(
		// A refused/invalid key is never echoed back (only a validated public
		// anon/publishable key is returned, exactly what the client needs).
		{ url: config.configured ? config.url : "", anonKey: config.configured ? config.anonKey : "", configured: config.configured, keyKind: config.keyKind, reason: config.reason },
		{ headers: { "Cache-Control": "no-store" } },
	);
}
