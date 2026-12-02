// REAL @google/genai SDK (Node build, same connect logic as the browser build), MOCKED socket.
// Proves the WebSocket URL, token placement and setup message we actually send. Not how Google responds.
import { describe, expect, it, vi } from "vitest";

const { sockets } = vi.hoisted(() => ({ sockets: [] as { url: string; headers: unknown; sent: string[] }[] }));

vi.mock("ws", () => {
  class FakeWebSocket {
    onopen: ((e: unknown) => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: unknown) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    rec: { url: string; headers: unknown; sent: string[] };
    constructor(url: string, opts?: { headers?: unknown }) {
      this.rec = { url, headers: opts?.headers, sent: [] };
      sockets.push(this.rec);
      queueMicrotask(() => this.onopen?.({}));
    }
    send(m: string) {
      this.rec.sent.push(m);
      if (this.rec.sent.length === 1) queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) }));
    }
    close() {}
  }
  return { WebSocket: FakeWebSocket, default: { WebSocket: FakeWebSocket } };
});

import { GeminiLiveService, type LiveHandlers } from "@/services/voice/live/gemini-live-service";

const noop = () => undefined;
const handlers: LiveHandlers = {
  onAudio: noop, onInterrupted: noop, onTurnComplete: noop, onTranscript: noop, onToolCall: noop,
  onGoAway: noop, onResumable: noop, onClose: noop, onError: noop,
};

describe("Live connection as the SDK sends it", () => {
  it("authenticates with the ephemeral token on the Constrained endpoint (v1beta) and sends our setup + resume handle", async () => {
    sockets.length = 0;
    const live = new GeminiLiveService();
    await live.connect(
      { token: "auth_tokens/abc123", apiVersion: "v1beta", model: "gemini-3.8-live", voice: "Kore", languageHint: "en-IN", endTool: true, resumeHandle: "HANDLE-1" },
      handlers,
    );
    const s = sockets[0]!;
    // The SDK emits "//ws" (double slash); Google's server accepts it (an earlier unmocked run was answered normally).
    expect(s.url.replace(".com//ws", ".com/ws")).toBe(
      "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=auth_tokens/abc123",
    );
    expect(s.url).not.toContain("key=");

    const setup = JSON.parse(s.sent[0]!).setup;
    expect(setup.model).toBe("models/gemini-3.8-live");
    expect(setup.sessionResumption).toEqual({ handle: "HANDLE-1" });
    expect(setup.generationConfig.responseModalities).toEqual(["AUDIO"]);
    expect(JSON.stringify(setup.generationConfig.speechConfig)).toContain("Kore");
    expect(JSON.stringify(setup.systemInstruction)).toContain("ULTRON");
    expect(JSON.stringify(setup.tools)).toContain("end_conversation");
    expect(setup.inputAudioTranscription).toEqual({});
    expect(setup.outputAudioTranscription).toEqual({});
    expect(setup.contextWindowCompression.slidingWindow).toBeDefined();
    expect(setup.realtimeInputConfig.automaticActivityDetection.disabled).toBe(false);
    live.close();
  });

  it("a plain first connection asks for resumption handles (empty sessionResumption)", async () => {
    sockets.length = 0;
    const live = new GeminiLiveService();
    await live.connect({ token: "auth_tokens/x", apiVersion: "v1beta", model: "gemini-3.8-live", voice: "Kore" }, handlers);
    expect(JSON.parse(sockets[0]!.sent[0]!).setup.sessionResumption).toEqual({});
    live.close();
  });

  it("audio goes out as realtimeInput with the 16 kHz PCM mime type", async () => {
    sockets.length = 0;
    const live = new GeminiLiveService();
    await live.connect({ token: "auth_tokens/x", apiVersion: "v1beta", model: "gemini-3.8-live", voice: "Kore" }, handlers);
    live.sendAudio("AAAA");
    const msg = JSON.parse(sockets[0]!.sent.at(-1)!);
    expect(JSON.stringify(msg)).toContain("audio/pcm;rate=16000");
    expect(JSON.stringify(msg)).toContain("realtimeInput");
    live.close();
  });
});
