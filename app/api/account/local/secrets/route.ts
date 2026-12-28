/**
 * GET  /api/account/local/secrets → { exists, keys, hash, updatedAt }
 * POST /api/account/local/secrets → { result }  (merge decrypted vault keys)
 *
 * Only API-key-shaped entries of auth.json are exposed to the vault code; the
 * response stays on the local machine (the passphrase never reaches any
 * server route — encryption/decryption happens in the renderer). The renderer
 * sends over only the decrypted key map when merging, never the passphrase.
 */
import { applyLocalSecrets, readLocalSecrets } from "@/lib/account/local-store.ts";
import { accountFailure, accountJson, accountLocalPaths, isPlainRecord, readAccountJson } from "@/lib/account/server-context.ts";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
	try {
		return accountJson(readLocalSecrets(accountLocalPaths()));
	} catch (error) {
		return accountFailure(error);
	}
}

export async function POST(request: Request): Promise<Response> {
	try {
		const body = await readAccountJson(request, 4 * 1024 * 1024);
		const keys: Record<string, string> = {};
		if (isPlainRecord(body.keys)) {
			for (const [name, value] of Object.entries(body.keys)) {
				if (typeof value === "string" && value.length <= 16_384) keys[name] = value;
			}
		}
		const baseHash = typeof body.baseHash === "string" ? body.baseHash : null;
		if (body.baseHash !== null && body.baseHash !== undefined && typeof body.baseHash !== "string") return accountJson({ error: "request_failed" }, 400);
		const result = applyLocalSecrets(accountLocalPaths(), keys, baseHash, { removeMissing: body.removeMissing === true });
		return accountJson({ result });
	} catch (error) {
		return accountFailure(error);
	}
}
