/**
 * PUT /api/keys/:id — save one key; DELETE — remove it (auth-keys wave,
 * 2026-09-19). `id` is the env-var/file key name (OPENROUTER_API_KEY, …).
 *
 * PUT body {value}: shape-gated (owner decision — bad pastes are 400s
 * naming the expected format, never stored; validation is SHAPE-ONLY, no
 * live pings). Saves take effect immediately (file + env reflected; no
 * restart). A var owned by the REAL env is persisted for later but NOT
 * reflected — the response's status row carries shadowedByEnv so the page
 * can explain why the saved key is not the live one.
 *
 * DELETE: gone from the file always; the env copy goes only when it was
 * the store's own reflection (a real env var stays — env wins). Idempotent
 * (absent key = success). Writable ids are the CURATED CATALOG ∪ THE
 * MODEL-PROVIDER env vars (provider-keys interlude); anything else is 404
 * — unknown file vars are preserved, not editable.
 *
 * An unreadable or corrupt auth.json fails both methods with a 500 and
 * leaves the file untouched (issue #523): no write starts from {}.
 */
import { AuthStorageError, currentUiLocale, isWritableAuthKey, deleteKey, saveKey } from "@/src/server";
import { translate } from "@/lib/i18n/translate.ts";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function PUT(req: Request, { params }: Params) {
	const { id } = await params;
	const locale = currentUiLocale();
	if (!isWritableAuthKey(id)) {
		return Response.json({ error: translate(locale, "unknown key \"{id}\"", { id }) }, { status: 404 });
	}
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: translate(locale, "body must be JSON") }, { status: 400 });
	}
	if (!body || typeof body !== "object" || Array.isArray(body) || typeof (body as { value?: unknown }).value !== "string") {
		return Response.json({ error: translate(locale, "body must be {value: string}") }, { status: 400 });
	}
	try {
		const result = saveKey(id, (body as { value: string }).value, locale);
		if (!result.ok) return Response.json({ error: result.error }, { status: 400 });
		return Response.json({ status: result.status });
	} catch (error) {
		if (!(error instanceof AuthStorageError)) throw error;
		return Response.json({ error: translate(locale, "Authorization storage is unavailable. No changes were saved.") }, { status: 500 });
	}
}

export async function DELETE(_req: Request, { params }: Params) {
	const { id } = await params;
	const locale = currentUiLocale();
	if (!isWritableAuthKey(id)) {
		return Response.json({ error: translate(locale, "unknown key \"{id}\"", { id }) }, { status: 404 });
	}
	try {
		return Response.json({ status: deleteKey(id, locale) });
	} catch (error) {
		if (!(error instanceof AuthStorageError)) throw error;
		return Response.json({ error: translate(locale, "Authorization storage is unavailable. No changes were saved.") }, { status: 500 });
	}
}
