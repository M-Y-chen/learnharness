"use strict";
/**
 * Silero VAD segmentation for SenseVoice, plus the first-segment onset
 * compensation. The approach and tuned values follow DeepSeek Harness's local
 * speech provider (`@deepseek-ai/dsh-experimental-speech-to-text`, MIT,
 * Copyright (c) 2026 DeepSeek): Silero reports a segment's start later than
 * speech actually began (especially on a cold detector), so the preceding
 * recording audio is restored ahead of each segment. Restoring every segment
 * (not only the first, as the reference does) was measured to recover dropped
 * words on a multi-segment clip; the 0.3 s pad is smaller than the 0.5 s
 * minimum silence between segments, so it only ever adds silence and never
 * overlaps the previous segment. This file is an independent implementation
 * for LearnHarness; see docs/sensevoice-model.md for the attribution and
 * docs/licenses/deepseek-harness.txt for the MIT notice.
 *
 * Everything here is pure JS with an injected decoder so it can be unit-tested
 * without loading sherpa-onnx or the model files.
 */

const SAMPLE_RATE = 16_000;
/** Silero consumes fixed 512-sample windows at 16 kHz (32 ms). */
const WINDOW_SIZE = 512;

/** Tuned Silero VAD limits, matching the reference implementation. */
const VAD = {
	/** Speech probability threshold. */
	threshold: 0.5,
	/** Silence that separates two speech segments. */
	minSilenceSeconds: 0.5,
	/** Minimum speech duration retained. */
	minSpeechSeconds: 0.25,
	/** Longest speech segment passed to the recognizer. */
	maxSpeechSeconds: 30,
	/** Audio restored ahead of every detected segment's reported start. */
	onsetPaddingSeconds: 0.3,
	/** CPU intra-op threads for the VAD model. */
	numThreads: 2,
};

/** The detector's circular buffer must hold the longest segment plus the
 * silence that closes it (and a margin, as in the reference). */
const BUFFER_SECONDS = VAD.maxSpeechSeconds + VAD.minSilenceSeconds + 1;

/** sherpa-onnx `Vad` configuration for `silero_vad.onnx`. */
function vadConfig(modelPath) {
	return {
		sileroVad: {
			model: modelPath,
			threshold: VAD.threshold,
			minSilenceDuration: VAD.minSilenceSeconds,
			minSpeechDuration: VAD.minSpeechSeconds,
			maxSpeechDuration: VAD.maxSpeechSeconds,
			windowSize: WINDOW_SIZE,
		},
		sampleRate: SAMPLE_RATE,
		numThreads: VAD.numThreads,
		provider: "cpu",
		debug: 0,
	};
}

/**
 * Restore the onset Silero reported late: prepend the recording audio between
 * `start - paddingSamples` and `start` to the segment. Returns the input array
 * unchanged when no earlier audio exists. Padding never reaches into the
 * previous segment because the VAD's minimum silence (0.5 s) exceeds the pad
 * (0.3 s).
 */
function restoreOnset(samples, start, speech, paddingSamples) {
	const from = Math.max(0, start - paddingSamples);
	if (from >= start) return speech;
	const restored = new Float32Array(start - from + speech.length);
	restored.set(samples.subarray(from, start));
	restored.set(speech, start - from);
	return restored;
}

/**
 * Feed a recording through `detector` in 512-sample windows, decode each speech
 * segment in order, and join the non-empty texts with a single space. Every
 * segment gets the onset padding; the detector is reset at the start and
 * flushed at the end so a final in-progress segment is still decoded.
 *
 * @param {object} options
 * @param {{ reset(): void, acceptWaveform(samples: Float32Array): void, isEmpty(): boolean, front(copy: false): { start: number, samples: Float32Array }, pop(): void, flush(): void }} options.detector
 * @param {Float32Array} options.samples complete 16 kHz mono recording.
 * @param {(speech: Float32Array) => Promise<string> | string} options.decode
 * @param {(text: string) => string} [options.strip]
 * @param {number} [options.onsetPaddingSamples]
 * @returns {Promise<string>}
 */
async function transcribeWithVad({ detector, samples, decode, strip = (text) => text, onsetPaddingSamples = Math.round(VAD.onsetPaddingSeconds * SAMPLE_RATE) }) {
	detector.reset();
	const parts = [];
	const drain = async () => {
		while (!detector.isEmpty()) {
			// false: copy VAD output out of native memory (Electron's V8 memory
			// cage), matching the reference implementation.
			const segment = detector.front(false);
			const speech = restoreOnset(samples, segment.start, segment.samples, onsetPaddingSamples);
			const text = strip(await decode(speech)).trim();
			if (text) parts.push(text);
			detector.pop();
		}
	};
	for (let offset = 0; offset < samples.length; offset += WINDOW_SIZE) {
		detector.acceptWaveform(samples.subarray(offset, offset + WINDOW_SIZE));
		await drain();
	}
	detector.flush();
	await drain();
	return parts.join(" ");
}

module.exports = { SAMPLE_RATE, WINDOW_SIZE, VAD, BUFFER_SECONDS, vadConfig, restoreOnset, transcribeWithVad };
