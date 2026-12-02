# ULTRON desktop IPC, protocol v1

Status: implemented in `voice-service/src/ultron_voice/` (`protocol.py`, `ipc.py`, `bridge.py`, `router.py`, `microphone.py`) and covered by
automated tests that use a fake microphone. Parts have also been exercised once on this machine's real microphone (see section 15).
This document is the contract for the Electron shell and the renderer. Any change to it bumps the protocol version (section 14).

## 1. Roles and trust

| Component | Owns |
| --- | --- |
| Electron main | Process lifecycle, tray, the per-launch secret, supervising the Python service |
| **Python voice service** | The physical microphone, openWakeWord detection, the audio router, the persisted wake-word setting |
| Renderer (Next.js) | The Gemini Live session, playback, the UI. It is the only party that ever talks to Google |

The service never has a Google credential and never makes an internet connection. In desktop mode the renderer must not open the
microphone or Web Speech itself; the service cannot enforce that, so it is a rule for the renderer.
Trust boundary: the renderer is trusted once it holds the secret; web pages, other origins and other machines are not.
Malware already running as the same Windows user is out of scope.

## 2. Launch and bootstrap

```
python -m ultron_voice [--state-dir DIR] [--log-level LEVEL]
```

1. Electron writes **one JSON line to the service's stdin** (never argv or environment, which other processes can read):
   ```json
   {"secret":"<>=32 random chars>","allowedOrigins":["http://127.0.0.1:3123"],"port":0,"stateDir":"C:\\Users\\me\\AppData\\Local\\ULTRON\\voice-service"}
   ```
   `secret` 32 to 256 characters (use 32 random bytes, base64url). `allowedOrigins`: exact origins, at most 8, no wildcard, no trailing slash.
   `port` 0 = pick a free port. `stateDir` optional. The line must arrive within 5 s. Invalid input exits with code 2 and a message that never contains the secret.
2. The service binds `127.0.0.1` and writes **one JSON line to stdout** (the only stdout output):
   ```json
   {"event":"listening","host":"127.0.0.1","port":53122,"protocol":1,"version":"0.1.0"}
   ```
3. Logs go to stderr. They never contain the secret, message bodies or audio.
4. **The service exits (code 0) and releases the microphone when its stdin closes**, on SIGINT/SIGTERM/SIGBREAK, or after a `shutdown` command.
5. Development: `python -m ultron_voice --dev [--origin ORIGIN] [--port N]` generates a random secret and prints `[dev] secret: ...` to **stderr**.
   Default dev origins are `http://localhost:3000` and `http://127.0.0.1:3000`.

## 3. Transport

- WebSocket, `ws://127.0.0.1:<port>/v1`. Bound to `127.0.0.1` only. The host is a constant in code, not a setting, and the service checks the bound address.
- Text frames carry JSON. Binary frames carry audio and flow **service to client only**; a binary frame from the client closes the connection (1003).
- Client to service frames are limited to **4096 bytes** (larger: close 1009). No compression. WebSocket ping every 10 s, pong timeout 10 s.
- One authenticated client at a time. A newer authenticated connection **replaces** the old one (close 4409) and ends the old client's session.
  This is what happens when the renderer reloads.

## 4. Connection and authentication

Checks before the WebSocket upgrade (HTTP status on failure):

| Check | Failure |
| --- | --- |
| Path is exactly `/v1` | 404 |
| `Host` is `127.0.0.1:<port>` or `localhost:<port>` (blocks DNS rebinding) | 403 |
| If an `Origin` header is present it is in `allowedOrigins` (exact match, `null` is refused) | 403 |
| Not locked out (5 failed authentications within 60 s lock new connections for 30 s) | 429 |

A request with **no** `Origin` (the Electron main process, tools) passes this stage. **Authentication is always required**; the Origin check only adds to it.

Then the client must send `hello` **within 2 s**:

```json
{"type":"hello","id":"hello1","protocol":1,"token":"<secret>","client":{"name":"ultron-renderer","version":"0.1.0"}}
```

The token is compared in constant time. Failure behaviour: the service replies with one `error` (`unauthorized`, message `authentication failed`, no other
information) and closes with 4401. Anything other than a valid `hello` first is rejected the same way (closes 4401, or 4400 for malformed JSON).
Unsupported `protocol` gets `unsupported_protocol` with `supported protocol versions: [1]` and close 4400.

On success the service sends `welcome` and the connection is live:

