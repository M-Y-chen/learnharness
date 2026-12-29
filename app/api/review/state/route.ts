/**
 * GET /api/review/state — reconcile desktop graph sources, then return the
 * review queue snapshot: { today, now, items, settings, sources, sessions,
 * counts, reconcileInitialized, changed, corruptRecovered?, warnings? }.
 * `changed:true` means reconcile wrote local data (auto-enroll/update/delete);
 * the UI dispatches lh:review-changed in that case to trigger account sync.
 */
import { getReviewStateSnapshot, reviewErrorResponse, reviewJson } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
	try {
		return reviewJson(getReviewStateSnapshot());
	} catch (error) {
		return reviewErrorResponse(error);
	}
}
