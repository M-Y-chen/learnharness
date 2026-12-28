import assert from "node:assert/strict";
import { test } from "node:test";
import {
	localSttDownloadResponse, localSttDownloadRoute, localSttFamilyFromRequest, localSttRemoveResponse, localSttRemoveRoute,
	localSttSpec, localSttStatusResponse, localSttStatusRoute, transcribeLocal, transcribeParakeet, transcribeSenseVoice,
	UNKNOWN_LOCAL_STT_MODEL, type LocalSttDeps,
} from "../src/server/local-stt/http.ts";
import { PARAKEET_V3, SENSEVOICE_SMALL } from "../src/server/local-stt/model.ts";
import { isLocalSttFamily, localSttFamilyForEngine, type LocalSttFamily } from "../src/core/local-stt.ts";

function fixture(spec = PARAKEET_V3) {
	let ready = true;
	let downloads = 0;
	let transcriptions = 0;
	let removed = false;
	let close!: () => void;
	const stopped = new Promise<void>((resolve) => { close = resolve; });
	const families: (string | undefined)[] = [];
	const deps: LocalSttDeps = {
		model: {
			spec,
			status: () => ({ state: ready ? "ready" : "missing", totalBytes: 10 }),
			directory: () => ready ? "model" : null,
			async download() { downloads++; },
			async remove() { removed = true; ready = false; },
		},
		transcriber: {
			async transcribe(_dir: string, _pcm: Uint8Array, _signal: AbortSignal, family?: string) { transcriptions++; families.push(family); return "hello"; },
			stop: () => stopped,
		},
	};
	return { deps, close, families, counts: () => ({ downloads, transcriptions, removed }) };
}

test("managed model API status and transcription are independent of cloud keys; explicit POST is the only download trigger", async () => {
	const { deps, counts } = fixture();
	const status = localSttStatusResponse(deps);
	assert.equal(status.headers.get("cache-control"), "no-store");
	assert.deepEqual(await status.json(), { model: { state: "ready", totalBytes: 10, id: PARAKEET_V3.id, label: PARAKEET_V3.label } });
	assert.equal(await transcribeParakeet(new Uint8Array([0, 1]), new AbortController().signal, deps), "hello");
	assert.deepEqual(counts(), { downloads: 0, transcriptions: 1, removed: false });
	localSttDownloadResponse(deps);
	assert.equal(counts().downloads, 1);
});

test("removal fences inference and download until worker closes, including concurrent deletes", async () => {
	const { deps, counts, close } = fixture();
	const first = localSttRemoveResponse(deps);
	const second = localSttRemoveResponse(deps);
	assert.equal(localSttDownloadResponse(deps).status, 409);
	await assert.rejects(transcribeParakeet(new Uint8Array([0, 1]), new AbortController().signal, deps), /removal/);
	assert.deepEqual(counts(), { downloads: 0, transcriptions: 0, removed: false });
	close();
	assert.equal((await first).status, 200);
	assert.equal((await second).status, 200);
	assert.equal(counts().removed, true);
	await assert.rejects(transcribeParakeet(new Uint8Array([0, 1]), new AbortController().signal, deps), /not downloaded/);
	localSttDownloadResponse(deps);
	assert.equal(counts().downloads, 1);
});

test("?model= selects the managed family; absent means Parakeet and unknown values are refused", () => {
	const family = (url: string) => localSttFamilyFromRequest(new Request(url));
	assert.equal(family("http://localhost/api/stt/local"), "parakeet");
	assert.equal(family("http://localhost/api/stt/local?model="), "parakeet");
	assert.equal(family("http://localhost/api/stt/local?model=parakeet"), "parakeet");
	assert.equal(family("http://localhost/api/stt/local?model=sensevoice"), "sensevoice");
	assert.equal(family("http://localhost/api/stt/local?model=bogus"), null);
	assert.equal(family("http://localhost/api/stt/local?model=SenseVoice"), null);
	assert.equal(localSttSpec("parakeet"), PARAKEET_V3);
	assert.equal(localSttSpec("sensevoice"), SENSEVOICE_SMALL);
});

test("only the two on-device engines map to a managed local model family", () => {
	assert.equal(localSttFamilyForEngine("parakeet"), "parakeet");
	assert.equal(localSttFamilyForEngine("sensevoice"), "sensevoice");
	for (const engine of ["deepgram", "custom", "openai", "groq", "deepseek"] as const) assert.equal(localSttFamilyForEngine(engine), null);
	assert.equal(isLocalSttFamily("sensevoice"), true);
	assert.equal(isLocalSttFamily("openai"), false);
});

