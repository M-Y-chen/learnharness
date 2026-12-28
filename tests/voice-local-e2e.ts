/**
 * Manual real-model end-to-end check for the on-device SenseVoice + Silero VAD
 * path. Not part of `npm test`: it downloads the pinned ~241 MB model (with the
 * hf-mirror fallback), generates real speech WAVs with Windows SAPI voices,
 * and runs the production model downloader + managed worker + VAD.
 *
 * Run from the repository root:
 *   npx tsx tests/voice-local-e2e.ts
 * Optional environment:
 *   VOICE_E2E_DIR=<dir>   where the downloaded model and generated WAVs live
 *                         (default: <tmp>/qingxue-voice-e2e)
 * The generated zh/en WAVs are reused when already present in <dir>/wav.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(repoRoot);
const evalDir = process.env.VOICE_E2E_DIR ? path.resolve(process.env.VOICE_E2E_DIR) : path.join(os.tmpdir(), "qingxue-voice-e2e");
const wavDir = path.join(evalDir, "wav");
fs.mkdirSync(wavDir, { recursive: true });
process.env.LH_DATA_DIR = path.join(evalDir, "data");
process.env.LH_IGNORE_ENV_KEYS = "1";

const SENSEVOICE = { sampleRate: 16_000, channels: 1, bits: 16 } as const;

/** Generate 16 kHz mono PCM16 speech with the installed Windows voices. */
function generateSpeech(): { zh: string; en: string } {
	const zh = path.join(wavDir, "zh.wav");
	const en = path.join(wavDir, "en.wav");
	if (fs.existsSync(zh) && fs.existsSync(en)) return { zh, en };
	if (process.platform !== "win32") throw new Error("Generate <VOICE_E2E_DIR>/wav/zh.wav and en.wav first (16 kHz mono PCM16 WAV).");
	const script = [
		"Add-Type -AssemblyName System.Speech",
		"$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)",
		"function Say-To($voice, $text, $file) { $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SelectVoice($voice); $s.Rate = -1; $s.SetOutputToWaveFile($file, $fmt); $s.Speak($text); $s.Dispose() }",
		`Say-To 'Microsoft Huihui Desktop' '今天天气很好，我们一起去图书馆学习吧。' '${zh}'`,
		`Say-To 'Microsoft Zira Desktop' 'The quick brown fox jumps over the lazy dog.' '${en}'`,
	].join("; ");
	execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "inherit" });
	return { zh, en };
}

/** Read any RIFF/WAVE PCM16 mono 16 kHz file (SAPI writes an 18-byte fmt chunk). */
function readPcm(file: string): Uint8Array {
	const bytes = fs.readFileSync(file);
	assert.equal(bytes.toString("ascii", 0, 4), "RIFF", `${file}: RIFF`);
	assert.equal(bytes.toString("ascii", 8, 12), "WAVE", `${file}: WAVE`);
	let offset = 12;
	let format: { audioFormat: number; channels: number; sampleRate: number; bits: number } | undefined;
	let data: Uint8Array | undefined;
	while (offset + 8 <= bytes.length) {
		const id = bytes.toString("ascii", offset, offset + 4);
		const size = bytes.readUInt32LE(offset + 4);
		const start = offset + 8;
		if (id === "fmt ") {
			format = { audioFormat: bytes.readUInt16LE(start), channels: bytes.readUInt16LE(start + 2), sampleRate: bytes.readUInt32LE(start + 4), bits: bytes.readUInt16LE(start + 14) };
		} else if (id === "data") {
			data = bytes.subarray(start, Math.min(start + size, bytes.length));
			break;
		}
		offset = start + size + (size % 2);
	}
	assert.ok(format, `${file}: fmt chunk`);
	assert.ok(data, `${file}: data chunk`);
	assert.deepEqual(format, { audioFormat: 1, channels: SENSEVOICE.channels, sampleRate: SENSEVOICE.sampleRate, bits: SENSEVOICE.bits }, `${file}: 16 kHz mono PCM16`);
	return new Uint8Array(data);
}

