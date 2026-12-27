/** GET /api/stt/local?model=parakeet|sensevoice — one managed model's state, independent
 * of engine selection. No `model` means Parakeet (legacy callers). */
import { localSttStatusRoute } from "@/src/server";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
	return localSttStatusRoute(request);
}
