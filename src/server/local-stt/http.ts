import path from "node:path";
import { DICTATION_MODELS_DIR } from "../../../config.ts";
import type { LocalSttFamily, LocalSttStatus } from "../../core/local-stt.ts";
import { DEFAULT_LOCAL_STT_FAMILY, isLocalSttFamily } from "../../core/local-stt.ts";
import { createLocalSttModel, PARAKEET_V3, SENSEVOICE_SMALL, type LocalSttModel, type LocalSttModelSpec } from "./model.ts";
import { createLocalTranscriber, type LocalTranscriber } from "./runtime.ts";
import { translate } from "../../../lib/i18n/translate.ts";
import { currentUiLocale } from "../locale.ts";

export interface LocalSttDeps {
	model: LocalSttModel;
	transcriber: LocalTranscriber;
	removal?: Promise<void>;
}

const MODEL_SPECS: Record<LocalSttFamily, LocalSttModelSpec> = { parakeet: PARAKEET_V3, sensevoice: SENSEVOICE_SMALL };
export function localSttSpec(family: LocalSttFamily): LocalSttModelSpec {
	return MODEL_SPECS[family];
}

interface LocalSttStore {
	transcriber?: LocalTranscriber;
	models: Partial<Record<LocalSttFamily, LocalSttDeps>>;
}

// The gate and child must be shared across route bundles and dev reloads.
const GLOBAL_KEY = Symbol.for("learnharness.localStt");
function localSttStore(): LocalSttStore {
	const store = globalThis as unknown as Record<symbol, LocalSttStore | undefined>;
	return (store[GLOBAL_KEY] ??= { models: {} });
}

/** Per-model state; both families share ONE transcription worker, so a server
 * runs at most one native model process at a time. Removing either model stops
 * that worker; the other model's files and status are unaffected. */
export function localSttDeps(family: LocalSttFamily = DEFAULT_LOCAL_STT_FAMILY): LocalSttDeps {
	const store = localSttStore();
	const transcriber = (store.transcriber ??= createLocalTranscriber());
	return (store.models[family] ??= {
		model: createLocalSttModel({ spec: MODEL_SPECS[family], dir: path.join(/* turbopackIgnore: true */ DICTATION_MODELS_DIR, MODEL_SPECS[family].id) }),
		transcriber,
	});
}

const headers = { "Cache-Control": "no-store" };

export const UNKNOWN_LOCAL_STT_MODEL = "Unknown speech model.";

/** `?model=` selects the managed family; an absent/empty value means Parakeet
 * for legacy callers. An explicit unknown value is null so routes can refuse it. */
export function localSttFamilyFromRequest(request: Request): LocalSttFamily | null {
	const raw = new URL(request.url).searchParams.get("model");
	if (raw === null || raw === "") return DEFAULT_LOCAL_STT_FAMILY;
	return isLocalSttFamily(raw) ? raw : null;
}

export function localSttUnknownModelResponse(): Response {
	return Response.json({ error: translate(currentUiLocale(), "Unknown speech model.") }, { status: 400, headers });
}

export function localSttStatusResponse(deps: LocalSttDeps = localSttDeps()): Response {
	const status: LocalSttStatus = { model: { ...deps.model.status(), id: deps.model.spec.id, label: deps.model.spec.label } };
	return Response.json(status, { headers });
}

/** Only the explicit model-download action starts network I/O. */
export function localSttDownloadResponse(deps: LocalSttDeps = localSttDeps()): Response {
	if (deps.removal) return Response.json({ error: translate(currentUiLocale(), "Model removal is in progress") }, { status: 409, headers });
	// Errors and progress are exposed in model status, not this response.
	deps.model.download().catch(() => {});
	return localSttStatusResponse(deps);
}

/** Fence admission before waiting for worker exit and pending download cleanup. */
export async function localSttRemoveResponse(deps: LocalSttDeps = localSttDeps()): Promise<Response> {
	deps.removal ??= (async () => {
		await deps.transcriber.stop();
		await deps.model.remove();
	})().finally(() => { deps.removal = undefined; });
	try {
		await deps.removal;
		return localSttStatusResponse(deps);
	} catch {
		return Response.json({ error: translate(currentUiLocale(), "Could not remove the on-device speech model") }, { status: 500, headers });
	}
}

/** Route-shaped handlers: resolve `?model=`, then delegate to that model's
 * status/download/remove unit. `depsFor` exists for offline tests and keeps
 * the production route modules one line each. */
export function localSttStatusRoute(request: Request, depsFor: (family: LocalSttFamily) => LocalSttDeps = localSttDeps): Response {
	const family = localSttFamilyFromRequest(request);
	return family === null ? localSttUnknownModelResponse() : localSttStatusResponse(depsFor(family));
}

export function localSttDownloadRoute(request: Request, depsFor: (family: LocalSttFamily) => LocalSttDeps = localSttDeps): Response {
	const family = localSttFamilyFromRequest(request);
	return family === null ? localSttUnknownModelResponse() : localSttDownloadResponse(depsFor(family));
}

export async function localSttRemoveRoute(request: Request, depsFor: (family: LocalSttFamily) => LocalSttDeps = localSttDeps): Promise<Response> {
	const family = localSttFamilyFromRequest(request);
	return family === null ? localSttUnknownModelResponse() : localSttRemoveResponse(depsFor(family));
}

/** Audio → text through the managed on-device model the family selects. The
 * default is Parakeet so existing three-argument callers keep their behavior. */
export async function transcribeLocal(
	pcm: Uint8Array,
	signal: AbortSignal,
	family: LocalSttFamily = DEFAULT_LOCAL_STT_FAMILY,
	deps: LocalSttDeps = localSttDeps(family),
): Promise<string> {
	signal.throwIfAborted();
	if (deps.removal) throw new Error(translate(currentUiLocale(), "Model removal is in progress"));
	const dir = deps.model.directory();
	if (!dir) throw new Error(translate(currentUiLocale(), "The on-device speech model is not downloaded"));
	return deps.transcriber.transcribe(dir, pcm, signal, family);
}

export function transcribeParakeet(pcm: Uint8Array, signal: AbortSignal, deps: LocalSttDeps = localSttDeps("parakeet")): Promise<string> {
	return transcribeLocal(pcm, signal, "parakeet", deps);
}

export function transcribeSenseVoice(pcm: Uint8Array, signal: AbortSignal, deps: LocalSttDeps = localSttDeps("sensevoice")): Promise<string> {
	return transcribeLocal(pcm, signal, "sensevoice", deps);
}
