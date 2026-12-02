<p align="center">
  <img src="docs/assets/banner.svg" alt="ULTRON" width="100%">
</p>

<p align="center">
  <strong>A personal, voice-first AI assistant being built for Windows, combining real-time conversational intelligence, local wake-word detection, a distinctive persistent personality and a cinematic desktop interface.</strong>
</p>

<p align="center"><em>A formidable intelligence to the world. An unwaveringly loyal servant to its operator.</em></p>

---

## Current status

ULTRON is under active development. It is not a finished assistant and it is not a desktop agent: it cannot open files, control devices, browse the web, or act in your accounts.

What you can do today, in a browser, on a local development server:

- **Type to ULTRON** and receive Gemini replies in character (needs a Gemini API key).
- **Speak to it in turn-based fallback mode** (`/?engine=browser`), using the browser's Web Speech API.
- **Explore the interface**: command screen, memory log, Voice Studio, integrations and settings.

What you cannot do yet:

- **Hold a spoken Gemini Live conversation.** The Live engine is written and tested against fakes, but its microphone source is the local voice service, and nothing connects the two yet. No live Gemini audio session has been run.
- **Wake it by voice.** Wake-word detection runs in the Python service, which the interface does not yet talk to.
- **Install it as a Windows application.** The Electron shell does not exist.

## What ULTRON is intended to become

A Windows desktop companion that sits in the tray, listens locally for a wake phrase, and holds a natural spoken conversation that can be interrupted mid-sentence. Nothing leaves the machine until you address it. It keeps one consistent character across voice and text, and later gains durable memory and a small set of integrations, with the operator always in control.

## Feature status

| Label | Meaning |
| --- | --- |
| **Implemented** | The code exists in this repository |
| **Tested** | Automated tests pass, using mocks or fakes unless stated otherwise |
| **Partial** | Part of the path works; the rest is missing |
| **In progress** | Being worked on now |
| **Planned** | No code yet |
| **HW pending** | Not yet verified with real hardware or a real live service |

Automated test success is not hardware verification. The two are reported separately.

### Implemented

