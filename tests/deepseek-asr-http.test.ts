/**
 * End-to-end local mock for the optional DeepSeek cloud engine: a real HTTP
 * server on 127.0.0.1 receives the request through real `fetch`, so the
 * endpoint path, Bearer header, multipart bytes and timeout/cancel behavior
 * are exercised without ever contacting api.deepseek.com. No real DeepSeek
 * credential is used.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { DictationSettings } from "../src/core/settings.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-deepseek-http-"));
const authFile = path.join(tmp, "auth.json");
process.env.LH_AUTH_FILE = authFile;
process.env.LH_DATA_DIR = path.join(tmp, "data");
process.env.LH_IGNORE_ENV_KEYS = "1";
delete process.env.DEEPSEEK_ASR_BASE_URL;
fs.writeFileSync(authFile, "{}");

const { batchTranscriptionPost } = await import("../src/server/batch-stt.ts");
const { writeSettings } = await import("../src/store/settings.ts");

const defaults: Required<DictationSettings> = {
	engine: "deepseek", language: "en", customBaseUrl: "", customModel: "", groqModel: "whisper-large-v3-turbo",
};
const pcm = new Uint8Array([0, 0, 1, 128, 255, 127]);
const apiKey = "mock-deepseek-key";

interface RecordedRequest {
	method: string;
	url: string;
	headers: IncomingMessage["headers"];
	body: Buffer;
}
type Handler = (request: IncomingMessage, body: Buffer, response: ServerResponse) => void;

let requests: RecordedRequest[] = [];
let closedResponses = 0;
let handler: Handler = (_request, _body, response) => { response.writeHead(500); response.end(); };
const server = createServer((request, response) => {
	const chunks: Buffer[] = [];
	response.on("close", () => { closedResponses++; });
	request.on("data", (chunk: Buffer) => chunks.push(chunk));
	request.on("end", () => {
		const body = Buffer.concat(chunks);
		requests.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body });
		handler(request, body, response);
	});
});
await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
const address = server.address();
assert.ok(address && typeof address === "object");
process.env.DEEPSEEK_ASR_BASE_URL = `http://127.0.0.1:${address.port}`;
const neverLocal = async () => { assert.fail("unexpected local inference"); };

beforeEach(() => {
	requests = [];
	closedResponses = 0;
	handler = (_request, _body, response) => { response.writeHead(500); response.end(); };
	fs.writeFileSync(authFile, JSON.stringify({ DEEPSEEK_API_KEY: apiKey }));
	writeSettings({ version: 1, dictation: defaults });
});
after(async () => {
	server.closeAllConnections();
	await new Promise<void>((resolve) => { server.close(() => resolve()); });
	delete process.env.DEEPSEEK_ASR_BASE_URL;
	fs.rmSync(tmp, { recursive: true, force: true });
});

function recording(requestInit: RequestInit = {}) {
	return new Request("http://localhost/api/stt/transcribe/deepseek", {
		method: "POST", body: pcm, ...requestInit,
		headers: {
			"content-type": "application/octet-stream",
			"x-dictation-config": encodeURIComponent(JSON.stringify(defaults)),
			...requestInit.headers,
		},
	});
}

test("real HTTP mock: one POST /v1/tools/asr with Bearer key and multipart WAV", async () => {
	handler = (_request, _body, response) => {
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ text: "来自本地 mock 的转写", duration_ms: 2100 }));
	};
	const res = await batchTranscriptionPost(recording(), "deepseek", { fetchFn: fetch, local: neverLocal });
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), { text: "来自本地 mock 的转写" });
	assert.equal(requests.length, 1);
	const request = requests[0]!;
	assert.equal(request.method, "POST");
	assert.equal(request.url, "/v1/tools/asr");
	assert.equal(request.headers.authorization, `Bearer ${apiKey}`);
	assert.equal(request.headers.accept, "application/json");
	const contentType = String(request.headers["content-type"]);
	const boundary = /^multipart\/form-data; boundary=(learnharness-deepseek-.+)$/.exec(contentType)?.[1];
	assert.ok(boundary, "multipart boundary is declared");
	const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`);
	const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
	assert.equal(request.headers["content-length"], String(head.byteLength + 44 + pcm.length + tail.byteLength));
	assert.deepEqual(request.body.subarray(0, head.byteLength), head);
	assert.deepEqual(request.body.subarray(request.body.byteLength - tail.byteLength), tail);
	const wav = request.body.subarray(head.byteLength, request.body.byteLength - tail.byteLength);
	assert.equal(wav.toString("ascii", 0, 4), "RIFF");
	assert.equal(wav.readUInt32LE(4), 36 + pcm.length);
	assert.equal(wav.toString("ascii", 8, 16), "WAVEfmt ");
	assert.equal(wav.readUInt16LE(20), 1);
	assert.equal(wav.readUInt16LE(22), 1);
	assert.equal(wav.readUInt32LE(24), 16_000);
	assert.equal(wav.readUInt16LE(34), 16);
	assert.equal(wav.readUInt32LE(40), pcm.length);
	assert.deepEqual(wav.subarray(44), Buffer.from(pcm));
	assert.equal(request.body.includes(Buffer.from('name="model"')), false, "not the OpenAI transcription shape");
});

test("real HTTP mock: upstream errors are mapped without leaking the body or key and are not retried", async () => {
	let calls = 0;
	handler = (_request, _body, response) => {
		calls++;
		response.writeHead(402, { "content-type": "application/json" });
		response.end(JSON.stringify({ error: { message: `insufficient balance for ${apiKey}` } }));
	};
	const res = await batchTranscriptionPost(recording(), "deepseek", { fetchFn: fetch, local: neverLocal });
	assert.equal(res.status, 502);
	const { message } = await res.json();
	assert.match(message, /DeepSeek API balance is insufficient for speech recognition \(402\)\./);
	assert.doesNotMatch(message, /mock-deepseek-key|insufficient balance/);
	assert.equal(calls, 1);
	assert.equal(requests.length, 1);
});

test("real HTTP mock: missing key sends no request at all", async () => {
	fs.writeFileSync(authFile, "{}");
	const res = await batchTranscriptionPost(recording(), "deepseek", { fetchFn: fetch, local: neverLocal });
	assert.equal(res.status, 503);
	assert.equal(requests.length, 0);
});

test("real HTTP mock: the deadline aborts a hanging request, returns 504 and does not retry", async () => {
	let calls = 0;
	handler = () => { calls++; /* never respond */ };
	const started = Date.now();
	const res = await batchTranscriptionPost(recording(), "deepseek", { fetchFn: fetch, local: neverLocal, deepseekTimeoutMs: 80 });
	assert.equal(res.status, 504);
	assert.match((await res.json()).message, /DeepSeek speech recognition timed out/);
	assert.equal(calls, 1);
	assert.equal(requests.length, 1);
	assert.ok(Date.now() - started < 5_000);
	await delay(80);
	assert.ok(closedResponses >= 1, "the mock server saw the aborted response close");
});

test("real HTTP mock: a cancelled dictation aborts the hanging request and returns 499", async () => {
	let calls = 0;
	handler = () => { calls++; /* never respond */ };
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 60);
	const res = await batchTranscriptionPost(recording({ signal: controller.signal }), "deepseek", { fetchFn: fetch, local: neverLocal });
	assert.equal(res.status, 499);
	assert.deepEqual(await res.json(), { message: "Dictation cancelled." });
	assert.equal(calls, 1);
	assert.equal(requests.length, 1);
	await delay(80);
	assert.ok(closedResponses >= 1, "the mock server saw the cancelled request close");
});