```json
{"v":1,"type":"welcome","id":"hello1","seq":1,"ts":1796200000000,"protocol":1,"serviceVersion":"0.1.0","serverTimeMs":1796200000000,
 "state":{ "...": "full snapshot, section 8" },
 "limits":{"maxMessageBytes":4096,"audioWindowFrames":25,"audioQueueFrames":125,"audioAckTimeoutS":10.0,"rateBurst":120.0,"rateRefillPerS":60.0}}
```

`welcome.state` is authoritative. After any reconnect the client replaces its local picture with it. Events are not replayed.

## 5. Envelope, acknowledgements, errors

Every service-to-client JSON message has `"v":1` and a `type`. Events also carry a service-wide strictly increasing `seq` and `ts` (epoch ms).
Acks and errors carry no `seq`.

Client commands carry a unique `id` (1 to 64 characters of `A-Za-z0-9._:-`). Exactly one reply follows, with the same `id`:

```json
{"v":1,"type":"ack","id":"c7","ok":true,"result":{ }}
{"v":1,"type":"error","id":"c7","code":"invalid_state","message":"no matching capture is waiting to begin"}
```

Validation is strict: unknown fields, wrong types (no coercion), out-of-range numbers and unknown message types are rejected with `bad_request`.
Error codes:

| Code | Meaning |
| --- | --- |
| `unauthorized` | Missing or wrong credentials |
| `unsupported_protocol` | `hello.protocol` is not 1 |
| `bad_request` | Invalid JSON, unknown type, schema violation, message too large |
| `invalid_state` | Command not allowed now (for example `capture.begin` with no activation waiting) |
| `not_found` | Unknown wake model id or audio device id |
| `no_client` | Session requested with no client attached (cannot normally happen) |
| `mic_unavailable` | The microphone could not be opened (message explains; see `mic.status.error.code`) |
| `wake_unavailable` | The wake-word model could not be loaded or failed its integrity check |
| `rate_limited` | Too many messages |
| `timeout` | A command took longer than 8 s |
| `internal` | Unexpected service error (details are logged, not sent) |

Commands are processed in order. A slow command (the first `wake.enable` loads the model, about 3 s) delays later commands and audio acks on that connection.

## 6. Commands

| Command | Fields | Result / effect |
| --- | --- | --- |
| `ping` | | `{serverTimeMs}` |
| `state.get` | | `{state}` snapshot |
| `wake.enable` | | Persists enabled, loads the model if needed, opens the microphone, enters local standby. `{changed, wake}`. If the mic cannot open it errors with `mic_unavailable` but **the enabled intent is kept** and `wake.status` reports the error |
| `wake.disable` | | Persists disabled, releases the microphone unless a session or mic test needs it. `{changed, wake}` |
| `wake.configure` | `sensitivity` 0..1, `cooldownMs` 0..60000, `consecutive` 1..10, `modelId` | Applies live and persists. Sensitivity maps to threshold `0.9 - 0.8 * s`. Changing `modelId` reloads the model. `modelId` must exist in the manifest |
| `session.start` | `autoBegin` (default true) | Manual activation (no look-back). With `autoBegin` streaming starts immediately: `{captureId, state:"streaming", flushedFrames:0}`. With `false` it waits for `capture.begin` like a wake activation |
| `capture.begin` | `captureId` | The renderer is ready (its Gemini socket is open). Flushes held audio then goes live. `{captureId, flushedFrames}`. Only valid while `route.state` is `activating` with that id |
| `session.end` | `reason`: `user`, `idle`, `no-speech`, `farewell`, `error`, `superseded` | Ends the capture, returns to standby (or off). `{changed}` (false if there was nothing to end) |
| `session.mute` | `muted` | During a session only. Muting **releases the microphone device**; unmuting reopens it. `{muted}` |
| `mic.test.start` / `mic.test.stop` | | Opens the mic only for level metering (no routing, no detector). Closes again unless wake word or a session needs it |
| `mic.retry` | | Re-attempt opening the microphone after a fix (for example a Windows privacy setting) |
| `devices.list` | | `{devices:[{id,name,hostApi,maxInputChannels,defaultSampleRate,isDefault}], selected}`. Only the `MME` host API is listed (the only one that accepted 16 kHz in testing) |
| `device.select` | `deviceId` (from the list) or `null` for the system default | Persists and reopens the mic. Not allowed during a session |
| `levels.subscribe` | `enabled`, `hz` 1..30 | Turns `level` events on or off (default off) |
| `audio.ack` | `captureId`, `seq` | **No reply.** Cumulative acknowledgement, section 9 |
| `shutdown` | | Ack, then the service ends any session, releases the microphone and exits |

