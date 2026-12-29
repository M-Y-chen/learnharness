/**
 * GET /api/review/export.ics[?locale=en] — .ics snapshot of all non-suspended
 * review items (RFC 5545, all-day events, VALARM at the local reminderTime).
 * Same-origin/desktop access is enforced by the existing proxy for /api/**.
 */
import { currentUiLocale, getReviewIcs, reviewErrorResponse } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
	try {
		const requested = new URL(req.url).searchParams.get("locale");
		const locale = requested === "en" || requested === "zh-CN" ? requested : currentUiLocale();
		const { filename, body } = getReviewIcs(locale);
		return new Response(body, {
			status: 200,
			headers: {
				"Content-Type": "text/calendar; charset=utf-8",
				"Content-Disposition": `attachment; filename="${filename}"`,
				"Cache-Control": "no-store",
			},
		});
	} catch (error) {
		return reviewErrorResponse(error);
	}
}
