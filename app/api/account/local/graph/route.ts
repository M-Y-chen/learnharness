/**
 * GET  /api/account/local/graph            → { files: [{path, hash, mtime}] }
 * GET  /api/account/local/graph?path=<rel> → { content: string | null }
 * POST /api/account/local/graph            → { results }  (apply remote text)
 *
 * Only validated relative POSIX paths inside data/graph sync; `sources.json`
 * (local source paths), temp files, symlinks and binary files are excluded.
 */
import { applyLocalGraph, listLocalGraph, readLocalGraphFile } from "@/lib/account/local-store.ts";
import { accountFailure, accountJson, accountLocalPaths, readAccountJson } from "@/lib/account/server-context.ts";
import type { GraphApplyWrite } from "@/lib/account/types.ts";

export const dynamic = "force-dynamic";

function isWrite(value: unknown): value is GraphApplyWrite {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const write = value as Record<string, unknown>;
	return typeof write.path === "string" && typeof write.deleted === "boolean"
		&& typeof write.clientUpdatedAt === "string"
		&& (write.content === undefined || write.content === null || typeof write.content === "string")
		&& (write.baseHash === undefined || write.baseHash === null || typeof write.baseHash === "string");
}

export async function GET(request: Request): Promise<Response> {
	try {
		const paths = accountLocalPaths();
		const url = new URL(request.url);
		const relPath = url.searchParams.get("path");
		if (relPath !== null) return accountJson({ content: readLocalGraphFile(paths, relPath) });
		return accountJson({ files: listLocalGraph(paths) });
	} catch (error) {
		return accountFailure(error);
	}
}

export async function POST(request: Request): Promise<Response> {
	try {
		const body = await readAccountJson(request);
		const writes = Array.isArray(body.writes) ? body.writes.filter(isWrite) : [];
		return accountJson({ results: applyLocalGraph(accountLocalPaths(), writes) });
	} catch (error) {
		return accountFailure(error);
	}
}
