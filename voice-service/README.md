# ultron-voice

Local voice service for the ULTRON Windows desktop app. It owns the microphone, runs wake-word detection with
[openWakeWord](https://github.com/dscripka/openWakeWord) (ONNX Runtime, CPU) and talks to the UI over an authenticated loopback WebSocket.
It does **not** talk to Google; the renderer owns the Gemini Live session.

- IPC contract: [../docs/DESKTOP_IPC.md](../docs/DESKTOP_IPC.md)
- Design and phases: [../docs/DESKTOP_MIGRATION_PROPOSAL.md](../docs/DESKTOP_MIGRATION_PROPOSAL.md)

**Status (Phase C done):** hash-pinned models and detector, `MicrophoneService`, `AudioRouter`, `SessionBridge`, `DesktopIPCService`.
**Not built yet:** Electron shell and packaging (Phase D), the TypeScript desktop client (Phase E).
Nothing has been tested with a person saying the wake phrase: on this machine the microphone delivered near-silence (see "Real hardware").

## Setup (Windows, Python 3.12)

```powershell
cd voice-service
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install "openwakeword==0.6.0" onnxruntime numpy sounddevice websockets "pydantic>=2" pytest
py -3.12 scripts\fetch_models.py --cross-check     # downloads missing model files, verifies size and SHA-256
.\.venv\Scripts\python.exe -m pytest -q
```

`requirements.lock.txt` records the exact versions that were installed and tested (`pip freeze`).

## Run

From `voice-service`. The package is not installed into the venv, so set `PYTHONPATH` first.

```powershell
$env:PYTHONPATH = "src"
```

```powershell
.\.venv\Scripts\python.exe -m ultron_voice --dev
```

`--dev` prints a random secret to stderr and allows the origins `http://localhost:3000` and `http://127.0.0.1:3000`.
The port appears on stdout as `{"event":"listening","host":"127.0.0.1","port":NNNNN,...}`. The microphone is **not** opened until a client sends `wake.enable`,
`session.start` or `mic.test.start` (the wake word is off by default). Production launch (what Electron will do) writes one JSON line with the secret to stdin,
see `docs/DESKTOP_IPC.md` section 2. Stop with Ctrl+C, a `shutdown` command, or by closing stdin.

Real-hardware check (opens the real microphone for about 15 s, prints statistics only, stores nothing; refuses to run without the flag):

```powershell
.\.venv\Scripts\python.exe scripts\hardware_check.py --yes-open-microphone
```

## Modules (`src/ultron_voice/`)

| File | Role |
| --- | --- |
| `microphone.py` | `MicrophoneService`: sounddevice, 16 kHz mono, exact 40 ms frames, watchdog, device-loss recovery with backoff, silence detection, clean release. `SoundDeviceBackend` is the real backend; tests inject a fake |
| `router.py` | `AudioRouter`: `off` / `local-standby` / `activating` / `streaming`. The privacy boundary. Look-back ring buffer and bounded hold buffer |
| `bridge.py` | `SessionBridge`: wake-enabled state, microphone policy, wake to session transitions, timers, session end, shutdown |
| `ipc.py` | `DesktopIPCService`: authenticated loopback WebSocket, origin and host checks, validation, limits, audio backpressure |
| `protocol.py` | Message models, limits, error codes, binary audio frame format |
| `state_store.py` | Persisted settings (`%LOCALAPPDATA%\ULTRON\voice-service\state.json`) |
| `service.py`, `__main__.py` | Process bootstrap: secret on stdin, `listening` line on stdout, exit when stdin closes |
| `wakeword.py`, `manifest.py` | openWakeWord detector and the pinned model manifest |

## Models

`models/manifest.json` is the single source of truth: file names, sizes, SHA-256, and the selectable wake models.

| Model id | Phrase | File | Notes |
| --- | --- | --- | --- |
| `hey_jarvis` | "hey jarvis" | `hey_jarvis_v0.1.onnx` | Pretrained, official release v0.5.1, CC BY-NC-SA 4.0 (non-commercial) |

Feature models (`melspectrogram.onnx`, `embedding_model.onnx`) and the optional voice-activity model (`silero_vad.onnx`) come from the same release.
All four files were downloaded with `scripts/fetch_models.py`: HTTPS only, hosts allow-listed, size checked against the release metadata, then SHA-256 pinned.
GitHub reports no digest for these assets, so the hashes are trust-on-first-use over HTTPS. The model is refused at load time if any file differs from its pin.
`openwakeword.utils.download_models()` is not used because it does no integrity check.

**Swapping the model** (for example the future `hey_ultron`): add the file name to `files`, add an entry to `wakeModels`, run `fetch_models.py --pin` (or place
the file and pin it), then select it with `wake.configure {modelId}`. No code change.

## Behaviour worth knowing

- **Windows needs ONNX.** openWakeWord's default (`tflite`) is not installed on Windows; the loader always passes `inference_framework="onnx"`.
- **Start-up state is primed.** openWakeWord seeds its feature buffer with random noise on creation and on `reset()`. Measured on this machine: for the
  first second, scores on loud noise reached 0.43 and two identical runs differed by up to 0.1. The service feeds 3 s of silence after load and after every reset;
  afterwards results are identical between runs and noise peaks stay below 0.13.
- **False-positive guards:** threshold, 2 consecutive 80 ms frames, cooldown (default 2.5 s), block after a conversation, optional Silero gate.
- **Sensitivity:** the UI's 0 (strict) to 1 (sensitive) slider maps to threshold `0.9 - 0.8 * s`, so 0.5 gives the library's documented default of 0.5.
- **Cost:** about 1.3 ms of CPU per 40 ms of audio on this machine. Loading the model takes about 3 s. Resetting the detector after a conversation takes about 0.17 s on the event-loop thread.

## Tests

`python -m pytest -q` runs 203 tests in about 35 s.

| Kind | Files | What it proves |
| --- | --- | --- |
| Microphone service, fake backend | `test_microphone.py` | Open, re-blocking, release, device loss, watchdog, recovery schedule, denied, silent input, device list |
| Router, fake detector | `test_router.py` | Standby sends nothing, look-back, pre-roll order and bounds, hold overflow, end and reset |
| Bridge, fakes | `test_bridge.py` | Wake enable and persistence, mic ownership, wake to streaming, timeouts, mute, mic loss, configuration |
| Protocol and persistence | `test_protocol.py`, `test_state_store.py` | Frame layout, strict validation, saved state |
| IPC over a real loopback socket, fakes behind it | `test_ipc_security.py`, `test_ipc_protocol.py` | Authentication, origin, host, lockout, limits, takeover, audio delivery, backpressure, reconnect, shutdown |
| Entry point | `test_service.py` | Bootstrap parsing, real subprocess (stdin secret, dev mode, exit on stdin close), in-process run with the real model |
| Detector, fake model | `test_detector.py` | Threshold, consecutive frames, cooldown, chunking, reset |
| Manifest and integrity | `test_manifest.py` | Pinned hashes, tampering, truncation, bad manifests |
| Real model, **synthetic** audio | `test_model_real.py` | Pinned files load; silence, noise and tones never trigger; deterministic start-up; real-time speed |

Real-model tests skip, not fake, if the model files have not been downloaded.

## Real hardware (what was actually run)

`scripts/hardware_check.py` was run on this Windows 11 machine (Realtek microphone array).
**Passed:** open at 16 kHz mono, 640-sample frames at about 25 per second, clean release and re-open, real model loads in about 3 s, standby sent **0** audio frames over the socket,
`session.start` streamed about 24.5 frames per second with strictly increasing `seq`, `session.end` stopped it, `wake.disable` released the device.
**Failed: the signal.** Every Realtek path (MME, DirectSound, WASAPI) returned a peak of about 1 LSB (0.00003). A Bluetooth headset showed a little more (peak up to 0.001).
That points to the microphone, its mute state, its gain or Windows' microphone privacy setting, not the service. Windows opened the device **without an error**,
which is why the service flags five seconds of near-silence as `mic.silent`. Until the microphone delivers a real signal, wake detection on speech cannot be tested here.
WASAPI and WDM-KS devices rejected 16 kHz, so `devices.list` shows MME devices only.

## Informational: Windows text-to-speech through the model

`scripts/synthetic_check.py` scores WAV files. Run once on clips from the three Windows voices (not a hardware test and not a gate):

- "hey jarvis" in all 9 positive clips: peak score 0.998 to 0.999.
- Unrelated phrases: peaks 0.000 to 0.031.
- Near misses: "hey travis" 0.27 to 0.38, "hey service" 0.05 to 0.24, all under the 0.5 threshold.
- **The bare word "jarvis" triggers**, as the model's documentation warns. It is a known false-activation source for the temporary phrase.
