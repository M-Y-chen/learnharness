import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import type { DictationSettings } from "../src/core/settings.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-deepseek-asr-"));
const authFile = path.join(tmp, "auth.json");
process.env.LH_AUTH_FILE = authFile;
process.env.LH_DATA_DIR = path.join(tmp, "data");
process.env.LH_IGNORE_ENV_KEYS = "1";
delete process.env.DEEPSEEK_ASR_BASE_URL;
fs.writeFileSync(authFile, "{}");

const { batchTranscriptionPost } = await import("../src/server/batch-stt.ts");
const {
	attemptDeepSeekAsr, buildDeepSeekMultipart, deepseekAsrEndpoint, deepSeekAsrErrorMessage, deepSeekRecordingFits,
} = await import("../src/server/deepseek-asr.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const {
	DEEPSEEK_ASR_MAX_BYTES, DEEPSEEK_ASR_MAX_DURATION_SECONDS, DEEPSEEK_ASR_MAX_PCM_BYTES, DEEPSEEK_ASR_TIMEOUT_MS,
	DICTATION_MAX_PCM_BYTES, dictationMaxPcmBytes,
} = await import("../src/core/dictation.ts");

const defaults: Required<DictationSettings> = {
	engine: "deepseek", language: "en", customBaseUrl: "", customModel: "", groqModel: "whisper-large-v3-turbo",
};
const pcm = new Uint8Array([0, 0, 1, 128, 255, 127]);
const apiKey = "fake-deepseek-key";

