# ULTRON frontend <-> voice backend contract

The UI talks to exactly one object: a `VoiceEngine` (`src/contracts/voice.ts`).
The backend work (Gemini Live, local wake word, streaming audio, memory) plugs in
by implementing that interface. No UI change is needed.

```tsx
// src/app/page.tsx (server component): passes only a string, never an engine instance.
<AppShell engineKind={parseEngineKind(searchParams.engine)} />   // "live" (default) | "browser"
// AppShell (client) builds the engine with createEngine(kind) -> createLiveEngine() or BrowserFallbackEngine.
```

Engine instances hold the mic, sockets and audio contexts, so they cannot be passed from a server component.
Gemini Live is the default. The browser pipeline is selected only with `/?engine=browser` (Settings and
Integrations have buttons for it). It is never chosen automatically when Live is unconfigured.

## What the UI expects from an engine

| Need | Contract |
| --- | --- |
| Visual state | `getSnapshot().state`: `STANDBY, WAKE_DETECTED, LISTENING, THINKING, SPEAKING, INTERRUPTED, ERROR`. The core, state label, waveform and dock all derive from it. |
| Change notification | `subscribe(listener)` + `getSnapshot()` + `getServerSnapshot()` (React `useSyncExternalStore`). Snapshots must be immutable; replace the object on every change. |
| Transcripts | `onEvent`: `{type:"transcript", turnId, role, text, final}`. Interim (`final:false`) drives live captions; `final:true` appends to the conversation and memory log. |
| Errors / notices | `onEvent`: `{type:"error", error:{code,message,recoverable}, turnId?}` (also set `snapshot.error` and `state:"ERROR"` when the session is unusable), `{type:"notice", message}` for non-fatal info. |
| Mic + privacy | `snapshot.mic = {permission, capturing}`. `capturing` must be true **only** while audio is really being captured; it drives the privacy indicator. Release the device in `endSession()`. |
| Wake word | `capabilities.wakeWord`, `snapshot.wakeWord = {status, reason?, lastTriggeredAt?}`, `setWakeWordEnabled()`. Emit `{type:"wake"}` and go `WAKE_DETECTED` on a real detection. The UI never simulates detection; with `capabilities.wakeWord === false` the toggle is disabled and shows `wakeWord.reason`. |
| Audio visualisation | `getLevels()` (0..1, called every animation frame, keep it allocation-free) and `getSpectrum(source, out)` (fill 256 bins, return `false` if unavailable). |
| Voice settings | `configure(VoiceSettings)` is called on every change. Fields: provider (`engine`/`browser`/`elevenlabs`), voiceOutput, engineVoice (from `capabilities.engineVoices`), rate, pitch, volume, inputLanguage, wakeWord `{enabled, sensitivity 0..1, cooldownMs}`. |
| Controls | `startSession()` (user gesture), `endSession()`, `setMuted()`, `interrupt()`, `sendText()`, `preview()`/`stopPreview()` (Voice Studio), `testMic()`/`stopMicTest()`. |
| Capabilities | `capabilities` advertises `streamingAudio`, `voiceBargeIn`, `providers`, `engineVoices`, `speechInput`, `description`. The Integrations screen and Voice Studio render from it. |

## Mapping from `src/services/voice/live/*`

- `ConversationSessionService` phases -> `VoiceState`: connecting/listening -> `LISTENING`, thinking -> `THINKING`, speaking -> `SPEAKING`, interrupted -> `INTERRUPTED`, reconnecting -> keep the previous state and emit a `notice`.
- `WakeWordService` -> `snapshot.wakeWord` + `wake` events.
- `MicrophoneService` level/analyser -> `getLevels()` / `getSpectrum("input")`.
- Playback analyser -> `getLevels().output` / `getSpectrum("output")`.
- `GET /api/voice/config` (`VoiceConfigResponse`, Gemini Live availability and voices only) -> `capabilities.streamingAudio` / `engineVoices`. Wake-word availability and reason come from the local desktop voice service, not from this route.

## Untouched by the frontend

`/api/chat`, `/api/speech`, `/api/health`, `/api/voice/*`, everything under `src/lib/` and `src/services/voice/live/`.
The fallback engine only calls `/api/chat` and `/api/speech` exactly as before.