Client-sent end reasons are limited to the six above. The service adds its own reasons, section 10.

## 7. Events

| Event | Fields | When |
| --- | --- | --- |
| `welcome` | section 4 | After successful `hello` |
| `lifecycle` | `phase`: `ready`, `stopping`; `reason?` | Service started or is stopping |
| `mic.status` | `owner:"service"`, `state`, `permission`, `device`, `error`, `silent`, `restarts`, `sampleRate`, `channels`, `frameMs`, `muted`, `test` | Any change of the microphone |
| `wake.status` | `enabled`, `status`, `phrase`, `label`, `modelId`, `engine`, `engineVersion`, `sensitivity`, `threshold`, `cooldownMs`, `consecutive`, `lastTriggeredAt`, `license`, `error`, `availableModels` | Any change of wake-word state |
| `wake` | `phrase`, `label`, `modelId`, `engine`, `score`, `at`, `captureId`, `lookbackFrames` | A real detection that started an activation |
| `route` | `state`, `captureId`, `source`, `reason` | Audio route changed |
| `capture.started` | `captureId`, `source` | Streaming began (after `capture.begin` or an auto-begin `session.start`) |
| `session.ended` | `captureId`, `reason`, `source`, `framesSent`, `droppedWhileHolding`, `at` | A capture ended, for any reason |
| `audio.dropped` | `captureId`, `count`, `fromSeq`, `toSeq` | Backpressure dropped frames (at most one per second) |
| `level` | `rms`, `peak` (0..1 floats) | Only after `levels.subscribe`. Coalesced: slow clients get the latest value |
| `notice` | `code`, `message` | Non-fatal information, for example `wake-ignored-no-client` |

Examples:

```json
{"v":1,"type":"wake","seq":41,"ts":1796200012345,"phrase":"hey jarvis","label":"Hey Jarvis","modelId":"hey_jarvis","engine":"openwakeword","score":0.9712,"at":1796200012345,"captureId":3,"lookbackFrames":10}
{"v":1,"type":"route","seq":42,"ts":1796200012346,"state":"activating","captureId":3,"source":"wake","reason":"wake"}
{"v":1,"type":"mic.status","seq":50,"ts":1796200050000,"owner":"service","state":"recovering","permission":"granted","device":null,"error":{"code":"mic-lost","message":"microphone stopped delivering audio (no-audio)"},"silent":false,"restarts":0,"sampleRate":16000,"channels":1,"frameMs":40,"muted":false,"test":false}
{"v":1,"type":"session.ended","seq":88,"ts":1796200099000,"captureId":3,"reason":"farewell","source":"wake","framesSent":412,"droppedWhileHolding":0,"at":1796200099000}
```

`mic.status.permission`: `unknown` (never tried), `granted` (a stream opened), `denied`, `unavailable` (no device). `error.code`: `mic-denied`, `mic-missing`, `mic-busy`,
`mic-error`, `mic-lost`. `silent: true` means five seconds of near-silence (peak at most 2 LSB): the microphone is probably muted, privacy-blocked or at zero gain.
Windows can open a blocked microphone **without any error** and deliver silence, so `permission:"granted"` with `silent:true` is a real condition (it happened on this machine).
`wake.status.status`: `disabled`, `loading`, `listening`, `paused` (a conversation is running, the detector is not fed), `recovering` (microphone being reopened), `error`.

## 8. State snapshot

```json
{
 "service":{"status":"ready","version":"0.1.0","protocol":1,"pid":4242,"uptimeMs":120034},
 "mic":{"owner":"service","state":"open","permission":"granted","device":{"id":1,"name":"Microphone Array (Realtek(R) Au","hostApi":"MME","maxInputChannels":2,"defaultSampleRate":44100.0,"isDefault":true},"error":null,"silent":false,"restarts":0,"sampleRate":16000,"channels":1,"frameMs":40,"muted":false,"test":false},
 "wake":{"enabled":true,"status":"listening","phrase":"hey jarvis","label":"Hey Jarvis","modelId":"hey_jarvis","engine":"openwakeword","engineVersion":"0.6.0","sensitivity":0.5,"threshold":0.5,"cooldownMs":2500,"consecutive":2,"lastTriggeredAt":null,"license":"CC BY-NC-SA 4.0 (non-commercial, from the openWakeWord repository)","error":null,"availableModels":[{"id":"hey_jarvis","label":"Hey Jarvis","phrase":"hey jarvis"}]},
 "route":{"state":"local-standby","captureId":null,"source":null},
 "capabilities":{"wakeWord":true,"micTest":true,"voicePreview":false,"deviceSelection":true,"levels":true,"spectrum":false},
 "audio":{"sampleRate":16000,"channels":1,"encoding":"pcm_s16le","frameMs":40,"frameSamples":640,"lookbackMs":400}
}
```

