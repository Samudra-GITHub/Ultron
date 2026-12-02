# ULTRON status report

> Dated snapshot, written before publication. Test counts, commit state and open items below may be out of date; see the root [README](../README.md).

Date: 2026-12-02. Branch at the time of writing: `feat/ultron-ui`.
This report covers the whole project as seen from the backend session. The frontend session keeps its own report in `docs/FRONTEND_REPORT.md`.

## 1. Summary

ULTRON is a personal AI voice assistant: a Next.js app with a Gemini brain, optional ElevenLabs voices, and a planned Windows desktop shell that listens locally for a wake phrase and then holds a spoken conversation through Gemini Live.

| Area | State |
| --- | --- |
| Phase 1: app foundation, Gemini chat, ElevenLabs speech | Built and tested with mocks. Never run with real API keys. |
| Phase 2: Gemini Live engine (browser side), token server | Built and tested with mocks. Never run against live Gemini. |
| Phase 2 audit | Done. Found and fixed one lock-semantics defect and four engine bugs. |
| Platform decision: Windows desktop, openWakeWord, Picovoice removed | Proposal written and approved. |
| Phase B: remove Picovoice, add the Python voice service core | Done (mocked and synthetic-audio tests only). |
| Phase C: microphone service, audio router, IPC service | **Done 2026-12-02** after this report. See `docs/DESKTOP_IPC.md` and `voice-service/README.md`. |
| Phases D to H: Electron shell, desktop client, frontend integration, real-device tests, custom "Hey ULTRON" model | Not started. |
| Anything verified on a real microphone, with real wake-word speech, or against live Gemini | **None.** |

Latest checks (re-run on 2026-12-02): `tsc` clean, `eslint` clean, 179 Vitest tests pass in 12 files, Next.js production build passes, 52 Python tests pass.
Nothing has been committed beyond the baseline commit `104697a`. All work is uncommitted on `feat/ultron-ui`, mixed with the frontend session's files.

## 2. What exists

### Phase 1: foundation (done earlier)
- Next.js 16, React 19, TypeScript strict, Tailwind 4, Zod validation.
- `POST /api/chat`: Gemini text chat (`gemini-2.5-flash`) with an English and Hinglish persona. Maps rate limits, auth failures and empty replies to clear errors.
- `POST /api/speech`: ElevenLabs text to speech, streamed back as audio.
- `GET /api/health`: reports which keys are configured, never their values.
- `.env.example`, `.gitignore` protecting `.env.local`, README, 20 tests for validation and API behaviour.
- The original Phase 1 interface was replaced by the frontend session's redesign. The routes are unchanged.

### Phase 2: Gemini Live backend (browser side)
Code in `src/services/voice/live/`, server routes in `src/app/api/voice/`.
- **`/api/voice/token`**: mints single-use ephemeral Gemini tokens so the permanent key never reaches the browser. Token lifetime 30 minutes, 60 seconds to start a session. Model, voice, system prompt and tools are locked into it with a field mask. Same-origin and rate limited (10 per minute per client, in memory).
- **`/api/voice/config`**: reports Gemini Live availability and voices only.
- **Services:** `GeminiLiveService` (one WebSocket), `ConversationSessionService` (state machine, barge-in, idle and no-speech timeouts, spoken goodbye, reconnect with resume handle or fresh token), `AudioStreamingService` (capture gate, pre-roll buffer, 24 kHz playback with instant flush), `ConversationMemoryService`, `MicrophoneService` and `WakeWordService` (seams that wait for the desktop client), and `GeminiLiveEngine`.
- `GeminiLiveEngine` implements the frontend's `VoiceEngine` contract (`src/contracts/voice.ts`) and is the default engine in the UI. Until the desktop client exists it honestly reports wake word and microphone capture as unavailable.
- ElevenLabs stays as an optional provider for typed replies and previews. It is not part of the Live audio path because native-audio models return audio only.

### Phase 2 audit (`docs/PHASE2_AUDIT.md`)
- Confirmed from Google's docs: `gemini-3.8-live` is an official model; `v1beta` is the correct API version for ephemeral tokens (the "v1alpha only" text is a stale SDK warning).
- **Defect fixed:** tokens were created without a field mask, which per the API reference makes the server ignore the client's whole setup, so the resume handle could never be sent. The token now locks exactly the intended fields and leaves `sessionResumption` free. A test using the real SDK checks the request on the wire.
- **Four engine bugs fixed:** the mic stayed closed after mute-then-end-session; ending a session while the permission prompt was open still started it; React StrictMode's init, dispose, init sequence disabled wake events; Voice Studio's cleanup cut off a live conversation.
- Added: `GEMINI_LIVE_RESUME` switch, goodbye tool disabled for the extended-thinking model, `same-site` requests rejected.
- **Disclosure:** one of my test drafts accidentally opened a real WebSocket to Google with the dummy token `auth_tokens/abc123`. Google rejected it. No real credential or user data was sent. The test now mocks the socket and no test touches the network.

