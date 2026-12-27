/**
 * POST → stop a running side answer (inline side questions, 2026-11-02).
 * The partial answer is saved with `stopped: true`. 409 when nothing runs.
 */
import { currentUiLocale, sideChats } from "@/src/server";
import { translate } from "@/lib/i18n/translate.ts";

export async function POST(_req: Request, ctx: { params: Promise<{ id: string; threadId: string }> }): Promise<Response> {
	const { id, threadId } = await ctx.params;
	if (!sideChats.stop(id, threadId)) return Response.json({ error: translate(currentUiLocale(), "No side answer is running") }, { status: 409 });
	return Response.json({ ok: true });
}
