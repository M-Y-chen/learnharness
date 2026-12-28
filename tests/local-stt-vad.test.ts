import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);

interface Segment {
	start: number;
	samples: Float32Array;
}

interface FakeDetector {
	queue: Segment[];
	resetCount: number;
	flushCount: number;
	popCount: number;
	frontArgs: boolean[];
	windows: number[];
	reset(): void;
	acceptWaveform(samples: Float32Array): void;
	isEmpty(): boolean;
	front(copy: boolean): Segment;
	pop(): void;
	flush(): void;
}

interface VadModule {
	SAMPLE_RATE: number;
	WINDOW_SIZE: number;
	VAD: {
		threshold: number;
		minSilenceSeconds: number;
		minSpeechSeconds: number;
		maxSpeechSeconds: number;
		onsetPaddingSeconds: number;
		numThreads: number;
	};
	BUFFER_SECONDS: number;
	vadConfig(modelPath: string): Record<string, unknown>;
	restoreOnset(samples: Float32Array, start: number, speech: Float32Array, paddingSamples: number): Float32Array;
	transcribeWithVad(options: {
		detector: FakeDetector;
		samples: Float32Array;
		decode: (speech: Float32Array) => string | Promise<string>;
		strip?: (text: string) => string;
		onsetPaddingSamples?: number;
	}): Promise<string>;
}

const vad = require("../src/server/local-stt/vad.cjs") as VadModule;
const { stripSenseVoiceTags } = require("../src/server/local-stt/split.cjs") as { stripSenseVoiceTags: (text: string) => string };

/** Emits scripted segments from selected window indices and on flush. */
function fakeDetector(feeds: (Segment | undefined)[] = [], flushed?: Segment): FakeDetector {
	const detector: FakeDetector = {
		queue: [], resetCount: 0, flushCount: 0, popCount: 0, frontArgs: [], windows: [],
		reset() {
			this.resetCount++;
			this.queue = [];
			this.popCount = 0;
		},
		acceptWaveform(samples) {
			this.windows.push(samples.length);
			const segment = feeds[this.windows.length - 1];
			if (segment) this.queue.push(segment);
		},
		isEmpty() { return this.queue.length === 0; },
		front(copy) {
			this.frontArgs.push(copy);
			const segment = this.queue[0];
			assert.ok(segment, "front() called with no queued segment");
			return segment;
		},
		pop() {
			this.queue.shift();
			this.popCount++;
		},
		flush() {
			this.flushCount++;
			if (flushed) this.queue.push(flushed);
		},
	};
	return detector;
}

test("Silero VAD parameters match the reference tuning", () => {
	assert.equal(vad.SAMPLE_RATE, 16_000);
	assert.equal(vad.WINDOW_SIZE, 512);
	assert.deepEqual(vad.VAD, {
		threshold: 0.5,
		minSilenceSeconds: 0.5,
		minSpeechSeconds: 0.25,
		maxSpeechSeconds: 30,
		onsetPaddingSeconds: 0.3,
		numThreads: 2,
	});
	assert.equal(vad.BUFFER_SECONDS, 31.5);
	// The pad must stay below the minimum gap so restoring it never overlaps
	// the previous segment's speech.
	assert.ok(vad.VAD.onsetPaddingSeconds < vad.VAD.minSilenceSeconds);
	assert.deepEqual(vad.vadConfig("/models/silero_vad.onnx"), {
		sileroVad: {
			model: "/models/silero_vad.onnx",
			threshold: 0.5,
			minSilenceDuration: 0.5,
			minSpeechDuration: 0.25,
			maxSpeechDuration: 30,
			windowSize: 512,
		},
		sampleRate: 16_000,
		numThreads: 2,
		provider: "cpu",
		debug: 0,
	});
});

test("restoreOnset prepends the dropped onset audio and clamps at the recording start", () => {
	const samples = Float32Array.from({ length: 20 }, (_, i) => i);
	const speech = Float32Array.of(-1, -2, -3);
	// start 10, padding 4 → samples 6..9 followed by the segment itself.
	assert.deepEqual([...vad.restoreOnset(samples, 10, speech, 4)], [6, 7, 8, 9, -1, -2, -3]);
	// Near the start there is less audio than the padding, so only what exists is restored.
	assert.deepEqual([...vad.restoreOnset(samples, 2, speech, 4)], [0, 1, -1, -2, -3]);
	// No padding or a segment at sample 0 leaves the segment untouched.
	assert.equal(vad.restoreOnset(samples, 10, speech, 0), speech);
	assert.equal(vad.restoreOnset(samples, 0, speech, 4), speech);
});

