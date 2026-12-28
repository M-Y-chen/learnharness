import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createLocalSttModel, modelBytes, modelFileUrl, modelOrigins, MODEL_ORIGINS, type LocalSttModelSpec, PARAKEET_V3, SENSEVOICE_SMALL } from "../src/server/local-stt/model.ts";

const text = "abc";
const spec: LocalSttModelSpec = { id: "fixture", label: "Fixture", repo: "repo/model", revision: "revision", files: [
	{ name: "tokens.txt", size: text.length, sha256: createHash("sha256").update(text).digest("hex") },
] };

/** A single origin keeps the legacy checks below deterministic; multi-origin
 * tests opt into the real default pair through specOverrides. */
function fixture(t: TestContext, fetchImpl: typeof fetch, stallMs?: number, specOverrides: Partial<LocalSttModelSpec> = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-local-stt-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const dir = path.join(root, "model");
	return { dir, model: createLocalSttModel({ spec: { ...spec, origins: ["https://huggingface.co"], ...specOverrides }, dir, fetchImpl, stallMs, probeTimeoutMs: 20 }) };
}

const mirrored: Partial<LocalSttModelSpec> = { origins: MODEL_ORIGINS };

test("explicit download verifies and atomically publishes model; status alone does not fetch", async (t) => {
	let finish!: (response: Response) => void;
	let calls = 0;
	const { model, dir } = fixture(t, async (url) => {
		assert.equal(url, "https://huggingface.co/repo/model/resolve/revision/tokens.txt");
		calls++;
		return new Promise<Response>((resolve) => { finish = resolve; });
	});
	assert.equal(model.status().state, "missing");
	assert.equal(calls, 0);
	const download = model.download();
	assert.equal(model.download(), download);
	assert.equal(model.status().state, "downloading");
	assert.equal(model.directory(), null);
	assert.ok(!fs.existsSync(dir));
	finish(new Response(text));
	await download;
	assert.equal(model.status().state, "ready");
	assert.equal(fs.readFileSync(path.join(dir, "tokens.txt"), "utf8"), text);
	assert.ok(!fs.existsSync(`${dir}.partial`));
	await model.remove();
	assert.equal(model.status().state, "missing");
});

test("rejects wrong hash, short and oversized downloads and cleans up partial files", async (t) => {
	for (const body of ["bad", "ab", "abcd"]) {
		const { model, dir } = fixture(t, async () => new Response(body));
		await assert.rejects(model.download(), /checksum mismatch|larger than expected|ended early/);
		assert.equal(model.status().state, "missing");
		assert.equal(model.directory(), null);
		assert.ok(!fs.existsSync(dir));
		assert.ok(!fs.existsSync(`${dir}.partial`));
	}
});

test("removal aborts the fetch and waits for cancellation cleanup", async (t) => {
	const { model, dir } = fixture(t, async (_url, init) => new Promise<Response>((_resolve, reject) => {
		init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
	}));
	const download = model.download();
	const check = assert.rejects(download, /Download cancelled/);
	await model.remove();
	await check;
	assert.deepEqual(model.status(), { state: "missing", totalBytes: text.length });
	assert.ok(!fs.existsSync(`${dir}.partial`));
});

test("stalled download reports a usable error without publishing a model", async (t) => {
	const { model, dir } = fixture(t, async (_url, init) => new Promise<Response>((_resolve, reject) => {
		init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
	}), 10);
	const hold = setTimeout(() => {}, 1_000);
	try {
		await assert.rejects(model.download(), /stalled/);
		assert.deepEqual(model.status(), { state: "missing", totalBytes: text.length, error: "Model download stalled" });
		assert.ok(!fs.existsSync(`${dir}.partial`));
	} finally { clearTimeout(hold); }
});

test("pinned real model has fixed four artifacts", () => {
	assert.match(PARAKEET_V3.revision, /^[0-9a-f]{40}$/);
	assert.deepEqual(PARAKEET_V3.files.map((file) => file.name), ["tokens.txt", "decoder.int8.onnx", "joiner.int8.onnx", "encoder.int8.onnx"]);
	for (const file of PARAKEET_V3.files) assert.match(file.sha256, /^[0-9a-f]{64}$/);
	assert.deepEqual(modelOrigins(PARAKEET_V3), ["https://huggingface.co", "https://hf-mirror.com"]);
});

