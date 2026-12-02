// MOCKED end-to-end of the engine: fake fetch/server, fake mic, fake wake detector, fake Gemini socket, fake AudioContext.
// Proves wiring and state transitions only. It does NOT prove real microphone, wake-word accuracy, or Gemini behaviour.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_VOICE_SETTINGS, type VoiceEvent, type VoiceSettings } from "@/contracts/voice";
import { GeminiLiveEngine } from "@/services/voice/live/gemini-live-engine";
import type { WakeWordHooks } from "@/services/voice/live/wake-word-service";
import type { VoiceConfigResponse } from "@/types/voice-api";
import { asContext, domError, FakeAudioContext, FakeFrameSource, makeFakeConnector, pcmB64, token } from "./helpers";

const goodConfig = (): VoiceConfigResponse => ({
  live: { available: true, model: "gemini-test-live", apiVersion: "v1beta", voices: ["Kore", "Puck"], defaultVoice: "Kore", missing: [] },
});

interface Opts {
  config?: VoiceConfigResponse | "down";
  tokenStatus?: number;
  /** false = no desktop voice service connected (no wake model id). */
  desktopWake?: boolean;
  permission?: "granted" | "prompt" | "denied";
  settings?: Partial<VoiceSettings>;
}

function setup(o: Opts = {}) {
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia: vi.fn() },
    permissions: { query: vi.fn(async () => ({ state: o.permission ?? "granted", onchange: null })) },
  });
  vi.stubGlobal("AudioContext", FakeAudioContext);

  const src = new FakeFrameSource();
  const fc = makeFakeConnector();
  const ctx = new FakeAudioContext();
  const wakeHooks: WakeWordHooks[] = [];
  const wakeCfgs: { modelId: string; sensitivity: number }[] = [];
  const wakeReleased: boolean[] = [];
  const meter = { start: vi.fn(async () => undefined), stop: vi.fn(), level: () => 0, spectrum: () => false, capturing: false };
  const chatBodies: unknown[] = [];
  const requests: string[] = [];

  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    requests.push(url);
    if (url === "/api/voice/config") return o.config === "down" ? Promise.reject(new Error("offline")) : json(o.config ?? goodConfig());
    if (url === "/api/voice/token") {
      if (o.tokenStatus === 503) return json({ error: { code: "missing_config", message: "GEMINI_API_KEY is not set." } }, 503);
      if (o.tokenStatus === 429) return json({ error: { code: "rate_limited", message: "Too many sessions." } }, 429);
      return json(token());
    }
    if (url === "/api/chat") {
      chatBodies.push(JSON.parse(String(init?.body)));
      return json({ reply: `reply${chatBodies.length}` });
    }
    return json({}, 404);
  });

  const engine = new GeminiLiveEngine({
    fetch: fetchMock as unknown as typeof fetch,
    micSource: async () => src,
    connector: fc.connector,
    createContext: () => asContext(ctx),
    micMeter: meter,
    wakeModelId: o.desktopWake === false ? undefined : "hey_jarvis",
    wakeFactory: async (cfg, hooks) => {
      wakeCfgs.push(cfg);
      wakeHooks.push(hooks);
      const i = wakeReleased.push(false) - 1;
      return { process: () => undefined, release: async () => void (wakeReleased[i] = true) };
    },
    session: { reconnectBaseDelayMs: 10 },
  });
  engine.configure({ ...DEFAULT_VOICE_SETTINGS, provider: "engine", voiceOutput: false, ...o.settings });

  const events: VoiceEvent[] = [];
  engine.onEvent((e) => events.push(e));
  const states: string[] = [];
  engine.subscribe(() => {
    const s = engine.getSnapshot().state;
    if (states.at(-1) !== s) states.push(s);
  });
  const snap = () => engine.getSnapshot();
  const detect = () => wakeHooks.at(-1)!.onDetect("Hey ULTRON");
  const settle = () => vi.advanceTimersByTimeAsync(0);
  return { engine, src, fc, meter, events, states, snap, detect, settle, fetchMock, requests, chatBodies, wakeReleased, wakeHooks, wakeCfgs };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("init and capabilities (never faked)", () => {
  it("reflects what the server says is configured", async () => {
    const h = setup();
    await h.engine.init();
    expect(h.snap()).toMatchObject({
      ready: true,
      state: "STANDBY",
      mic: { permission: "granted", capturing: false },
      wakeWord: { status: "ready" },
      capabilities: { wakeWord: true, streamingAudio: true, speechInput: true, voiceBargeIn: true, engineVoices: ["Kore", "Puck"] },
    });
    expect(h.src.subscribeCalls).toBe(0); // init never opens the mic
  });

  it("no desktop voice service: wake word capability off, reason says why, enabling is refused, nothing is opened", async () => {
    const h = setup({ desktopWake: false });
    await h.engine.init();
    expect(h.snap().capabilities.wakeWord).toBe(false);
    expect(h.snap().capabilities.streamingAudio).toBe(true);
    expect(h.snap().wakeWord.status).toBe("needs-config");
    expect(h.snap().wakeWord.reason).toMatch(/desktop app/i);
    await expect(h.engine.setWakeWordEnabled(true)).rejects.toThrow(/desktop app/i);
    expect(h.src.subscribeCalls).toBe(0);
  });

  it("the wake model id and sensitivity reach the detector", async () => {
    const h = setup({ settings: { wakeWord: { enabled: false, sensitivity: 0.7, cooldownMs: 2500 } } });
    await h.engine.init();
    await h.engine.setWakeWordEnabled(true);
    expect(h.wakeCfgs[0]).toEqual({ modelId: "hey_jarvis", sensitivity: 0.7 });
  });

  it("Next server unreachable: Gemini Live is off, wake word is independent (owned by the desktop service)", async () => {
    const h = setup({ config: "down" });
    await h.engine.init();
    expect(h.snap().capabilities).toMatchObject({ streamingAudio: false, engineVoices: [] });
    expect(h.snap().capabilities.wakeWord).toBe(true);
  });
});

