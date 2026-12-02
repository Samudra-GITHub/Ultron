// Frontend integration tests: engine selection, VoiceEngine contract conformance, state transitions and
// error handling for both engines, plus the pure UI decisions (primary action, privacy copy).
// Everything here is mocked. It proves wiring and state logic only, not real mic / wake-word / Gemini behaviour.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_VOICE_SETTINGS,
  VOICE_STATES,
  type VoiceEngine,
  type VoiceEvent,
  type VoiceSnapshot,
  type VoiceState,
} from "@/contracts/voice";
import { BrowserFallbackEngine } from "@/services/voice/browser-engine";
import { createEngine, parseEngineKind } from "@/services/voice/create-engine";
import { GeminiLiveEngine } from "@/services/voice/live";
import { primaryAction } from "@/state/primary-action";
import { privacyPoints } from "@/state/privacy";

// ---------- fakes ----------
class FakeRecognition {
  static instances: FakeRecognition[] = [];
  lang = "";
  interimResults = false;
  continuous = false;
  aborted = false;
  onresult: ((e: unknown) => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  constructor() {
    FakeRecognition.instances.push(this);
  }
  start() {}
  abort() {
    this.aborted = true;
  }
  final(text: string) {
    this.onresult?.({ resultIndex: 0, results: { length: 1, 0: { isFinal: true, 0: { transcript: text } } } });
  }
}

class FakeTrack {
  readyState = "live";
  enabled = true;
  stop = vi.fn(() => (this.readyState = "ended"));
}

class FakeAudioContext {
  createAnalyser() {
    return { fftSize: 512, smoothingTimeConstant: 0, connect() {}, disconnect() {}, getByteTimeDomainData: (a: Uint8Array) => a.fill(128), getByteFrequencyData: (a: Uint8Array) => a.fill(0) };
  }
  createMediaStreamSource() {
    return { connect() {}, disconnect() {} };
  }
  resume() {
    return Promise.resolve();
  }
  close() {
    return Promise.resolve();
  }
}

const speech = { getVoices: () => [], speak: vi.fn(), cancel: vi.fn() };

function stubBrowser(opts: { micError?: string } = {}) {
  FakeRecognition.instances = [];
  const track = new FakeTrack();
  const getUserMedia = vi.fn(async () => {
    if (opts.micError) throw new DOMException(opts.micError, opts.micError);
    return { getAudioTracks: () => [track], getTracks: () => [track] };
  });
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia },
    permissions: { query: vi.fn(async () => ({ state: "prompt", onchange: null })) },
  });
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("SpeechRecognition", FakeRecognition);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("speechSynthesis", speech);
  vi.stubGlobal("SpeechSynthesisUtterance", class { onend: (() => void) | null = null; onerror: (() => void) | null = null; onboundary: (() => void) | null = null; });
  return { track };
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const hangUntilAbort = (_url: unknown, init?: RequestInit) =>
  new Promise<Response>((_, reject) =>
    init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))),
  );

function watch(engine: VoiceEngine) {
  const events: VoiceEvent[] = [];
  const states: VoiceState[] = [engine.getSnapshot().state];
  engine.onEvent((e) => events.push(e));
  engine.subscribe(() => {
    const s = engine.getSnapshot().state;
    if (states.at(-1) !== s) states.push(s);
  });
  return { events, states };
}

