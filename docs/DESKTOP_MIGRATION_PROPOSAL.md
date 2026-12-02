# ULTRON Windows desktop + openWakeWord: migration proposal (Phase A)

Status: **approved 2026-12-01 (Electron, renderer-owned Gemini, Python-owned mic). Phase B in progress; see the status table at the end.** Sections below describe the plan as approved. Every claim below is labelled with how it was checked:
**docs/source** (read from official pages or repositories through a fetch tool; some pages were partly summarized), **local** (checked on
this machine), or **unverified**. Nothing has been tested on real hardware.

## 1. Target architecture

```
                         ┌────────────────────────── Electron main process ──────────────────────────┐
                         │ tray · single instance · hide-on-close · start-with-Windows (opt-in)      │
                         │ secrets (safeStorage / DPAPI) · supervises both child processes           │
                         └───────┬───────────────────────────────────┬───────────────────────────────┘
                 utilityProcess  │                                   │  child_process (PyInstaller exe)
                                 ▼                                   ▼
        Next.js standalone server  127.0.0.1:<rand>        ultron-voice.exe  (Python 3.12)
        /api/chat /api/speech /api/voice/token             MicrophoneService → AudioRouter
        (holds GEMINI_API_KEY, mints ephemeral tokens)       ├─ standby: openWakeWord only, nothing leaves
                                 ▲                           └─ session: frames → local IPC only
                                 │ http (existing routes)    DesktopIPCService  ws://127.0.0.1:<rand>/v1
        ┌────────────────────────┴────────────┐                          ▲
        │ BrowserWindow (sandboxed renderer)  │──── authenticated WebSocket ┘
        │ existing UI + GeminiLiveEngine      │
        │ GeminiLiveService ⇄ Gemini Live (WSS, ephemeral token)
        │ playback (Web Audio)                │
        └─────────────────────────────────────┘
```

**Who talks to Google.** Only the renderer's existing `GeminiLiveService`, with a short-lived token minted by the local Next server. The
Python service never has a Google credential and never opens an internet connection.

**Standby privacy.** In standby the microphone feeds openWakeWord inside the Python process and nothing else. The IPC carries only
metadata (wake events, service status, a scalar input level). The router sends audio frames over IPC only after a wake detection or an
explicit "start talking" command, and the renderer opens the Gemini socket only after that. The existing pre-roll buffer moves into the
Python `AudioRouter`, so the first words after "Hey Jarvis" are still not lost.

### Decision needed: where does the Gemini session live?

| | **A. Renderer owns Gemini (recommended)** | B. Python owns Gemini |
| --- | --- | --- |
| Gemini code | Reuse `GeminiLiveService`, `ConversationSessionService`, `GeminiLiveEngine`, token route, 191 tests | Rewrite session logic, reconnect, tools, barge-in in Python with the Python SDK |
| `VoiceEngine` contract | Unchanged, engine only swaps its mic and wake-word sources for an IPC client | Engine becomes a thin remote control; transcripts and state must be streamed back |
| Credentials | Token minted by local Next server, never in Python | Python needs tokens, so it must call the Next server or hold a key |
| Playback and echo | Renderer plays audio (Chromium) | Python plays audio, which makes software echo cancellation possible later |
| What `GeminiLiveSessionBridge` means | A thin session bridge: tells the router when a session starts and ends | A real Gemini client |

Option A satisfies your "preserve the existing GeminiLiveEngine" requirement directly, so the rest of this proposal assumes A. The
Python module you named `GeminiLiveSessionBridge` becomes `SessionBridge` (router to renderer handoff). If you want B, say so before Phase B.

## 2. Wake-word engine: openWakeWord

Verified from the official repository and PyPI (docs/source):