describe("standby and wake word", () => {
  it("standby listens locally and sends NOTHING to Gemini", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.setWakeWordEnabled(true);
    expect(h.snap()).toMatchObject({ state: "STANDBY", wakeWord: { status: "listening" }, mic: { capturing: true }, sessionActive: false });
    for (let i = 0; i < 20; i++) h.src.frame(512, 6000);
    expect(h.fc.calls).toHaveLength(0);
    expect(h.requests).toEqual(["/api/voice/config"]); // no Gemini token minted
  });

  it("microphone permission denied: clear error, permission state updated, nothing left open", async () => {
    const h = setup({ permission: "prompt" });
    await h.engine.init();
    h.src.failWith = domError("NotAllowedError", "Permission denied");
    await expect(h.engine.setWakeWordEnabled(true)).rejects.toThrow(/blocked/i);
    expect(h.snap().mic).toEqual({ permission: "denied", capturing: false });
    expect(h.snap().wakeWord.status).toBe("ready");
  });

  it("wake word -> session: WAKE_DETECTED, LISTENING, only post-wake audio is streamed", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.setWakeWordEnabled(true);
    for (let i = 0; i < 3; i++) h.src.frame(512, 6000); // standby audio
    h.detect();
    await h.settle();
    expect(h.events).toContainEqual(expect.objectContaining({ type: "wake" }));
    expect(h.states).toEqual(["STANDBY", "WAKE_DETECTED", "LISTENING"]);
    expect(h.snap().sessionActive).toBe(true);
    expect(h.fc.calls).toHaveLength(1);
    expect(h.fc.calls[0]!.token).toBe("auth_tokens/test");
    expect(h.fc.last.audioChunks).toHaveLength(0); // standby frames were never sent
    h.src.frame(512, 6000);
    h.src.frame(512, 6000);
    expect(h.fc.last.audioChunks).toHaveLength(2);
  });

  it("false trigger: silence ends the session, returns to standby, and the cooldown blocks an instant retrigger", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.setWakeWordEnabled(true);
    h.detect();
    await h.settle();
    expect(h.snap().sessionActive).toBe(true);
    await vi.advanceTimersByTimeAsync(8100);
    expect(h.snap()).toMatchObject({ sessionActive: false, state: "STANDBY", wakeWord: { status: "listening" }, mic: { capturing: true } });
    expect(h.fc.sessions[0]!.closed).toBe(true);
    h.detect(); // right after the session ended
    await h.settle();
    expect(h.fc.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3000);
    h.detect();
    await h.settle();
    expect(h.fc.calls).toHaveLength(2);
  });

  it("wake word does not trigger while a session is running", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.setWakeWordEnabled(true);
    h.detect();
    await h.settle();
    h.detect();
    await h.settle();
    expect(h.fc.calls).toHaveLength(1);
  });

  it("disabling wake word releases the microphone", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.setWakeWordEnabled(true);
    await h.engine.setWakeWordEnabled(false);
    expect(h.src.open).toBe(false);
    expect(h.snap()).toMatchObject({ wakeWord: { status: "ready" }, mic: { capturing: false } });
    expect(h.wakeReleased).toEqual([true]);
  });

  it("restores a persisted 'wake word on' preference after reload when mic permission is already granted", async () => {
    const h = setup({ settings: { wakeWord: { enabled: true, sensitivity: 0.5, cooldownMs: 2500 } } });
    await h.engine.init();
    expect(h.snap().wakeWord.status).toBe("listening");
    expect(h.src.open).toBe(true);
  });

  it("does NOT auto-open the mic after reload when permission is not yet granted", async () => {
    const h = setup({ permission: "prompt", settings: { wakeWord: { enabled: true, sensitivity: 0.5, cooldownMs: 2500 } } });
    await h.engine.init();
    expect(h.src.subscribeCalls).toBe(0);
    expect(h.snap().wakeWord.status).toBe("ready");
  });
});

