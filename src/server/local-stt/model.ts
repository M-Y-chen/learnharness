/** Managed Parakeet model, adapted from PR #905 (and its downloader from #478). */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { LocalSttModelState } from "../../core/local-stt.ts";
import { translate } from "../../../lib/i18n/translate.ts";
import { currentUiLocale } from "../locale.ts";

export interface LocalSttModelFile {
	name: string;
	size: number;
	sha256: string;
	/** Repository for artifacts that live outside the model's main repo, such
	 * as the shared Silero VAD model. Defaults to the model spec's repo. */
	repo?: string;
	/** Pinned revision for a file-specific repository. */
	revision?: string;
}

export interface LocalSttModelSpec {
	id: string;
	label: string;
	repo: string;
	revision: string;
	files: readonly LocalSttModelFile[];
	/** Download origins in preference order. Defaults to MODEL_ORIGINS. */
	origins?: readonly string[];
}

/** The public Hugging Face Hub and its community mirror (reachable where the
 * primary origin is blocked). Every artifact is pinned by exact size and
 * SHA-256, so falling back to a mirror cannot change what gets installed. */
export const MODEL_ORIGINS = ["https://huggingface.co", "https://hf-mirror.com"] as const;

/** NVIDIA Parakeet TDT 0.6B v3 (CC-BY-4.0), int8 export by the sherpa-onnx project. */
export const PARAKEET_V3: LocalSttModelSpec = {
	id: "parakeet-tdt-0.6b-v3-int8",
	label: "Parakeet v3",
	repo: "csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
	revision: "ed5d745623472f97cfc2e6c2916ee248798fc5a8",
	files: [
		{ name: "tokens.txt", size: 93_939, sha256: "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d" },
		{ name: "decoder.int8.onnx", size: 11_845_274, sha256: "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5" },
		{ name: "joiner.int8.onnx", size: 6_355_277, sha256: "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98" },
		{ name: "encoder.int8.onnx", size: 652_282_294, sha256: "1afbe69c1ffdabee94755f42e4daf1d93549131a3da11356bda84fcef0f2c479" },
	],
};

/** FunAudioLLM SenseVoiceSmall (FunASR Model License v1.1), int8 export by the
 * sherpa-onnx project, plus the shared Silero VAD model (MIT, Silero Team)
 * that segments speech before recognition. Five languages: zh, en, ja, ko, yue. */