test("status, download and removal routes are scoped per model, while a missing ?model stays Parakeet", async () => {
	const parakeet = fixture(PARAKEET_V3);
	const sensevoice = fixture(SENSEVOICE_SMALL);
	const byFamily: Record<LocalSttFamily, LocalSttDeps> = { parakeet: parakeet.deps, sensevoice: sensevoice.deps };
	const depsFor = (family: LocalSttFamily) => byFamily[family];

	const status = localSttStatusRoute(new Request("http://localhost/api/stt/local?model=sensevoice"), depsFor);
	assert.deepEqual(await status.json(), { model: { state: "ready", totalBytes: 10, id: SENSEVOICE_SMALL.id, label: SENSEVOICE_SMALL.label } });

	assert.equal(localSttDownloadRoute(new Request("http://localhost/api/stt/local/model?model=sensevoice", { method: "POST" }), depsFor).status, 200);
	assert.deepEqual({ p: parakeet.counts().downloads, s: sensevoice.counts().downloads }, { p: 0, s: 1 });

	// Removal fences until the shared worker's close event; let the fake exit.
	const removal = localSttRemoveRoute(new Request("http://localhost/api/stt/local/model?model=sensevoice", { method: "DELETE" }), depsFor);
	sensevoice.close();
	assert.equal((await removal).status, 200);
	assert.deepEqual({ p: parakeet.counts().removed, s: sensevoice.counts().removed }, { p: false, s: true });

	assert.equal(localSttDownloadRoute(new Request("http://localhost/api/stt/local/model", { method: "POST" }), depsFor).status, 200);
	assert.equal(parakeet.counts().downloads, 1);
	assert.equal(sensevoice.counts().downloads, 1);
	parakeet.close();
});

test("unknown models are refused before any model state or download is touched", async () => {
	const { deps, counts, close } = fixture();
	let touched = 0;
	const depsFor = () => { touched++; return deps; };
	for (const request of [
		new Request("http://localhost/api/stt/local?model=gpt-4o"),
		new Request("http://localhost/api/stt/local/model?model=gpt-4o", { method: "POST" }),
		new Request("http://localhost/api/stt/local/model?model=gpt-4o", { method: "DELETE" }),
	]) {
		const response = request.method === "POST"
			? localSttDownloadRoute(request, depsFor)
			: request.method === "DELETE"
				? await localSttRemoveRoute(request, depsFor)
				: localSttStatusRoute(request, depsFor);
		assert.equal(response.status, 400);
		assert.deepEqual(await response.json(), { error: UNKNOWN_LOCAL_STT_MODEL });
	}
	assert.equal(touched, 0);
	assert.deepEqual(counts(), { downloads: 0, transcriptions: 0, removed: false });
	close();
});

test("transcription passes the model family to the shared worker", async () => {
	const { deps, families } = fixture();
	const signal = new AbortController().signal;
	assert.equal(await transcribeLocal(new Uint8Array([0, 1]), signal, "sensevoice", deps), "hello");
	assert.equal(await transcribeLocal(new Uint8Array([0, 1]), signal, undefined, deps), "hello", "an omitted family keeps Parakeet");
	assert.equal(await transcribeParakeet(new Uint8Array([0, 1]), signal, deps), "hello");
	assert.equal(await transcribeSenseVoice(new Uint8Array([0, 1]), signal, deps), "hello");
	assert.deepEqual(families, ["sensevoice", "parakeet", "parakeet", "sensevoice"]);
});

test("each model keeps its own state; removing one does not unpublish the other", async () => {
	const parakeet = fixture(PARAKEET_V3);
	const sensevoice = fixture(SENSEVOICE_SMALL);
	assert.equal((await localSttStatusResponse(parakeet.deps).json()).model.state, "ready");
	assert.equal((await localSttStatusResponse(sensevoice.deps).json()).model.state, "ready");
	await sensevoice.deps.model.remove();
	await assert.rejects(transcribeSenseVoice(new Uint8Array([0, 1]), new AbortController().signal, sensevoice.deps), /not downloaded/);
	assert.equal((await localSttStatusResponse(parakeet.deps).json()).model.state, "ready");
	parakeet.close();
	sensevoice.close();
});
