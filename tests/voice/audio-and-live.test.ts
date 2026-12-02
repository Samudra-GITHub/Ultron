// MOCKED: fake mic frames, fake AudioContext, fake Live socket.
import { afterEach, describe, expect, it, vi } from "vitest";
import { AudioStreamingService } from "@/services/voice/live/audio-streaming-service";
import { ConversationMemoryService } from "@/services/voice/live/conversation-memory-service";
import { GeminiLiveService, type LiveHandlers } from "@/services/voice/live/gemini-live-service";
import { base64ToInt16, int16ToBase64, rmsInt16 } from "@/services/voice/live/pcm";
import { MicrophoneService } from "@/services/voice/live/microphone-service";
import { LIVE_INPUT_MIME, END_CONVERSATION_TOOL } from "@/lib/live-config";
import { asContext, FakeAudioContext, FakeFrameSource, makeFakeConnector, pcmB64 } from "./helpers";

describe("pcm", () => {
  it("round-trips Int16 through base64 and measures level", () => {
    const pcm = Int16Array.from([0, 1000, -1000, 32767, -32768]);
    expect(Array.from(base64ToInt16(int16ToBase64(pcm)))).toEqual(Array.from(pcm));
    expect(rmsInt16(new Int16Array(10))).toBe(0);
    expect(rmsInt16(new Int16Array(10).fill(16384))).toBeCloseTo(0.5, 2);
  });
  it("ignores a dangling odd byte", () => {
    expect(base64ToInt16(btoa("abc")).length).toBe(1);
  });
});

async function streamHarness(opts = {}) {
  const src = new FakeFrameSource();
  const mic = new MicrophoneService(async () => src);
  await mic.start();
  const ctx = new FakeAudioContext();
  let now = 0;
  const svc = new AudioStreamingService({ mic, createContext: () => asContext(ctx), now: () => now }, opts);
  return { src, mic, ctx, svc, advance: (ms: number) => (now += ms) };
}

describe("AudioStreamingService capture", () => {
  it("sends NOTHING while in standby (no sink attached)", async () => {
    const { src, svc } = await streamHarness();
    const sink = vi.fn();
    src.frame();
    src.frame();
    expect(sink).not.toHaveBeenCalled();
    expect(svc.getInputLevel()).toBe(0);
  });

  it("buffers pre-roll until the gate opens, then flushes in order and streams live", async () => {
    const { src, svc } = await streamHarness();
    const sent: Int16Array[] = [];
    svc.beginCapture((b64) => sent.push(base64ToInt16(b64)));
    src.frame(4, 1);
    src.frame(4, 2);
    expect(sent).toHaveLength(0);
    svc.openGate();
    expect(sent.map((s) => s[0])).toEqual([1, 2]);
    src.frame(4, 3);
    expect(sent.map((s) => s[0])).toEqual([1, 2, 3]);
  });

  it("caps pre-roll to the configured window (drops oldest)", async () => {
    const { src, svc } = await streamHarness({ preRollMs: 1000 }); // 16000 samples
    const sent: number[] = [];
    svc.beginCapture((b64) => sent.push(base64ToInt16(b64)[0] as number));
    for (let i = 1; i <= 40; i++) src.frame(512, i); // 20480 samples > 16000
    svc.openGate();
    expect(sent[0]).toBeGreaterThan(1);
    expect(sent.at(-1)).toBe(40);
    expect(sent.length * 512).toBeLessThanOrEqual(16000 + 512);
  });

  it("re-buffers when the gate closes (reconnect) and stops on endCapture", async () => {
    const { src, svc } = await streamHarness();
    const sink = vi.fn();
    svc.beginCapture(sink);
    svc.openGate();
    src.frame(4, 1);
    svc.closeGate();
    src.frame(4, 2);
    expect(sink).toHaveBeenCalledTimes(1);
    svc.openGate();
    expect(sink).toHaveBeenCalledTimes(2);
    svc.endCapture();
    src.frame(4, 3);
    expect(sink).toHaveBeenCalledTimes(2);
  });

  it("drops audio while muted", async () => {
    const { src, svc } = await streamHarness();
    const sink = vi.fn();
    svc.beginCapture(sink);
    svc.openGate();
    svc.setMuted(true);
    src.frame(4, 5);
    expect(sink).not.toHaveBeenCalled();
    svc.setMuted(false);
    src.frame(4, 5);
    expect(sink).toHaveBeenCalledTimes(1);
  });

  it("detects speech start/end with a hangover", async () => {
    const { src, svc, advance } = await streamHarness({ hangoverMs: 500 });
    const cb = vi.fn();
    svc.onSpeech(cb);
    svc.beginCapture(() => undefined);
    src.frame(512, 0); // silence
    expect(cb).not.toHaveBeenCalled();
    src.frame(512, 8000); // loud
    expect(cb).toHaveBeenLastCalledWith(true);
    advance(300);
    src.frame(512, 0);
    expect(cb).toHaveBeenCalledTimes(1); // still within hangover
    advance(300);
    src.frame(512, 0);
    expect(cb).toHaveBeenLastCalledWith(false);
  });
});

