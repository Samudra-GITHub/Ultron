import { GoogleGenAI, type LiveConnectConfig, type LiveServerMessage } from "@google/genai";
import { buildLiveConfig, LIVE_INPUT_MIME } from "@/lib/live-config";
import { VoiceServiceError } from "./errors";

/** The slice of the SDK's `Session` we use. Lets tests inject a fake socket. */
export interface LiveSessionLike {
  sendRealtimeInput(p: { audio?: { data: string; mimeType: string }; audioStreamEnd?: boolean; text?: string }): void;
  sendClientContent(p: { turns: { role: string; parts: { text: string }[] }[]; turnComplete?: boolean }): void;
  sendToolResponse(p: { functionResponses: { id: string; name: string; response: Record<string, unknown> }[] }): void;
  close(): void;
}

export interface LiveConnectParams {
  /** Ephemeral token (never the permanent key). */
  token: string;
  apiVersion: string;
  model: string;
  config: LiveConnectConfig;
  callbacks: {
    onopen?: () => void;
    onmessage: (m: LiveServerMessage) => void;
    onerror?: (e: { message?: string }) => void;
    onclose?: (e: { code?: number; reason?: string }) => void;
  };
}
export type LiveConnector = (p: LiveConnectParams) => Promise<LiveSessionLike>;

const sdkConnector: LiveConnector = async (p) => {
  const ai = new GoogleGenAI({ apiKey: p.token, httpOptions: { apiVersion: p.apiVersion } });
  return ai.live.connect({ model: p.model, config: p.config, callbacks: p.callbacks });
};

export interface LiveHandlers {
  onAudio(b64: string): void;
  onInterrupted(): void;
  onTurnComplete(): void;
  onTranscript(role: "user" | "model", text: string): void;
  onToolCall(call: { id: string; name: string }): void;
  /** Server will close soon; `timeLeftMs` may be undefined. */
  onGoAway(timeLeftMs?: number): void;
  /** Latest handle for resuming this session after a drop. */
  onResumable(handle: string): void;
  /** Socket closed. `clean` = we closed it on purpose. */
  onClose(info: { clean: boolean; code?: number; reason?: string }): void;
  onError(message: string): void;
}

export interface LiveConnectOptions {
  token: string;
  apiVersion: string;
  model: string;
  voice: string;
  languageHint?: string;
  endTool?: boolean;
  resumeHandle?: string | null;
  connectTimeoutMs?: number;
}

const parseDurationMs = (s?: string): number | undefined => {
  const m = /^(\d+(?:\.\d+)?)s$/.exec(s ?? "");
  return m ? Math.round(Number(m[1]) * 1000) : undefined;
};

/** One Gemini Live WebSocket. Create a new instance per connection; it cannot be reopened. */
export class GeminiLiveService {
  private session: LiveSessionLike | null = null;
  private closed = false;
  private userClosed = false;
  private handlers: LiveHandlers | null = null;

  constructor(private readonly connector: LiveConnector = sdkConnector) {}

  get connected(): boolean {
    return this.session !== null && !this.closed;
  }

  async connect(opts: LiveConnectOptions, handlers: LiveHandlers): Promise<void> {
    this.handlers = handlers;
    const config: LiveConnectConfig = {
      ...buildLiveConfig({ voice: opts.voice, languageHint: opts.languageHint, endTool: opts.endTool }),
      ...(opts.resumeHandle ? { sessionResumption: { handle: opts.resumeHandle } } : {}),
    };
    const connecting = this.connector({
      token: opts.token,
      apiVersion: opts.apiVersion,
      model: opts.model,
      config,
      callbacks: {
        onmessage: (m) => this.dispatch(m),
        onerror: (e) => !this.closed && handlers.onError(e.message ?? "Live connection error."),
        onclose: (e) => {
          if (this.closed) return;
          this.closed = true;
          handlers.onClose({ clean: this.userClosed, code: e.code, reason: e.reason });
        },
      },
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out connecting to Gemini Live.")), opts.connectTimeoutMs ?? 10_000);
    });
    try {
      this.session = await Promise.race([connecting, timeout]);
    } catch (e) {
      this.closed = true;
      // If the socket opens after we gave up, close it so it cannot leak.
      void connecting.then((s) => s.close()).catch(() => undefined);
      throw new VoiceServiceError(
        "live-connect-failed",
        `Could not connect to Gemini Live: ${e instanceof Error ? e.message : "unknown error"}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private dispatch(m: LiveServerMessage): void {
    const h = this.handlers;
    if (!h || this.closed) return;
    const sc = m.serverContent;
    if (sc) {
      for (const part of sc.modelTurn?.parts ?? []) if (part.inlineData?.data) h.onAudio(part.inlineData.data);
      if (sc.inputTranscription?.text) h.onTranscript("user", sc.inputTranscription.text);
      if (sc.outputTranscription?.text) h.onTranscript("model", sc.outputTranscription.text);
      if (sc.interrupted) h.onInterrupted();
      if (sc.turnComplete) h.onTurnComplete();
    }
    for (const fc of m.toolCall?.functionCalls ?? []) if (fc.id && fc.name) h.onToolCall({ id: fc.id, name: fc.name });
    if (m.goAway) h.onGoAway(parseDurationMs(m.goAway.timeLeft));
    const r = m.sessionResumptionUpdate;
    if (r?.resumable && r.newHandle) h.onResumable(r.newHandle);
  }

  // Sends swallow errors from a socket that is closing; the close callback reports the real failure.
  private send(fn: (s: LiveSessionLike) => void): void {
    if (!this.session || this.closed) return;
    try {
      fn(this.session);
    } catch {
      /* socket closing */
    }
  }

  sendAudio(b64: string): void {
    this.send((s) => s.sendRealtimeInput({ audio: { data: b64, mimeType: LIVE_INPUT_MIME } }));
  }
  sendAudioStreamEnd(): void {
    this.send((s) => s.sendRealtimeInput({ audioStreamEnd: true }));
  }
  sendText(text: string): void {
    this.send((s) => s.sendRealtimeInput({ text }));
  }
  /** Gives the model earlier context without asking for a reply. */
  seedContext(text: string): void {
    this.send((s) => s.sendClientContent({ turns: [{ role: "user", parts: [{ text }] }], turnComplete: false }));
  }
  sendToolResponse(id: string, name: string, response: Record<string, unknown> = { result: "ok" }): void {
    this.send((s) => s.sendToolResponse({ functionResponses: [{ id, name, response }] }));
  }

  close(): void {
    if (this.closed) return;
    this.userClosed = true;
    this.closed = true;
    try {
      this.session?.close();
    } catch {
      /* already closed */
    }
  }
}
