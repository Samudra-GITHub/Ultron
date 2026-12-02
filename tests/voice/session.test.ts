// MOCKED: fake socket (real GeminiLiveService + ConversationSessionService), stub audio layer, fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioStreamingService } from "@/services/voice/live/audio-streaming-service";
import { ConversationMemoryService } from "@/services/voice/live/conversation-memory-service";
import { ConversationSessionService, type SessionOptions } from "@/services/voice/live/conversation-session-service";
import { VoiceServiceError } from "@/services/voice/live/errors";
import { GeminiLiveService } from "@/services/voice/live/gemini-live-service";
import { makeFakeConnector, pcmB64, token } from "./helpers";

class StubStreaming {
  calls: string[] = [];
  playing = false;
  enqueued = 0;
  private speech = new Set<(s: boolean) => void>();
  private drain = new Set<() => void>();
  beginCapture(sink: (b: string) => void) {
    this.calls.push("begin");
    this.sink = sink;
  }
  sink: ((b: string) => void) | null = null;
  openGate() {
    this.calls.push("open");
  }
  closeGate() {
    this.calls.push("close");
  }
  endCapture() {
    this.calls.push("end");
  }
  setMuted(m: boolean) {
    this.calls.push(`mute:${m}`);
  }
  enqueue() {
    this.enqueued++;
    this.playing = true;
  }
  interruptPlayback() {
    this.calls.push("interrupt");
    this.playing = false;
  }
  onSpeech(fn: (s: boolean) => void) {
    this.speech.add(fn);
    return () => this.speech.delete(fn);
  }
  onDrain(fn: () => void) {
    this.drain.add(fn);
    return () => this.drain.delete(fn);
  }
  userSpeech(b: boolean) {
    this.speech.forEach((f) => f(b));
  }
  finishPlayback() {
    this.playing = false;
    this.drain.forEach((f) => f());
  }
}

