# On-device SenseVoice dictation model (with Silero VAD)

> **Unofficial build note.** This guide describes the SenseVoice + Silero VAD path in **LearnHarness 非官方二创版**, an unofficial derivative of LearnHarness (AGPL-3.0, upstream © Amos Blomqvist) and not endorsed by the upstream project. "This unofficial build" below refers to LearnHarness 非官方二创版.

This unofficial build can run speech recognition on the computer hosting its server, using **FunAudioLLM SenseVoiceSmall** segmented by **Silero VAD**. Audio is sent from the browser to that server only; SenseVoice inference does not call a remote transcription provider. With browser-only access from another device, the server, not that device, runs the model.

The model is not bundled with this unofficial build. An explicit download from dictation settings fetches about 241 MB and installs it under `<learning data>/dictation/models/sensevoice-small-int8`. The download verifies the exact size and SHA-256 of each file—including the Silero VAD model—before publishing the completed directory. The same settings can cancel a download or remove the installed model. The server runs inference in an isolated child process through sherpa-onnx; the child exits when idle or when the server exits. This is process isolation for reliability, not a sandbox.

In the Chinese interface, SenseVoice is the default dictation engine when no engine was saved and no legacy Deepgram key exists. An explicitly saved engine always wins, and a saved Deepgram key keeps the legacy Deepgram default. A configured `DEEPSEEK_API_KEY` enables the optional cloud engine but never becomes the default. The English interface keeps the upstream behavior (no engine is selected implicitly). Nothing is downloaded until the learner starts the download explicitly.

## What the model does here

- **Languages:** Mandarin (`zh`), Cantonese (`yue`), English (`en`), Japanese (`ja`) and Korean (`ko`), with automatic language identification. SenseVoice is asked to detect the language itself, so the dictation language preference does not change its output.
- **Text normalization:** inverse text normalization is enabled, so spoken numbers and dates are written in their normalized form.
- **Speech segmentation (Silero VAD):** SenseVoice recordings are first segmented by Silero VAD (`sherpa-onnx` `Vad`, 1.8 MB ONNX). The tuned parameters follow DeepSeek Harness's local speech provider: 16 kHz, 512-sample window (32 ms), threshold 0.5, minimum silence 0.5 s, minimum speech 0.25 s, maximum speech 30 s, CPU with 2 threads. Each detected speech segment is decoded by SenseVoice in order, and the non-empty results are joined with a single space. The existing ten-minute recording limit still applies.
- **Onset compensation:** Silero's reported segment start can lag the true onset, most visibly on a cold detector. Before recognition, the 0.3 s of recording audio immediately preceding a segment's reported start is restored ahead of the segment. This follows DeepSeek Harness's approach, with one deliberate difference: the reference implementation pads only the first segment; this unofficial build pads every segment. In a real mixed Chinese + English clip the second segment lost a word with first-only padding (`The quick brown f jumps…`), while padding every segment recovered it (`The quick brown fox jumps…`). Because the minimum silence between segments (0.5 s) is longer than the pad (0.3 s), the restored audio is only silence and never overlaps the previous segment's speech.
- **Silence:** if VAD finds no speech, the result is empty. A fully silent or very short (under 0.3 s, or with peak amplitude below 0.01) clip returns empty without loading the native models, so silence does not produce hallucinated text.
- **Parakeet is unchanged:** the Parakeet engine still uses the existing quiet-point splitter, and both local models share one transcription worker. Removing either model stops that worker; the other model's files and status stay intact.
- **Rich-transcription tags:** SenseVoice can emit tags such as `<|zh|>`, `<|NEUTRAL|>`, `<|Speech|>` and `<|woitn|>`. Dictation strips them and returns only the spoken text; language, emotion and audio-event labels are not shown.
- **Non-streaming:** like Parakeet, the clip is sent to the server when recording stops; there are no live partial transcripts.

## Download, size and verification

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| `model.int8.onnx` | 239,233,841 | `c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51` |
| `tokens.txt` | 315,894 | `f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc` |
| `silero_vad.onnx` | 1,807,522 | `a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28` |

Total: 241,357,257 bytes (about 241 MB). The model is marked **ready** only when all three artifacts are present with the pinned sizes; the UI's total size and download progress include the VAD file.

