/**
 * PUT /api/review/settings — save full or partial review/quiz settings.
 * Body: { settings: Partial<ReviewSettings> } or { quiz?, review?, overrides? }.
 * Invalid values fall back to defaults; overrides replace wholesale when
 * present. Returns { settings, settingsSavedAt, today, changed }.
 */
import { reviewErrorResponse, reviewJson, saveReviewSettings } from "@/src/server";

export const dynamic = "force-dynamic";

export async function PUT(req: Request): Promise<Response> {
	try {
		const body = (await req.json().catch(() => null)) as unknown;
		if (body === null || typeof body !== "object" || Array.isArray(body)) {
			return reviewJson({ error: "Invalid JSON body", code: "invalid_body" }, 400);
		}
		const record = body as Record<string, unknown>;
		const patch = record.settings !== undefined ? record.settings : record;
		return reviewJson(saveReviewSettings(patch));
	} catch (error) {
		return reviewErrorResponse(error);
	}
}
