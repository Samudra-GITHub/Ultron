# Phase 2 pre-integration audit

Scope: the browser-side Gemini Live backend in `src/services/voice/live/` and `src/app/api/voice/*`.
Evidence labels: **docs** = Google pages read through a fetch tool (some pages were summarized, noted where it matters),
**source** = the installed SDK code, **test** = a mocked automated test, **live** = verified against a real service (none yet).
Nothing below is marked verified by a live test.

Note: the former browser wake-word engine has been removed (see `docs/DESKTOP_MIGRATION_PROPOSAL.md`), so the two wake-word rows are folded into one.

## Findings

| # | Question | Result | Evidence |
| --- | --- | --- | --- |
| 1 | Model ID and availability | `gemini-3.8-live` is an official ID, listed as the default low-latency audio-to-audio model, released 2026-09-15, no shutdown date announced. `gemini-3.8-live-extended-thinking` also exists. `gemini-2.5-flash-native-audio-preview-12-2025` shuts down **2027-03-31**. `gemini-live-2.5-flash-preview` and `gemini-2.0-flash-live-001` shut down 2025-12-09. | docs (models page, deprecations page) |
| 2 | v1alpha vs v1beta | **Resolved: `v1beta`.** The ephemeral-token guide uses `v1beta` for creating and connecting, and no fetched page mentions `v1alpha`. The "v1alpha only" text is a stale console warning inside SDK 3.6.1; the SDK builds the URL from whatever version you pass. | docs, source, test (`token-wire`, `connect-wire`) |
| 3 | Token expiry and session lifetime | `expireTime`: messages after it are rejected and Gemini may close the session early (max 20 h). `newSessionExpireTime`: only limits starting new sessions (default 1 min). `uses` default 1; resuming does not count as a use. We use 30 min / 60 s / 1 use, so **a conversation hard-stops at 30 minutes**; the reconnect path then mints a fresh token and re-seeds context. Without compression audio sessions last 15 min and a connection about 10 min; we enable sliding-window compression and resumption. | docs, test |
| 4 | Are model, voice, system prompt, tools locked? | **Defect found and fixed.** The SDK only sends a field mask when `lockAdditionalFields` is set. We sent none, and the API reference says the server then ignores the client's whole setup message. That locked everything, but it also meant the client's resume handle would be ignored. Now `lockAdditionalFields: []` is set so the mask contains exactly the fields we put in the token (model, system instruction, voice, tools, transcription, VAD, compression). `sessionResumption` is deliberately not in the token. The wire test asserts the request and mask. Whether Google's server enforces the mask as documented is **unverified live**. | docs (API reference wording), source, test (`token-wire`) |
| 5 | WebSocket auth and lifecycle | Token goes in the `access_token` query parameter on `BidiGenerateContentConstrained` (the permanent key uses `key=` on `BidiGenerateContent`). The SDK emits `//ws` (double slash); a test that accidentally reached Google's real endpoint with a dummy token was answered normally, with an auth error saying to pass an `access_token` query parameter. Lifecycle: GoAway then close, resumption handle valid 2 h, `resumable` is false while the model is generating or running a function call. | docs, test (`connect-wire`), plus that one accidental real response |
| 6-7 | Browser wake-word key exposure and model loading | The browser wake-word engine and its credential endpoint were removed in Phase B. Wake-word detection now runs locally in the desktop voice service and needs no credential. | n/a |
| 8 | Microphone ownership and cleanup | **Four defects found and fixed in the engine (they carry over to the desktop client):** (a) mute during a session, then session ends: mic stayed closed while wake word showed "listening"; (b) ending a session while the mic permission prompt was open still started the session; (c) React StrictMode's init, dispose, init sequence permanently unsubscribed wake-word events; (d) Voice Studio's unmount cleanup called `stopPreview()`, which cut off a live conversation. | source, test |
| 9 | Resumption and reconnect | Resume handle goes through the client config (needs the fix in #4). If the server silently ignores the handle the session would restart without context and we cannot detect it. `GEMINI_LIVE_RESUME=false` makes reconnects always use a fresh token plus a transcript re-seed. Expired tokens are replaced. Defaults unchanged. | docs, test; **live check required** |
| 10 | Frontend `VoiceEngine` contract | `GeminiLiveEngine implements VoiceEngine` (compiler-checked) and the frontend already builds it through `createEngine("live")`. New tests check every method exists, snapshots are immutable and stable between changes, `getLevels()` does not allocate, only valid states are emitted, and error events carry the contract shape. | test |

Other changes from the audit: the goodbye tool is switched off for `*-extended-thinking` models (async-only function calls);
the token response now tells the client `endTool` and `resume`; `/api/voice/*` rejects `Sec-Fetch-Site: same-site` as well as cross-site;
vitest inlines `@google/genai` so tests can mock its socket.

## Disclosure

While writing the connect wire test, my first version mocked the wrong module, so the SDK opened one real WebSocket to
`generativelanguage.googleapis.com` with the dummy token `auth_tokens/abc123`. Google rejected it (close code 1007). No real credential or
user data was sent. The test now mocks the socket and no test makes network calls.

## Results

`tsc`, `eslint`, `next build` clean. 191 tests pass (all mocked). No live verification was performed.
