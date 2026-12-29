/**
 * POST /api/review/items — manually enroll a desktop graph knowledge point.
 * Body: { itemId: "desktop:graph:<nodeId>" } or { sourceId: "<nodeId>", origin: "desktop" }.
 * Ignores autoEnroll/suppressed; uses the new-card schedule. Returns { item, today }.
 */
import { addReviewItem, reviewErrorResponse, reviewJson } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
	try {
		const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
		if (body === null || typeof body !== "object" || Array.isArray(body)) {
			return reviewJson({ error: "Invalid JSON body", code: "invalid_body" }, 400);
		}
		return reviewJson(addReviewItem({ itemId: body.itemId, sourceId: body.sourceId, origin: body.origin }));
	} catch (error) {
		return reviewErrorResponse(error);
	}
}