describe("AudioStreamingService playback", () => {
  it("schedules chunks back-to-back and fires drain when the queue plays out", async () => {
    const { ctx, svc } = await streamHarness();
    const drain = vi.fn();
    svc.onDrain(drain);
    svc.enqueue(pcmB64(2400)); // 100 ms at 24 kHz
    svc.enqueue(pcmB64(2400));
    expect(ctx.sources).toHaveLength(2);
    expect(ctx.sources[1]!.startedAt! - ctx.sources[0]!.startedAt!).toBeCloseTo(0.1, 5);
    expect(svc.playing).toBe(true);
    ctx.sources[0]!.finish();
    expect(drain).not.toHaveBeenCalled();
    ctx.sources[1]!.finish();
    expect(drain).toHaveBeenCalledTimes(1);
    expect(svc.playing).toBe(false);
  });

  it("interruptPlayback silences everything immediately without a drain event", async () => {
    const { ctx, svc } = await streamHarness();
    const drain = vi.fn();
    svc.onDrain(drain);
    svc.enqueue(pcmB64());
    svc.enqueue(pcmB64());
    svc.interruptPlayback();
    expect(ctx.sources.every((s) => s.stopped)).toBe(true);
    expect(svc.playing).toBe(false);
    ctx.sources.forEach((s) => s.finish());
    expect(drain).not.toHaveBeenCalled();
    svc.enqueue(pcmB64()); // new audio after the interruption starts fresh
    expect(ctx.sources.at(-1)!.startedAt).toBeCloseTo(0.02, 5);
  });
});

