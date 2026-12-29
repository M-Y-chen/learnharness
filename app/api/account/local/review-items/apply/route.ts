/**
 * POST /api/account/local/review-items/apply — apply remote ReviewItem v1
 * payloads / tombstones (shared.review_item). Each write carries the local
 * updatedAt the engine observed before its merge decision; a mismatch (a local
 * review edit racing the sync) is a conflict retried on the next pass.
 */
import { applyLocalReviewItems } from "@/lib/account/local-store.ts";
import { accountFailure, accountJson, accountLocalPaths, readAccountJson } from "@/lib/account/server-context.ts";
import type { ReviewItemApplyWrite } from "@/lib/account/types.ts";

export const dynamic = "force-dynamic";

function isWrite(value: unknown): value is ReviewItemApplyWrite {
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
		return accountJson({ results: applyLocalReviewItems(accountLocalPaths(), writes) });
	} catch (error) {
		return accountFailure(error);
	}
}