export const SENSEVOICE_SMALL: LocalSttModelSpec = {
	id: "sensevoice-small-int8",
	label: "SenseVoice Small",
	repo: "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17",
	revision: "2365baeacb507f821a0c8120fcee3d484dba7a07",
	files: [
		{ name: "model.int8.onnx", size: 239_233_841, sha256: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51" },
		{ name: "tokens.txt", size: 315_894, sha256: "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc" },
		{
			name: "silero_vad.onnx",
			size: 1_807_522,
			sha256: "a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28",
			repo: "csukuangfj/vad",
			revision: "fba88cd2e921609e7675c3aaf51e0b9b295da4bc",
		},
	],
};

export function modelOrigins(spec: LocalSttModelSpec): readonly string[] {
	return spec.origins && spec.origins.length > 0 ? spec.origins : MODEL_ORIGINS;
}

export function modelFileUrl(spec: LocalSttModelSpec, name: string, origin: string = modelOrigins(spec)[0]!): string {
	const file = spec.files.find((candidate) => candidate.name === name);
	return `${origin.replace(/\/+$/, "")}/${file?.repo ?? spec.repo}/resolve/${file?.revision ?? spec.revision}/${encodeURIComponent(name)}`;
}

export function modelBytes(spec: LocalSttModelSpec): number {
	return spec.files.reduce((total, file) => total + file.size, 0);
}

export const DOWNLOAD_CANCELLED = "Download cancelled";
const DOWNLOAD_TIMEOUT_MS = 60 * 60_000;
const DOWNLOAD_STALL_MS = 60_000;
/** Short HEAD budget per origin: an unreachable origin must not hold the
 * download for long before the next one is tried. */
const PROBE_TIMEOUT_MS = 4_000;

interface ActiveDownload {
	receivedBytes: number;
	controller: AbortController;
	promise: Promise<void>;
}

export interface LocalSttModelOptions {
	spec: LocalSttModelSpec;
	dir: string;
	fetchImpl?: typeof fetch;
	stallMs?: number;
	timeoutMs?: number;
	probeTimeoutMs?: number;
}

export function createLocalSttModel(options: LocalSttModelOptions) {
	const { spec, dir } = options;
	const partial = `${dir}.partial`;
	const request = options.fetchImpl ?? fetch;
	const totalBytes = modelBytes(spec);
	const origins = modelOrigins(spec);
	let active: ActiveDownload | null = null;
	let lastError: string | undefined;

	// Hashes are verified before publishing; check for missing/truncated files
	// on status/load without re-reading hundreds of MiB on each poll.
	const installed = () => {
		try {
			if (!fs.lstatSync(dir).isDirectory()) return false;
			return spec.files.every((file) => {
				const stat = fs.lstatSync(path.join(dir, file.name));
				return stat.isFile() && stat.size === file.size;
			});
		} catch {
			return false;
		}
	};

	/** One file from one origin. Stall detection aborts only this attempt, so
	 * the caller can retry the same file from the next origin. */
	async function fetchFile(file: LocalSttModelFile, target: string, origin: string, download: ActiveDownload) {
		const attempt = new AbortController();
		const signal = AbortSignal.any([download.controller.signal, attempt.signal]);
		let timer: ReturnType<typeof setTimeout>;
		function resetStallTimer() {
			clearTimeout(timer);
			timer = setTimeout(() => attempt.abort(new Error(translate(currentUiLocale(), "Model download stalled"))), options.stallMs ?? DOWNLOAD_STALL_MS);
			timer.unref?.();
		}
		resetStallTimer();
		try {
			const res = await request(modelFileUrl(spec, file.name, origin), { signal, redirect: "follow" });
			if (!res.ok || !res.body) {
				await res.body?.cancel().catch(() => {});
				throw new Error(translate(currentUiLocale(), "Download failed: HTTP {status}", { status: res.status }));
			}
			const hash = createHash("sha256");
			let fileBytes = 0;
			const counter = new Transform({
				transform(chunk: Buffer, _encoding, done) {
					resetStallTimer();
					fileBytes += chunk.length;
					if (fileBytes > file.size) return done(new Error(translate(currentUiLocale(), "Download is larger than expected")));
					download.receivedBytes += chunk.length;
					hash.update(chunk);
					done(null, chunk);
				},
			});
			await pipeline(
				Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
				counter,
				fs.createWriteStream(target, { flags: "wx" }),
				{ signal },
			);
			if (fileBytes !== file.size) throw new Error(translate(currentUiLocale(), "Download ended early"));
			if (hash.digest("hex") !== file.sha256) throw new Error(translate(currentUiLocale(), "Model integrity check failed (checksum mismatch)"));
		} finally {
			clearTimeout(timer!);
		}
	}

	/** HEAD-probe one origin: any 2xx response means it is reachable now. */
	async function originReachable(origin: string, download: ActiveDownload): Promise<boolean> {
		const signal = AbortSignal.any([download.controller.signal, AbortSignal.timeout(options.probeTimeoutMs ?? PROBE_TIMEOUT_MS)]);
		try {
			const res = await request(`${origin.replace(/\/+$/, "")}/`, { method: "HEAD", signal, redirect: "follow", cache: "no-store" });
			await res.body?.cancel().catch(() => {});
			return res.ok;
		} catch {
			return false;
		}
	}

	/** Probe in order and try the first reachable origin before the rest.
	 * When no origin answers, the configured order is tried as-is. */
	async function originOrder(download: ActiveDownload): Promise<readonly string[]> {
		if (origins.length < 2) return origins;
		for (const origin of origins) {
			download.controller.signal.throwIfAborted();
			if (await originReachable(origin, download)) {
				return [origin, ...origins.filter((other) => other !== origin)];
			}
		}
		return origins;
	}

	async function run(download: ActiveDownload) {
		const signal = download.controller.signal;
		const timer = setTimeout(() => download.controller.abort(new Error(translate(currentUiLocale(), "Model download timed out"))), options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);
		timer.unref?.();
		try {
			fs.rmSync(partial, { recursive: true, force: true });
			fs.mkdirSync(partial, { recursive: true });
			// With a single origin there is nothing to probe; staying synchronous
			// here keeps the first request starting within download() itself.
			const order = origins.length < 2 ? origins : await originOrder(download);
			for (const file of spec.files) {
				signal.throwIfAborted();
				const target = path.join(partial, file.name);
				// A model that gained an artifact (Silero VAD) reuses the files
				// already published and verified in `dir`, so an upgrade only
				// downloads what is missing instead of hundreds of MiB again.
				// Only hash when a same-size file is already published: a fresh
				// install keeps starting its first fetch synchronously.
				const reusable = hasPublishedFile(file) ? await verifiedExisting(file) : null;
				if (reusable) {
					signal.throwIfAborted();
					fs.copyFileSync(reusable, target);
					download.receivedBytes += file.size;
					continue;
				}
				let lastFailure: unknown;
				for (const origin of order) {
					signal.throwIfAborted();
					const startedAt = download.receivedBytes;
					try {
						await fetchFile(file, target, origin, download);
						lastFailure = undefined;
						break;
					} catch (error) {
						lastFailure = error;
						// A failed attempt must not count toward progress or leave
						// a file that would block the next attempt ("wx").
						download.receivedBytes = startedAt;
						fs.rmSync(target, { force: true, maxRetries: 2, retryDelay: 50 });
						if (signal.aborted) throw error;
					}
				}
				if (lastFailure !== undefined) throw lastFailure;
			}
			// Never publish a partial, corrupt or cancelled model.
			signal.throwIfAborted();
			fs.rmSync(dir, { recursive: true, force: true });
			fs.renameSync(partial, dir);
		} finally {
			clearTimeout(timer);
			fs.rmSync(partial, { recursive: true, force: true });
		}
	}

	function download(): Promise<void> {
		if (active) return active.promise;
		if (installed()) return Promise.resolve();
		lastError = undefined;
		const current: ActiveDownload = { receivedBytes: 0, controller: new AbortController(), promise: Promise.resolve() };
		current.promise = run(current).catch((error: unknown) => {
			const reason = current.controller.signal.aborted ? current.controller.signal.reason : error;
			const message = reason instanceof Error ? reason.message : translate(currentUiLocale(), "Download failed");
			if (message !== DOWNLOAD_CANCELLED) lastError = message.slice(0, 300);
			throw new Error(message);
		}).finally(() => { active = null; });
		active = current;
		return current.promise;
	}

	/** Is a same-size copy of `file` already published in `dir`? */
	function hasPublishedFile(file: LocalSttModelFile): boolean {
		try {
			const stat = fs.lstatSync(path.join(dir, file.name));
			return stat.isFile() && stat.size === file.size;
		} catch {
			return false;
		}
	}

	/** Hash a file already published in `dir`; a model that gains an artifact
	 * (Silero VAD) must not make users re-download the hundreds of MiB that are
	 * already verified on disk. Returns null when the file does not match the
	 * pinned size and hash. */
	async function verifiedExisting(file: LocalSttModelFile): Promise<string | null> {
		const candidate = path.join(dir, file.name);
		try {
			const stat = fs.lstatSync(candidate);
			if (!stat.isFile() || stat.size !== file.size) return null;
			const hash = createHash("sha256");
			for await (const chunk of fs.createReadStream(candidate)) hash.update(chunk as Buffer);
			return hash.digest("hex") === file.sha256 ? candidate : null;
		} catch {
			return null;
		}
	}

	return {
		spec,
		status(): LocalSttModelState {
			if (active) return { state: "downloading", receivedBytes: active.receivedBytes, totalBytes };
			if (installed()) return { state: "ready", totalBytes };
			return lastError ? { state: "missing", totalBytes, error: lastError } : { state: "missing", totalBytes };
		},
		directory(): string | null {
			return !active && installed() ? dir : null;
		},
		download,
		async remove(): Promise<void> {
			if (active) {
				active.controller.abort(new Error(DOWNLOAD_CANCELLED));
				await active.promise.catch(() => {});
			}
			lastError = undefined;
			fs.rmSync(dir, { recursive: true, force: true });
			fs.rmSync(partial, { recursive: true, force: true });
		},
	};
}

export type LocalSttModel = ReturnType<typeof createLocalSttModel>;
