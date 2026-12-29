/**
 * POST /api/review/sessions — start (or reuse) a review practice session.
 * Body: { itemId, studyOverrides?: { perPointCount?, difficulty? } }.
 * Returns { chatId, itemId, targetCount, difficulty, reused, initialPrompt,
 * study, completedAt, title }. When initialPrompt is non-null the chat has no
 * messages yet: the UI stashes it as the opening prompt and navigates to the chat.
 *
 * GET /api/review/sessions?chatId=... — the chat's mapping + item + completion
 * + next-date previews + answer counts/suggestion. A non-review chat (or a
 * stale mapping) returns { session: null, ... }.
 */
import { createReviewSession, getReviewSession, reviewErrorResponse, reviewJson } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
	try {
		const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
		if (body === null || typeof body !== "object" || Array.isArray(body)) {
			return reviewJson({ error: "Invalid JSON body", code: "invalid_body" }, 400);
		}
		return reviewJson(createReviewSession({ itemId: body.itemId, studyOverrides: body.studyOverrides }));
	} catch (error) {
		return reviewErrorResponse(error);
	}
}

export async function GET(req: Request): Promise<Response> {
	try {
		const chatId = new URL(req.url).searchParams.get("chatId") ?? "";
		return reviewJson(getReviewSession(chatId));
	} catch (error) {
		return reviewErrorResponse(error);
	}
}