`wake.enabled` is **authoritative**: the service persists it (`state.json` in `stateDir`, default `%LOCALAPPDATA%\ULTRON\voice-service`) and applies it at launch.
It defaults to **false** because an always-on microphone needs the user's consent. The UI mirrors this value and changes it only through `wake.enable` / `wake.disable`.
`voicePreview` is false because playback belongs to the renderer. `spectrum` is false in v1.

## 9. Audio

### Format (fixed for protocol v1)

16 kHz, mono, signed 16-bit little-endian PCM (`pcm_s16le`), **40 ms frames of exactly 640 samples (1280 bytes)**. The microphone is opened with that block size and
re-blocked if the driver delivers anything else.

### Binary frame layout

One WebSocket binary message per frame. 28-byte header, then 1280 bytes of PCM. All integers little-endian.

| Offset | Size | Field |
| --- | --- | --- |
| 0 | 4 | magic `"UAF1"` |
| 4 | 1 | version (1) |
| 5 | 1 | flags: `0x01` PREROLL, `0x02` LOOKBACK, `0x04` FIRST |
| 6 | 2 | reserved, must be 0 |
| 8 | 4 | `captureId` (u32) |
| 12 | 4 | `seq` (u32): per-capture frame number, starts at 0 |
| 16 | 8 | `capturedAtMs` (u64): milliseconds since service start, start of the frame |
| 24 | 4 | payload bytes (1280) |
| 28 | n | PCM |

`seq` is assigned when a frame is admitted to the capture and **is never reused**. Frames arrive in strictly increasing `seq`. A gap means frames were dropped
(held-buffer overflow or backpressure); `audio.dropped` and `session.ended.droppedWhileHolding` report it.
`FIRST` marks the first frame delivered for the capture (it is not necessarily `seq` 0 if early frames were dropped).

### When audio flows (the privacy rules)

```
mic frames ──► route
  off           discarded. Nothing is kept.
  local-standby wake detector only, plus a local ring buffer (never transmitted as such). NOTHING is sent.
  activating    held locally (bounded) until the renderer sends capture.begin
  streaming     sent to the client as binary frames
```

1. **No audio frame is ever sent while the route is `off` or `local-standby`.** The IPC carries only metadata then (status, `level` scalars if subscribed).
2. Activation happens on a real wake detection (`source:"wake"`) or `session.start` (`source:"manual"`). From then on frames are held, not sent.
3. The renderer opens its Gemini Live socket and, when ready, sends `capture.begin`. Only then are held frames flushed, followed by live frames.
4. **Pre-roll** is what makes the first words survive the connection delay. It consists of:
   - **look-back** (wake activations only): the last `lookbackMs` (default 400 ms, maximum 1500, 0 disables) of audio *before the detection instant*. The detector needs a moment to decide,
     so the user's first words can already be inside this window. This is the **only** audio recorded before activation that is ever sent. It is sent after activation, flagged `LOOKBACK|PREROLL`,
     and the ring buffer is cleared at activation and at session end so nothing from before a session is reused. A manual start has no look-back.
     The 400 ms default was approved by the project owner on 2026-12-02.
   - **held audio**: everything captured from the detection instant until `capture.begin`, flagged `PREROLL`. Bounded to 8 s (oldest dropped first, leaving a visible `seq` gap).
   - if `capture.begin` does not arrive within 10 s the activation is abandoned (`session.ended` reason `activation-timeout`, **nothing was sent**).
5. Frames after `capture.begin` are live (flags 0).
6. The wake detector is **not fed** during `activating` and `streaming`, so ULTRON cannot trigger itself.

Timeline for a wake activation (times are examples):

```
t=0.00 user says "Hey Jarvis, what's the weather"      route=local-standby, nothing leaves
t=0.90 phrase ends; t=1.10 detector fires (2 x 80 ms frames above threshold)
       -> `wake` and `route:activating` events; look-back (10 frames) + new frames are HELD
t=1.10..1.80 renderer opens Gemini; user keeps talking; frames pile up locally
t=1.80 renderer sends capture.begin -> ack flushedFrames:N
       -> N held frames arrive in order (first has FIRST|PREROLL|LOOKBACK), then live frames
```

