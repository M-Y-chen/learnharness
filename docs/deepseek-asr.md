# Optional DeepSeek cloud speech recognition

> **Unofficial build note.** This document describes the optional DeepSeek cloud dictation engine in **LearnHarness 非官方二创版**, an unofficial derivative of LearnHarness (AGPL-3.0, upstream © Amos Blomqvist) and not endorsed by the upstream project. "This unofficial build" below refers to LearnHarness 非官方二创版.

This unofficial build can optionally send a finished recording to DeepSeek's speech recognition API (`POST /v1/tools/asr`) instead of running speech recognition locally. This is an **opt-in cloud engine** for Windows/Web dictation. It is never selected automatically and is not the default: in the Chinese interface the default remains on-device SenseVoice, and the English interface keeps its historical behavior. The local SenseVoice + Silero VAD path is documented in [sensevoice-model.md](sensevoice-model.md).

## Enabling it

1. Make sure a DeepSeek API key is configured. DeepSeek cloud dictation **reuses `DEEPSEEK_API_KEY`**—the same key the DeepSeek model provider uses. It can be added under Settings → Providers → Dictation → **DeepSeek API key** (shown when the DeepSeek engine is selected), or as the existing DeepSeek provider key under Model API keys.
2. Choose **DeepSeek (cloud)** in Settings → Providers → Dictation → Engine and start dictating as usual.

When the key is missing, clicking the microphone refuses before opening the microphone: the pill shows “Dictation needs a DeepSeek API key” and the next click opens the dictation settings with the DeepSeek key row unfolded. The server also refuses a recording without a key (`503`). Selecting the DeepSeek engine never rewrites the saved dictation language; DeepSeek detects the language itself and the language preference is ignored for this engine. No model download is needed or offered for the cloud engine.

Because DeepSeek bills the authenticated account **by audio duration**, the UI shows a notice that audio is sent to DeepSeek, is billed by duration, and is limited to 120 seconds, and that this unofficial build does not store the recording. Make sure users understand this before selecting the engine.

## Request contract

| Item | Value |
| --- | --- |
| Endpoint | `POST https://api.deepseek.com/v1/tools/asr` (default) |
| Authentication | `Authorization: Bearer <DEEPSEEK_API_KEY>` |
| Body | `multipart/form-data` with one field: `file` (filename `recording.wav`, `Content-Type: audio/wav`) |
| Audio | WAV, 16 kHz mono PCM16, generated server-side from the browser capture's signed 16-bit PCM. Header and length are built by this unofficial build and never trusted from the client. |
| Language | Automatic; no language field is sent |
| Limits | At most 120 seconds **and** 8 MiB per clip. 120 s of 16 kHz mono PCM16 is 3,840,000 bytes, so the duration cap binds first for this unofficial build's recordings. |
| Timeout | 30 seconds for the entire request, including the response body |
| Retries | None. The API has no idempotency key and is billed by duration, so each recording is sent exactly once. No alternate provider is tried. |
| Redirects | Refused (`redirect: "error"`); the API key is never forwarded to another origin |
| Response | `{ "text": "...", "duration_ms"?: number }`. Only `text` is returned to the recorder. |
| Storage | The audio exists in memory for the request only; this unofficial build writes no audio file to disk. |

The recorder stops itself at 120 seconds and uploads exactly that clip; the server independently enforces the same limit (streaming byte count plus the WAV size check) and rejects anything longer with `413` before contacting DeepSeek. Validating WAV size/headers and reading the response are bounded.

### Base URL override

`DEEPSEEK_ASR_BASE_URL` may point the engine at another **http(s) origin** (for example a compatible gateway or a local mock server); only the origin is used and `/v1/tools/asr` is appended. An invalid or non-http(s) value is ignored and the official origin is used. The default is `https://api.deepseek.com`. This is an environment/deployment switch, not a UI setting.

## Errors

Failures are classified from the HTTP status and transport outcome only; the upstream response body is discarded unread and never shown or logged, because it can contain account details. The API key and audio are never logged. Diagnostics contain only the failure class and HTTP status.

