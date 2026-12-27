/** POST starts the explicit model download; DELETE cancels or removes it.
 * Both are scoped by ?model=parakeet|sensevoice (absent means Parakeet). */
import { localSttDownloadRoute, localSttRemoveRoute } from "@/src/server";

export const dynamic = "force-dynamic";

export function POST(request: Request) {
	return localSttDownloadRoute(request);
}

export function DELETE(request: Request) {
	return localSttRemoveRoute(request);
}