- Package `openwakeword` **0.6.0**, released 2024-02-11 (the latest, so the library is not under active release). Code is Apache-2.0.
- On Windows only ONNX is supported ("only onnxruntime is installed"). We must pass `inference_framework="onnx"`. The library default is `tflite`, which does not work on Windows.
- **Model identifier: `hey_jarvis`.** `Model(wakeword_models=["hey_jarvis"])` resolves names by matching the file name. The file is **`hey_jarvis_v0.1.onnx`**, 1,271,370 bytes, in GitHub release **v0.5.1**. The wheel is 60 kB and bundles no models.
- Other required files from the same release: `embedding_model.onnx` (1,326,578 B), `melspectrogram.onnx` (1,087,958 B) and, for voice-activity gating, `silero_vad.onnx` (1,807,522 B). URL pattern: `https://github.com/dscripka/openWakeWord/releases/download/v0.5.1/<file>`.
- **`openwakeword.utils.download_models()` is not safe to use as is.** It does no hash or size check and does not call `raise_for_status`, so an HTTP error page could be saved as a model. We will download the four files with our own script, pin SHA-256 hashes in the repo (recorded the first time you approve the download), and ship them inside the app so the installed program needs no network.
- Audio: 16 kHz, 16-bit mono PCM, frames in multiples of 80 ms (1280 samples). Scores are 0 to 1 per frame, the first 5 frames are forced to 0, and the documented default threshold is 0.5.
- Tuning knobs in `predict()`: `threshold`, `patience` (consecutive frames above threshold), `debounce_time` (the two cannot be combined), and `vad_threshold` in the constructor (Silero gate). Speex noise suppression is Linux only. We will add our own cooldown and "N consecutive frames" logic in Python so behaviour does not depend on those parameters.
- **Licence caveat:** the pretrained models are CC BY-NC-SA 4.0 (non-commercial) because of training-data licences. Fine for a personal assistant. It blocks commercial distribution of the `hey_jarvis` model, and a custom model trained on the same datasets may inherit restrictions (unverified).
- **Accuracy caveats from the docs:** English only. `hey_jarvis` positives came from one speaker with a neutral American accent, so expect more misses with Indian-English pronunciation. The model page also says playback of speech from the same device can raise false-reject rates unless acoustic echo cancellation is used.
- Python: PyPI metadata says `>=3.7`, the repository main branch says `>=3.10`. This machine has Python **3.12.10** (and 3.13, local), so we use 3.12. Whether every dependency has a Windows wheel for 3.12 is unverified until install.
- Microphone capture library: the official example uses PyAudio, which is not in the package's dependency list. We propose **`sounddevice`** (PortAudio is bundled in its Windows wheel, unverified until install). PyAudio is the fallback.

Model replacement stays configuration-only: `voice-service/models/manifest.json` lists model ids, file names, SHA-256, threshold defaults and license notes.
Switching to a custom `hey_ultron.onnx` is a manifest change plus the file, with no code change.

## 3. Desktop shell: Electron (recommended) vs Tauri

| Criterion | Electron | Tauri v2 |
| --- | --- | --- |
| Run the existing Next.js app with its API routes | Spawn the Next `standalone` server in a `utilityProcess` and `loadURL("http://127.0.0.1:<port>")`. Nothing in the docs forbids this (the combination itself is my inference). | Docs say "Tauri doesn't support server-based solutions". Static export drops Route Handlers that read the request, so our POST routes would have to move to Rust or to a Node sidecar. |
| Python sidecar | `child_process.spawn` (no Python-specific docs read) | First-class `externalBin` sidecar, docs name PyInstaller servers as a use case |
| Tray, single instance | Documented | Documented |
| Start with Windows | `app.setLoginItemSettings({ openAtLogin, args, enabled })`, visible in Task Manager and Windows Settings. We keep it off until the user turns it on. | Autostart plugin; Windows mechanism and startup approval not documented |
| Secret storage | `safeStorage` uses Windows DPAPI (protects from other users, not from other apps of the same user) | Equivalent not verified |
| Security model | `contextIsolation` and sandbox are defaults; narrow `contextBridge` API; permission handler | Capabilities and CSP; loopback-origin behaviour not documented |
| Build prerequisites (local) | Node 24 present | Rust and MSVC. Local Rust is 1.89; the autostart, shell and single-instance plugins need 1.94 (docs) |
| Size | Larger (bundles Chromium and Node; no figure found) | Smaller, but we would ship a Node sidecar for Next anyway, which erodes the advantage |

**Recommendation: Electron.** It is the only option that keeps the existing Next.js server and routes unchanged, and it has documented, matching support for every
requirement you listed (tray, single instance, opt-in login item, DPAPI storage). Electron version: the docs timeline implies v45 is current (to be confirmed with `npm view` at install time).