beforeEach(() => {
	fs.writeFileSync(authFile, JSON.stringify({ DEEPSEEK_API_KEY: apiKey }));
	writeSettings({ version: 1, dictation: defaults });
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function recording(config: Required<DictationSettings> = defaults, options: RequestInit = {}) {
	return new Request(`http://localhost/api/stt/transcribe/${config.engine}`, {
		method: "POST", body: pcm, ...options,
		headers: { "content-type": "application/octet-stream", "x-dictation-config": encodeURIComponent(JSON.stringify(config)), ...options.headers },
	});
}
const neverLocal = async () => { assert.fail("unexpected local inference"); };
const neverFetch: typeof fetch = async () => { assert.fail("unexpected DeepSeek request"); };
function deps(fetchFn: typeof fetch = neverFetch, local = neverLocal, extra: { deepseekEndpoint?: string; deepseekTimeoutMs?: number } = {}) {
	return { fetchFn, local, ...extra };
}

test("DeepSeek limits match the service contract", () => {
	assert.equal(DEEPSEEK_ASR_MAX_DURATION_SECONDS, 120);
	assert.equal(DEEPSEEK_ASR_MAX_BYTES, 8 * 1024 * 1024);
	assert.equal(DEEPSEEK_ASR_MAX_PCM_BYTES, 120 * 16_000 * 2);
	assert.equal(DEEPSEEK_ASR_TIMEOUT_MS, 30_000);
	assert.equal(dictationMaxPcmBytes("deepseek"), DEEPSEEK_ASR_MAX_PCM_BYTES);
	// Every other batch engine keeps the ten-minute buffer.
	for (const engine of ["openai", "groq", "custom", "parakeet", "sensevoice", "deepgram"] as const) {
		assert.equal(dictationMaxPcmBytes(engine), DICTATION_MAX_PCM_BYTES);
	}
	// A WAV clip must carry audio and stay within 8 MiB.
	assert.equal(deepSeekRecordingFits(44), false);
	assert.equal(deepSeekRecordingFits(46), true);
	assert.equal(deepSeekRecordingFits(DEEPSEEK_ASR_MAX_BYTES), true);
	assert.equal(deepSeekRecordingFits(DEEPSEEK_ASR_MAX_BYTES + 1), false);
});

test("endpoint defaults to api.deepseek.com and accepts only an http(s) origin override", () => {
	assert.equal(deepseekAsrEndpoint({}), "https://api.deepseek.com/v1/tools/asr");
	assert.equal(deepseekAsrEndpoint({ DEEPSEEK_ASR_BASE_URL: "  http://127.0.0.1:9999/v1/ " }), "http://127.0.0.1:9999/v1/tools/asr");
	// Credentials, paths, queries and non-http schemes in an override are discarded.
	assert.equal(deepseekAsrEndpoint({ DEEPSEEK_ASR_BASE_URL: "https://user:pass@gateway.example/prefix?x=1" }), "https://gateway.example/v1/tools/asr");
	for (const invalid of ["ftp://gateway.example", "not a url", ""]) {
		assert.equal(deepseekAsrEndpoint({ DEEPSEEK_ASR_BASE_URL: invalid }), "https://api.deepseek.com/v1/tools/asr", invalid);
	}
});

test("the multipart body carries one file field with the WAV bytes and a unique boundary", () => {
	const recordingBytes = pcm;
	const first = buildDeepSeekMultipart(recordingBytes);
	const second = buildDeepSeekMultipart(recordingBytes);
	const firstBoundary = first.contentType.slice("multipart/form-data; boundary=".length);
	const secondBoundary = second.contentType.slice("multipart/form-data; boundary=".length);
	assert.match(firstBoundary, /^learnharness-deepseek-[0-9a-f-]{36}$/);
	assert.notEqual(firstBoundary, secondBoundary);
	const head = Buffer.from(`--${firstBoundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`);
	const tail = Buffer.from(`\r\n--${firstBoundary}--\r\n`);
	assert.deepEqual(Buffer.from(first.body.subarray(0, head.byteLength)), head);
	assert.deepEqual(Buffer.from(first.body.subarray(head.byteLength, first.body.byteLength - tail.byteLength)), Buffer.from(recordingBytes));
	assert.deepEqual(Buffer.from(first.body.subarray(first.body.byteLength - tail.byteLength)), tail);
});

test("sends exactly one multipart WAV request to /v1/tools/asr with the DeepSeek key and returns its text", async () => {
	let calls = 0;
	let seenUrl = "";
	let seenInit: RequestInit | undefined;
	const res = await batchTranscriptionPost(recording(), "deepseek", deps(async (url, init) => {
		calls++;
		seenUrl = String(url);
		seenInit = init;
		return Response.json({ text: "你好，世界", duration_ms: 1234 });
	}));
	assert.equal(calls, 1, "no retry");
	assert.equal(seenUrl, "https://api.deepseek.com/v1/tools/asr");
	assert.equal(seenUrl.includes("/audio/transcriptions"), false, "not the OpenAI transcription API");
	assert.equal(seenInit?.method, "POST");
	assert.equal(seenInit?.redirect, "error");
	const headers = new Headers(seenInit?.headers);
	assert.equal(headers.get("authorization"), `Bearer ${apiKey}`);
	const contentType = headers.get("content-type") ?? "";
	const boundary = /^multipart\/form-data; boundary=(learnharness-deepseek-.+)$/.exec(contentType)?.[1];
	assert.ok(boundary, "multipart boundary is declared");
	const body = seenInit?.body as Uint8Array;
	assert.ok(body instanceof Uint8Array, "the body is pre-encoded bytes, not FormData");
	const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`);
	const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
	assert.deepEqual(Buffer.from(body.subarray(0, head.byteLength)), head);
	assert.deepEqual(Buffer.from(body.subarray(body.byteLength - tail.byteLength)), tail);
	const wav = Buffer.from(body.subarray(head.byteLength, body.byteLength - tail.byteLength));
	// Canonical 16 kHz mono PCM16 WAV generated on the server.
	assert.equal(wav.toString("ascii", 0, 4), "RIFF");
	assert.equal(wav.readUInt32LE(4), 36 + pcm.length);
	assert.equal(wav.toString("ascii", 8, 16), "WAVEfmt ");
	assert.equal(wav.readUInt32LE(16), 16);
	assert.equal(wav.readUInt16LE(20), 1);
	assert.equal(wav.readUInt16LE(22), 1);
	assert.equal(wav.readUInt32LE(24), 16_000);
	assert.equal(wav.readUInt32LE(28), 32_000);
	assert.equal(wav.readUInt16LE(32), 2);
	assert.equal(wav.readUInt16LE(34), 16);
	assert.equal(wav.readUInt32LE(40), pcm.length);
	assert.deepEqual(wav.subarray(44), Buffer.from(pcm));
	assert.equal(Buffer.from(body).includes(Buffer.from('name="model"')), false, "no OpenAI-style model field");
	assert.equal(Buffer.from(body).includes(Buffer.from('name="language"')), false, "DeepSeek detects the language");
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), { text: "你好，世界" }, "only text is forwarded");
});

test("a test endpoint override is honored", async () => {
	let seen = "";
	const res = await batchTranscriptionPost(recording(), "deepseek", deps(async (url) => {
		seen = String(url);
		return Response.json({ text: "ok" });
	}, neverLocal, { deepseekEndpoint: "http://gateway.example/custom/asr" }));
	assert.equal(res.status, 200);
	assert.equal(seen, "http://gateway.example/custom/asr");
});

test("HTTP statuses map to actionable failures without retrying or exposing the upstream body or key", async () => {
	const cases: { status: number; expected: RegExp; responseStatus: number; mentionsStatus: boolean }[] = [
		{ status: 401, expected: /DeepSeek rejected the API key/, responseStatus: 502, mentionsStatus: false },
		{ status: 403, expected: /DeepSeek rejected the API key/, responseStatus: 502, mentionsStatus: false },
		{ status: 402, expected: /balance is insufficient/, responseStatus: 502, mentionsStatus: true },
		{ status: 400, expected: /audio is invalid, empty, or longer than 120 seconds/, responseStatus: 502, mentionsStatus: false },
		{ status: 413, expected: /audio is invalid, empty, or longer than 120 seconds/, responseStatus: 502, mentionsStatus: false },
		{ status: 429, expected: /rate limited or busy \(429\)/, responseStatus: 502, mentionsStatus: true },
		{ status: 503, expected: /rate limited or busy \(503\)/, responseStatus: 502, mentionsStatus: true },
		{ status: 404, expected: /unavailable \(404\)/, responseStatus: 502, mentionsStatus: true },
		{ status: 408, expected: /timed out/, responseStatus: 504, mentionsStatus: false },
		{ status: 504, expected: /timed out/, responseStatus: 504, mentionsStatus: false },
		{ status: 500, expected: /failed \(500\)/, responseStatus: 502, mentionsStatus: true },
		{ status: 418, expected: /failed \(418\)/, responseStatus: 502, mentionsStatus: true },
	];
	for (const { status, expected, responseStatus, mentionsStatus } of cases) {
		let calls = 0;
		const res = await batchTranscriptionPost(recording(), "deepseek", deps(async () => {
			calls++;
			return Response.json({ error: { message: `private upstream detail ${apiKey}` } }, { status });
		}));
		assert.equal(calls, 1, `HTTP ${status} is not retried`);
		assert.equal(res.status, responseStatus, `HTTP ${status}`);
		const { message } = await res.json();
		assert.match(message, expected);
		if (mentionsStatus) assert.match(message, new RegExp(String(status)));
		assert.doesNotMatch(message, /private upstream detail|fake-deepseek-key/);
	}
});

test("malformed, oversized or negative-duration responses are rejected as invalid transcriptions", async () => {
	const bodies = [
		new Response("not json"),
		Response.json({ text: 42 }),
		Response.json({ duration_ms: 5 }),
		Response.json({ text: "ok", duration_ms: -1 }),
		Response.json({ text: "ok", duration_ms: "5" }),
		Response.json(["text"]),
		new Response("x".repeat(64 * 1024 + 1)),
	];
	for (const body of bodies) {
		let calls = 0;
		const res = await batchTranscriptionPost(recording(), "deepseek", deps(async () => {
			calls++;
			return body;
		}));
		assert.equal(calls, 1);
		assert.equal(res.status, 502);
		const { message } = await res.json();
		assert.equal(message, "DeepSeek returned an invalid transcription.");
	}
});

test("a transport failure is reported as unreachable without leaking the underlying error", async () => {
	const res = await batchTranscriptionPost(recording(), "deepseek", deps(async () => {
		throw new TypeError(`fetch failed for ${apiKey} at private-host`);
	}));
	assert.equal(res.status, 502);
	const { message } = await res.json();
	assert.equal(message, "DeepSeek is unreachable. Check your network connection and try again.");
	assert.doesNotMatch(message, /private-host|fake-deepseek-key|fetch failed/);
});

test("a missing DEEPSEEK_API_KEY fails closed before any request", async () => {
	fs.writeFileSync(authFile, "{}");
	let called = false;
	const res = await batchTranscriptionPost(recording(), "deepseek", deps(async () => {
		called = true;
		return Response.json({ text: "never" });
	}));
	assert.equal(called, false);
	assert.equal(res.status, 503);
	const { message } = await res.json();
	assert.match(message, /DeepSeek speech recognition needs an API key\. Add DEEPSEEK_API_KEY in Settings/);
});

test("recordings above 120 seconds are rejected before upload; the exact 120 s boundary fits", async () => {
	// One byte over the PCM cap (and its announced Content-Length) is refused.
	let called = false;
	const tooLong = await batchTranscriptionPost(recording(defaults, { body: new Uint8Array(DEEPSEEK_ASR_MAX_PCM_BYTES + 2) }), "deepseek", deps(async () => {
		called = true;
		return Response.json({ text: "never" });
	}));
	assert.equal(called, false);
	assert.equal(tooLong.status, 413);
	assert.match((await tooLong.json()).message, /DeepSeek speech recognition accepts recordings up to 120 seconds\./);

	// Exactly 120 s of PCM16 is accepted and sent unchanged as WAV.
	const atLimit = new Uint8Array(DEEPSEEK_ASR_MAX_PCM_BYTES).fill(1);
	const res = await batchTranscriptionPost(recording(defaults, { body: atLimit }), "deepseek", deps(async (_url, init) => {
		const contentType = String(new Headers(init?.headers).get("content-type"));
		const boundary = contentType.slice("multipart/form-data; boundary=".length);
		const headBytes = Buffer.byteLength(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`);
		const tailBytes = Buffer.byteLength(`\r\n--${boundary}--\r\n`);
		const body = Buffer.from(init?.body as Uint8Array);
		const wav = body.subarray(headBytes, body.byteLength - tailBytes);
		// 44-byte WAV header + 120 s of PCM16, sent unchanged.
		assert.equal(wav.byteLength, 44 + DEEPSEEK_ASR_MAX_PCM_BYTES);
		assert.equal(wav.readUInt32LE(40), DEEPSEEK_ASR_MAX_PCM_BYTES);
		assert.equal(wav[44], 1);
		assert.equal(wav[wav.byteLength - 1], 1);
		return Response.json({ text: "边界" });
	}));
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), { text: "边界" });
});