### Backpressure

Each connection has an audio pump with:
- an **in-flight window of 25 frames** (1 s): at most 25 frames sent but not yet acknowledged;
- a **waiting queue of 125 frames** (5 s). If it overflows the **oldest** waiting frames are dropped (stale speech is worse than a gap); `seq` is not reused, so the client sees the gap, and
  `audio.dropped` reports `{count, fromSeq, toSeq}` at most once per second;
- an **ack timeout of 10 s**: window full and nothing acknowledged for 10 s closes the connection with 4430, which ends the session.

The client acknowledges with `audio.ack {captureId, seq}` (cumulative) **at least every 5 frames**. Acks for a different `captureId` are ignored. Ordering is never changed.

### Gemini chunk size

The renderer forwards frames to Gemini as they arrive (40 ms each). The Gemini docs read so far state no required chunk size; this has not been verified against the live service.

## 10. Session lifecycle

```
 off ◄────────────── wake.disable / end (no wake) ───────────┐
  │ wake.enable                                              │
  ▼                                                          │
 local-standby ── wake detected / session.start ──► activating ── capture.begin ──► streaming
  ▲                                                   │                              │
  └──────────────── session.end / any end reason ─────┴──────────────────────────────┘
```

End reasons in `session.ended.reason`:

| Reason | Origin |
| --- | --- |
| `user`, `idle`, `no-speech`, `farewell`, `error`, `superseded` | Sent by the client in `session.end` (the renderer owns conversation logic such as idle timeouts) |
| `activation-timeout` | No `capture.begin` within 10 s of activation |
| `max-duration` | Capture exceeded 30 minutes |
| `mic-lost` | The microphone stopped delivering audio |
| `client-disconnected` | The authenticated connection closed |
| `shutdown` | The service is stopping |

When a capture ends the router returns to `local-standby` (or `off` if the wake word is disabled), resets the detector, blocks detections for `cooldownMs`,
clears buffers, and re-evaluates the microphone (it reopens it if mute had released it and standby needs it, or releases it if nothing needs it).
A wake detection while **no renderer is connected is ignored** (event `notice` `wake-ignored-no-client`): there is nobody to send audio to, so the renderer window must stay alive
(hidden is fine) while the app sits in the tray.

Microphone rule: the device is open only while wanted, that is wake word enabled and idle, or a session that is not muted, or a mic test.
After `shutdown` nothing reopens it.

## 11. Timeouts and limits

| Item | Value |
| --- | --- |
| Bootstrap line on stdin | 5 s |
| `hello` after connect | 2 s (close 4408) |
| Command | 8 s (`timeout` error) |
| WebSocket ping / pong | 10 s / 10 s |
| Activation without `capture.begin` | 10 s |
| Maximum capture | 1800 s |
| Audio ack timeout | 10 s (close 4430) |
| Microphone watchdog | 2 s without audio means device lost |
| Silence flag | 5 s of near-silence |
| Message size (client to service) | 4096 bytes |
| Message rate | 60 per second, burst 120. More than 5 invalid or rate-limited messages in 10 s closes the connection |
| Failed authentications | 5 in 60 s locks new connections for 30 s |
| Event queue per client | 512, then close 1013 (levels are coalesced and do not count) |

## 12. Reconnect, replacement and shutdown

**Client reconnect.** If the connection drops, the session ends (`client-disconnected`) and the service returns to standby with the microphone still owned by the service.
The client reconnects with exponential backoff (suggested 0.5, 1, 2, 4, 8 s), sends `hello`, and takes `welcome.state` as truth. A new activation always gets a **new `captureId`**; captures are never resumed.
**Replacement.** A second authenticated connection closes the first with 4409.
**Service crash.** The OS releases the microphone. Electron restarts the service with backoff (it also re-sends the bootstrap line with the same or a new secret), and the renderer reconnects as above.
Until then the renderer should show the wake word as unavailable.
**Shutdown.** `shutdown` is acknowledged, queued messages are flushed, the session ends (`shutdown`), the microphone is released, clients are closed with 1001, the process exits 0.
Closing the service's stdin does the same.

## 13. Security summary