test("transcribeWithVad restores every segment onset, decodes segments in order, and joins with one space", async () => {
	const samples = Float32Array.from({ length: 1100 }, (_, i) => i);
	// Window 1 emits the first segment at sample 40; the final in-progress
	// segment only arrives on flush. Both get 30 samples restored ahead of the
	// reported start (which stays clear of the previous segment's speech).
	const first = { start: 40, samples: Float32Array.of(-1, -2) };
	const second = { start: 800, samples: Float32Array.of(7, 8) };
	const detector = fakeDetector([first, undefined, undefined], second);
	const decoded: number[][] = [];
	const text = await vad.transcribeWithVad({
		detector,
		samples,
		onsetPaddingSamples: 30,
		strip: stripSenseVoiceTags,
		decode: async (speech) => {
			decoded.push([...speech]);
			return decoded.length === 1 ? "<|zh|><|NEUTRAL|>你好" : "<|en|>hello";
		},
	});
	assert.equal(text, "你好 hello");
	// First segment: samples 10..39 plus its own two samples.
	assert.equal(decoded[0]!.length, 32);
	assert.deepEqual(decoded[0]!.slice(0, 30), Array.from({ length: 30 }, (_, i) => 10 + i));
	assert.deepEqual(decoded[0]!.slice(-2), [-1, -2]);
	// The second segment (start 800) also gets the 30 samples from 770..799.
	assert.equal(decoded[1]!.length, 32);
	assert.deepEqual(decoded[1]!.slice(0, 30), Array.from({ length: 30 }, (_, i) => 770 + i));
	assert.deepEqual(decoded[1]!.slice(-2), [7, 8]);
	assert.equal(detector.resetCount, 1);
	assert.equal(detector.flushCount, 1);
	assert.equal(detector.popCount, 2);
	assert.deepEqual(detector.frontArgs, [false, false], "VAD buffers are copied out of native memory");
	// 1100 samples: 512 + 512 + a final 76-sample window.
	assert.deepEqual(detector.windows, [512, 512, 76]);
});

test("transcribeWithVad applies the default 0.3 s onset padding (4800 samples)", async () => {
	const samples = Float32Array.from({ length: 6000 }, (_, i) => i);
	const detector = fakeDetector([{ start: 5000, samples: Float32Array.of(-1) }]);
	const decoded: number[][] = [];
	await vad.transcribeWithVad({
		detector, samples,
		decode: async (speech) => { decoded.push([...speech]); return "ok"; },
	});
	// 4800 samples ahead of the segment, then the segment itself.
	assert.equal(decoded[0]!.length, 4801);
	assert.equal(decoded[0]![0], 200);
	assert.equal(decoded[0]![4799], 4999);
	assert.equal(decoded[0]![4800], -1);
});

test("transcribeWithVad skips empty recognition results, handles silence, and always resets and flushes", async () => {
	// No speech at all: empty result, no decode, reset before and flush after.
	const silent = fakeDetector();
	let calls = 0;
	assert.equal(await vad.transcribeWithVad({
		detector: silent,
		samples: new Float32Array(600),
		decode: async () => { calls++; return "never"; },
	}), "");
	assert.equal(calls, 0);
	assert.equal(silent.resetCount, 1);
	assert.equal(silent.flushCount, 1);
	assert.equal(silent.popCount, 0);

	// A tag-only segment contributes nothing; a padded one is trimmed and
	// joined without stray spaces, so no empty entry leaks into the result.
	const detector = fakeDetector([{ start: 0, samples: Float32Array.of(1) }], { start: 300, samples: Float32Array.of(2) });
	const results = ["<|zh|><|Speech|>", " 世界 "];
	let index = 0;
	const text = await vad.transcribeWithVad({
		detector, samples: new Float32Array(600),
		strip: stripSenseVoiceTags,
		decode: async () => results[index++] ?? "",
	});
	assert.equal(text, "世界");
	assert.equal(index, 2);
	assert.equal(detector.popCount, 2);
});
