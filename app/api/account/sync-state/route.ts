/**
 * GET  /api/account/sync-state → { meta, summary }
 * PUT  /api/account/sync-state → { meta }
 *
 * data/.account-sync.json holds the local account binding and the last-synced
 * snapshot (identifiers, timestamps, hashes — never record payloads/secrets).
 * A corrupt metadata file is reported as an error, never as "unbound".
 */
import { readSyncState, localDataSummary, writeSyncState } from "@/lib/account/local-store.ts";
import { accountFailure, accountJson, accountLocalPaths, readAccountJson } from "@/lib/account/server-context.ts";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
	try {
		const paths = accountLocalPaths();
		const meta = readSyncState(paths);
		return accountJson({ meta, summary: localDataSummary(paths) });
	} catch (error) {
		return accountFailure(error);
	}
}

export async function PUT(request: Request): Promise<Response> {
	try {
		const body = await readAccountJson(request, 8 * 1024 * 1024);
		const paths = accountLocalPaths();
		// Only ever store the metadata record itself, never arbitrary route data.
		const meta = writeSyncState(paths, body.meta ?? body);
		return accountJson({ meta });
	} catch (error) {
		return accountFailure(error);
	}
}
