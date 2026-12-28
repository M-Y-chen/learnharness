/**
 * POST /api/account/local/chats/apply — apply remote chat records/tombstones.
 * Each write carries the local `updatedAt` the engine observed before its
 * merge decision; a mismatch (the chat changed while syncing) is reported as
 * a conflict and retried on the next pass instead of clobbering local work.
 */
import { applyLocalChats } from "@/lib/account/local-store.ts";
import { accountFailure, accountJson, accountLocalPaths, readAccountJson } from "@/lib/account/server-context.ts";
import type { ChatApplyWrite } from "@/lib/account/types.ts";

export const dynamic = "force-dynamic";

function isWrite(value: unknown): value is ChatApplyWrite {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const write = value as Record<string, unknown>;
	return typeof write.id === "string" && typeof write.deleted === "boolean"
		&& typeof write.clientUpdatedAt === "string"
		&& (write.baseUpdatedAt === undefined || write.baseUpdatedAt === null || typeof write.baseUpdatedAt === "string");
}

export async function POST(request: Request): Promise<Response> {
	try {
		const body = await readAccountJson(request);
		const writes = Array.isArray(body.writes) ? body.writes.filter(isWrite) : [];
		return accountJson({ results: applyLocalChats(accountLocalPaths(), writes) });
	} catch (error) {
		return accountFailure(error);
	}
}
