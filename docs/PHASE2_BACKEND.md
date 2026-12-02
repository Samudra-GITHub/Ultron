# Phase 2 backend: Gemini Live

Status: implemented and tested with mocks. **Nothing here has been run against real credentials, a real microphone, or a real Gemini
Live session.** The audit in [PHASE2_AUDIT.md](PHASE2_AUDIT.md) lists what was verified from documentation, SDK source and mocked tests.
Wake-word detection and microphone capture are moving to the local desktop voice service; see
[DESKTOP_MIGRATION_PROPOSAL.md](DESKTOP_MIGRATION_PROPOSAL.md). Until that client is connected (Phase E) the engine reports wake word and
microphone capture as unavailable instead of faking them.

## Flow

```
desktop voice service (Python)                  renderer (this code)                     Gemini
 mic -> wake model (standby, nothing leaves)
 wake detected  ---- IPC: wake event ----->     GeminiLiveEngine
 pre-roll audio ---- IPC: PCM frames ------>      token  <-- POST /api/voice/token (local Next server)
                                                  GeminiLiveService  <== WSS, ephemeral token ==>  Live API
                                                  playback (Web Audio)
```

Native audio-to-audio: no speech-to-text, LLM, text-to-speech pipeline. Gemini receives raw 16 kHz PCM and returns 24 kHz PCM.

## Services (`src/services/voice/live/`)

| Service | Responsibility |
| --- | --- |
| `MicrophoneService` | Frame fan-out and permission mapping. The frame source is injected; with no desktop service it reports `mic-unsupported`. |
| `WakeWordService` | Detection state (enable, pause, cooldown, sensitivity). The detector is injected; with no desktop service it reports `wake-word-unavailable`. |
| `AudioStreamingService` | Capture gate and pre-roll, speech-activity detector, 24 kHz playback queue with instant flush and analyser. |
| `GeminiLiveService` | One Live WebSocket. Typed events, resume handles, connect timeout. |
| `ConversationSessionService` | State machine, barge-in, idle / no-speech / thinking timers, goodbye tool, reconnect. |
| `ConversationMemoryService` | Finalized transcript shared by voice and typed turns. `MemoryStore` is the seam for later persistence. |
| `GeminiLiveEngine` | Implements `VoiceEngine` (`src/contracts/voice.ts`). Selected through `createEngine("live")`. |

Server: `POST /api/voice/token` (mints single-use ephemeral tokens) and `GET /api/voice/config` (Gemini Live availability and voices).

## Security

- The permanent Gemini key stays on the server. The browser receives a single-use token (60 s to start a session, 30 min lifetime).
  Model, voice, system prompt and tools are locked into it with a field mask; `sessionResumption` is intentionally left unlocked so the client can resume.
- `/api/voice/*` rejects cross-site and same-site browser requests (`Sec-Fetch-Site`, `Origin`). That is CSRF-style protection, not authentication.
  The app has no sign-in. Token minting is rate-limited (10 per minute per client, in memory, per instance).
- In standby no audio reaches Gemini: no socket exists until a wake detection or an explicit session start.

## Configuration

`GEMINI_API_KEY` (required), `GEMINI_LIVE_MODEL` (default `gemini-3.8-live`), `GEMINI_LIVE_API_VERSION` (default `v1beta`),
`GEMINI_LIVE_VOICES`, `GEMINI_LIVE_END_TOOL`, `GEMINI_LIVE_RESUME`. See `.env.example`.

## ElevenLabs

Optional provider for typed replies and Voice Studio previews (`/api/speech`, unchanged). It is not part of the Live pipeline: native audio
models return audio only, so there is no text to send to a TTS service.

## Test status

`npm test` (179 tests). All automated tests are mocked: fake frame source, fake wake detector, fake Gemini socket, fake `AudioContext`. They prove logic
and wiring. Two tests run the real `@google/genai` SDK against a mocked network to check exactly what is sent when minting a token and connecting.

Not verified, requires real credentials or hardware: live Gemini connection with a minted token, the model name and API version, field-mask
enforcement, session resumption, barge-in with speakers, goodbye function call, 10+ minute sessions and forced network drops, native-voice preview.
The wake-word, microphone and desktop checks are tracked in Phase G of the migration proposal.

## Known risks

1. Model `gemini-3.8-live` and API version `v1beta` come from Google's docs, not from a live call.
2. If the server ignores the resume handle the session would restart without context and cannot be detected. `GEMINI_LIVE_RESUME=false` switches to fresh token plus transcript re-seed.
3. Chunk size toward Gemini will become 80 ms (or 40 ms re-chunked) when audio comes from the desktop service; the docs read did not state a required size.
4. Echo: playback in the renderer and capture in a separate process means no browser echo cancellation. See risk 1 in the migration proposal.
5. Conversation memory lasts for the page's lifetime. A new wake-word session does not recall earlier sessions.
