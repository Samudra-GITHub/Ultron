// Fakes for the browser voice services. Everything here is a MOCK: no real mic, socket or audio device.
import type { LiveServerMessage } from "@google/genai";
import type { FrameEngine, FrameSource } from "@/services/voice/live/microphone-service";
import type { LiveConnectParams, LiveConnector, LiveSessionLike } from "@/services/voice/live/gemini-live-service";
import { int16ToBase64 } from "@/services/voice/live/pcm";
import type { VoiceTokenResponse } from "@/types/voice-api";

export const pcmB64 = (samples = 240, value = 0) => int16ToBase64(new Int16Array(samples).fill(value));

export const token = (over: Partial<VoiceTokenResponse> = {}): VoiceTokenResponse => ({
  token: "auth_tokens/test",
  model: "gemini-test-live",
  apiVersion: "v1beta",
  voice: "Kore",
  endTool: true,
  resume: true,
  expiresAt: new Date(Date.now() + 25 * 60_000).toISOString(),
  newSessionExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  ...over,
});

// ---------- microphone ----------
export class FakeFrameSource implements FrameSource {
  engines = new Set<FrameEngine>();
  subscribeCalls = 0;
  unsubscribeCalls = 0;
  failWith: unknown = null;
  async subscribe(e: FrameEngine) {
    this.subscribeCalls++;
    if (this.failWith) throw this.failWith;
    this.engines.add(e);
  }
  async unsubscribe(e: FrameEngine) {
    this.unsubscribeCalls++;
    this.engines.delete(e);
  }
  get open() {
    return this.engines.size > 0;
  }
  /** Simulates the browser delivering one 16 kHz frame. Ignored when the device is closed. */
  frame(samples = 512, value = 0) {
    const inputFrame = new Int16Array(samples).fill(value);
    for (const e of this.engines) e.postMessage({ command: "process", inputFrame });
  }
}

export const domError = (name: string, message = name) => Object.assign(new Error(message), { name });

// ---------- Gemini Live socket ----------
export class FakeLiveSession implements LiveSessionLike {
  sent: { kind: string; payload: unknown }[] = [];
  closed = false;
  constructor(public readonly params: LiveConnectParams) {}
  sendRealtimeInput(p: unknown) {
    this.sent.push({ kind: "realtime", payload: p });
  }
  sendClientContent(p: unknown) {
    this.sent.push({ kind: "client", payload: p });
  }
  sendToolResponse(p: unknown) {
    this.sent.push({ kind: "tool", payload: p });
  }
  close() {
    this.closed = true;
  }
  get audioChunks() {
    return this.sent.filter((s) => s.kind === "realtime" && (s.payload as { audio?: unknown }).audio);
  }
  // server -> client helpers
  message(m: Record<string, unknown>) {
    this.params.callbacks.onmessage(m as unknown as LiveServerMessage);
  }
  modelAudio(...chunks: string[]) {
    this.message({ serverContent: { modelTurn: { parts: chunks.map((data) => ({ inlineData: { data, mimeType: "audio/pcm" } })) } } });
  }
  userSaid(text: string) {
    this.message({ serverContent: { inputTranscription: { text } } });
  }
  modelSaid(text: string) {
    this.message({ serverContent: { outputTranscription: { text } } });
  }
  turnComplete() {
    this.message({ serverContent: { turnComplete: true } });
  }
  interrupted() {
    this.message({ serverContent: { interrupted: true } });
  }
  drop(code = 1006) {
    this.params.callbacks.onclose?.({ code, reason: "dropped" });
  }
}

export function makeFakeConnector() {
  const calls: LiveConnectParams[] = [];
  const sessions: FakeLiveSession[] = [];
  let failures: Error[] = [];
  const connector: LiveConnector = async (p) => {
    calls.push(p);
    const f = failures.shift();
    if (f) throw f;
    const s = new FakeLiveSession(p);
    sessions.push(s);
    return s;
  };
  return {
    connector,
    calls,
    sessions,
    failNext: (...errs: Error[]) => void (failures = errs),
    get last() {
      return sessions[sessions.length - 1] as FakeLiveSession;
    },
  };
}

// ---------- Web Audio ----------
export class FakeSource {
  buffer: { duration: number } | null = null;
  onended: (() => void) | null = null;
  startedAt: number | null = null;
  stopped = false;
  connect() {}
  disconnect() {}
  start(t: number) {
    this.startedAt = t;
  }
  stop() {
    this.stopped = true;
  }
  finish() {
    this.onended?.();
  }
}
export class FakeAudioContext {
  state = "running";
  currentTime = 0;
  destination = {};
  sources: FakeSource[] = [];
  createGain() {
    return { gain: { value: 1 }, connect() {} };
  }
  createAnalyser() {
    return {
      fftSize: 512,
      smoothingTimeConstant: 0,
      connect() {},
      getByteTimeDomainData: (a: Uint8Array) => a.fill(128),
      getByteFrequencyData: (a: Uint8Array) => a.fill(0),
    };
  }
  createBuffer(_ch: number, len: number, rate: number) {
    return { duration: len / rate, copyToChannel() {} };
  }
  createBufferSource() {
    const s = new FakeSource();
    this.sources.push(s);
    return s;
  }
  resume() {
    this.state = "running";
    return Promise.resolve();
  }
  close() {
    return Promise.resolve();
  }
}
export const asContext = (c: FakeAudioContext) => c as unknown as AudioContext;
