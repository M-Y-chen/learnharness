/**
 * POST /api/review/items/[id]/rate — apply the post-review self-rating.
 * Body: { rating: 1|2|3|4, questionCount: int>=0, correctCount: int 0..questionCount,
 *         sessionId?: string }.
 * Returns { item, preview, previewDates, session, today }; a second rating for
 * the same sessionId is 409 { error, code: "already_rated" }.
 */
import { rateReviewItem, reviewErrorResponse, reviewJson } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
	try {
		const { id } = await params;
		const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
		if (body === null || typeof body !== "object" || Array.isArray(body)) {
			return reviewJson({ error: "Invalid JSON body", code: "invalid_body" }, 400);
		}
		return reviewJson(rateReviewItem(id, {
			rating: body.rating,
			questionCount: body.questionCount,
			correctCount: body.correctCount,
			sessionId: body.sessionId,
		}));
	} catch (error) {
		return reviewErrorResponse(error);
	}
}
