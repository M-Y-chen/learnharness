import {
	DICTATION_SAMPLE_RATE, batchDictationLanguageHint, dictationMaxPcmBytes, isDictationEngineId, isDictationLanguage, isGroqDictationModel,
} from "../core/dictation.ts";
import type { LocalSttFamily } from "../core/local-stt.ts";
import { normalizeBaseUrl, type DictationSettings } from "../core/settings.ts";
import { resolveSettings } from "../core/settings-resolution.ts";
import { readSettings } from "../store/settings.ts";
import { apiRequestRefusal } from "./desktop-access.ts";
import { customSttKey } from "./custom-stt-key.ts";
import { attemptDeepSeekAsr, buildDeepSeekMultipart, deepSeekAsrErrorMessage, deepseekAsrEndpoint, deepSeekRecordingFits } from "./deepseek-asr.ts";
import { keyValue } from "./keys.ts";
import { transcribeLocal } from "./local-stt/http.ts";
import type { Locale } from "../../lib/i18n/locale.ts";
import { translate } from "../../lib/i18n/translate.ts";
import { currentUiLocale } from "./locale.ts";

type Config = Required<DictationSettings>;
const HEADER_LIMIT = 8192;
const RESPONSE_LIMIT = 1024 * 1024;
const OPENAI_ERROR_LIMIT = 16 * 1024;
const response = (body: object, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const failure = (message: string, status = 400) => response({ message }, status);
const stale = (locale: Locale) => failure(translate(locale, "Dictation settings changed during recording. Record again with the current settings."), 409);

function recordingConfig(request: Request): Config | undefined {
	const header = request.headers.get("x-dictation-config");
	if (!header || header.length > HEADER_LIMIT) return;
	try {
		const raw = JSON.parse(decodeURIComponent(header)) as Record<string, unknown>;
		const { engine, language, customBaseUrl, customModel, groqModel } = raw;
		if (!isDictationEngineId(engine) || !isDictationLanguage(language) || !isGroqDictationModel(groqModel)) return;
		if (typeof customBaseUrl !== "string" || customBaseUrl.length > 2048 || normalizeBaseUrl(customBaseUrl) !== customBaseUrl) return;
		if (typeof customModel !== "string" || customModel.length > 256 || customModel.trim() !== customModel) return;
		return { engine, language, customBaseUrl, customModel, groqModel };
	} catch { return; }
}

function stillCurrent(config: Config): boolean {
	const record = readSettings();
	const current = resolveSettings(record).dictation;
	// A runtime-selected default (the Chinese UI's SenseVoice, or a legacy
	// Deepgram key) is never persisted, so `engine` can be absent from the
	// saved record while the recorder still uses it. Compare the clip against
	// that effective selection, exactly as GET /api/settings would report it.
	const effective = record?.dictation?.engine
		?? (keyValue("DEEPGRAM_API_KEY")?.trim() ? "deepgram" : currentUiLocale() === "zh-CN" ? "sensevoice" : null);
	return config.engine === effective
		// SenseVoice, Parakeet and DeepSeek detect the language themselves, so a
		// changed language preference does not invalidate their recording.
		&& (config.engine === "parakeet" || config.engine === "sensevoice" || config.engine === "deepseek" || config.language === current.language)
		&& (config.engine !== "groq" || config.groqModel === current.groqModel)
		&& (config.engine !== "custom" || (config.customBaseUrl === current.customBaseUrl && config.customModel === current.customModel));
}

class BodyLimitError extends Error {}

/** Count stream bytes, not just the optional announced size. Cancellation
 * wakes even a pending reader; never wait on cancellation of a remote stream. */
async function readBytes(message: Request | Response, limit: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
	signal.throwIfAborted();
	if (Number(message.headers.get("content-length")) > limit) {
		void message.body?.cancel().catch(() => undefined);
		throw new BodyLimitError();
	}
	if (!message.body) return new Uint8Array();
	const reader = message.body.getReader();
	const cancel = () => { void reader.cancel().catch(() => undefined); };
	signal.addEventListener("abort", cancel, { once: true });
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			signal.throwIfAborted();
			if (done) break;
			total += value.byteLength;
			if (total > limit) throw new BodyLimitError();
			chunks.push(value);
		}
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
		reader.releaseLock();
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
	return bytes;
}

/** OpenAI documents distinct quota, spend, and rate-limit failures under
 * HTTP 429. Classify only known structured codes/types; never display the
 * upstream text or headers, which may contain account details. Missing,
 * malformed, oversized or slow error bodies retain a helpful fallback. */