beforeEach(() => {
  speech.speak.mockClear();
  speech.cancel.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ---------- engine selection ----------
describe("engine selection", () => {
  it("defaults to Gemini Live and only picks the fallback when explicitly asked", () => {
    expect(parseEngineKind(undefined)).toBe("live");
    expect(parseEngineKind("live")).toBe("live");
    expect(parseEngineKind("")).toBe("live");
    expect(parseEngineKind("BROWSER")).toBe("live");
    expect(parseEngineKind(["browser"])).toBe("live");
    expect(parseEngineKind("browser")).toBe("browser");
  });
  it("creates the matching engine and is safe to construct during SSR (no window)", () => {
    expect(typeof window).toBe("undefined");
    expect(createEngine("live")).toBeInstanceOf(GeminiLiveEngine);
    expect(createEngine("live").id).toBe("gemini-live");
    expect(createEngine("browser")).toBeInstanceOf(BrowserFallbackEngine);
    expect(createEngine("browser").id).toBe("browser-fallback");
  });
});

// ---------- contract conformance ----------
const METHODS = [
  "subscribe", "getSnapshot", "getServerSnapshot", "onEvent", "init", "configure", "startSession", "endSession",
  "setMuted", "interrupt", "sendText", "setWakeWordEnabled", "preview", "stopPreview", "getLevels", "getSpectrum",
  "testMic", "stopMicTest", "dispose",
] as const;
const SNAPSHOT_KEYS: (keyof VoiceSnapshot)[] = ["ready", "state", "sessionActive", "muted", "mic", "wakeWord", "capabilities", "error"];
const CAP_KEYS = ["wakeWord", "streamingAudio", "voiceBargeIn", "speechInput", "providers", "engineVoices", "description"];

describe.each([["live"], ["browser"]] as const)("VoiceEngine contract: %s engine", (kind) => {
  it("exposes every contract method", () => {
    const engine = createEngine(kind) as unknown as Record<string, unknown>;
    for (const m of METHODS) expect(typeof engine[m], m).toBe("function");
  });
  it("starts in a valid, quiet, truthful snapshot", () => {
    const engine = createEngine(kind);
    const s = engine.getSnapshot();
    expect(Object.keys(s).sort()).toEqual([...SNAPSHOT_KEYS].sort());
    expect(Object.keys(s.capabilities).sort()).toEqual([...CAP_KEYS].sort());
    expect(VOICE_STATES).toContain(s.state);
    expect(s.state).toBe("STANDBY");
    expect(s.ready).toBe(false);
    expect(s.sessionActive).toBe(false);
    expect(s.mic.capturing).toBe(false);
    expect(s.capabilities.wakeWord).toBe(false); // never claimed before the engine has probed config + hardware
    expect(s.wakeWord.status).toBe("unavailable");
    expect(engine.getServerSnapshot()).toBe(engine.getServerSnapshot());
  });
  it("replaces the snapshot object on change and notifies subscribers", async () => {
    const engine = createEngine(kind);
    const listener = vi.fn();
    engine.subscribe(listener);
    const before = engine.getSnapshot();
    // Typed turn against an unreachable server: state changes THINKING -> ERROR, both notify.
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: { code: "x", message: "nope" } }, 500)));
    await engine.sendText("hi");
    expect(listener).toHaveBeenCalled();
    expect(engine.getSnapshot()).not.toBe(before);
  });
  it("disables mic-dependent controls cleanly before init", () => {
    const engine = createEngine(kind);
    expect(engine.getLevels()).toEqual({ input: 0, output: 0 });
    expect(() => engine.setMuted(true)).not.toThrow();
    expect(engine.getSnapshot().muted).toBe(false);
  });
});

// ---------- Gemini Live engine: state + errors ----------
describe("GeminiLiveEngine (frontend-visible behaviour)", () => {
  const liveEngine = (fetchImpl: typeof fetch) => {
    const e = new GeminiLiveEngine({ fetch: fetchImpl });
    e.configure({ ...DEFAULT_VOICE_SETTINGS, voiceOutput: false });
    return e;
  };

  it("surfaces missing Live config as a recoverable ERROR and never falls back on its own", async () => {
    stubBrowser();
    const fetchMock = vi.fn(async () => json({}, 404));
    const engine = liveEngine(fetchMock as unknown as typeof fetch);
    const { events } = watch(engine);
    await engine.startSession();
    expect(engine.getSnapshot().state).toBe("ERROR");
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().mic.capturing).toBe(false);
    const err = events.find((e) => e.type === "error");
    expect(err?.type === "error" && err.error).toMatchObject({ code: "missing-config", recoverable: true });
    expect(err?.type === "error" && err.error.message).toContain("GEMINI_API_KEY");
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(engine.id).toBe("gemini-live");
  });

  it("init marks the engine ready with every capability off when the server is unreachable", async () => {
    stubBrowser();
    const engine = liveEngine(vi.fn(async () => Promise.reject(new Error("offline"))) as unknown as typeof fetch);
    await engine.init();
    const s = engine.getSnapshot();
    expect(s.ready).toBe(true);
    expect(s.capabilities.streamingAudio).toBe(false);
    expect(s.capabilities.wakeWord).toBe(false);
    expect(["unavailable", "needs-config"]).toContain(s.wakeWord.status);
    expect(s.wakeWord.reason).toBeTruthy();
    await expect(engine.setWakeWordEnabled(true)).rejects.toThrow();
  });

  it("typed turn: THINKING -> STANDBY with transcripts for both sides", async () => {
    const engine = liveEngine(vi.fn(async () => json({ reply: "Hello." })) as unknown as typeof fetch);
    const { events, states } = watch(engine);
    await engine.sendText("hi");
    expect(states).toEqual(["STANDBY", "THINKING", "STANDBY"]);
    expect(events.filter((e) => e.type === "transcript" && e.final).map((e) => e.type === "transcript" && e.text)).toEqual(["hi", "Hello."]);
  });

  it("typed turn failure: ERROR with the failing turn id and the server's message", async () => {
    const engine = liveEngine(
      vi.fn(async () => json({ error: { code: "missing_config", message: "GEMINI_API_KEY is not set." } }, 503)) as unknown as typeof fetch,
    );
    const { events } = watch(engine);
    await engine.sendText("hi");
    expect(engine.getSnapshot().state).toBe("ERROR");
    const err = events.find((e) => e.type === "error");
    expect(err?.type === "error" && err.turnId).toBeTypeOf("number");
    expect(err?.type === "error" && err.error.message).toContain("GEMINI_API_KEY");
  });

  it("interrupt works while a typed reply is being spoken (no voice session)", async () => {
    stubBrowser();
    const engine = new GeminiLiveEngine({ fetch: vi.fn(async () => json({ reply: "A long reply." })) as unknown as typeof fetch });
    engine.configure({ ...DEFAULT_VOICE_SETTINGS, voiceOutput: true, provider: "browser" });
    const turn = engine.sendText("hi");
    await vi.waitFor(() => expect(engine.getSnapshot().state).toBe("SPEAKING"));
    expect(speech.speak).toHaveBeenCalled();
    engine.interrupt();
    expect(speech.cancel).toHaveBeenCalled();
    expect(engine.getSnapshot().state).toBe("STANDBY");
    await turn;
    expect(engine.getSnapshot().state).toBe("STANDBY");
  });
});