### Platform migration and Phase B
- Decision (approved): Windows desktop app. Electron shell running the existing Next.js server. A local Python service owns the microphone and runs openWakeWord. The renderer keeps the Gemini session. Full plan, comparison of Electron and Tauri, IPC security design, risks and phases: `docs/DESKTOP_MIGRATION_PROPOSAL.md`.
- **Picovoice removed completely:** both npm packages, the wake-word code, the key endpoint, config, env variables, tests and documentation (the migration proposal still names it as the thing being replaced). Deleted files are backed up in `%TEMP%\ultron-phaseB-backup`.
- **`voice-service/` (Python 3.12):**
  - `models/manifest.json` with file sizes, SHA-256 pins and the selectable wake models. A future `hey_ultron` model is a manifest entry, not a code change.
  - Four official openWakeWord v0.5.1 files downloaded with your approval (5,493,428 bytes): `hey_jarvis_v0.1.onnx`, `embedding_model.onnx`, `melspectrogram.onnx`, `silero_vad.onnx`. Sizes match GitHub's release metadata. GitHub reports no digests for these assets, so the hashes are trust-on-first-use over HTTPS.
  - `scripts/fetch_models.py` (HTTPS only, allow-listed hosts, size and hash checks; replaces the library's unchecked downloader).
  - `WakeWordDetector`: threshold, two consecutive 80 ms frames, cooldown, block after a conversation, optional Silero gate, ONNX forced for Windows, sensitivity slider mapped to threshold.
  - The loader refuses any model file that differs from its pinned hash.
  - Exact dependency versions in `requirements.lock.txt`.

## 3. Findings worth remembering

1. **openWakeWord starts in a random state.** It fills its feature buffer with embeddings of random noise on creation and reset. Measured here: scores on loud noise reached 0.43 in the first second, and identical runs differed by up to 0.1. The service now feeds 3 seconds of silence after load and after every reset; afterwards results are identical between runs and noise peaks stay below 0.13.
2. **Synthetic-voice check (informational, not a hardware test).** Windows' three built-in voices saying "hey jarvis" scored 0.998 to 0.999 in all 9 clips. Unrelated phrases scored under 0.04. "Hey travis" reached 0.27 to 0.38 (under the 0.5 threshold but close). **The bare word "jarvis" triggers**, as the model's own docs warn, so it is a known false-activation source.
3. The openWakeWord pretrained models are CC BY-NC-SA 4.0 (non-commercial), English only, and the Jarvis positives came from one American-accent speaker.
4. openWakeWord's last release is February 2024 and its package metadata disagrees with its repository; versions and hashes are pinned for that reason.
5. Audio device listing works on this machine: PortAudio finds the Realtek microphone array and accepts 16 kHz mono 16-bit input settings (the device was not opened).

## 4. Test status

| Suite | Count | What it is |
| --- | --- | --- |
| Vitest (TypeScript) | 179 in 12 files | All mocked: fake microphone source, fake wake detector, fake Gemini socket, fake `AudioContext`. Two tests run the real `@google/genai` SDK against a mocked network to check exactly what is sent when minting a token and connecting. Includes the frontend session's tests. |
| pytest (Python) | 52 | Detector logic with a fake model; manifest and tamper checks; the **real** openWakeWord model with ONNX Runtime on **synthetic** audio (silence, noise, tones). |

**Not verified, because it needs real credentials or hardware:**
- Any live Gemini connection: model name, API version, field-mask enforcement, session resumption, 80 ms audio chunks, barge-in, goodbye tool, sessions over 10 minutes, forced network drops.
- "Hey Jarvis" spoken by a person into the real microphone, false activations in a real room, accuracy for your accent.
- Echo: with speakers, ULTRON's voice may reach the microphone because capture will happen in Python and playback in the browser.
- Everything desktop: tray, hide on close, start with Windows, service crash recovery, clean shutdown.

## 5. Known risks (highest first)

1. Echo and false barge-in with a Python-owned microphone. A config switch for renderer-owned capture is planned as the fallback.
2. Wake accuracy for your voice with the pretrained English model; the custom model is the real fix.
3. A stale wake-word library with inconsistent metadata.
4. Non-commercial licence on the pretrained models.
5. Always-on microphone: Windows will show the mic-in-use indicator while listening is on.
6. Packaging size and antivirus behaviour of a PyInstaller bundle (unverified).
7. The Next.js server inside Electron: standalone output on Windows and storing `GEMINI_API_KEY` safely.
8. The app has no sign-in. The cross-site checks and rate limit are not authentication.
9. Gemini behaviours listed in section 4 remain unverified.

## 6. Credentials and files

- Needed now: `GEMINI_API_KEY` in `.env.local` (not yet provided).
- Optional: `ELEVENLABS_API_KEY` and `ELEVENLABS_VOICE_ID`.
- No wake-word credential is needed. The four model files are already downloaded and pinned.
- Later, for the custom model: access to Google Colab (or WSL2) for training.

## 7. What is next

1. **Phase C:** Python `MicrophoneService` (sounddevice, 16 kHz, device-loss recovery, real release), `AudioRouter` (standby versus capture, pre-roll), `SessionBridge`, `DesktopIPCService` (authenticated loopback WebSocket, strict validation), and `docs/DESKTOP_IPC.md`. Tested with fakes first.
2. Phase D: Electron shell (tray, hide on close, single instance, opt-in start with Windows, process supervision).
3. Phase E: TypeScript desktop clients that replace the two seams, keeping the `VoiceEngine` contract.
4. Phase F: integration with the frontend through the contract only.
5. Phase G: real-device tests on this Windows 11 machine, reported separately from mocked tests.
6. Phase H: "Hey ULTRON" training guide and evaluation harness.
7. Housekeeping: commit the work in logical pieces. Phase 3 (memory, Calendar, YouTube) is not started.

## 8. Documents

| File | Purpose |
| --- | --- |
| `docs/STATUS_REPORT.md` | This report |
| `docs/DESKTOP_MIGRATION_PROPOSAL.md` | Approved architecture, decisions, risks, phase plan and status |
| `docs/PHASE2_BACKEND.md` | Gemini Live backend |
| `docs/PHASE2_AUDIT.md` | Audit findings and fixes |
| `docs/FRONTEND_CONTRACT.md`, `docs/FRONTEND_REPORT.md` | Frontend session's contract and report |
| `voice-service/README.md` | Python service setup, models, tests, synthetic check |
| `README.md` | Project overview |
