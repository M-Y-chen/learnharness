/**
 * GET  /api/account/local/chats          → { records: [{id, updatedAt, hash}] }
 * GET  /api/account/local/chats?id=<id>  → { record: full ChatRecord | null }
 *
 * Summaries carry a stable payload hash; the engine fetches a full record only
 * when it actually needs to push it (or regenerate its canonical copy).
 */
import { listLocalChats, readLocalChat } from "@/lib/account/local-store.ts";
import { accountFailure, accountJson, accountLocalPaths } from "@/lib/account/server-context.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
	try {
		const paths = accountLocalPaths();
		const url = new URL(request.url);
		const id = url.searchParams.get("id");
		if (id !== null) return accountJson({ record: readLocalChat(paths, id) });
		return accountJson({ records: listLocalChats(paths) });
	} catch (error) {
		return accountFailure(error);
	}
}
