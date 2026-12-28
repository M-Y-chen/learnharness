/**
 * Optional DeepSeek cloud speech recognition (`POST /v1/tools/asr`).
 *
 * One complete WAV recording per request, authenticated with the user's
 * `DEEPSEEK_API_KEY`. There is no retry, no streaming and no fallback: the
 * service has no idempotency key and bills by audio duration, so a request is
 * sent exactly once. The request shape and outcome classification follow
 * DeepSeek Harness's `dsh-speech-to-text-deepseek` package (MIT, Copyright (c)
 * 2026 DeepSeek); this is an independent implementation for LearnHarness.
 * See docs/deepseek-asr.md and docs/licenses/deepseek-harness.txt.
 *
 * Diagnostics never include the audio or the API key. Upstream error bodies
 * are not read or logged, because they can carry account details.
 */
import { randomUUID } from "node:crypto";
import { DEEPSEEK_ASR_MAX_BYTES, DEEPSEEK_ASR_TIMEOUT_MS } from "../core/dictation.ts";
import type { Locale } from "../../lib/i18n/locale.ts";
import { translate } from "../../lib/i18n/translate.ts";

/** Official origin; `DEEPSEEK_ASR_BASE_URL` may override it with another
 * http(s) origin (a compatible gateway or a local test server). */
export const DEEPSEEK_ASR_DEFAULT_BASE_URL = "https://api.deepseek.com";
export const DEEPSEEK_ASR_PATH = "/v1/tools/asr";
/** Responses are `{ text, duration_ms? }`; anything larger is not an answer. */
const RESPONSE_LIMIT = 64 * 1024;
const WAV_HEADER_BYTES = 44;

/** Outcome classes the UI maps to actionable Chinese/English messages. */
export type DeepSeekAsrFailure =
	| "invalid-key"
	| "insufficient-balance"
	| "invalid-audio"
	| "rate-limited"
	| "not-found"
	| "timeout"
	| "unreachable"
	| "invalid-response"
	| "service-error";

export type DeepSeekAsrAttempt =
	| { kind: "text"; text: string; durationMs?: number }
	| { kind: "cancelled" }
	| { kind: "failed"; failure: DeepSeekAsrFailure; status?: number };

export interface DeepSeekAsrRequest {
	/** Full endpoint URL, normally from {@link deepseekAsrEndpoint}. */
	endpoint: string;
	/** Encoded `multipart/form-data` body with the WAV as the `file` field. */
	body: Uint8Array<ArrayBuffer>;
	contentType: string;
	apiKey: string;
	/** The dictation request's own abort signal (client cancelled). */
	callerSignal: AbortSignal;
	/** Deadline for the entire request, including the response body. */
	timeoutMs?: number;
	maxResponseBytes?: number;
}

class ResponseTooLarge extends Error {}

/**
 * Resolve the speech recognition endpoint from an optional `DEEPSEEK_ASR_BASE_URL`
 * override (origin only, e.g. `https://api.deepseek.com`). Invalid or non-http(s)
 * overrides are ignored and the official origin is used.
 */
export function deepseekAsrEndpoint(env: Record<string, string | undefined> = process.env): string {
	const override = env.DEEPSEEK_ASR_BASE_URL?.trim();
	let base = DEEPSEEK_ASR_DEFAULT_BASE_URL;
	if (override) {
		try {
			const url = new URL(override);
			if (url.protocol === "https:" || url.protocol === "http:") base = url.origin;
		} catch {
			/* Keep the official endpoint for an unusable override. */
		}
	}
	return `${base}${DEEPSEEK_ASR_PATH}`;
}

/** DeepSeek accepts 16 kHz mono PCM16 WAV; reject anything above 8 MiB. */
export function deepSeekRecordingFits(wavBytes: number): boolean {
	return wavBytes > WAV_HEADER_BYTES && wavBytes <= DEEPSEEK_ASR_MAX_BYTES;
}

export interface DeepSeekMultipart {
	body: Uint8Array<ArrayBuffer>;
	contentType: string;
}

/**
 * Encode the recording as the service's single `file` field. Bytes are built
 * directly rather than through `FormData` so an upload cancelled before it is
 * read cannot leave an unhandled rejection behind.
 */
