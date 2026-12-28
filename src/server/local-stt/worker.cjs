"use strict";
/** Adapted from #905. This is the ONLY module that loads sherpa-onnx.
 * SenseVoice recordings are segmented by Silero VAD (see vad.cjs and
 * docs/sensevoice-model.md); Parakeet keeps the quiet-point splitter. */
const fs = require("node:fs");
const path = require("node:path");
const { splitAtQuietPoints, pcm16ToFloat32, stripSenseVoiceTags } = require("./split.cjs");
const { BUFFER_SECONDS, SAMPLE_RATE: VAD_SAMPLE_RATE, transcribeWithVad, vadConfig } = require("./vad.cjs");

const SAMPLE_RATE = 16_000;
const MAX_BYTES = 600 * SAMPLE_RATE * 2;
// The model tends to hallucinate a word on very short/silent input.
const MIN_SECONDS = 0.3;
const MIN_PEAK = 0.01;
let loaded = null;
let detector = null;

function recognizerFor(dir, family) {
	if (loaded && loaded.dir === dir && loaded.family === family) return loaded.recognizer;
	const sherpa = require("sherpa-onnx-node");
	// Parakeet is a transducer; SenseVoice is a single int8 ONNX model with
	// automatic language identification and inverse text normalization.
	const model = family === "sensevoice"
		? {
			senseVoice: {
				model: path.join(dir, "model.int8.onnx"),
				language: "auto",
				useInverseTextNormalization: 1,
			},
		}
		: {
			transducer: {
				encoder: path.join(dir, "encoder.int8.onnx"),
				decoder: path.join(dir, "decoder.int8.onnx"),
				joiner: path.join(dir, "joiner.int8.onnx"),
			},
			modelType: "nemo_transducer",
		};
	const recognizer = sherpa.OfflineRecognizer.createAsync({
		featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
		modelConfig: {
			...model,
			tokens: path.join(dir, "tokens.txt"),
			numThreads: 2,
			provider: "cpu",
			debug: 0,
		},
	});
	loaded = { dir, family, recognizer };
	recognizer.catch(() => {
		if (loaded?.recognizer === recognizer) loaded = null;
	});
	return recognizer;
}

function audible(samples, start, end) {
	if (end - start < MIN_SECONDS * SAMPLE_RATE) return false;
	for (let i = start; i < end; i++) if (Math.abs(samples[i]) >= MIN_PEAK) return true;
	return false;
}

/** Silero VAD for SenseVoice. The detector is reused across recordings and
 * reset by transcribeWithVad; a different model directory rebuilds it. */
function detectorFor(dir) {
	if (detector && detector.dir === dir) return detector.vad;
	const model = path.join(dir, "silero_vad.onnx");
	if (!fs.existsSync(model)) throw new Error("The Silero VAD model is missing. Download the SenseVoice speech model again.");
	const sherpa = require("sherpa-onnx-node");
	const vad = new sherpa.Vad(vadConfig(model), BUFFER_SECONDS);
	detector = { dir, vad };
	return vad;
}

/** SenseVoice: run VAD over the whole clip and decode each speech segment in
 * order, joining the recognized texts with a space. */
async function transcribeSenseVoice(dir, samples) {
	// A fully silent or very short clip needs no native model; this also keeps
	// silence from waking the VAD while a model directory is being checked.
	if (!audible(samples, 0, samples.length)) return "";
	const recognizer = await recognizerFor(dir, "sensevoice");
	const vad = detectorFor(dir);
	return transcribeWithVad({
		detector: vad,
		samples,
		decode: async (speech) => {
			const stream = recognizer.createStream();
			stream.acceptWaveform({ sampleRate: VAD_SAMPLE_RATE, samples: speech });
			await recognizer.decodeAsync(stream);
			return recognizer.getResult(stream).text;
		},
		strip: stripSenseVoiceTags,
	});
}

async function transcribe(dir, pcm, family) {
	if (!(pcm instanceof Uint8Array) || pcm.byteLength % 2 || pcm.byteLength > MAX_BYTES) throw new Error("Invalid on-device audio size");
	const samples = pcm16ToFloat32(pcm);
	if (family === "sensevoice") return transcribeSenseVoice(dir, samples);
	const parts = [];
	for (const [start, end] of splitAtQuietPoints(samples, SAMPLE_RATE)) {
		if (!audible(samples, start, end)) continue;
		const recognizer = await recognizerFor(dir, family);
		const stream = recognizer.createStream();
		stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: samples.subarray(start, end) });
		await recognizer.decodeAsync(stream);
		const raw = recognizer.getResult(stream).text;
		const text = raw.trim();
		if (text) parts.push(text);
	}
	return parts.join(" ");
}

let busy = false;
function reply(message) {
	if (process.connected) process.send(message, (error) => { if (error) process.exit(1); });
}
process.on("message", async (message) => {
	if (!message || message.type !== "transcribe") return;
	const { id, dir, pcm } = message;
	// Older callers sent no family; Parakeet stays the default.
	const family = message.family === "sensevoice" ? "sensevoice" : "parakeet";
	if (busy) return reply({ id, error: "On-device dictation is busy" });
	busy = true;
	try {
		reply({ id, text: await transcribe(dir, pcm, family) });
	} catch (error) {
		reply({ id, error: error instanceof Error ? error.message : String(error) });
	} finally {
		busy = false;
	}
});
process.on("disconnect", () => process.exit(0));