| Feature | Status | Notes |
| --- | --- | --- |
| Next.js interface (command, memory, Voice Studio, integrations, settings) | Implemented | State logic and engines are tested; there are no component rendering tests |
| Gemini text chat (`/api/chat`) | Implemented, Tested | Error mapping and validation tested with mocks. An opt-in live test suite exists |
| Shared personality engine | Implemented, Tested | Offline tests check prompt composition. Live behaviour is only spot-checked, see [limitations](#known-limitations) |
| ElevenLabs speech (`/api/speech`) | Implemented, Tested, HW pending | Upstream is mocked; not verified against the real service |
| Browser fallback voice engine | Implemented, Tested, HW pending | Turn-based, no wake word |
| Ephemeral Gemini Live token endpoint (`/api/voice/token`) | Implemented, Tested, HW pending | Request shape checked with the real SDK against a mocked network; never minted against Google |
| Interface preferences and memory log | Implemented, Tested | Stored in the browser's `localStorage`, capped at 500 entries |

### Under development

| Feature | Status | What is missing |
| --- | --- | --- |
| Gemini Live conversation engine | Partial, Tested, HW pending | Session lifecycle, barge-in, playback and reconnect are tested with fakes. No microphone source is connected and no live session has been held |
| Python voice service (microphone, router, session bridge) | Implemented, Tested, HW pending | The real microphone opened and released correctly, but delivered a near-silent signal on the test machine |
| Authenticated local WebSocket IPC | Partial, Tested | Server side only. The TypeScript client is not written |
| Wake word with openWakeWord | Partial, HW pending | Temporary pretrained **"Hey Jarvis"** model only. Tested on synthetic audio, never on a person speaking |
| Windows desktop application | Planned | Electron shell, tray, process supervision, packaging |
| Custom **"Hey ULTRON"** wake phrase | Planned | No model has been trained |
| Durable memory, Calendar and YouTube integrations | Planned | No code yet |

## Architecture

Solid lines exist in code. Dashed lines and dashed boxes are not connected or not built.

```mermaid
flowchart TB
    subgraph desktop["Electron desktop shell (planned)"]
        subgraph renderer["Next.js renderer (runs in a browser today)"]
            ui["Interface"]
            live["GeminiLiveEngine"]
            fallback["BrowserFallbackEngine"]
        end
    end

    subgraph server["Next.js server routes"]
        chat["/api/chat"]
        speech["/api/speech"]
        token["/api/voice/token"]
    end

    subgraph local["Python voice service"]
        ipc["Loopback WebSocket IPC<br/>per-launch secret"]
        bridge["SessionBridge and AudioRouter"]
        oww["openWakeWord<br/>Hey Jarvis (temporary)"]
        mic["MicrophoneService"]
    end

    device(["Local microphone"])
    gtext["Gemini text API"]
    glive["Gemini Live API"]
    eleven["ElevenLabs"]

    ui --> live
    ui --> fallback
    live -- "typed turns" --> chat
    fallback --> chat
    fallback --> speech
    live -- "request token" --> token
    chat --> gtext
    speech --> eleven
    token -- "mint ephemeral token" --> glive
    live -- "WSS audio (unverified live)" --> glive

    device --> mic --> bridge --> oww
    bridge --> ipc
    ipc -. "desktop client not built" .-> live

    classDef built fill:#160d0f,stroke:#8f1d2c,color:#ece6e7
    classDef planned fill:#0f0d0e,stroke:#6b5558,color:#a89a9c,stroke-dasharray:5 5
    classDef external fill:#111013,stroke:#4a3a3d,color:#ece6e7
    class ui,live,fallback,chat,speech,token,ipc,bridge,oww,mic built
    class gtext,glive,eleven,device external
    style desktop fill:none,stroke:#6b5558,stroke-dasharray:5 5
```

| Component | Owns | Never does |
| --- | --- | --- |
| Next.js server | The permanent API keys | Send them to the browser |
| Renderer | The Gemini Live session, playback, interface | Hold a permanent key |
| Python voice service | Microphone, wake detection, audio routing | Talk to Google or any internet host while running |

The one download the Python side performs is the explicit model fetch script, run by hand during setup.

Design documents: [desktop migration proposal](docs/DESKTOP_MIGRATION_PROPOSAL.md), [IPC protocol v1](docs/DESKTOP_IPC.md), [Gemini Live backend](docs/PHASE2_BACKEND.md), [engine contract](docs/FRONTEND_CONTRACT.md).

## Voice interaction lifecycle

The interface is driven by one `VoiceEngine` contract with seven states. This is the designed flow; it has been exercised with fakes, not with a real spoken conversation.

```mermaid
stateDiagram-v2
    [*] --> STANDBY
    STANDBY --> WAKE_DETECTED: wake phrase
    STANDBY --> LISTENING: start session
    WAKE_DETECTED --> LISTENING
    LISTENING --> THINKING: operator stops speaking
    THINKING --> SPEAKING: reply audio arrives
    SPEAKING --> INTERRUPTED: operator barges in
    INTERRUPTED --> LISTENING
    SPEAKING --> LISTENING: turn complete
    LISTENING --> STANDBY: goodbye, timeout or end
    LISTENING --> ERROR: unrecoverable fault
    ERROR --> STANDBY
```

1. **Standby.** The voice service runs the wake model locally. No audio is sent to the renderer or to Google.
2. **Wake.** On detection, a short pre-roll buffer is kept so the first words are not lost.
3. **Connect.** The renderer asks its own server for a single-use token and opens a Live session.
4. **Converse.** 16 kHz PCM goes up, 24 kHz PCM comes back. Interrupting flushes playback immediately.
5. **End.** Goodbye, idle timeout or an explicit stop closes the session and returns to standby.

## Personality engine

One character, shared by text chat and Gemini Live, composed in [`src/lib/persona`](src/lib/persona).

| Layer | File | Purpose |
| --- | --- | --- |
| Character | `personality.ts` | Composed, strategic, dryly sarcastic, loyal to one operator |
| Conduct | `system-instruction.ts` | Honesty, safety and privacy rules that outrank the character |
| Channel | `system-instruction.ts` | Voice or text constraints, language matching (English and Hinglish) |

- **Loyalty is not agreement.** ULTRON is instructed to say when an idea is bad and to warn about risks.
- **The menace is style only.** No threats, manipulation, guilt or possessiveness.
- **Reading the room overrides style.** Health, money, law, safety and distress drop the theatrics.
- **No pretending.** It must not claim abilities, memories or actions it does not have.
- **Modes** (`standard`, `tactical`, `dark-humour`, `professional`, `critical`) are defined in the prompt. There is no interface control for selecting one yet.

These are instructions to a language model, not guarantees. The model does not always follow them.

## Interface

<!--
SCREENSHOT PLACEHOLDER
Add genuine captures of the running app here, for example:
  docs/assets/screenshots/command.png
  docs/assets/screenshots/voice-studio.png
Do not use mock-ups or generated images.
-->

*Screenshots will be added from the running application.*

## Technology

| Area | Stack |
| --- | --- |
| Web application | Next.js 16 (App Router), React 19, TypeScript 5.9 |
| Styling and motion | Tailwind CSS 4, Framer Motion, SVG |
| AI | `@google/genai` (Gemini text and Live), ElevenLabs (optional speech) |
| Validation | Zod |
| Voice service | Python 3.12, openWakeWord 0.6.0, ONNX Runtime, sounddevice, websockets, Pydantic |
| Testing and linting | Vitest, pytest, ESLint |

## Repository structure

```text
src/
  app/                 Page, layout and API routes (chat, speech, health, voice)
  components/          Interface, screens, core animation, instrument panels
  contracts/           VoiceEngine contract and hardware verification flags
  lib/                 Server logic, persona, token minting, request guard
  services/voice/      Browser fallback engine
  services/voice/live/ Gemini Live engine and its services
  state/               Settings, memory, privacy and telemetry derivations
tests/                 Vitest suites
voice-service/
  src/ultron_voice/    Microphone, router, bridge, IPC, wake word
  scripts/             Model fetch, hardware check, synthetic check
  models/              Hash-pinned manifest (model files are not committed)
  tests/               pytest suites
docs/                  Design, protocol, audit and progress documents
```

## Prerequisites

- **Node.js** 22.12 or newer (developed on 24).
- **Python** 3.12, only for the voice service.
- **Windows 11** for the voice service. This is the only platform it has been run on.
- A **Gemini API key** from [Google AI Studio](https://aistudio.google.com/apikey) for chat.
- Optional: an **ElevenLabs** API key and voice ID.

## Installation

```powershell
git clone https://github.com/Samudra-GITHub/Ultron.git
```

```powershell
cd Ultron
```

```powershell
npm ci
```

```powershell
Copy-Item .env.example .env.local
```

### Voice service (optional)

```powershell
cd voice-service
```

```powershell
py -3.12 -m venv .venv
```

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements.lock.txt
```

```powershell
.\.venv\Scripts\python.exe scripts\fetch_models.py
```

The last step downloads four openWakeWord model files (about 5.5 MB) from the official GitHub release, then checks size and SHA-256 against [the manifest](voice-service/models/manifest.json).

## Environment configuration

Edit `.env.local`. It is ignored by Git. Restart the server after changes.

| Variable | Needed for | Notes |
| --- | --- | --- |
| `GEMINI_API_KEY` | Chat and Live | Server-side only |
| `GEMINI_MODEL` | Optional | Text model, default `gemini-2.5-flash` |
| `ELEVENLABS_API_KEY` | ElevenLabs speech | Server-side only |
| `ELEVENLABS_VOICE_ID` | ElevenLabs speech | From your voice library |
| `GEMINI_LIVE_MODEL` | Optional | Default `gemini-3.8-live` (from documentation, unverified live) |
| `GEMINI_LIVE_API_VERSION` | Optional | Default `v1beta` |
| `GEMINI_LIVE_VOICES` | Optional | Comma-separated prebuilt voice names |
| `GEMINI_LIVE_END_TOOL` | Optional | `false` disables the end-of-conversation function |
| `GEMINI_LIVE_RESUME` | Optional | `false` reconnects with a fresh token and transcript instead of a resume handle |

Never give these a `NEXT_PUBLIC_` prefix.

## Development

Bind to loopback. Plain `npm run dev` also listens on your local network, and the chat and speech routes have no authentication.

```powershell
npm run dev -- -H 127.0.0.1
```

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | TypeScript, no emit |
| `npm run lint` | ESLint |
| `npm test` | Vitest |
| `npm run build` | Production build |
| `npm start -- -H 127.0.0.1` | Serve the production build locally |

Open `http://localhost:3000`. Add `/?engine=browser` for the fallback voice engine.

To run the voice service by itself (from `voice-service`):

```powershell
$env:PYTHONPATH = "src"
```

```powershell
.\.venv\Scripts\python.exe -m ultron_voice --dev
```

It prints a one-time development secret to the terminal. The microphone stays closed until a connected client asks for it. Details: [voice-service/README.md](voice-service/README.md).

## Testing

```powershell
npm test
```

```powershell
cd voice-service; .\.venv\Scripts\python.exe -m pytest -q
```

| Suite | Result at last run | What it exercises |
| --- | --- | --- |
| Vitest | 201 passed, 7 skipped | Fake microphone, wake detector, Gemini socket and `AudioContext`; two tests run the real SDK against a mocked network |
| pytest | 203 passed | Real loopback socket with a fake microphone; some tests load the real wake model with synthetic audio |

Results are from 2 December 2026 on Windows 11. The real-model Python tests skip if the model files have not been downloaded.

**Live personality tests** are the 7 skipped Vitest cases. They call the real Gemini API and use your quota:

```powershell
$env:RUN_LIVE_PERSONA = "1"; npx vitest run tests/personality.live.test.ts; Remove-Item Env:RUN_LIVE_PERSONA
```

**Hardware check**, which opens the real microphone for about 15 seconds, prints statistics and stores nothing:

```powershell
cd voice-service; .\.venv\Scripts\python.exe scripts\hardware_check.py --yes-open-microphone
```

## Security and privacy

**In place**

- Permanent API keys stay on the server. `/api/health` reports only whether they are set.
- The browser receives a single-use, short-lived Gemini token with model, voice, prompt and tools locked.
- `/api/voice/*`, `/api/chat` and `/api/speech` reject cross-site browser requests.
- Token minting is limited to 10 per minute per client address header; chat and speech to 30 per minute each, shared by all callers. Limits are held in memory.
- The voice service binds to `127.0.0.1` only and requires a per-launch secret, with host and origin checks, lockout, size and rate limits, and strict message validation.
- Wake word is off by default. In standby the service sends no audio frames.
- Model files are refused if they differ from their pinned hash. The hashes were recorded on first download over HTTPS, because the release publishes no digests.

**Not in place**

- There is **no user authentication**. Do not expose this application to a network or the internet.
- Non-browser clients that can reach the server are still accepted. The rate limits slow them down but do not stop them from spending your API quota.
- The cross-site checks are request-forgery protection, not authentication.
- Malware already running as your Windows user is outside the threat model.

**Where your data goes**

- Typed messages and recent history go to Google Gemini.
- Text spoken through ElevenLabs goes to ElevenLabs.
- In browser fallback mode, your browser may send speech audio to its vendor's recognition service.
- The memory log stays in your browser's local storage.

## Known limitations

- No spoken Gemini Live conversation has been held. Model name, API version, session resumption, barge-in and long sessions are unverified.
- The interface still labels the wake word **"Hey ULTRON"**. That is the intended phrase; the only model that exists is the temporary "Hey Jarvis".
- Wake detection on real human speech is untested. The bare word "jarvis" also triggers the temporary model.
- The pretrained openWakeWord models are licensed **CC BY-NC-SA 4.0 (non-commercial)**, English only.
- Capture in one process and playback in another means browser echo cancellation will not apply; speaker echo is an open risk.
- The personality is imperfect on the text channel. Observed during development: occasionally invented history ("you always do this"), occasionally mentioned medication nobody asked about, and repetitive openings. Do not rely on ULTRON for medical, legal or financial decisions.
- Conversation context lasts for the lifetime of the page. ULTRON does not remember earlier sessions.
- Text replies are not streamed token by token.
- Browser fallback voice needs a browser with the Web Speech API.

## Roadmap

| Stage | Scope | Status |
| --- | --- | --- |
| Foundation | Next.js app, Gemini chat, speech, validation | Done |
| Interface and personality | Cinematic UI, engine contract, shared persona | Done, refinement continuing |
| Gemini Live engine | Browser-side engine and token server | Built, unverified live |
| Voice service | openWakeWord, microphone, router, authenticated IPC | Built, unverified on speech |
| Desktop shell | Electron: tray, lifecycle, service supervision | Next |
| Desktop client | TypeScript IPC client connecting the service to the Live engine | Planned |
| Real-device verification | Microphone, wake word, live conversation, echo | Planned |
| "Hey ULTRON" | Custom wake model training and evaluation | Planned |
| Memory and integrations | Durable memory, Calendar, YouTube | Planned |

Progress documents in `docs/` ([status report](docs/STATUS_REPORT.md), [frontend report](docs/FRONTEND_REPORT.md), [Live audit](docs/PHASE2_AUDIT.md)) are dated snapshots. This README is the current summary.

## Contributing

This is a personal project in early development. Issues and focused suggestions are welcome. Before proposing a change:

1. Open an issue describing the problem.
2. Run typecheck, lint, tests and build; run pytest if you touched `voice-service`.
3. Do not mark anything as verified unless it ran against real hardware or the real service.
4. Never commit keys, `.env` files, audio recordings or model files.

## License

This repository does not currently include a license file. Without one, default copyright applies and no permission to use, copy, modify or distribute the code is granted. Third-party dependencies and models keep their own licenses; the wake-word models are not included in this repository.