test("the 30 s request deadline is enforced without retrying", async () => {
	let calls = 0;
	const started = Date.now();
	const res = await batchTranscriptionPost(recording(), "deepseek", deps(async (_url, init) => {
		calls++;
		return await new Promise<Response>((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
		});
	}, neverLocal, { deepseekTimeoutMs: 30 }));
	assert.equal(calls, 1);
	assert.equal(res.status, 504);
	assert.match((await res.json()).message, /DeepSeek speech recognition timed out\. Try again or switch to an on-device engine\./);
	assert.ok(Date.now() - started < 5_000);
});

test("a cancelled dictation aborts the in-flight request and returns 499", async () => {
	const controller = new AbortController();
	let aborted = false;
	const res = await batchTranscriptionPost(recording(defaults, { signal: controller.signal }), "deepseek", deps(async (_url, init) => {
		return await new Promise<Response>((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => {
				aborted = true;
				reject(init.signal?.reason);
			}, { once: true });
			setTimeout(() => controller.abort(), 0);
		});
	}));
	assert.equal(aborted, true);
	assert.equal(res.status, 499);
	assert.deepEqual(await res.json(), { message: "Dictation cancelled." });
});

test("a changed language does not stale a DeepSeek clip; a changed engine does", async () => {
	writeSettings({ version: 1, dictation: { engine: "deepseek", language: "en" } });
	// DeepSeek detects the language itself, so the saved-language change is irrelevant.
	writeSettings({ version: 1, dictation: { engine: "deepseek", language: "pl" } });
	const ok = await batchTranscriptionPost(recording({ ...defaults, language: "pl" }), "deepseek", deps(async () => Response.json({ text: "still current" })));
	assert.equal(ok.status, 200);
	assert.deepEqual(await ok.json(), { text: "still current" });
	// Switching the saved engine mid-recording is a real routing change.
	writeSettings({ version: 1, dictation: { ...defaults, engine: "openai" } });
	assert.equal((await batchTranscriptionPost(recording(), "deepseek", deps())).status, 409);
});