- **Pinned revisions:** `model.int8.onnx` and `tokens.txt` come from revision `2365baeacb507f821a0c8120fcee3d484dba7a07` of `csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17`. `silero_vad.onnx` comes from revision `fba88cd2e921609e7675c3aaf51e0b9b295da4bc` of `csukuangfj/vad` (its own pinned repository; the URL is built per file).
- **Download origins:** `https://huggingface.co` first, then `https://hf-mirror.com`. Before downloading, the server sends a short `HEAD` request to each origin in order and prefers the first one that answers with a 2xx status. If an origin does not answer in time, every origin is tried in the configured order. Any probe or download failure falls back to the next origin. The same origin fallback applies to every file of the SenseVoice set (including `silero_vad.onnx`) and to the Parakeet model. A real download test where `huggingface.co` was unreachable confirmed the fallback: the `HEAD` probe to Hugging Face timed out, `HEAD https://hf-mirror.com/` succeeded, and all three artifacts were fetched from `hf-mirror.com` and hash-verified.
- **Integrity:** every file is downloaded to a `.partial` directory, checked against the pinned byte size and SHA-256, and only then is the completed directory renamed into place. A cancelled, truncated, oversized, corrupt or failed download never becomes a published model. An interrupted download starts over; there is no partial resume.
- **Upgrading an existing install:** a previously published directory that only contains the SenseVoice files is reported as incomplete. When downloading, files already present in the published directory are re-hashed; those matching their pinned size and SHA-256 are copied into the new set instead of being downloaded again, so the upgrade only fetches the missing Silero VAD artifact. Files whose hash does not match are fetched again.
- **Removal:** removing SenseVoice deletes the whole model directory, including `silero_vad.onnx`. Both local models share one transcription worker; removing either model stops that worker, and the other model's files and status stay intact.

Small check after a manual download:

```sh
cd "<learning data>/dictation/models/sensevoice-small-int8"
sha256sum model.int8.onnx tokens.txt silero_vad.onnx
```

## Attribution and licensing

- [SenseVoiceSmall](https://huggingface.co/FunAudioLLM/SenseVoiceSmall) is released by FunAudioLLM (the [SenseVoice](https://github.com/QwenAudio/SenseVoice) project). It is licensed under the [FunASR Model License v1.1 and the SenseVoiceSmall clarification](https://github.com/QwenAudio/SenseVoice/blob/995f3f014d60436dd3f0272b1cad4daa6a46d35c/MODEL_LICENSE.md). Commercial use is permitted under that license; the source and authors must be credited and the SenseVoiceSmall name retained.
- This unofficial build downloads the [int8 quantized ONNX conversion](https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/tree/2365baeacb507f821a0c8120fcee3d484dba7a07) by the [sherpa-onnx project](https://github.com/k2-fsa/sherpa-onnx), pinned to revision `2365baeacb507f821a0c8120fcee3d484dba7a07`. The conversion changes the model's numerical representation (int8 quantization) and runtime format; this unofficial build does not further modify the downloaded files.
- **Silero VAD** is released by the [Silero Team](https://github.com/snakers4/silero-vad) under the **MIT License** (`Copyright (c) 2020-present Silero Team`). This unofficial build downloads the ONNX export hosted in [csukuangfj/vad](https://huggingface.co/csukuangfj/vad) at revision `fba88cd2e921609e7675c3aaf51e0b9b295da4bc`; that repository redistributes the Silero VAD ONNX model without a separate license file, so the upstream MIT license applies. The model is downloaded at the user's request and is not bundled with this unofficial build. The license text is in [`docs/licenses/silero-vad.txt`](licenses/silero-vad.txt).
- **DeepSeek Harness (MIT):** the segmentation and onset-compensation approach (`src/server/local-stt/vad.cjs`) and the DeepSeek cloud request/outcome classification (`src/server/deepseek-asr.ts`) follow the MIT-licensed `@deepseek-ai/dsh-experimental-speech-to-text`, `@deepseek-ai/dsh-experimental-speech-to-text-sensevoice` and `@deepseek-ai/dsh-speech-to-text-deepseek` packages (`Copyright (c) 2026 DeepSeek`). The implementation in this unofficial build is an independent rewrite; the required MIT notice is retained in [`docs/licenses/deepseek-harness.txt`](licenses/deepseek-harness.txt). This unofficial build is not affiliated with or endorsed by DeepSeek. The optional DeepSeek cloud engine is documented separately in [deepseek-asr.md](deepseek-asr.md).
- The [sherpa-onnx runtime](https://github.com/k2-fsa/sherpa-onnx) is licensed under [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0); this unofficial build uses the npm `sherpa-onnx-node` package version `2.0.1` and its corresponding platform package.
- Those packages include Microsoft's [ONNX Runtime](https://github.com/microsoft/onnxruntime), version 1.28.2, under the MIT License. The license and third-party notices are copied from the [ONNX Runtime binaries used by sherpa-onnx 2.0.1](https://github.com/csukuangfj/onnxruntime-libs/releases/tag/v1.28.2).

The runtime licenses and notices (`sherpa-onnx.txt`, `onnxruntime.txt`, and `onnxruntime-third-party.txt`) are in `docs/licenses/` in the source and the `licenses/` resources directory in the packaged desktop app. The Silero VAD (`silero-vad.txt`) and DeepSeek Harness (`deepseek-harness.txt`) notices live in the same source directory and are copied to the packaged app's `licenses/` resources by the desktop bundle's `extraResources` configuration.

The model's licenses are separate from this unofficial build's own license.