| Condition | User-facing result (English key → Chinese in the zh-CN UI) |
| --- | --- |
| `401`, `403` | DeepSeek rejected the API key; check `DEEPSEEK_API_KEY` in Settings → Providers → Dictation and replace it if invalid or revoked |
| `402` | DeepSeek API balance is insufficient (`402`); top up and retry |
| `400`, `413` | Recording is invalid, empty, or longer than 120 seconds |
| `429`, `503` | Rate limited or busy; wait and retry |
| `404` | DeepSeek speech recognition is unavailable (`404`); retry later or switch to an on-device engine |
| `408`, `504`, or the 30 s local deadline | Timed out; retry or switch to an on-device engine |
| Network/transport failure | DeepSeek is unreachable; check the network connection and retry |
| `200` with malformed JSON/shape or oversized body | DeepSeek returned an invalid transcription |
| Any other status | Generic DeepSeek speech recognition failure with the HTTP status |

Route-level status codes: `503` when no key is configured, `413` when the clip exceeds 120 seconds, `499` when the user cancels or disconnects, `504` on timeout, and `502` for other DeepSeek failures. All messages are localized for both interface languages.

## Privacy and billing

- The recording is uploaded to DeepSeek and processed on DeepSeek's service. This unofficial build does not control how long DeepSeek retains it; review DeepSeek's API terms and privacy policy before using this engine with sensitive audio.
- The engine is billed to the DeepSeek account that owns `DEEPSEEK_API_KEY` by audio duration. The key is stored in the same local `auth.json` / environment seam as other model keys; it is not written to `settings.json`, not logged, and not included in diagnostics.
- This unofficial build keeps the audio only in memory for the duration of the request. Nothing about the recording is written to disk or to logs.
- The local engine remains available without any network access after its model is downloaded; switching to DeepSeek is always an explicit user choice.

## Verification status

What is covered by automated tests:

- `tests/deepseek-asr.test.ts` — request construction (endpoint, Bearer header, multipart bytes, WAV header, no model/language fields), single attempt with no retry, the 120 s boundary and rejection, the 30 s deadline, cancellation, missing key, invalid/oversized responses, network failures, every status mapping, Chinese localization, and that saved-language changes do not stale a DeepSeek clip. `fetch` is replaced by an in-process fake.
- `tests/deepseek-asr-http.test.ts` — a **real local HTTP server** (`127.0.0.1`) reached through real `fetch` via `DEEPSEEK_ASR_BASE_URL`: raw multipart/WAV bytes, headers and path on the wire, upstream error non-leakage, missing-key (zero requests), a hanging request aborted by the deadline (`504`) and by cancellation (`499`). This is the “local mock” end-to-end validation.
- `tests/dictation-flow.test.tsx` / `tests/dictation-picker.test.tsx` — missing-key guidance before the microphone opens, Chinese/English settings copy, the visible key row and ready state, and the recorder's 120 s auto-stop uploading exactly 120 s.

**Not tested against the real DeepSeek cloud API.** No user-provided DeepSeek test key was available, so no request was sent to `api.deepseek.com`; DeepSeek Harness credentials were intentionally not used. The real endpoint's availability, account billing, and live response shape therefore still need a manual check with a user-owned key: add the key, select DeepSeek (cloud), record a short clip, and confirm the returned text (a 401/402 also confirms connectivity and error mapping).

## Attribution and licensing

The request shape and outcome classification follow DeepSeek Harness's MIT-licensed `@deepseek-ai/dsh-speech-to-text-deepseek` package (`Copyright (c) 2026 DeepSeek`); this is an independent implementation in LearnHarness 非官方二创版. The required MIT notice is in [`docs/licenses/deepseek-harness.txt`](licenses/deepseek-harness.txt). This unofficial build is not affiliated with or endorsed by DeepSeek. Use of DeepSeek's API is subject to DeepSeek's own terms and billing.

Relevant files: `src/server/deepseek-asr.ts`, `src/server/batch-stt.ts`, `src/core/dictation.ts`, `components/dictation-engines.ts`, `components/settings/dictation-settings.tsx`, `components/settings/keys-section.tsx`, and the `app/api/stt/transcribe/[engine]` route (which already dispatches by engine).