test("Chinese UI messages are localized for status failures", () => {
	assert.match(deepSeekAsrErrorMessage("invalid-key", 401, "zh-CN"), /DeepSeek 拒绝了该 API 密钥/);
	assert.match(deepSeekAsrErrorMessage("insufficient-balance", 402, "zh-CN"), /余额不足/);
	assert.match(deepSeekAsrErrorMessage("invalid-audio", 413, "zh-CN"), /音频无效、为空或超过 120 秒/);
	assert.match(deepSeekAsrErrorMessage("rate-limited", 429, "zh-CN"), /限流或繁忙（429）/);
	assert.match(deepSeekAsrErrorMessage("not-found", 404, "zh-CN"), /暂不可用（404）/);
	assert.match(deepSeekAsrErrorMessage("timeout", undefined, "zh-CN"), /超时/);
	assert.match(deepSeekAsrErrorMessage("unreachable", undefined, "zh-CN"), /无法连接 DeepSeek/);
	assert.match(deepSeekAsrErrorMessage("invalid-response", 200, "zh-CN"), /无效的转写结果/);
	assert.match(deepSeekAsrErrorMessage("service-error", 500, "zh-CN"), /语音识别失败（500）/);
});

test("attemptDeepSeekAsr reports a caller abort separately from a deadline timeout", async () => {
	const body = buildDeepSeekMultipart(pcm).body;
	const hang: typeof fetch = async (_url, init) => await new Promise<Response>((_resolve, reject) => {
		init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
	});
	const caller = new AbortController();
	const cancelled = attemptDeepSeekAsr({ endpoint: "https://api.deepseek.com/v1/tools/asr", body, contentType: "multipart/form-data; boundary=x", apiKey, callerSignal: caller.signal, timeoutMs: 5_000 }, hang);
	caller.abort();
	assert.deepEqual(await cancelled, { kind: "cancelled" });
	const timedOut = await attemptDeepSeekAsr({ endpoint: "https://api.deepseek.com/v1/tools/asr", body, contentType: "multipart/form-data; boundary=x", apiKey, callerSignal: new AbortController().signal, timeoutMs: 20 }, hang);
	assert.deepEqual(timedOut, { kind: "failed", failure: "timeout" });
});
