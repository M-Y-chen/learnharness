/**
 * GET  /api/account/local/review-reset → { pending }
 * POST /api/account/local/review-reset → { pending: false }
 *
 * Corrupt-recovery handshake: when data/review/state.json was unreadable and
 * recovered from defaults, the sync engine must forget its old review-item
 * snapshots before merging, so the cloud queue is re-pulled (restored) instead
 * of tombstoned by a recovered empty file. `pending` reports the local flag;
 * POST acknowledges that the snapshots were forgotten.
 */
import { ackReviewReset, reviewResetPending } from "@/lib/account/local-store.ts";
import { accountFailure, accountJson, accountLocalPaths } from "@/lib/account/server-context.ts";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
	try {
		return accountJson({ pending: reviewResetPending(accountLocalPaths()) });
	} catch (error) {
		return accountFailure(error);
	}
}

export async function POST(): Promise<Response> {
	try {
		ackReviewReset(accountLocalPaths());
		return accountJson({ pending: false });
	} catch (error) {
		return accountFailure(error);
	}
}
