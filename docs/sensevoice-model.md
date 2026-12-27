# On-device SenseVoice dictation model

LearnHarness can run speech recognition on the computer hosting its server, using **FunAudioLLM SenseVoiceSmall**. Audio is sent from the browser to that server only; SenseVoice inference does not call a remote transcription provider. With browser-only access from another device, the server, not that device, runs the model.

The model is not bundled with LearnHarness. An explicit download from dictation settings fetches about 240 MB and installs it under `<learning data>/dictation/models/sensevoice-small-int8`. The download verifies the exact size and SHA-256 of each file before publishing the completed directory. The same settings can cancel a download or remove the installed model. The server runs inference in an isolated child process through sherpa-onnx; the child exits when idle or when the server exits. This is process isolation for reliability, not a sandbox.

In the Chinese interface, SenseVoice is the default dictation engine when no engine was saved and no legacy Deepgram key exists. An explicitly saved engine always wins, and a saved Deepgram key keeps the legacy Deepgram default. The English interface keeps the upstream behavior (no engine is selected implicitly). Nothing is downloaded until the learner starts the download explicitly.

## What the model does here

- **Languages:** Mandarin (`zh`), Cantonese (`yue`), English (`en`), Japanese (`ja`) and Korean (`ko`), with automatic language identification. SenseVoice is asked to detect the language itself, so the dictation language preference does not change its output.
- **Text normalization:** inverse text normalization is enabled, so spoken numbers and dates are written in their normalized form.
- **Long recordings:** no VAD model is bundled. LearnHarness reuses its existing quiet-point splitter: audio longer than 30 seconds is cut near a quiet frame into adjacent windows, each window is decoded, and the parts are joined with a space. Inputs that are too short or entirely silent are skipped, as with Parakeet.
- **Rich-transcription tags:** SenseVoice can emit tags such as `<|zh|>`, `<|NEUTRAL|>`, `<|Speech|>` and `<|woitn|>`. Dictation strips them and returns only the spoken text; language, emotion and audio-event labels are not shown.
- **Non-streaming:** like Parakeet, the clip is sent to the server when recording stops; there are no live partial transcripts. The existing ten-minute recording limit applies.

## Download, size and verification

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| `model.int8.onnx` | 239,233,841 | `c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51` |
| `tokens.txt` | 315,894 | `f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc` |

Total: 239,549,735 bytes (about 240 MB).

- **Pinned revision:** `2365baeacb507f821a0c8120fcee3d484dba7a07` of `csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17`.
- **Download origins:** `https://huggingface.co` first, then `https://hf-mirror.com`. Before downloading, the server sends a short `HEAD` request to each origin in order and prefers the first one that answers with a 2xx status. If an origin does not answer in time, every origin is tried in the configured order. Any probe or download failure falls back to the next origin. The same origin fallback applies to the Parakeet model.
- **Integrity:** every file is downloaded to a `.partial` directory, checked against the pinned byte size and SHA-256, and only then is the completed directory renamed into place. A cancelled, truncated, oversized, corrupt or failed download never becomes a published model. An interrupted download starts over; there is no partial resume.
- **Removal:** removing SenseVoice deletes only that model directory. Both local models share one transcription worker; removing either model stops that worker, and the other model's files and status stay intact.

Small check after a manual download:

```sh
cd "<learning data>/dictation/models/sensevoice-small-int8"
sha256sum model.int8.onnx tokens.txt
```

## Attribution and licensing

- [SenseVoiceSmall](https://huggingface.co/FunAudioLLM/SenseVoiceSmall) is released by FunAudioLLM (the [SenseVoice](https://github.com/QwenAudio/SenseVoice) project). It is licensed under the [FunASR Model License v1.1 and the SenseVoiceSmall clarification](https://github.com/QwenAudio/SenseVoice/blob/995f3f014d60436dd3f0272b1cad4daa6a46d35c/MODEL_LICENSE.md). Commercial use is permitted under that license; the source and authors must be credited and the SenseVoiceSmall name retained.
- LearnHarness downloads the [int8 quantized ONNX conversion](https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/tree/2365baeacb507f821a0c8120fcee3d484dba7a07) by the [sherpa-onnx project](https://github.com/k2-fsa/sherpa-onnx), pinned to revision `2365baeacb507f821a0c8120fcee3d484dba7a07`. The conversion changes the model's numerical representation (int8 quantization) and runtime format; LearnHarness does not further modify the downloaded files.
- The [sherpa-onnx runtime](https://github.com/k2-fsa/sherpa-onnx) is licensed under [Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0); LearnHarness uses the npm `sherpa-onnx-node` package version `2.0.1` and its corresponding platform package.
- Those packages include Microsoft's [ONNX Runtime](https://github.com/microsoft/onnxruntime), version 1.28.2, under the MIT License. The license and third-party notices are copied from the [ONNX Runtime binaries used by sherpa-onnx 2.0.1](https://github.com/csukuangfj/onnxruntime-libs/releases/tag/v1.28.2).

The runtime licenses and notices (`sherpa-onnx.txt`, `onnxruntime.txt`, and `onnxruntime-third-party.txt`) are in `docs/licenses/` in the source and the `licenses/` resources directory in the packaged desktop app.

The model's license is separate from LearnHarness's own license.