async function openAITranscriptionError(upstream: Response, signal: AbortSignal, locale: Locale): Promise<string> {
	const status = upstream.status;
	let code: unknown;
	let type: unknown;
	try {
		const errorSignal = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
		const result = JSON.parse(new TextDecoder().decode(await readBytes(upstream, OPENAI_ERROR_LIMIT, errorSignal))) as { error?: { code?: unknown; type?: unknown } } | null;
		code = result?.error?.code;
		type = result?.error?.type;
	} catch {
		// Preserve cancellation of the dictation itself; diagnostic parsing
		// failures alone do not replace the upstream HTTP failure.
		signal.throwIfAborted();
	}
	if (code === "model_not_found") return translate(locale, "OpenAI transcription model is unavailable ({status}). Check that your API project has access to gpt-transcribe; the free API tier is not supported.", { status });
	if (status !== 429) return translate(locale, "OpenAI transcription failed ({status}).", { status });
	switch (code) {
		case "credit_balance_exhausted": return translate(locale, "OpenAI API credits exhausted (429). Add credits to your API billing account before recording again.");
		case "organization_spend_limit_exceeded": return translate(locale, "OpenAI organization API spend limit reached (429). Check your organization’s API spend limits.");
		case "project_spend_limit_exceeded": return translate(locale, "OpenAI project API spend limit reached (429). Check your project’s API spend limits.");
		case "api_key_spend_limit_exceeded": return translate(locale, "OpenAI API key spend limit reached (429). Check the key’s API spend limit.");
		case "organization_usage_limit_exceeded": return translate(locale, "OpenAI organization API usage limit reached (429). Check your organization’s approved API usage limit.");
	}
	const quota = translate(locale, "OpenAI API quota exhausted (429). Check API credits, billing and spend limits for the API project; ChatGPT subscription access alone does not guarantee API quota.");
	const rate = translate(locale, "OpenAI API rate limit reached (429). Wait before recording again and check your gpt-transcribe rate limits; the free API tier is not supported.");
	if (code === "insufficient_quota") return quota;
	if (code === "rate_limit_exceeded" || code === "slow_down") return rate;
	if (type === "insufficient_quota") return quota;
	if (type === "rate_limit_error" || type === "rate_limit_exceeded") return rate;
	return translate(locale, "OpenAI rejected transcription (429). Check API credits, billing, rate limits and project access to gpt-transcribe; the free API tier is not supported.");
}

/** The only media format admitted is the capture worklet's signed 16-bit
 * little-endian mono PCM. The WAV header is generated here, never trusted
 * from the client. No audio is written to disk. */
