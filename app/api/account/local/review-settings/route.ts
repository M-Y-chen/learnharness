/**
 * GET  /api/account/local/review-settings → { exists, payload, hash, updatedAt }
 * POST /api/account/local/review-settings → { result } (apply remote payload)
 *
 * `exists` is true only when the local review settings were explicitly saved
 * (settingsSavedAt > 0): never-saved settings are pull-only and never pushed.
 * Remote adoption stamps settingsSavedAt = client_updated_at.
 */
import { applyLocalReviewSettings, readLocalReviewSettings } from "@/lib/account/local-store.ts";
import { accountFailure, accountJson, accountLocalPaths, isPlainRecord, readAccountJson } from "@/lib/account/server-context.ts";
import type { ReviewSettingsApplyWrite } from "@/lib/account/types.ts";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
	try {
		return accountJson(await readLocalReviewSettings(accountLocalPaths()));
	} catch (error) {
		return accountFailure(error);
	}
}

export async function POST(request: Request): Promise<Response> {
	try {
		const body = await readAccountJson(request);
		if (!isPlainRecord(body.payload) || typeof body.clientUpdatedAt !== "string" || typeof body.baseSavedAt !== "number" || !Number.isFinite(body.baseSavedAt)) {
			return accountJson({ error: "request_failed" }, 400);
		}
		const write: ReviewSettingsApplyWrite = {
			payload: body.payload,
			clientUpdatedAt: body.clientUpdatedAt,
			baseSavedAt: body.baseSavedAt,
		};
		return accountJson({ result: applyLocalReviewSettings(accountLocalPaths(), write) });
	} catch (error) {
		return accountFailure(error);
	}
}