/** Canonical 44-byte-header WAV for the generated clips (evidence on disk). */
function writeCanonicalWav(file: string, pcm: Uint8Array): void {
	const bytes = new Uint8Array(44 + pcm.byteLength);
	const view = new DataView(bytes.buffer);
	const ascii = (offset: number, text: string) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
	ascii(0, "RIFF"); view.setUint32(4, 36 + pcm.byteLength, true); ascii(8, "WAVE");
	ascii(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
	view.setUint16(22, 1, true); view.setUint32(24, SENSEVOICE.sampleRate, true);
	view.setUint32(28, SENSEVOICE.sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
	ascii(36, "data"); view.setUint32(40, pcm.byteLength, true); bytes.set(pcm, 44);
	fs.writeFileSync(file, bytes);
}

const silence = (seconds: number) => new Uint8Array(Math.round(seconds * SENSEVOICE.sampleRate) * 2);
function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
	let offset = 0;
	for (const part of parts) { out.set(part, offset); offset += part.byteLength; }
	return out;
}

// Record which origins the real downloader contacts (HF first, then hf-mirror).
const realFetch = globalThis.fetch;
const fetchLog: string[] = [];
const seen = new Set<string>();
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	const method = init?.method ?? "GET";
	const parsed = new URL(url);
	const key = method === "HEAD" ? `HEAD ${parsed.origin}/` : `${method} ${parsed.origin}${parsed.pathname}`;
	if (!seen.has(key)) { seen.add(key); fetchLog.push(key); }
	return realFetch(input as RequestInfo, init);
}) as typeof fetch;

const { SENSEVOICE_SMALL, modelBytes } = await import("../src/server/local-stt/model.ts");
const { localSttDeps, transcribeSenseVoice } = await import("../src/server/local-stt/http.ts");

const startedAt = Date.now();
const deps = localSttDeps("sensevoice");
const before = deps.model.status();
console.log(`model: ${SENSEVOICE_SMALL.id} · total ${modelBytes(SENSEVOICE_SMALL)} bytes (model + tokens + Silero VAD)`);
console.log(`model dir: ${deps.model.directory() ?? path.join(process.env.LH_DATA_DIR, "dictation", "models", SENSEVOICE_SMALL.id)}`);
console.log(`status before download: ${before.state}`);
if (before.state !== "ready") {
	await deps.model.download();
	console.log(`downloaded in ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
}
const status = deps.model.status();
assert.equal(status.state, "ready");
assert.equal(status.totalBytes, 241_357_257);
const dir = deps.model.directory();
assert.ok(dir, "model directory is published only when all three artifacts exist");
for (const file of SENSEVOICE_SMALL.files) {
	const bytes: Buffer = fs.readFileSync(path.join(dir, file.name));
	assert.equal(bytes.byteLength, file.size, `${file.name}: size`);
	assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256, `${file.name}: sha256`);
	console.log(`verified ${file.name}: ${file.size} bytes sha256 ${file.sha256}`);
}
console.log(`origins/files contacted:\n  ${fetchLog.join("\n  ")}`);

// Real speech: Chinese, English, and a multi-segment clip with leading,
// middle and trailing silence (tests VAD segmentation + onset padding).
const files = generateSpeech();
const zhPcm = readPcm(files.zh);
const enPcm = readPcm(files.en);
const mixedPcm = concat(silence(0.8), zhPcm, silence(1.2), enPcm, silence(0.6));
const quietPcm = silence(2.0);
writeCanonicalWav(path.join(wavDir, "zh.16k.wav"), zhPcm);
writeCanonicalWav(path.join(wavDir, "en.16k.wav"), enPcm);
writeCanonicalWav(path.join(wavDir, "mixed.16k.wav"), mixedPcm);
writeCanonicalWav(path.join(wavDir, "silence.16k.wav"), quietPcm);
console.log(`clips: zh ${(zhPcm.byteLength / 32000).toFixed(2)} s, en ${(enPcm.byteLength / 32000).toFixed(2)} s, mixed ${(mixedPcm.byteLength / 32000).toFixed(2)} s`);

const results: Record<string, { text: string; seconds: number }> = {};
try {
	for (const [label, pcm] of [["zh", zhPcm], ["en", enPcm], ["mixed", mixedPcm], ["silence", quietPcm]] as const) {
		const started = performance.now();
		const text = await transcribeSenseVoice(pcm, new AbortController().signal, deps);
		const seconds = (performance.now() - started) / 1000;
		results[label] = { text, seconds };
		console.log(`[${label}] ${seconds.toFixed(2)} s → ${JSON.stringify(text)}`);
	}
} finally {
	await deps.transcriber.stop();
}

assert.match(results.zh!.text, /天气|今天|图书馆/, "Chinese speech is recognized");
assert.match(results.en!.text, /quick|brown|fox|dog/i, "English speech is recognized");
assert.match(results.mixed!.text, /[\u4e00-\u9fff]/, "mixed clip includes the Chinese segment");
assert.match(results.mixed!.text, /quick|brown|fox|dog/i, "mixed clip includes the English segment");
assert.equal(results.silence!.text, "", "silence-only audio produces no hallucinated text");
console.log(JSON.stringify({ ok: true, evalDir, model: { id: SENSEVOICE_SMALL.id, totalBytes: status.totalBytes, files: SENSEVOICE_SMALL.files.map((file) => file.name) }, fetchLog, results }, null, 2));