test("pinned SenseVoice Small model has fixed artifacts and mirror fallback origins", () => {
	assert.equal(SENSEVOICE_SMALL.id, "sensevoice-small-int8");
	assert.equal(SENSEVOICE_SMALL.label, "SenseVoice Small");
	assert.equal(SENSEVOICE_SMALL.repo, "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17");
	assert.equal(SENSEVOICE_SMALL.revision, "2365baeacb507f821a0c8120fcee3d484dba7a07");
	assert.deepEqual(SENSEVOICE_SMALL.files, [
		{ name: "model.int8.onnx", size: 239_233_841, sha256: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51" },
		{ name: "tokens.txt", size: 315_894, sha256: "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc" },
		{
			name: "silero_vad.onnx", size: 1_807_522, sha256: "a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28",
			repo: "csukuangfj/vad", revision: "fba88cd2e921609e7675c3aaf51e0b9b295da4bc",
		},
	]);
	// The VAD artifact lives in its own pinned repository; total size includes it.
	assert.equal(modelBytes(SENSEVOICE_SMALL), 241_357_257);
	assert.deepEqual(modelOrigins(SENSEVOICE_SMALL), ["https://huggingface.co", "https://hf-mirror.com"]);
	assert.equal(modelFileUrl(SENSEVOICE_SMALL, "model.int8.onnx"),
		"https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/model.int8.onnx");
	assert.equal(modelFileUrl(SENSEVOICE_SMALL, "model.int8.onnx", "https://hf-mirror.com/"),
		"https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/model.int8.onnx");
	assert.equal(modelFileUrl(SENSEVOICE_SMALL, "silero_vad.onnx"),
		"https://huggingface.co/csukuangfj/vad/resolve/fba88cd2e921609e7675c3aaf51e0b9b295da4bc/silero_vad.onnx");
	assert.equal(modelFileUrl(SENSEVOICE_SMALL, "silero_vad.onnx", "https://hf-mirror.com/"),
		"https://hf-mirror.com/csukuangfj/vad/resolve/fba88cd2e921609e7675c3aaf51e0b9b295da4bc/silero_vad.onnx");
});

test("downloads a file-specific repository URL and only publishes after the VAD artifact verifies", async (t) => {
	const vadText = "vad";
	const files = [
		{ name: "tokens.txt", size: text.length, sha256: createHash("sha256").update(text).digest("hex") },
		{ name: "silero_vad.onnx", size: vadText.length, sha256: createHash("sha256").update(vadText).digest("hex"), repo: "other/vad", revision: "vad-rev" },
	];
	const calls: string[] = [];
	const { model, dir } = fixture(t, async (input) => {
		const url = String(input);
		calls.push(url);
		return new Response(url.endsWith("/tokens.txt") ? text : vadText);
	}, undefined, { files });
	assert.equal(modelBytes({ ...spec, files }), text.length + vadText.length);
	await model.download();
	assert.equal(model.status().state, "ready");
	assert.deepEqual(calls, [
		"https://huggingface.co/repo/model/resolve/revision/tokens.txt",
		"https://huggingface.co/other/vad/resolve/vad-rev/silero_vad.onnx",
	]);
	assert.equal(fs.readFileSync(path.join(dir, "silero_vad.onnx"), "utf8"), vadText);
});

test("a bad or missing VAD artifact never publishes the model", async (t) => {
	const vadText = "vad";
	const files = [
		{ name: "tokens.txt", size: text.length, sha256: createHash("sha256").update(text).digest("hex") },
		{ name: "silero_vad.onnx", size: vadText.length, sha256: createHash("sha256").update(vadText).digest("hex"), repo: "other/vad", revision: "vad-rev" },
	];
	const { model, dir } = fixture(t, async (input) => new Response(String(input).endsWith("/tokens.txt") ? text : "bad"), undefined, { files });
	await assert.rejects(model.download(), /checksum mismatch/);
	const missing = model.status();
	assert.equal(missing.state, "missing");
	assert.equal(missing.state === "missing" ? missing.error : undefined, "Model integrity check failed (checksum mismatch)");
	assert.equal(model.directory(), null);
	assert.ok(!fs.existsSync(dir));
	assert.ok(!fs.existsSync(`${dir}.partial`));
});

test("a model that gains an artifact reuses already verified files instead of re-downloading them", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-local-stt-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const dir = path.join(root, "model");
	const vadText = "vad";
	const tokens = { name: "tokens.txt", size: text.length, sha256: createHash("sha256").update(text).digest("hex") };
	const vad = { name: "silero_vad.onnx", size: vadText.length, sha256: createHash("sha256").update(vadText).digest("hex") };
	const base: LocalSttModelSpec = { id: "fixture", label: "Fixture", repo: "repo/model", revision: "revision", files: [], origins: ["https://huggingface.co"] };
	// Before the upgrade only tokens.txt was published.
	await createLocalSttModel({ spec: { ...base, files: [tokens] }, dir, probeTimeoutMs: 20, fetchImpl: async () => new Response(text) }).download();
	const calls: string[] = [];
	const upgraded = createLocalSttModel({ spec: { ...base, files: [tokens, vad] }, dir, probeTimeoutMs: 20, fetchImpl: async (input) => {
		calls.push(String(input));
		return new Response(vadText);
	} });
	assert.equal(upgraded.status().state, "missing", "the missing VAD artifact makes the model incomplete");
	const download = upgraded.download();
	const downloading = upgraded.status();
	assert.equal(downloading.state, "downloading");
	assert.equal(downloading.totalBytes, text.length + vadText.length);
	await download;
	assert.equal(upgraded.status().state, "ready");
	assert.deepEqual(calls, ["https://huggingface.co/repo/model/resolve/revision/silero_vad.onnx"], "only the new artifact is fetched");
	assert.equal(fs.readFileSync(path.join(dir, "tokens.txt"), "utf8"), text);
	assert.equal(fs.readFileSync(path.join(dir, "silero_vad.onnx"), "utf8"), vadText);
});