export function buildDeepSeekMultipart(recording: Uint8Array): DeepSeekMultipart {
	const boundary = `learnharness-deepseek-${randomUUID()}`;
	const head = Buffer.from(
		`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
	);
	const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
	const body = new Uint8Array(head.byteLength + recording.byteLength + tail.byteLength);
	body.set(head, 0);
	body.set(recording, head.byteLength);
	body.set(tail, head.byteLength + recording.byteLength);
	return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

/**
 * Send one request and classify its outcome. Nothing is retried. A caller
 * abort becomes `cancelled`; the 30 s deadline becomes a `timeout` failure; a
 * transport error becomes `unreachable`. Non-200 bodies are discarded unread.
 */
export async function attemptDeepSeekAsr(request: DeepSeekAsrRequest, fetchImpl: typeof fetch = fetch): Promise<DeepSeekAsrAttempt> {
	const timeout = AbortSignal.timeout(request.timeoutMs ?? DEEPSEEK_ASR_TIMEOUT_MS);
	const signal = AbortSignal.any([request.callerSignal, timeout]);
	const interrupted = (): DeepSeekAsrAttempt => {
		if (request.callerSignal.aborted) return { kind: "cancelled" };
		if (timeout.aborted) return { kind: "failed", failure: "timeout" };
		return { kind: "failed", failure: "unreachable" };
	};
	let response: Response;
	try {
		response = await fetchImpl(request.endpoint, {
			method: "POST",
			body: request.body,
			redirect: "error",
			cache: "no-store",
			signal,
			headers: {
				Authorization: `Bearer ${request.apiKey}`,
				"Content-Type": request.contentType,
				Accept: "application/json",
			},
		});
	} catch {
		return interrupted();
	}
	if (response.status !== 200) {
		// The status alone decides the failure class; never surface the body.
		void response.body?.cancel().catch(() => {});
		return { kind: "failed", failure: failureForStatus(response.status), status: response.status };
	}
	try {
		const text = await readBounded(response, request.maxResponseBytes ?? RESPONSE_LIMIT);
		const result = parseResult(text);
		return result ? { kind: "text", ...result } : { kind: "failed", failure: "invalid-response", status: 200 };
	} catch (error) {
		if (error instanceof ResponseTooLarge) return { kind: "failed", failure: "invalid-response", status: 200 };
		return interrupted();
	}
}

function failureForStatus(status: number): DeepSeekAsrFailure {
	if (status === 401 || status === 403) return "invalid-key";
	if (status === 402) return "insufficient-balance";
	if (status === 400 || status === 413) return "invalid-audio";
	if (status === 429 || status === 503) return "rate-limited";
	if (status === 404) return "not-found";
	if (status === 408 || status === 504) return "timeout";
	return "service-error";
}

/** Read at most `limit` bytes; an over-limit body is cancelled by leaving the iterator. */
async function readBounded(response: Response, limit: number): Promise<string> {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > limit) throw new ResponseTooLarge();
			chunks.push(value);
		}
	} finally {
		void reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
	return Buffer.concat(chunks).toString("utf8");
}

function parseResult(text: string): { text: string; durationMs?: number } | null {
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof json !== "object" || json === null || Array.isArray(json)) return null;
	const record = json as Record<string, unknown>;
	if (typeof record.text !== "string") return null;
	const duration = record.duration_ms;
	if (duration !== undefined && (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0)) return null;
	return duration === undefined ? { text: record.text } : { text: record.text, durationMs: duration };
}

/** User-facing message for a failed DeepSeek attempt (English source keys,
 * translated for zh-CN through the voice dictionary). */
export function deepSeekAsrErrorMessage(failure: DeepSeekAsrFailure, status: number | undefined, locale: Locale): string {
	switch (failure) {
		case "invalid-key":
			return translate(locale, "DeepSeek rejected the API key. Check DEEPSEEK_API_KEY in Settings → Providers → Dictation and replace it if it is invalid or revoked.");
		case "insufficient-balance":
			return translate(locale, "DeepSeek API balance is insufficient for speech recognition (402). Top up your DeepSeek account and try again.");
		case "invalid-audio":
			return translate(locale, "DeepSeek could not transcribe the recording: the audio is invalid, empty, or longer than 120 seconds.");
		case "rate-limited":
			return translate(locale, "DeepSeek speech recognition is rate limited or busy ({status}). Wait a moment and try again.", { status: status ?? 0 });
		case "not-found":
			return translate(locale, "DeepSeek speech recognition is unavailable ({status}). Try again later or switch to an on-device engine.", { status: status ?? 0 });
		case "timeout":
			return translate(locale, "DeepSeek speech recognition timed out. Try again or switch to an on-device engine.");
		case "unreachable":
			return translate(locale, "DeepSeek is unreachable. Check your network connection and try again.");
		case "invalid-response":
			return translate(locale, "DeepSeek returned an invalid transcription.");
		case "service-error":
			return translate(locale, "DeepSeek speech recognition failed ({status}). Try again later.", { status: status ?? 0 });
	}
}