function harness(opts: Partial<SessionOptions> = {}, fetchToken?: () => Promise<ReturnType<typeof token>>) {
  const fc = makeFakeConnector();
  const streaming = new StubStreaming();
  const memory = new ConversationMemoryService();
  const log: unknown[][] = [];
  let turn = 0;
  const tokens = vi.fn(fetchToken ?? (async () => token()));
  const session = new ConversationSessionService({
    streaming: streaming as unknown as AudioStreamingService,
    memory,
    fetchToken: tokens,
    nextTurnId: () => ++turn,
    createLive: () => new GeminiLiveService(fc.connector),
    opts: { reconnectBaseDelayMs: 10, ...opts },
    hooks: {
      onPhase: (p) => log.push(["phase", p]),
      onTranscript: (id, role, text, final) => log.push(["tr", id, role, text, final]),
      onNotice: (m) => log.push(["notice", m]),
      onError: (e) => log.push(["error", e.code]),
      onEnded: (r) => log.push(["ended", r]),
    },
  });
  const phases = () => log.filter((l) => l[0] === "phase").map((l) => l[1]);
  const ended = () => log.find((l) => l[0] === "ended")?.[1];
  const errors = () => log.filter((l) => l[0] === "error").map((l) => l[1]);
  return { fc, streaming, memory, log, session, tokens, phases, ended, errors };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("ConversationSessionService lifecycle", () => {
  it("holds audio from the start, opens the gate once the socket is up, then listens", async () => {
    const h = harness();
    await h.session.start({ voice: "Kore" });
    expect(h.streaming.calls).toEqual(["begin", "open"]); // capture began BEFORE connect finished
    expect(h.tokens).toHaveBeenCalledWith({ voice: "Kore" });
    expect(h.fc.calls[0]!.token).toBe("auth_tokens/test");
    expect(h.phases()).toEqual(["connecting", "listening"]);
    expect(h.session.isActive).toBe(true);
  });

  it("false trigger: ends with no-speech if the user never talks, and releases capture", async () => {
    const h = harness({ noSpeechTimeoutMs: 8000 });
    await h.session.start();
    await vi.advanceTimersByTimeAsync(7999);
    expect(h.session.isActive).toBe(true);
    await vi.advanceTimersByTimeAsync(2);
    expect(h.ended()).toBe("no-speech");
    expect(h.streaming.calls).toContain("end");
    expect(h.fc.last.closed).toBe(true);
  });

  it("user speech cancels the no-speech timeout", async () => {
    const h = harness({ noSpeechTimeoutMs: 8000, idleTimeoutMs: 60_000, thinkingTimeoutMs: 60_000 });
    await h.session.start();
    h.streaming.userSpeech(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.session.isActive).toBe(true);
  });

  it("full exchange: transcripts, speaking, drain, then idle timeout back to standby", async () => {
    const h = harness({ idleTimeoutMs: 5000 });
    await h.session.start();
    const s = h.fc.last;
    s.userSaid("what time ");
    s.userSaid("is it");
    s.modelAudio(pcmB64()); // model starts answering
    s.modelSaid("It is noon, Boss.");
    s.turnComplete(); // audio still playing: wait for drain
    expect(h.phases().at(-1)).toBe("speaking");
    h.streaming.finishPlayback();
    expect(h.phases().at(-1)).toBe("listening");

    const tr = h.log.filter((l) => l[0] === "tr");
    expect(tr.filter((t) => t[4] === false).map((t) => t[3])).toContain("what time is it"); // incremental
    expect(tr.filter((t) => t[4] === true).map((t) => [t[2], t[3]])).toEqual([
      ["user", "what time is it"],
      ["model", "It is noon, Boss."],
    ]);
    expect(new Set(tr.map((t) => t[1])).size).toBe(1); // one turn id for the exchange
    expect(h.memory.all().map((t) => t.role)).toEqual(["user", "model"]);
    expect(h.streaming.enqueued).toBe(1);

    await vi.advanceTimersByTimeAsync(5001);
    expect(h.ended()).toBe("idle");
  });

  it("the next exchange gets a new turn id", async () => {
    const h = harness();
    await h.session.start();
    const s = h.fc.last;
    s.userSaid("one");
    s.modelAudio(pcmB64());
    s.modelSaid("a");
    s.turnComplete();
    h.streaming.finishPlayback();
    s.userSaid("two");
    s.modelAudio(pcmB64());
    s.modelSaid("b");
    s.turnComplete();
    const ids = h.log.filter((l) => l[0] === "tr" && l[4] === true).map((l) => l[1]);
    expect(ids).toEqual([1, 1, 2, 2]);
  });

  it("thinking: speech then silence shows THINKING, and gives up if the model never answers", async () => {
    const h = harness({ thinkingTimeoutMs: 3000, idleTimeoutMs: 60_000 });
    await h.session.start();
    h.streaming.userSpeech(true);
    h.streaming.userSpeech(false);
    expect(h.phases().at(-1)).toBe("thinking");
    await vi.advanceTimersByTimeAsync(3001);
    expect(h.phases().at(-1)).toBe("listening");
  });

  it("end() is idempotent and stops playback", async () => {
    const h = harness();
    await h.session.start();
    h.session.end("user");
    h.session.end("user");
    expect(h.log.filter((l) => l[0] === "ended")).toHaveLength(1);
    expect(h.streaming.calls).toContain("interrupt");
    expect(h.fc.last.closed).toBe(true);
  });
});

describe("ConversationSessionService interruption", () => {
  it("barge-in: server `interrupted` flushes playback, commits the partial reply, then returns to listening", async () => {
    const h = harness({ interruptedHoldMs: 450 });
    await h.session.start();
    const s = h.fc.last;
    s.userSaid("tell me a story");
    s.modelAudio(pcmB64());
    s.modelSaid("Once upon");
    s.interrupted();
    expect(h.streaming.calls).toContain("interrupt");
    expect(h.phases().at(-1)).toBe("interrupted");
    expect(h.memory.all().map((t) => t.text)).toEqual(["tell me a story", "Once upon"]);
    await vi.advanceTimersByTimeAsync(451);
    expect(h.phases().at(-1)).toBe("listening");
    // the interrupting user turn is heard as a new turn
    s.userSaid("stop");
    s.modelAudio(pcmB64());
    expect(h.streaming.enqueued).toBe(2);
  });

  it("manual interrupt() silences playback and discards the rest of that reply", async () => {
    const h = harness();
    await h.session.start();
    const s = h.fc.last;
    s.modelAudio(pcmB64());
    expect(h.phases().at(-1)).toBe("speaking");
    h.session.interrupt();
    expect(h.phases().at(-1)).toBe("interrupted");
    s.modelAudio(pcmB64()); // server still streaming the old reply
    expect(h.streaming.enqueued).toBe(1);
    s.turnComplete(); // reply over: audio accepted again
    s.modelAudio(pcmB64());
    expect(h.streaming.enqueued).toBe(2);
  });

  it("interrupt() is a no-op when idle", async () => {
    const h = harness();
    await h.session.start();
    h.session.interrupt();
    expect(h.streaming.calls).not.toContain("interrupt");
  });
});

describe("ConversationSessionService termination", () => {
  it("spoken goodbye: acknowledges the tool call, lets the farewell play, then ends", async () => {
    const h = harness();
    await h.session.start();
    const s = h.fc.last;
    s.userSaid("ok bye");
    s.modelAudio(pcmB64());
    s.modelSaid("Until next time, Boss.");
    s.message({ toolCall: { functionCalls: [{ id: "t1", name: "end_conversation" }] } });
    expect(s.sent.some((x) => x.kind === "tool")).toBe(true);
    s.turnComplete();
    expect(h.session.isActive).toBe(true); // farewell still playing
    h.streaming.finishPlayback();
    expect(h.ended()).toBe("farewell");
    expect(h.streaming.calls).not.toContain("interrupt"); // farewell was not cut off
  });

  it("rejects unknown tools instead of hanging the model", async () => {
    const h = harness();
    await h.session.start();
    h.fc.last.message({ toolCall: { functionCalls: [{ id: "t2", name: "launch_missiles" }] } });
    expect(JSON.stringify(h.fc.last.sent.at(-1))).toContain("unsupported");
    expect(h.session.isActive).toBe(true);
  });

  it("typed turn inside a session is sent as text and recorded", async () => {
    const h = harness();
    await h.session.start();
    h.session.sendText("hello there");
    expect(h.fc.last.sent.at(-1)!.payload).toEqual({ text: "hello there" });
    expect(h.memory.all()[0]).toMatchObject({ role: "user", text: "hello there" });
    expect(h.phases().at(-1)).toBe("thinking");
  });
});

describe("ConversationSessionService credential and connection failures", () => {
  it("token failure (missing GEMINI_API_KEY) ends cleanly with the server's code", async () => {
    const h = harness({}, async () => {
      throw new VoiceServiceError("missing-config", "GEMINI_API_KEY is not set.");
    });
    await h.session.start();
    expect(h.errors()).toEqual(["missing-config"]);
    expect(h.ended()).toBe("error");
    expect(h.streaming.calls).toContain("end"); // mic capture released
    expect(h.fc.calls).toHaveLength(0); // never reached Gemini
  });

  it("rejected ephemeral token surfaces live-connect-failed", async () => {
    const h = harness();
    h.fc.failNext(new Error("token expired"));
    await h.session.start();
    expect(h.errors()).toEqual(["live-connect-failed"]);
    expect(h.ended()).toBe("error");
  });
});

describe("ConversationSessionService reconnection", () => {
  it("resumes the same session with its handle after a drop, buffering mic audio meanwhile", async () => {
    const h = harness();
    await h.session.start();
    h.fc.last.message({ sessionResumptionUpdate: { resumable: true, newHandle: "handle-1" } });
    h.fc.last.drop();
    expect(h.streaming.calls.at(-1)).toBe("close"); // audio is held, not lost
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fc.calls).toHaveLength(2);
    expect(h.fc.calls[1]!.config.sessionResumption).toEqual({ handle: "handle-1" });
    expect(h.tokens).toHaveBeenCalledTimes(1); // same token reused, no new mint
    expect(h.streaming.calls.at(-1)).toBe("open"); // buffered audio flushed
    expect(h.phases().at(-1)).toBe("listening");
    expect(h.session.isActive).toBe(true);
    expect(h.log.some((l) => l[0] === "notice")).toBe(true);
  });

  it("falls back to a fresh token and re-seeds context when resume is rejected", async () => {
    const h = harness();
    h.memory.add("user", "my name is Ravi");
    h.memory.add("model", "Noted.");
    await h.session.start();
    h.fc.last.message({ sessionResumptionUpdate: { resumable: true, newHandle: "stale" } });
    h.fc.failNext(new Error("handle expired")); // resume attempt fails
    h.fc.last.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.tokens).toHaveBeenCalledTimes(2);
    expect(h.fc.calls.at(-1)!.config.sessionResumption).toEqual({}); // fresh session
    const seed = h.fc.last.sent.find((s) => s.kind === "client");
    expect(JSON.stringify(seed)).toContain("my name is Ravi");
    expect(h.session.isActive).toBe(true);
  });

  it("goAway triggers a proactive reconnect", async () => {
    const h = harness();
    await h.session.start();
    const first = h.fc.last;
    first.message({ sessionResumptionUpdate: { resumable: true, newHandle: "h" } });
    first.message({ goAway: { timeLeft: "30s" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.closed).toBe(true);
    expect(h.fc.calls).toHaveLength(2);
    expect(h.session.isActive).toBe(true);
  });

  it("gives up after the configured attempts and reports live-disconnected", async () => {
    const h = harness({ maxReconnectAttempts: 2 });
    await h.session.start();
    h.fc.failNext(new Error("down"), new Error("down"), new Error("down"), new Error("down"));
    h.fc.last.drop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.errors()).toEqual(["live-disconnected"]);
    expect(h.ended()).toBe("error");
  });

  it("a clean close by us never triggers a reconnect", async () => {
    const h = harness();
    await h.session.start();
    h.session.end("user");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.fc.calls).toHaveLength(1);
  });
});

