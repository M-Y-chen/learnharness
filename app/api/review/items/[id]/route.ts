/**
 * PATCH /api/review/items/[id] — pause/resume, snooze (10/60 or any 1..1440
 * minutes), remind-tomorrow, or repair snoozeUntil. Body fields (any subset):
 * { suspended?: boolean, snoozeMinutes?: 1..1440, remindTomorrow?: boolean,
 *   snoozeUntil?: ISO | null }. Returns { item, today, nextReviewDay, nextReviewAt }.
 *
 * DELETE /api/review/items/[id] — manually remove: suppress + drop the item
 * and its session mappings; the sync engine pushes a tombstone. Returns
 * { ok: true, id, today }.
 */
import { patchReviewItem, removeReviewItem, reviewErrorResponse, reviewJson } from "@/src/server";

export const dynamic = "force-dynamic";

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
	try {
		const { id } = await params;
		const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
		if (body === null || typeof body !== "object" || Array.isArray(body)) {
			return reviewJson({ error: "Invalid JSON body", code: "invalid_body" }, 400);
		}
		const patch: Record<string, unknown> = {};
		for (const key of ["suspended", "snoozeMinutes", "remindTomorrow", "snoozeUntil"] as const) {
			if (Object.hasOwn(body, key)) patch[key] = body[key];
		}
		return reviewJson(patchReviewItem(id, patch));
	} catch (error) {
		return reviewErrorResponse(error);
	}
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
	try {
		const { id } = await params;
		return reviewJson(removeReviewItem(id));
	} catch (error) {
		return reviewErrorResponse(error);
	}
}