describe("manual session lifecycle", () => {
  it("startSession opens the mic, converses, and endSession really releases it", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.startSession();
    expect(h.snap()).toMatchObject({ sessionActive: true, state: "LISTENING", mic: { permission: "granted", capturing: true } });
    expect(h.src.open).toBe(true);

    h.fc.last.userSaid("hello");
    h.fc.last.modelAudio(pcmB64());
    h.fc.last.modelSaid("Hello, Boss.");
    h.fc.last.turnComplete();
    expect(h.snap().state).toBe("SPEAKING");
    expect(h.events.filter((e) => e.type === "transcript" && e.final).map((e) => e.type === "transcript" && e.text)).toEqual([
      "hello",
      "Hello, Boss.",
    ]);

    h.engine.endSession();
    await h.settle();
    expect(h.snap()).toMatchObject({ sessionActive: false, state: "STANDBY", mic: { capturing: false } });
    expect(h.src.open).toBe(false);
    expect(h.fc.last.closed).toBe(true);
  });

  it("mute releases the device and unmute reopens it", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.startSession();
    h.engine.setMuted(true);
    await h.settle();
    expect(h.snap()).toMatchObject({ muted: true, mic: { capturing: false } });
    expect(h.src.open).toBe(false);
    h.engine.setMuted(false);
    await h.settle();
    expect(h.snap()).toMatchObject({ muted: false, mic: { capturing: true } });
    expect(h.src.open).toBe(true);
  });

  it("barge-in from the server interrupts playback and returns to LISTENING", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.startSession();
    h.fc.last.modelAudio(pcmB64());
    expect(h.snap().state).toBe("SPEAKING");
    h.fc.last.interrupted();
    expect(h.snap().state).toBe("INTERRUPTED");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.snap().state).toBe("LISTENING");
  });

  it("UI interrupt() works mid-speech", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.startSession();
    h.fc.last.modelAudio(pcmB64());
    h.engine.interrupt();
    expect(h.snap().state).toBe("INTERRUPTED");
  });

  it("drops and reconnects without ending the session", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.startSession();
    h.fc.last.message({ sessionResumptionUpdate: { resumable: true, newHandle: "h1" } });
    h.fc.last.drop();
    await h.settle();
    expect(h.fc.calls).toHaveLength(2);
    expect(h.snap()).toMatchObject({ sessionActive: true, state: "LISTENING", error: null });
    expect(h.events.some((e) => e.type === "notice" && /reconnect/i.test(e.message))).toBe(true);
  });

  it("unrecoverable disconnect ends in ERROR with a clear message and releases the mic", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.startSession();
    h.fc.failNext(...Array.from({ length: 6 }, () => new Error("down")));
    h.fc.last.drop();
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.snap()).toMatchObject({ sessionActive: false, state: "ERROR", error: { code: "live-disconnected", recoverable: true } });
    expect(h.src.open).toBe(false);
  });
});