- Loopback only; random port; host constant; bound address verified.
- Per-launch random secret over stdin; constant-time compare; never logged or echoed; authentication mandatory for every connection.
- Origin allow-list plus Host check, both before upgrade, supplementing authentication.
- Strict schema validation of every message; unknown fields rejected; size, rate, violation and lockout limits; command allow-list (no paths, shell strings or URLs; model and device ids are validated against the manifest and the device list).
- The manifest pins SHA-256 hashes of model files and the detector refuses to load a file that differs.
- No Google credential, no outbound network use in the service.
- Does not protect against malware running as the same Windows user (it could read process memory) or against a compromised renderer.
- No transport encryption: loopback WebSocket carries audio in clear on the local machine.

## 14. Versioning

`protocol` is an integer in `hello` and `welcome`. Version 1 is this document. Adding optional fields to events or results does not change the version; clients must ignore unknown fields in
service-to-client messages. Removing or renaming anything, changing the frame format or validation, bumps the version. The service supports exactly the versions it lists in `unsupported_protocol`.

## 15. Frontend contract evaluation

The frontend report proposed these additions to `src/contracts/voice.ts` (not applied; for the frontend session to adopt). What the service actually provides:

| Frontend proposal | Provided as |
| --- | --- |
| `snapshot.service` | `state.service {status, version, protocol, pid, uptimeMs}`. Connection state (connecting / disconnected) is client-side: it is the WebSocket state |
| `mic.owner`, `mic.deviceName` | `mic.owner:"service"`, `mic.device.name` (plus `permission`, `state`, `error`, `silent`, `restarts`, `muted`) |
| `wakeWord.phrase`, `wakeWord.engine` | `wake.phrase`, `wake.label`, `wake.engine`, `wake.engineVersion`, `wake.modelId`, `wake.license`, `wake.availableModels` |
| `snapshot.audioRoute` | `route.state` (`off`, `local-standby`, `activating`, `streaming`), `route.captureId`, `route.source` |
| `session-ended` event | `session.ended {reason, captureId, source, framesSent, droppedWhileHolding, at}` |
| `lifecycle` event | `lifecycle {phase: ready \| stopping}` |
| `micTest`, `voicePreview` flags | `capabilities.micTest: true`, `capabilities.voicePreview: false` |
| Levels at about 30 Hz | `levels.subscribe {hz ≤ 30}`, scalars `rms` and `peak` only; `spectrum` is false |
| Five privacy states | local standby = `route local-standby`; Gemini streaming = `route streaming` (and the renderer's socket open); mic unavailable = `mic.state` of `error` or `recovering`, or `mic.silent`; service disconnected = WebSocket closed; conversation ended = `session.ended` |

Answers to the six conflicts the frontend report listed:

1. Two wake-word stacks: only the Python openWakeWord service. The browser wake word is gone.
2. Two Gemini Live paths: the renderer owns Gemini (ephemeral tokens from the local Next server). The service has no Google access.
3. Two microphone owners: in desktop mode the service owns the microphone. The renderer must not open it (not enforceable by the service).
4. Next.js packaging: out of scope for this phase (Electron, Phase D).
5. Local socket security: sections 3, 4 and 13.
6. Who persists "wake word enabled": the service (`state.json`); the UI mirrors `wake.enabled` and changes it only through the commands.

## 16. Verification status

Automated, with a **fake microphone** (and a fake detector except where noted), against a **real loopback WebSocket**: authentication, origin and host checks, lockout, size and rate limits, strict validation,
replacement, standby isolation, wake to active transition, pre-roll ordering and bounds, backpressure and ordering, ack timeout, reconnect, shutdown, device loss and recovery, mute and unmute.
One in-process test and two subprocess tests use the real hash-verified openWakeWord model and the real entry point (stdin secret, parent-close exit, dev mode), still with no microphone.

Real hardware, on this Windows 11 machine, two runs of `voice-service/scripts/hardware_check.py` plus a per-device level diagnostic (statistics only, no audio stored; the device-list filter to MME was added after these runs and is covered by a unit test and a real device listing):
the real microphone opened at 16 kHz mono, delivered 640-sample frames at the expected rate, closed and reopened cleanly; with the real model and real WebSocket, standby sent 0 audio frames,
`session.start` streamed about 24.5 frames per second in strictly increasing order, `session.end` stopped it, and `wake.disable` released the device.
**The microphone signal itself was near-silent (peak about 1 LSB) on every Realtek path (MME, DirectSound, WASAPI), so signal capture and wake detection on real speech are NOT verified.** The cause is outside the service
(muted, Windows microphone privacy setting or zero gain). **Not verified:** a person saying the wake phrase, real device removal and recovery, Windows privacy-block error codes, long-run stability, CPU use over time.