describe("audit: token flags drive reconnect and tools", () => {
  it("resume=false in the token: reconnect never sends a handle, mints a fresh token and re-seeds context", async () => {
    const h = harness({}, async () => token({ resume: false }));
    h.memory.add("user", "remember the code word: kiwi");
    h.memory.add("model", "Noted.");
    await h.session.start();
    h.fc.last.message({ sessionResumptionUpdate: { resumable: true, newHandle: "h" } });
    h.fc.last.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.tokens).toHaveBeenCalledTimes(2);
    expect(h.fc.calls.every((c) => JSON.stringify(c.config.sessionResumption) === "{}")).toBe(true);
    expect(JSON.stringify(h.fc.last.sent.find((s) => s.kind === "client"))).toContain("kiwi");
  });

  it("endTool=false in the token: the session does not declare the goodbye tool", async () => {
    const h = harness({}, async () => token({ endTool: false }));
    await h.session.start();
    expect(h.fc.calls[0]!.config.tools).toBeUndefined();
  });

  it("an expired token on reconnect is replaced instead of reused", async () => {
    let n = 0;
    const h = harness({}, async () => token(n++ === 0 ? { expiresAt: new Date(Date.now() + 1000).toISOString() } : {}));
    await h.session.start();
    h.fc.last.message({ sessionResumptionUpdate: { resumable: true, newHandle: "h" } });
    await vi.advanceTimersByTimeAsync(2000); // token now past expiry
    h.fc.last.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.tokens).toHaveBeenCalledTimes(2);
    expect(h.session.isActive).toBe(true);
  });
});