describe("GeminiLiveService", () => {
  const handlers = () => {
    const h = {
      audio: [] as string[],
      transcripts: [] as [string, string][],
      interrupted: vi.fn(),
      turnComplete: vi.fn(),
      tool: [] as { id: string; name: string }[],
      goAway: vi.fn(),
      handle: [] as string[],
      close: vi.fn(),
      error: vi.fn(),
    };
    const api: LiveHandlers = {
      onAudio: (b) => h.audio.push(b),
      onInterrupted: h.interrupted,
      onTurnComplete: h.turnComplete,
      onTranscript: (r, t) => h.transcripts.push([r, t]),
      onToolCall: (c) => h.tool.push(c),
      onGoAway: h.goAway,
      onResumable: (x) => h.handle.push(x),
      onClose: h.close,
      onError: h.error,
    };
    return { h, api };
  };
  const base = { token: "auth_tokens/t", apiVersion: "v1beta", model: "m", voice: "Kore" };
  afterEach(() => vi.useRealTimers());

  it("connects with the ephemeral token and the shared locked config", async () => {
    const fc = makeFakeConnector();
    const live = new GeminiLiveService(fc.connector);
    await live.connect({ ...base, languageHint: "en-IN" }, handlers().api);
    const p = fc.calls[0]!;
    expect(p.token).toBe("auth_tokens/t");
    expect(p.config.responseModalities).toEqual(["AUDIO"]);
    expect(p.config.sessionResumption).toEqual({});
    expect(JSON.stringify(p.config.tools)).toContain(END_CONVERSATION_TOOL);
    expect(p.config.realtimeInputConfig?.automaticActivityDetection?.disabled).toBe(false);
    expect(JSON.stringify(p.config.systemInstruction)).toContain("Hinglish");
    expect(live.connected).toBe(true);
  });

  it("passes a resume handle when reconnecting", async () => {
    const fc = makeFakeConnector();
    await new GeminiLiveService(fc.connector).connect({ ...base, resumeHandle: "h-1" }, handlers().api);
    expect(fc.calls[0]!.config.sessionResumption).toEqual({ handle: "h-1" });
  });

  it("sends 16 kHz PCM audio, text, tool responses and stream end", async () => {
    const fc = makeFakeConnector();
    const live = new GeminiLiveService(fc.connector);
    await live.connect(base, handlers().api);
    live.sendAudio("AAAA");
    live.sendText("hello");
    live.sendAudioStreamEnd();
    live.sendToolResponse("c1", "end_conversation");
    const sent = fc.last.sent.map((s) => s.payload);
    expect(sent[0]).toEqual({ audio: { data: "AAAA", mimeType: LIVE_INPUT_MIME } });
    expect(LIVE_INPUT_MIME).toBe("audio/pcm;rate=16000");
    expect(sent[1]).toEqual({ text: "hello" });
    expect(sent[2]).toEqual({ audioStreamEnd: true });
    expect(sent[3]).toEqual({ functionResponses: [{ id: "c1", name: "end_conversation", response: { result: "ok" } }] });
  });

  it("dispatches server messages (multi-part audio, transcripts, interruption, tools, goAway, resumption)", async () => {
    const fc = makeFakeConnector();
    const { h, api } = handlers();
    await new GeminiLiveService(fc.connector).connect(base, api);
    const s = fc.last;
    s.modelAudio("A1", "A2");
    s.userSaid("hi ");
    s.modelSaid("hello");
    s.interrupted();
    s.turnComplete();
    s.message({ toolCall: { functionCalls: [{ id: "c9", name: "end_conversation" }] } });
    s.message({ goAway: { timeLeft: "50s" } });
    s.message({ sessionResumptionUpdate: { resumable: true, newHandle: "h-2" } });
    s.message({ sessionResumptionUpdate: { resumable: false, newHandle: "ignored" } });
    expect(h.audio).toEqual(["A1", "A2"]);
    expect(h.transcripts).toEqual([["user", "hi "], ["model", "hello"]]);
    expect(h.interrupted).toHaveBeenCalledTimes(1);
    expect(h.turnComplete).toHaveBeenCalledTimes(1);
    expect(h.tool).toEqual([{ id: "c9", name: "end_conversation" }]);
    expect(h.goAway).toHaveBeenCalledWith(50_000);
    expect(h.handle).toEqual(["h-2"]);
  });

  it("distinguishes clean close from an unexpected drop and ignores late messages", async () => {
    const fc = makeFakeConnector();
    const a = handlers();
    const live = new GeminiLiveService(fc.connector);
    await live.connect(base, a.api);
    live.close();
    expect(fc.last.closed).toBe(true);
    fc.last.modelAudio("late");
    expect(a.h.audio).toEqual([]);

    const b = handlers();
    const live2 = new GeminiLiveService(fc.connector);
    await live2.connect(base, b.api);
    fc.last.drop(1011);
    expect(b.h.close).toHaveBeenCalledWith({ clean: false, code: 1011, reason: "dropped" });
    expect(live2.connected).toBe(false);
    live2.sendAudio("AAAA"); // must not throw
  });

  it("maps credential/connect failures to live-connect-failed", async () => {
    const fc = makeFakeConnector();
    fc.failNext(new Error("401 invalid token"));
    await expect(new GeminiLiveService(fc.connector).connect(base, handlers().api)).rejects.toMatchObject({
      code: "live-connect-failed",
      message: expect.stringContaining("invalid token"),
    });
  });

  it("times out a hung connection", async () => {
    vi.useFakeTimers();
    const live = new GeminiLiveService(() => new Promise(() => undefined));
    const p = live.connect({ ...base, connectTimeoutMs: 5000 }, handlers().api);
    const assertion = expect(p).rejects.toMatchObject({ code: "live-connect-failed" });
    await vi.advanceTimersByTimeAsync(5001);
    await assertion;
  });
});

describe("ConversationMemoryService", () => {
  it("stores turns, bounds them, and never starts history with a model turn", () => {
    const m = new ConversationMemoryService(undefined, 3);
    m.add("user", "a");
    m.add("model", "b");
    m.add("user", "c");
    m.add("model", "d");
    m.add("user", "   "); // ignored
    expect(m.all().map((t) => t.text)).toEqual(["b", "c", "d"]);
    expect(m.history().map((t) => t.text)).toEqual(["c", "d"]);
  });
  it("builds a bounded recap for re-seeding and clears", () => {
    const m = new ConversationMemoryService();
    expect(m.seedText()).toBeNull();
    m.add("user", "my name is Ravi");
    m.add("model", "Noted, Ravi.");
    expect(m.seedText()).toContain("User: my name is Ravi");
    expect(m.seedText(20)).not.toContain("my name is Ravi");
    m.clear();
    expect(m.all()).toHaveLength(0);
  });
});
