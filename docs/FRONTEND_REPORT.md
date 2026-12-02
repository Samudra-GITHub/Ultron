# ULTRON frontend: progress report

> Dated snapshot, written before publication. Parts are superseded (for example, the browser wake word was removed and the backend is now committed); see the root [README](../README.md).

Branch: `feat/ultron-ui` (nothing merged into `main`). Date: 2026-12-02.
Scope of this session: the frontend only. Backend, wake word, Gemini Live and the desktop shell belong to the other session.

## 1. Where we are

| Item | Status |
| --- | --- |
| Git | Baseline of the original app committed on `main` (`104697a`). The frontend redesign is committed on `feat/ultron-ui`. The backend session's files are still uncommitted. |
| Cinematic UI redesign | Done and checked in the dev server. |
| Frontend/backend contract (`src/contracts/voice.ts`) | Done. `GeminiLiveEngine` implements it. |
| Gemini Live wired in as the default engine | Done. Browser fallback only with `?engine=browser`. |
| Review issues (interrupt, reduced motion, privacy text) | Fixed and tested. |
| Windows desktop preparation | **Inspection only.** Waiting for the backend IPC contract. |
| Verified with real mic, wake word, Gemini Live audio | **No.** None of it has been tested on real hardware or with real credentials. |

Latest checks: `tsc` clean, `eslint` clean, 179 tests pass (12 files), production build passes.

## 2. What was built

**Design.** Background `#08090D`, primary `#FF3046`, restrained cyan, graphite surfaces, glass panels. Fonts: Space Grotesk, Inter, JetBrains Mono. Framer Motion for transitions. CSS and SVG for the core.

**Core.** Layered SVG: tick ring, cyan arcs, node ring, red band, hexagon, three particle bands and the energy orb. Rotation, scale and parallax run in one `requestAnimationFrame` loop without React re-renders. It reacts to all seven states and to real mic and playback levels. Reduced motion shows a static pose where state is shown by light and colour.

**Screens.**
- Command: state readout, core, live waveform, mute / start / interrupt / end, wake-word control, mic indicator with privacy popover, transcript rail (desktop) and drawer (mobile), text composer.
- Memory: local log with search, filters, pin, copy, delete, export, clear.
- Voice Studio: mic test, recognition language, provider (system / ElevenLabs / engine native), voice, volume, speed, pitch, test phrase, wake-word sensitivity and cooldown.
- Integrations: live status of Gemini, ElevenLabs, voice engine, wake word, speech recognition and microphone.
- Settings: engine switch, motion, particle density, parallax, transcripts, export and reset.
- Floating dock for navigation, toasts for errors and notices.

**Architecture.**
- `VoiceEngine` interface: state, snapshot, events, session controls, levels, mic test, preview.
- `BrowserFallbackEngine`: Web Speech recognition, `/api/chat`, ElevenLabs or system voices. Turn-based, no wake word.
- `createEngine("live" | "browser")`, built on the client because engine instances cannot cross the server/client boundary.
- Settings and memory stored locally with defensive parsing.
- Truthfulness helpers: `src/contracts/verification.ts` (features labelled "unverified" until tested on hardware), `src/state/privacy.ts` (privacy text built from real capabilities), `src/state/primary-action.ts`.

## 3. Review findings fixed

1. A typed reply could not be stopped (the button said "Start session"). Fixed: busy states win.
2. The reduced-motion core ignored state changes. Fixed: the effect re-runs on state.
3. Privacy text was hard-coded for the browser pipeline. Fixed: built from engine capabilities.
4. The wake toggle showed the saved preference instead of the engine's real status. Fixed.
5. React Strict Mode could break the backend engine's wake listeners on remount. Fixed with a deferred dispose.
6. A cancelled system-voice reply could hang the turn forever. Fixed.

## 4. Tests

- `tests/frontend-state.test.ts`: settings validation, memory operations.
- `tests/browser-engine.test.ts`: typed turns and error mapping.
- `tests/engine-integration.test.ts` (28 tests): engine selection, contract conformance for both engines, start / mute / interrupt / end, typed-reply interrupt, blocked mic, fatal recognizer error, restart-loop guard, missing Live config, unreachable server, failed turn, primary-action table, privacy text.
- All mocked. They prove wiring and state logic, not real audio behaviour.

## 5. Windows desktop: findings so far

The backend session's `docs/DESKTOP_MIGRATION_PROPOSAL.md` proposes Electron or Tauri, a Python voice service with openWakeWord, and local IPC. No desktop code exists yet.

**Frontend changes needed (after the IPC contract):**
- A third engine, `DesktopVoiceEngine`, plus its engine kind in `createEngine` and the Settings switch.
- Wake phrase read from the engine (currently "Hey ULTRON" is hard-coded in 5 places; the interim phrase is "Hey Jarvis").
- No browser microphone access in desktop mode. Mic test and "Grant access" become service commands or are hidden.
- A service-connection status (connecting / disconnected / error) with retry, and disabled controls when it is down.
- Five privacy states: local standby, Gemini streaming, mic unavailable, service disconnected, conversation ended.
- Small-window layout check, tray-minimize catch-up, and cached levels from IPC (about 30 Hz).

**Proposed additions to the contract (not applied, for the backend session to confirm):** `snapshot.service`, `mic.owner` and `mic.deviceName`, `wakeWord.phrase` and `wakeWord.engine`, `snapshot.audioRoute`, `session-ended` and `lifecycle` events, `micTest` and `voicePreview` capability flags.

**Conflicts to settle with the backend:**
1. Two wake-word stacks: browser Porcupine today, Python openWakeWord planned.
2. Two Gemini Live paths: browser ephemeral tokens vs the Python service holding the key.
3. Two possible microphone owners.
4. Next.js packaging: the page is now dynamic, so a static export will not work, and the API routes need a Node server.
5. Local socket security: bind to 127.0.0.1, check Origin, per-launch secret.
6. Who persists the "wake word enabled" setting.

## 6. Limitations and blockers

- Not tested with a real microphone, a Gemini key or a Picovoice/openWakeWord setup. Chrome blocks the mic in the preview pane. Wake word, Live audio, barge-in and the mic indicator are all unverified.
- The fallback engine is turn-based with no voice barge-in, and Chrome may send speech audio to its own cloud service. The privacy popover says so.
- System voices expose no audio stream, so their output meter follows word timing.
- Memory is a browser-local log. Durable memory belongs to the backend.
- Figma reference was never inspected (file access error). The design follows the written brief.
- Mobile layout was checked only partly (the emulated viewport reported a different width).
- Only the frontend files are committed. The backend files (including `src/services/voice/live`, which `create-engine.ts` imports) are not, so the frontend commit does not build on its own.

## 7. Next steps

1. Backend session publishes the IPC contract and answers the six conflicts.
2. Agree the additions to `src/contracts/voice.ts`.
3. Build `DesktopVoiceEngine`, the service-status UI and the five privacy states, with tests.
4. Real-hardware verification, then flip the flags in `src/contracts/verification.ts`.
5. No merge into `main` without approval.