// ---------- browser fallback engine: state machine ----------
describe("BrowserFallbackEngine state transitions", () => {
  async function ready(fetchImpl: typeof fetch = vi.fn() as unknown as typeof fetch, mic?: { micError?: string }) {
    const env = stubBrowser(mic);
    vi.stubGlobal("fetch", fetchImpl);
    const engine = new BrowserFallbackEngine();
    engine.configure({ ...DEFAULT_VOICE_SETTINGS, voiceOutput: false });
    await engine.init();
    return { engine, ...env, ...watch(engine) };
  }
  const rec = () => FakeRecognition.instances.at(-1)!;

  it("start -> LISTENING with the mic marked live; end releases the device", async () => {
    const { engine, track } = await ready();
    await engine.startSession();
    expect(engine.getSnapshot()).toMatchObject({ state: "LISTENING", sessionActive: true, mic: { capturing: true, permission: "granted" } });
    expect(rec().lang).toBe("en-IN");
    engine.endSession();
    expect(track.stop).toHaveBeenCalled();
    expect(rec().aborted).toBe(true);
    expect(engine.getSnapshot()).toMatchObject({ state: "STANDBY", sessionActive: false, mic: { capturing: false } });
  });

  it("mute stops recognition and the privacy indicator; unmute resumes listening", async () => {
    const { engine } = await ready();
    await engine.startSession();
    const first = rec();
    engine.setMuted(true);
    expect(first.aborted).toBe(true);
    expect(engine.getSnapshot()).toMatchObject({ state: "STANDBY", muted: true, mic: { capturing: false } });
    engine.setMuted(false);
    expect(engine.getSnapshot()).toMatchObject({ state: "LISTENING", muted: false, mic: { capturing: true } });
    expect(rec()).not.toBe(first);
  });

  it("final speech -> THINKING; interrupt -> INTERRUPTED -> LISTENING again", async () => {
    vi.useFakeTimers();
    const { engine, states } = await ready(vi.fn(hangUntilAbort) as unknown as typeof fetch);
    await engine.startSession();
    rec().final("hello ultron");
    expect(engine.getSnapshot().state).toBe("THINKING");
    engine.interrupt();
    expect(engine.getSnapshot().state).toBe("INTERRUPTED");
    await vi.advanceTimersByTimeAsync(500);
    expect(engine.getSnapshot().state).toBe("LISTENING");
    expect(states).toEqual(["STANDBY", "LISTENING", "THINKING", "INTERRUPTED", "LISTENING"]);
  });

  it("interrupt works on a spoken typed reply with no session", async () => {
    stubBrowser();
    vi.stubGlobal("fetch", vi.fn(async () => json({ reply: "Long reply." })));
    const engine = new BrowserFallbackEngine();
    engine.configure({ ...DEFAULT_VOICE_SETTINGS, voiceOutput: true, provider: "browser" });
    const turn = engine.sendText("hi");
    await vi.waitFor(() => expect(engine.getSnapshot().state).toBe("SPEAKING"));
    vi.useFakeTimers(); // after the real fetch/stream work is done; only the 450 ms resume timer needs faking
    engine.interrupt();
    expect(engine.getSnapshot().state).toBe("INTERRUPTED");
    await vi.advanceTimersByTimeAsync(500);
    expect(engine.getSnapshot().state).toBe("STANDBY");
    await turn;
  });

  it("blocked mic: ERROR with code mic-denied, permission denied, nothing left running", async () => {
    const { engine, events } = await ready(undefined, { micError: "NotAllowedError" });
    await engine.startSession();
    expect(engine.getSnapshot()).toMatchObject({ state: "ERROR", sessionActive: false, mic: { permission: "denied", capturing: false } });
    const err = events.find((e) => e.type === "error");
    expect(err?.type === "error" && err.error).toMatchObject({ code: "mic-denied", recoverable: true });
    expect(FakeRecognition.instances).toHaveLength(0);
  });

  it("fatal recognizer error ends the session and releases the mic", async () => {
    const { engine, track } = await ready();
    await engine.startSession();
    rec().onerror?.({ error: "not-allowed" });
    expect(engine.getSnapshot()).toMatchObject({ state: "ERROR", sessionActive: false, mic: { permission: "denied", capturing: false } });
    expect(track.stop).toHaveBeenCalled();
  });

  it("a recognizer that keeps dying instantly stops with an error instead of looping", async () => {
    vi.useFakeTimers();
    const { engine, events } = await ready();
    await engine.startSession();
    for (let i = 0; i < 10 && engine.getSnapshot().sessionActive; i++) {
      rec().onend?.();
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(engine.getSnapshot()).toMatchObject({ state: "ERROR", sessionActive: false });
    expect(events.some((e) => e.type === "error" && e.error.code === "recognizer-loop")).toBe(true);
  });
});

// ---------- pure UI decisions ----------
describe("primaryAction", () => {
  it("lets a typed reply (no session) be interrupted instead of starting a session", () => {
    expect(primaryAction("SPEAKING", false)).toBe("interrupt");
    expect(primaryAction("THINKING", false)).toBe("interrupt");
  });
  it("covers the rest of the table", () => {
    expect(primaryAction("STANDBY", false)).toBe("start");
    expect(primaryAction("ERROR", false)).toBe("start");
    expect(primaryAction("LISTENING", true)).toBe("end");
    expect(primaryAction("SPEAKING", true)).toBe("interrupt");
    expect(primaryAction("INTERRUPTED", true)).toBe("end");
  });
});

describe("privacyPoints reflects the engine's real capabilities", () => {
  const base = { wakeWord: false, streamingAudio: false, voiceBargeIn: false, speechInput: true, providers: ["browser" as const], engineVoices: [], description: "" };
  const text = (pts: ReturnType<typeof privacyPoints>) => pts.map((p) => `${p.title} ${p.body}`).join("\n");

  it("browser pipeline: browser transcription, text-only to Gemini, no wake word", () => {
    const t = text(privacyPoints(base, { status: "unavailable" }, "browser", true));
    expect(t).toContain("Speech recognition is done by your browser");
    expect(t).toContain("Only the resulting text goes to Gemini");
    expect(t).toContain("No wake-word listening");
    expect(t).not.toContain("streamed to Gemini");
  });
  it("Gemini Live: says audio is streamed to Gemini and never claims text-only", () => {
    const t = text(privacyPoints({ ...base, streamingAudio: true, wakeWord: true }, { status: "ready" }, "engine", true));
    expect(t).toContain("streamed to Gemini");
    expect(t).not.toContain("Only the resulting text");
    expect(t).toContain("Wake word is off");
  });
  it("wake word listening: warns that the mic stays open", () => {
    const t = text(privacyPoints({ ...base, streamingAudio: true, wakeWord: true }, { status: "listening" }, "engine", true));
    expect(t).toContain("The mic is open while wake-word mode is on");
    expect(t).not.toContain("only open during a session");
  });
  it("mentions ElevenLabs only when it will actually receive text", () => {
    const caps = { ...base, streamingAudio: true };
    expect(text(privacyPoints(caps, { status: "unavailable" }, "elevenlabs", true))).toContain("ElevenLabs");
    expect(text(privacyPoints(caps, { status: "unavailable" }, "elevenlabs", false))).not.toContain("ElevenLabs");
    expect(text(privacyPoints(caps, { status: "unavailable" }, "browser", true))).not.toContain("ElevenLabs");
  });
});