describe("credential and configuration failures", () => {
  it("Gemini not configured: clear error naming GEMINI_API_KEY, no token request, mic never opened", async () => {
    const cfg = goodConfig();
    cfg.live = { ...cfg.live, available: false, missing: ["GEMINI_API_KEY"] };
    const h = setup({ config: cfg });
    await h.engine.init();
    await h.engine.startSession();
    expect(h.snap()).toMatchObject({ state: "ERROR", sessionActive: false, error: { code: "missing-config" } });
    expect(h.snap().error!.message).toContain("GEMINI_API_KEY");
    expect(h.requests).not.toContain("/api/voice/token");
    expect(h.src.subscribeCalls).toBe(0);
  });

  it("server refuses to mint a token (503): error event, ERROR state, mic released", async () => {
    const h = setup({ tokenStatus: 503 });
    await h.engine.init();
    await h.engine.startSession();
    expect(h.events).toContainEqual({ type: "error", error: { code: "missing-config", message: "GEMINI_API_KEY is not set.", recoverable: true } });
    expect(h.snap().state).toBe("ERROR");
    expect(h.src.open).toBe(false);
    expect(h.fc.calls).toHaveLength(0);
  });

  it("rate limited token request surfaces rate-limited", async () => {
    const h = setup({ tokenStatus: 429 });
    await h.engine.init();
    await h.engine.startSession();
    expect(h.snap().error?.code).toBe("rate-limited");
  });

  it("Gemini rejects the ephemeral token at connect time", async () => {
    const h = setup();
    await h.engine.init();
    h.fc.failNext(new Error("401 token invalid"));
    await h.engine.startSession();
    expect(h.snap()).toMatchObject({ state: "ERROR", error: { code: "live-connect-failed" } });
    expect(h.src.open).toBe(false);
  });

  it("startSession after a failure recovers once the problem is fixed", async () => {
    const h = setup();
    await h.engine.init();
    h.fc.failNext(new Error("temporary"));
    await h.engine.startSession();
    expect(h.snap().state).toBe("ERROR");
    await h.engine.startSession();
    expect(h.snap()).toMatchObject({ state: "LISTENING", error: null, sessionActive: true });
  });

  it("a wake-triggered failure self-recovers to STANDBY and keeps listening for the wake word", async () => {
    const h = setup({ tokenStatus: 503 });
    await h.engine.init();
    await h.engine.setWakeWordEnabled(true);
    h.detect();
    await h.settle();
    expect(h.snap().state).toBe("ERROR");
    await vi.advanceTimersByTimeAsync(3100);
    expect(h.snap()).toMatchObject({ state: "STANDBY", error: null, wakeWord: { status: "listening" } });
    expect(h.src.open).toBe(true);
  });

  it("mic denied when starting a session: error, no socket", async () => {
    const h = setup({ permission: "prompt" });
    await h.engine.init();
    h.src.failWith = domError("NotAllowedError");
    await h.engine.startSession();
    expect(h.snap()).toMatchObject({ state: "ERROR", sessionActive: false, error: { code: "mic-denied" }, mic: { permission: "denied" } });
    expect(h.requests).not.toContain("/api/voice/token");
  });
});

