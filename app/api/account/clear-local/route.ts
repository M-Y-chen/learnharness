/**
 * POST /api/account/clear-local — wipe the account-bound local data before a
 * DIFFERENT account may use this device. The renderer calls this only after
 * the user explicitly confirms an account switch. Downloaded speech models
 * (data/dictation) are device caches and stay.
 */
import { clearLocalAccountData } from "@/lib/account/local-store.ts";
import { accountFailure, accountJson, accountLocalPaths, readAccountJson } from "@/lib/account/server-context.ts";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
	try {
		await readAccountJson(request, 1024);
		return accountJson(clearLocalAccountData(accountLocalPaths()));
	} catch (error) {
		return accountFailure(error);
	}
}
