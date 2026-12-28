/**
 * Qingxue account cloud — server route helpers (Node runtime only).
 */
import { PATHS, SETTINGS_FILE, AUTH_FILE } from "../../config.ts";
import { AccountError } from "./errors.ts";
import { localPaths, type LocalPaths } from "./local-store.ts";

/** The live local-data context for /api/account/* (LH_DATA_DIR + LH_AUTH_FILE seam). */
export function accountLocalPaths(): LocalPaths {
	return localPaths({
		dataDir: PATHS.data,
		chatsDir: PATHS.chats,
		graphDir: PATHS.graph,
		settingsFile: SETTINGS_FILE,
		authFile: AUTH_FILE,
	});
}

export function accountJson(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export function accountFailure(error: unknown): Response {
	const code = error instanceof AccountError ? error.code : "local_io";
	const status = code === "local_conflict" ? 409 : code === "request_failed" ? 400 : 500;
	return accountJson({ error: code }, status);
}

/** Read a bounded JSON object body. Local bridge only (the proxy/desktop gate
 *  already ran); limits guard against accidental huge bodies. */
export async function readAccountJson(request: Request, maxBytes = 96 * 1024 * 1024): Promise<Record<string, unknown>> {
	const text = await request.text();
	if (text.length > maxBytes) throw new AccountError("request_failed", "request body too large");
	let parsed: unknown;
	try { parsed = text ? JSON.parse(text) : {}; } catch { throw new AccountError("request_failed", "request body is not valid JSON"); }
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new AccountError("request_failed", "request body must be a JSON object");
	return parsed as Record<string, unknown>;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