describe("typed turns", () => {
  it("without a session: uses Phase-1 text chat, shares history, returns to standby", async () => {
    const h = setup({ settings: { voiceOutput: false } });
    await h.engine.init();
    await h.engine.sendText("  hi ultron ");
    await h.engine.sendText("and again");
    expect(h.chatBodies[0]).toEqual({ message: "hi ultron", history: [] });
    expect(h.chatBodies[1]).toEqual({
      message: "and again",
      history: [{ role: "user", text: "hi ultron" }, { role: "model", text: "reply1" }],
    });
    const finals = h.events.filter((e) => e.type === "transcript" && e.final).map((e) => e.type === "transcript" && [e.role, e.text]);
    expect(finals).toEqual([["user", "hi ultron"], ["model", "reply1"], ["user", "and again"], ["model", "reply2"]]);
    expect(h.snap().state).toBe("STANDBY");
    expect(h.fc.calls).toHaveLength(0);
  });

  it("with a live session: goes over the socket instead", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.startSession();
    await h.engine.sendText("type this");
    expect(h.fc.last.sent.at(-1)!.payload).toEqual({ text: "type this" });
    expect(h.chatBodies).toHaveLength(0);
  });

  it("turn ids never collide between typed and voice turns", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.sendText("typed");
    await h.engine.startSession();
    h.fc.last.userSaid("spoken");
    h.fc.last.modelAudio(pcmB64());
    h.fc.last.modelSaid("answer");
    h.fc.last.turnComplete();
    const ids = h.events.filter((e) => e.type === "transcript" && e.final).map((e) => (e.type === "transcript" ? `${e.role}${e.turnId}` : ""));
    const typed = ids.slice(0, 2);
    const voice = ids.slice(2);
    expect(new Set([...typed, ...voice].map((s) => s.slice(s.search(/\d/)))).size).toBe(2);
  });
});

describe("metering, mic test, disposal", () => {
  it("getLevels reads the live input level and 0 output when nothing plays", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.startSession();
    h.src.frame(512, 8000);
    const l = h.engine.getLevels();
    expect(l.input).toBeGreaterThan(0.1);
    expect(l.output).toBe(0);
    expect(h.engine.getSpectrum("output", new Uint8Array(8))).toBe(false);
  });

  it("testMic opens and closes the meter without starting a session", async () => {
    const h = setup();
    await h.engine.init();
    expect(await h.engine.testMic()).toBe(true);
    expect(h.meter.start).toHaveBeenCalled();
    h.engine.stopMicTest();
    expect(h.meter.stop).toHaveBeenCalled();
    expect(h.snap().sessionActive).toBe(false);
  });

  it("testMic reports denial", async () => {
    const h = setup();
    await h.engine.init();
    h.meter.start.mockRejectedValueOnce(Object.assign(new Error("blocked"), { code: "mic-denied" }));
    expect(await h.engine.testMic()).toBe(false);
    expect(h.snap().mic.permission).toBe("denied");
  });

  it("dispose releases mic, wake engine, and socket", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.setWakeWordEnabled(true);
    h.detect();
    await h.settle();
    h.engine.dispose();
    await h.settle();
    expect(h.src.open).toBe(false);
    expect(h.wakeReleased).toEqual([true]);
    expect(h.fc.last.closed).toBe(true);
  });
});

describe("pre-integration audit regressions", () => {
  it("mute during a session, then the session ends: the mic is reopened so standby is not deaf", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.setWakeWordEnabled(true);
    h.detect();
    await h.settle();
    h.engine.setMuted(true);
    await h.settle();
    expect(h.src.open).toBe(false);
    h.engine.endSession();
    await h.settle();
    expect(h.src.open).toBe(true);
    expect(h.snap()).toMatchObject({ state: "STANDBY", wakeWord: { status: "listening" }, mic: { capturing: true }, muted: false });
  });

  it("ending the session while the microphone is still opening cancels it instead of starting anyway", async () => {
    const h = setup({ permission: "prompt" });
    await h.engine.init();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const realSubscribe = h.src.subscribe.bind(h.src);
    h.src.subscribe = async (e) => {
      await gate; // the permission prompt is still showing
      return realSubscribe(e);
    };
    const starting = h.engine.startSession();
    await h.settle();
    h.engine.endSession();
    release();
    await starting;
    await h.settle();
    expect(h.snap()).toMatchObject({ sessionActive: false, state: "STANDBY" });
    expect(h.fc.calls).toHaveLength(0);
    expect(h.src.open).toBe(false);
  });

  it("stopPreview() and stopMicTest() (called whenever Voice Studio unmounts) never cut off a live conversation", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.startSession();
    h.fc.last.modelAudio(pcmB64());
    expect(h.snap().state).toBe("SPEAKING");
    h.engine.stopPreview();
    h.engine.stopMicTest();
    expect(h.snap().state).toBe("SPEAKING");
    expect(h.fc.last.closed).toBe(false);
  });

  it("survives React StrictMode: init -> dispose -> init on one instance still wakes up", async () => {
    const h = setup({ settings: { wakeWord: { enabled: true, sensitivity: 0.5, cooldownMs: 2500 } } });
    const first = h.engine.init();
    h.engine.dispose();
    await first;
    await h.engine.init();
    expect(h.snap().wakeWord.status).toBe("listening");
    h.detect();
    await h.settle();
    expect(h.snap().sessionActive).toBe(true); // the detection reached the engine after the re-init
    expect(h.fc.calls).toHaveLength(1);
  });

  it("a user who turned wake word off is not silently re-enabled by a later settings change", async () => {
    const stale = { wakeWord: { enabled: true, sensitivity: 0.5, cooldownMs: 2500 } };
    const h = setup({ settings: stale });
    await h.engine.init();
    expect(h.snap().wakeWord.status).toBe("listening");
    await h.engine.setWakeWordEnabled(false);
    h.engine.configure({ ...DEFAULT_VOICE_SETTINGS, provider: "engine", voiceOutput: false, ...stale, volume: 0.5 });
    await h.settle();
    expect(h.src.open).toBe(false);
    expect(h.snap().wakeWord.status).toBe("ready");
  });

  it("reconnect after a drop sends the resume handle through the client config", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.startSession();
    h.fc.last.message({ sessionResumptionUpdate: { resumable: true, newHandle: "h" } });
    h.fc.last.drop();
    await h.settle();
    expect(h.fc.calls.at(-1)!.config.sessionResumption).toEqual({ handle: "h" });
  });
});

