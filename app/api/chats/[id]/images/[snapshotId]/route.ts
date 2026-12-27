import { currentUiLocale, getChat } from "@/src/server";
import { translate } from "@/lib/i18n/translate.ts";

/** Session-owned snapshots only: never opens a source path or accepts uploaded bytes. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string; snapshotId: string }> }) {
	const { id, snapshotId } = await params;
	const locale = currentUiLocale();
	if (!/^[a-f0-9]{64}$/.test(snapshotId)) return Response.json({ error: translate(locale, "Not found") }, { status: 404 });
	const image = getChat(id)?.imageSnapshots?.[snapshotId];
	if (!image) return Response.json({ error: translate(locale, "Not found") }, { status: 404 });
	return Response.json(image, { headers: { "Cache-Control": "private, no-store" } });
}