test("an existing published file with a wrong hash is not reused", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-local-stt-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const dir = path.join(root, "model");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "tokens.txt"), "abd"); // same size, wrong content
	const vadText = "vad";
	const files = [
		{ name: "tokens.txt", size: text.length, sha256: createHash("sha256").update(text).digest("hex") },
		{ name: "silero_vad.onnx", size: vadText.length, sha256: createHash("sha256").update(vadText).digest("hex") },
	];
	const calls: string[] = [];
	const model = createLocalSttModel({ spec: { ...spec, files, origins: ["https://huggingface.co"] }, dir, probeTimeoutMs: 20, fetchImpl: async (input) => {
		calls.push(String(input));
		return new Response(String(input).endsWith("/tokens.txt") ? text : vadText);
	} });
	await model.download();
	assert.equal(model.status().state, "ready");
	assert.deepEqual(calls, [
		"https://huggingface.co/repo/model/resolve/revision/tokens.txt",
		"https://huggingface.co/repo/model/resolve/revision/silero_vad.onnx",
	], "the corrupt existing file is fetched again alongside the missing one");
	assert.equal(fs.readFileSync(path.join(dir, "tokens.txt"), "utf8"), text);
});

test("a short HEAD probe skips an unreachable primary origin and downloads from the first 2xx mirror", async (t) => {
	const calls: string[] = [];
	const { model, dir } = fixture(t, async (input, init) => {
		const url = String(input);
		calls.push(`${init?.method ?? "GET"} ${url}`);
		if (url === "https://huggingface.co/") throw new TypeError("fetch failed");
		if (url === "https://hf-mirror.com/") return new Response(null, { status: 200 });
		assert.equal(url, "https://hf-mirror.com/repo/model/resolve/revision/tokens.txt");
		return new Response(text);
	}, undefined, mirrored);
	await model.download();
	assert.equal(model.status().state, "ready");
	assert.equal(fs.readFileSync(path.join(dir, "tokens.txt"), "utf8"), text);
	assert.deepEqual(calls, [
		"HEAD https://huggingface.co/",
		"HEAD https://hf-mirror.com/",
		"GET https://hf-mirror.com/repo/model/resolve/revision/tokens.txt",
	]);
});