describe("VoiceEngine contract conformance (src/contracts/voice.ts)", () => {
  it("implements every method and keeps snapshots immutable with a stable server snapshot", async () => {
    const h = setup();
    const e = h.engine;
    for (const m of [
      "subscribe", "getSnapshot", "getServerSnapshot", "onEvent", "init", "configure", "startSession", "endSession",
      "setMuted", "interrupt", "sendText", "setWakeWordEnabled", "preview", "stopPreview", "getLevels", "getSpectrum",
      "testMic", "stopMicTest", "dispose",
    ] as const)
      expect(typeof e[m], m).toBe("function");
    expect(e.id).toBeTruthy();
    expect(e.label).toBeTruthy();

    const server = e.getServerSnapshot();
    const before = e.getSnapshot();
    await e.init();
    const after = e.getSnapshot();
    expect(after).not.toBe(before);
    expect(before.ready).toBe(false); // old snapshot untouched
    expect(e.getServerSnapshot()).toBe(server);
    expect(e.getSnapshot()).toBe(after); // stable between changes (useSyncExternalStore requirement)
    expect(e.getLevels()).toBe(e.getLevels()); // allocation-free
  });

  it("only emits states the UI can render, and reaches the main ones", async () => {
    const h = setup();
    await h.engine.init();
    await h.engine.setWakeWordEnabled(true);
    h.detect();
    await h.settle();
    h.fc.last.modelAudio(pcmB64());
    h.fc.last.interrupted();
    await vi.advanceTimersByTimeAsync(600);
    h.fc.failNext(...Array.from({ length: 6 }, () => new Error("x")));
    h.fc.last.drop();
    await vi.advanceTimersByTimeAsync(5000);
    const allowed = new Set(["STANDBY", "WAKE_DETECTED", "LISTENING", "THINKING", "SPEAKING", "INTERRUPTED", "ERROR"]);
    for (const s of h.states) expect(allowed.has(s), s).toBe(true);
    for (const s of ["STANDBY", "WAKE_DETECTED", "LISTENING", "SPEAKING", "INTERRUPTED", "ERROR"]) expect(h.states).toContain(s);
  });

  it("error events carry the contract shape and keep snapshot.error in sync", async () => {
    const h = setup({ tokenStatus: 503 });
    await h.engine.init();
    await h.engine.startSession();
    const err = h.events.find((e) => e.type === "error");
    expect(err).toMatchObject({ type: "error", error: { code: expect.any(String), message: expect.any(String), recoverable: expect.any(Boolean) } });
    expect(h.snap().error).toEqual(err && err.type === "error" ? err.error : null);
  });
});