Shell behaviour: closing the window hides it (first time a notification says ULTRON is still listening in the tray). Tray menu: Open ULTRON, Listening on/off (off stops the microphone completely), Start with Windows (explicit checkbox, default off), Quit. **Quit** is the only exit: it asks the voice service to shut down, waits briefly, kills it if needed, stops the Next server, then exits. A single-instance lock sends a second launch to the existing window.

## 4. Python voice service

Package `voice-service/` (Python 3.12, PyInstaller one-folder build into the installer's resources).

| Module | Responsibility |
| --- | --- |
| `MicrophoneService` | The only owner of the microphone. 16 kHz mono int16, 1280-sample blocks. Device selection, device-loss and sample-rate-change recovery, explicit `close()` that releases the device. Reports Windows privacy-block errors. |
| `WakeWordService` | Loads the manifest model with ONNX Runtime. Threshold, consecutive-frame requirement, cooldown, pause/resume. Emits `wake{score}` events. |
| `AudioRouter` | State machine `STANDBY → CAPTURING → STANDBY`. Frames go to the wake model **or** to the IPC sink, never both. Holds the pre-roll buffer. Optional re-chunking (for example 1280 into 2 x 640 samples) before forwarding to Gemini. |
| `SessionBridge` | Receives `session.opened`, `session.ended` from the renderer so the router knows when to return to standby, and enforces a hard capture timeout if the renderer disappears. |
| `DesktopIPCService` | Authenticated loopback WebSocket, schema validation, rate limits, single client. |

The service exits when its stdin closes (parent died), and Electron also stops it explicitly, so the microphone is always released.

False-positive protection: threshold plus N consecutive frames, cooldown after every activation and every session end, wake processing paused during a session, optional Silero VAD gate, and the existing "no speech for 8 s ends the session" guard in the session service.

## 5. Local IPC contract (summary; full spec goes in `docs/DESKTOP_IPC.md` in Phase C)

- Transport: WebSocket on `127.0.0.1` only, random port chosen per launch, never `0.0.0.0` or `::`.
- Authentication: a random 32-byte secret generated by Electron main on every launch. It reaches Python through **stdin** (not argv or env, which other processes can read) and reaches the renderer through the preload `contextBridge`. The first message must be `hello {protocol, token}` within 2 seconds, compared in constant time. Wrong token closes the socket.
- Origin and host checks: `Origin` must equal the local Next origin; `Host` must be `127.0.0.1:<port>` (blocks DNS rebinding and web pages in other browsers).
- Validation: every message is parsed against a strict schema (pydantic), size-limited and rate-limited. Commands are an allow-list: `wake.enable/disable`, `wake.configure{threshold, cooldownMs, modelId}`, `capture.begin/end`, `mute`, `mic.test.start/stop`, `session.opened/ended`, `shutdown`. `modelId` must exist in the manifest. No command takes a file path, shell string or URL.
- Events out: `service.status`, `mic.status{permission, capturing, device}`, `wake{score,at}`, `capture.state`, `level{rms}`, `error{code,message}`. Binary frames (PCM) are sent only while `capture` is active.
- Crashes: Electron main restarts the service with backoff (for example 5 tries in 60 s), the renderer client reconnects, and the UI sees `wakeWord.status = "unavailable"` with the reason until the service is back. When the process dies the OS releases the microphone.
- Threat model: protects against web pages and other network hosts. It does not defend against malware already running as the same Windows user.

## 6. How the existing `VoiceEngine` work changes

Kept unchanged: `GeminiLiveService`, `ConversationSessionService`, `ConversationMemoryService`, `AudioStreamingService` playback, `/api/voice/token` (with the audit fixes), all `src/contracts/voice.ts` semantics, ElevenLabs.

Replaced:
- `wake-word-service.ts` (Porcupine) with a `DesktopWakeWordClient` that mirrors IPC wake events into the existing `wake` event, `wakeWord.status` and cooldown.
- `microphone-service.ts` (WebVoiceProcessor) with a `DesktopMicrophoneClient` that receives frames from IPC and reports `mic.permission` and `capturing` from the service, so the privacy indicator is genuine.
- Engine `micMeter` / `testMic`: levels and mic test come from the service instead of a second `getUserMedia` stream.
- The pre-roll and capture gate move from `AudioStreamingService` into the Python router (the renderer keeps playback, analyser and the speech-activity detector).

Removed (Phase B): `@picovoice/porcupine-web`, `@picovoice/web-voice-processor` and their lockfile entries; `src/lib/wake-word-config.ts`; `/api/voice/wake-key`; the wake-word part of `/api/voice/config`; `PICOVOICE_*` env vars; Porcupine tests; Picovoice sections of the docs (`.env.example`, `README.md`, `docs/PHASE2_BACKEND.md`, `docs/FRONTEND_CONTRACT.md` mapping line, which belongs to the frontend session so I will only touch that line and tell you).
No frontend component references Picovoice (checked), so none need editing.

Outside the desktop app (plain `npm run dev` in a browser) there is no Python service, so `capabilities.wakeWord` and live microphone capture are reported as unavailable and the existing browser fallback engine remains the explicit alternative.

## 7. Gemini Live items carried into this migration

The audit (`docs/PHASE2_AUDIT.md`) resolved the model and API-version questions from docs: `gemini-3.8-live` and `v1beta`. They are **not** verified live. Barge-in still relies on server-side voice detection and
session resumption still depends on the server honouring the field-mask behaviour. Nothing silently changes in this migration.
New with this design: chunk size toward Gemini changes from 32 ms to 80 ms (or 40 ms if re-chunked). The docs I read did not state a required chunk size, so the first live test must check it.

## 8. Custom "Hey ULTRON" training (Phase H, not on the critical path)

From the official repository (docs/source; the notebook was read as raw JSON, partly summarized):
- Official automated training is **Linux only** (it depends on Piper); Windows and macOS are "not (yet) been tested". Plan: Google Colab as the primary route and WSL2 Ubuntu with Python 3.10 as the fallback. Native Windows training is not planned.
- Pipeline (`train.py`, three stages): `--generate_clips` (synthetic positives with Piper `en_US-libritts_r-medium`), `--augment_clips` (room impulse responses from `davidscripka/MIT_environmental_impulse_responses`, background audio from AudioSet and FMA), `--train_model`. Output `<output_dir>/<model_name>.onnx`.
- Negatives and validation: precomputed ACAV100M features (about 2000 h) and an 11 h validation feature set from `davidscripka/openwakeword_features`. The official target is under 0.5 false activations per hour with under 5% false rejects.
- Known doc inconsistencies: the notebook sets `n_samples` to 1000 while the README recommends several thousand; `target_accuracy` and `target_recall` are not read by `train.py`; dependency pins are old (TensorFlow 2.8.1, `onnx_tf` 1.10.0).
- Phase H deliverable: `docs/CUSTOM_WAKE_WORD_TRAINING.md` with pinned versions, the exact YAML, extra negative phrases ("hey electron", "hey ultra", "hey patron", plus "hey jarvis"), a check that Piper pronounces "Ultron" correctly, a Windows evaluation harness (record hours of ambient and TV audio, sweep thresholds, count activations per hour), and optionally a custom verifier model trained on your own recordings.
  Dataset and model licences must be checked before relying on the result for anything beyond personal use.

## 9. Dependency choices

| Area | Choice | Note |
| --- | --- | --- |
| Shell | Electron (current stable, pin at install), electron-builder with NSIS | Compared above |
| Web | Existing Next.js 16 with `output: "standalone"` | Static and symlink handling on Windows must be tested |
| Python | 3.12.10 (local) | `openwakeword==0.6.0`, `onnxruntime`, `numpy`, `sounddevice`, `websockets`, `pydantic>=2`, `pytest`, PyInstaller |
| Models | `hey_jarvis_v0.1.onnx`, `embedding_model.onnx`, `melspectrogram.onnx`, optional `silero_vad.onnx` | Official v0.5.1 release, SHA-256 pinned, bundled |
| Removed | `@picovoice/porcupine-web`, `@picovoice/web-voice-processor` | |

## 10. Risks (highest first)

1. **Echo.** The Python-owned microphone has no browser echo cancellation, and playback happens in the renderer. With speakers, ULTRON's own voice can reach the mic, which may trigger false barge-in or confuse turn detection. Mitigations, in the order I would try: headphones; measure first; a config switch `sessionCapture: "python" | "renderer"` where the renderer captures with `getUserMedia({ echoCancellation: true })` during a session while Python releases the mic (a clean handoff, but it needs a replacement for the removed 16 kHz capture code); or software echo cancellation fed with playback audio (heavy). **Decision for you:** accept Python-owned capture as the default and decide after the Phase G echo test.
2. **Wake accuracy for your voice.** Pretrained `hey_jarvis` is English, single-speaker. Needs real testing with your accent; the custom model is the real fix.
3. **Stale and inconsistent library.** openWakeWord's last release is February 2024 and its metadata disagrees with the repository (Python version, tflite vs ai-edge-litert). Pin exact versions and hashes; keep the model replaceable.
4. **Licence.** CC BY-NC-SA 4.0 pretrained models: personal use only.
5. **Always-on microphone.** Windows will show the microphone-in-use indicator all the time while listening is on. The tray toggle and a clear first-run explanation are required. Bluetooth headsets that change sample rate or disappear need device-loss handling.
6. **Packaging.** PyInstaller plus onnxruntime, scipy and scikit-learn may be large and can trigger antivirus warnings (unverified). We may install `openwakeword` without its training dependencies to shrink it, if inference does not import them.
7. **Next server inside Electron.** Standalone output needs `.next/static` and `public` copied in and may hit Windows symlink limits. The server needs `GEMINI_API_KEY` supplied from DPAPI-protected storage instead of a plain file.
8. **IPC risk from other local software** (see threat model above).
9. **Gemini behaviours still unverified live** (see section 7).
10. **Frontend coordination.** The frontend owns `src/contracts/voice.ts` and the components. I will not edit them; engine selection already goes through `createEngine("live")`.

## 11. Implementation sequence (gated)

| Phase | Work | Needs your approval first |
| --- | --- | --- |
| A | This proposal | Review and answer the decisions below |
| B | Remove Picovoice (packages, code, env, docs, tests). Add `voice-service` skeleton, `models/manifest.json`, hash-pinned model fetch script. Download the 4 model files (about 5.5 MB total). | Delete list above; Python venv + `pip install`; model download (names, sizes and URLs above) |
| C | Python services, IPC server, `docs/DESKTOP_IPC.md`, pytest suite with a fake microphone and fake model | |
| D | Electron shell: tray, hide-on-close, single instance, login item (opt-in), supervision, Next standalone | `npm install electron electron-builder` |
| E | `DesktopWakeWordClient` / `DesktopMicrophoneClient`, engine rewiring, contract tests updated | |
| F | Integration with the existing frontend through the contract only | Coordinate with the frontend session |
| G | Real-device tests on this Windows 11 machine (Realtek microphone array detected, local): capture, model load, "Hey Jarvis" detection, false activations, standby privacy, Gemini activation, interruption, return to standby, tray, close/minimize, startup, crash recovery, shutdown | Your microphone, `GEMINI_API_KEY`, a few minutes of speaking |
| H | `docs/CUSTOM_WAKE_WORD_TRAINING.md` and training harness | Colab / WSL2 access |

Mocked tests (fake microphone, fake wake model, fake sockets) and real-device tests will be reported separately, as in Phase 2.

## 12. Decisions needed before Phase B

1. Gemini session location: **A (renderer, recommended)** or B (Python).
2. Desktop shell: **Electron (recommended)** or Tauri.
3. Default session capture: **Python-owned** with the echo risk and the renderer-capture switch as a later fallback, or renderer-owned from the start.
4. Approve downloading the four official openWakeWord files from the v0.5.1 GitHub release and pinning their hashes.
5. Approve creating a Python 3.12 virtual environment and installing the pinned packages.
6. Confirm personal, non-commercial use is acceptable for the CC BY-NC-SA pretrained model.

## Status

| Phase | State |
| --- | --- |
| A | Done: proposal approved (Electron, renderer-owned Gemini, Python-owned microphone) |
| B | **Done 2026-12-01** (mocked and synthetic-audio tests only). Browser wake-word engine, its credential route, config, env vars, docs and tests removed; `voice-service/` created with a hash-pinned manifest, integrity-checked loading and the openWakeWord detector. Four official model files downloaded (5,493,428 bytes). Engine now reports wake word and microphone capture as unavailable until the desktop client exists (Phase E). See `voice-service/README.md`. |
| C | **Done 2026-12-02** (fake-microphone and real-loopback-socket tests): `MicrophoneService`, `AudioRouter`, `SessionBridge`, `DesktopIPCService`, `docs/DESKTOP_IPC.md`. Wake detection on real speech is not verified; see `docs/DESKTOP_IPC.md` section 16. |
| D to H | Not started |