test("an unanswered HEAD probe is bounded and falls back to the next origin", async (t) => {
	const calls: string[] = [];
	const { model } = fixture(t, async (input, init) => {
		const url = String(input);
		calls.push(`${init?.method ?? "GET"} ${url}`);
		if (init?.method === "HEAD" && url === "https://huggingface.co/") {
			return new Promise<Response>((_resolve, reject) => {
				init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
			});
		}
		if (init?.method === "HEAD") return new Response(null, { status: 200 });
		return new Response(text);
	}, undefined, mirrored);
	await model.download();
	assert.equal(model.status().state, "ready");
	assert.deepEqual(calls, [
		"HEAD https://huggingface.co/",
		"HEAD https://hf-mirror.com/",
		"GET https://hf-mirror.com/repo/model/resolve/revision/tokens.txt",
	]);
});

test("a download failure after a successful probe retries the file from the next origin", async (t) => {
	const calls: string[] = [];
	let primaryDownloads = 0;
	const { model, dir } = fixture(t, async (input, init) => {
		const url = String(input);
		calls.push(`${init?.method ?? "GET"} ${url}`);
		if (init?.method === "HEAD") return new Response(null, { status: 200 });
		if (url.startsWith("https://huggingface.co/")) { primaryDownloads++; return new Response("wrong", { status: 500 }); }
		return new Response(text);
	}, undefined, mirrored);
	await model.download();
	assert.equal(primaryDownloads, 1);
	assert.equal(model.status().state, "ready");
	assert.equal(fs.readFileSync(path.join(dir, "tokens.txt"), "utf8"), text);
	assert.deepEqual(calls, [
		"HEAD https://huggingface.co/",
		"GET https://huggingface.co/repo/model/resolve/revision/tokens.txt",
		"GET https://hf-mirror.com/repo/model/resolve/revision/tokens.txt",
	]);
});

test("a corrupt artifact from the preferred origin is rejected and re-verified from the mirror", async (t) => {
	const { model, dir } = fixture(t, async (input, init) => {
		const url = String(input);
		if (init?.method === "HEAD") return new Response(null, { status: 200 });
		// Same length as the pinned file, wrong bytes: only the hash can tell.
		return new Response(url.startsWith("https://huggingface.co/") ? "bad" : text);
	}, undefined, mirrored);
	await model.download();
	assert.equal(model.status().state, "ready");
	assert.equal(fs.readFileSync(path.join(dir, "tokens.txt"), "utf8"), text);
});

test("when every probe fails, origins are tried in order and the last successful one publishes", async (t) => {
	const calls: string[] = [];
	const { model, dir } = fixture(t, async (input, init) => {
		const url = String(input);
		calls.push(`${init?.method ?? "GET"} ${url}`);
		if (init?.method === "HEAD") return new Response(null, { status: 503 });
		return url.startsWith("https://huggingface.co/") ? new Response("down", { status: 502 }) : new Response(text);
	}, undefined, mirrored);
	await model.download();
	assert.equal(model.status().state, "ready");
	assert.equal(fs.readFileSync(path.join(dir, "tokens.txt"), "utf8"), text);
	assert.deepEqual(calls, [
		"HEAD https://huggingface.co/",
		"HEAD https://hf-mirror.com/",
		"GET https://huggingface.co/repo/model/resolve/revision/tokens.txt",
		"GET https://hf-mirror.com/repo/model/resolve/revision/tokens.txt",
	]);
});

test("all origins failing leaves no published model and exposes the last failure", async (t) => {
	const { model, dir } = fixture(t, async (_input, init) => {
		if (init?.method === "HEAD") return new Response(null, { status: 503 });
		return new Response("down", { status: 502 });
	}, undefined, mirrored);
	await assert.rejects(model.download(), /Download failed: HTTP 502/);
	assert.deepEqual(model.status(), { state: "missing", totalBytes: text.length, error: "Download failed: HTTP 502" });
	assert.equal(model.directory(), null);
	assert.ok(!fs.existsSync(dir));
	assert.ok(!fs.existsSync(`${dir}.partial`));
});
