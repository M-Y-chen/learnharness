/**
 * GET /api/account/local/review-items            → { records: [{id, updatedAt, hash}] }
 * GET /api/account/local/review-items?id=<id>    → { record: ReviewItem v1 | null }
 *
 * Account sync bridge for data/review/state.json items (shared.review_item).
 * A corrupt review file is reported as local_io (never as "no items").
 */
import { listLocalReviewItems, readLocalReviewItem } from "@/lib/account/local-store.ts";
import { accountFailure, accountJson, accountLocalPaths } from "@/lib/account/server-context.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
	try {
		const paths = accountLocalPaths();
		const id = new URL(request.url).searchParams.get("id");
		if (id !== null) return accountJson({ record: readLocalReviewItem(paths, id) });
		return accountJson({ records: await listLocalReviewItems(paths) });
	} catch (error) {
		return accountFailure(error);
	}
}