function wavBytes(pcm: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(44 + pcm.byteLength);
	const view = new DataView(bytes.buffer);
	const ascii = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
	};
	ascii(0, "RIFF"); view.setUint32(4, 36 + pcm.byteLength, true); ascii(8, "WAVE");
	ascii(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
	view.setUint16(22, 1, true); view.setUint32(24, DICTATION_SAMPLE_RATE, true);
	view.setUint32(28, DICTATION_SAMPLE_RATE * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
	ascii(36, "data"); view.setUint32(40, pcm.byteLength, true);
	bytes.set(pcm, 44);
	return bytes;
}

function wav(pcm: Uint8Array<ArrayBuffer>): Blob {
	return new Blob([wavBytes(pcm)], { type: "audio/wav" });
}

/** On-device inference for one batch clip; the family selects the managed
 * model (Parakeet transducer or SenseVoice). */
export type LocalSttTranscription = (pcm: Uint8Array, signal: AbortSignal, family: LocalSttFamily) => Promise<string>;

/** POST handler shared by the dynamic batch routes. Dependency injection is
 * limited to the transport and on-device inference for offline tests. */
export async function batchTranscriptionPost(
	request: Request,
	engine: string,
	deps: {
		fetchFn: typeof fetch;
		local: LocalSttTranscription;
		/** Test seams for the optional DeepSeek route; production uses the
		 * default endpoint (2/3) and the 30 s deadline. */
		deepseekEndpoint?: string;
		deepseekTimeoutMs?: number;
	} = { fetchFn: fetch, local: transcribeLocal },
): Promise<Response> {
	const locale = currentUiLocale();
	const refusal = apiRequestRefusal(request);
	if (refusal) return failure(refusal, 403);
	if (!isDictationEngineId(engine) || engine === "deepgram") return failure(translate(locale, "Unknown batch dictation engine."), 404);
	if (request.headers.get("content-type") !== "application/octet-stream") return failure(translate(locale, "Expected PCM audio."), 415);
	const config = recordingConfig(request);
	if (!config || config.engine !== engine) return failure(translate(locale, "Invalid recording settings."));
	if (!stillCurrent(config)) return stale(locale);
	if (engine === "custom" && (!config.customBaseUrl || !config.customModel)) return failure(translate(locale, "Configure the custom transcription server and model in Settings first."), 503);

	let pcm: Uint8Array<ArrayBuffer>;
	try {
		// DeepSeek's service caps clips at 120 seconds; other batch engines keep
		// the ten-minute capture limit. The recorder also stops at this bound.
		pcm = await readBytes(request, dictationMaxPcmBytes(engine), request.signal);
	} catch (error) {
		if (request.signal.aborted) return failure(translate(locale, "Dictation cancelled."), 499);
		if (error instanceof BodyLimitError) {
			return failure(engine === "deepseek"
				? translate(locale, "DeepSeek speech recognition accepts recordings up to 120 seconds.")
				: translate(locale, "Recording exceeds the ten-minute limit."), 413);
		}
		return failure(translate(locale, "Could not read dictation audio."));
	}
	const announced = request.headers.get("content-length");
	if (!pcm.byteLength || pcm.byteLength % 2 !== 0 || (announced !== null && Number(announced) !== pcm.byteLength)) return failure(translate(locale, "Invalid PCM audio."));
	// Upload yields. Reconfirm the snapshot immediately before choosing
	// routing/credentials; never process a clip under newly saved settings.
	if (!stillCurrent(config)) return stale(locale);
	const signal = AbortSignal.any([request.signal, AbortSignal.timeout(300_000)]);
	try {
		signal.throwIfAborted();
		if (engine === "parakeet" || engine === "sensevoice") {
			const text = await deps.local(pcm, signal, engine);
			signal.throwIfAborted();
			return response({ text });
		}
		if (engine === "deepseek") {
			// Optional cloud engine: reuses DEEPSEEK_API_KEY, never selected by
			// default, and requires the user to have configured that key.
			const key = keyValue("DEEPSEEK_API_KEY")?.trim();
			if (!key) return failure(translate(locale, "DeepSeek speech recognition needs an API key. Add DEEPSEEK_API_KEY in Settings → Providers → Dictation."), 503);
			const recording = wavBytes(pcm);
			if (!deepSeekRecordingFits(recording.byteLength)) {
				return failure(translate(locale, "DeepSeek speech recognition accepts recordings up to 120 seconds."), 413);
			}
			const { body, contentType } = buildDeepSeekMultipart(recording);
			const attempt = await attemptDeepSeekAsr({
				endpoint: deps.deepseekEndpoint ?? deepseekAsrEndpoint(), body, contentType, apiKey: key,
				callerSignal: request.signal, timeoutMs: deps.deepseekTimeoutMs,
			}, deps.fetchFn);
			signal.throwIfAborted();
			if (attempt.kind === "text") return response({ text: attempt.text });
			if (attempt.kind === "cancelled") return failure(translate(locale, "Dictation cancelled."), 499);
			// Diagnostics carry only the failure class and HTTP status: never the
			// recording, the API key or the upstream response body.
			console.error(`[stt] DeepSeek ASR failed (${attempt.failure}${attempt.status === undefined ? "" : `, HTTP ${attempt.status}`})`);
			return failure(deepSeekAsrErrorMessage(attempt.failure, attempt.status, locale), attempt.failure === "timeout" ? 504 : 502);
		}
		const key = engine === "custom" ? customSttKey(config.customBaseUrl) : keyValue(engine === "openai" ? "OPENAI_API_KEY" : "GROQ_API_KEY");
		const label = engine === "openai" ? "OpenAI" : engine === "groq" ? "Groq" : "Custom transcription server";
		if (engine !== "custom" && !key?.trim()) return failure(translate(locale, "{label} dictation needs an API key in Settings.", { label }), 503);
		const endpoint = engine === "openai" ? "https://api.openai.com/v1/audio/transcriptions"
			: engine === "groq" ? "https://api.groq.com/openai/v1/audio/transcriptions"
				: `${config.customBaseUrl}/audio/transcriptions`;
		const form = new FormData();
		form.append("file", wav(pcm), "dictation.wav");
		form.append("model", engine === "openai" ? "gpt-transcribe" : engine === "groq" ? config.groqModel : config.customModel);
		form.append("response_format", "json");
		const languageHint = batchDictationLanguageHint(config.language);
		if (languageHint) form.append("language", languageHint);
		const upstream = await deps.fetchFn(endpoint, {
			method: "POST", redirect: "error", cache: "no-store", signal,
			headers: key ? { Authorization: `Bearer ${key.trim()}` } : undefined,
			body: form,
		});
		if (!upstream.ok) {
			if (engine === "openai" && [403, 404, 429].includes(upstream.status)) {
				return failure(await openAITranscriptionError(upstream, signal, locale), 502);
			}
			void upstream.body?.cancel().catch(() => undefined);
			return failure(translate(locale, "{label} transcription failed ({status}).", { label, status: upstream.status }), 502);
		}
		const result = JSON.parse(new TextDecoder().decode(await readBytes(upstream, RESPONSE_LIMIT, signal))) as { text?: unknown } | null;
		if (!result || typeof result.text !== "string") return failure(translate(locale, "{label} returned an invalid transcription.", { label }), 502);
		return response({ text: result.text });
	} catch {
		if (request.signal.aborted) return failure(translate(locale, "Dictation cancelled."), 499);
		if (signal.aborted) return failure(translate(locale, "Transcription timed out."), 504);
		return failure(translate(locale, "Transcription could not be completed. Check your dictation provider settings and try again."), 502);
	}
}
