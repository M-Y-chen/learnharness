/**
 * GET  /api/account/local/settings → { exists, payload, hash, updatedAt }
 * POST /api/account/local/settings → { result }  (apply the remote payload)
 *
 * The payload is the SANITIZED settings record: device-local fields and any
 * credential-looking keys are excluded (lib/account/settings-sync.ts). On
 * apply, local device fields and unknown local sections are preserved.
 */
import { applyLocalSettings, readLocalSettings } from "@/lib/account/local-store.ts";
import { accountFailure, accountJson, accountLocalPaths, isPlainRecord, readAccountJson } from "@/lib/account/server-context.ts";
import type { SettingsApplyWrite } from "@/lib/account/types.ts";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
	try {
		return accountJson(readLocalSettings(accountLocalPaths()));
	} catch (error) {
		return accountFailure(error);
	}
}

export async function POST(request: Request): Promise<Response> {
	try {
		const body = await readAccountJson(request);
		if (!isPlainRecord(body.payload) || typeof body.clientUpdatedAt !== "string") {
			return accountJson({ error: "request_failed" }, 400);
		}
		const write: SettingsApplyWrite = {
			payload: body.payload,
			clientUpdatedAt: body.clientUpdatedAt,
			baseHash: typeof body.baseHash === "string" ? body.baseHash : null,
		};
		return accountJson({ result: applyLocalSettings(accountLocalPaths(), write) });
	} catch (error) {
		return accountFailure(error);
	}
}
