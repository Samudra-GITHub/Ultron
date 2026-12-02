import { END_CONVERSATION_TOOL } from "@/lib/live-config";
import type { VoiceTokenRequest, VoiceTokenResponse } from "@/types/voice-api";
import type { AudioStreamingService } from "./audio-streaming-service";
import type { ConversationMemoryService } from "./conversation-memory-service";
import { VoiceServiceError } from "./errors";
import { GeminiLiveService, type LiveHandlers } from "./gemini-live-service";

export type SessionPhase = "connecting" | "listening" | "thinking" | "speaking" | "interrupted" | "reconnecting";
export type SessionEndReason = "user" | "idle" | "no-speech" | "farewell" | "error" | "disposed";

export interface SessionHooks {
  onPhase(phase: SessionPhase): void;
  onTranscript(turnId: number, role: "user" | "model", text: string, final: boolean): void;
  onNotice(message: string): void;
  onError(error: VoiceServiceError): void;
  onEnded(reason: SessionEndReason): void;
}

export interface SessionOptions {
  /** End the session after this long with no conversation. */
  idleTimeoutMs: number;
  /** End a freshly activated session if the user never speaks (false wake-word trigger). */
  noSpeechTimeoutMs: number;
  /** Give up on "thinking" if the model never answers. */
  thinkingTimeoutMs: number;
  maxReconnectAttempts: number;
  reconnectBaseDelayMs: number;
  /** How long INTERRUPTED shows before returning to LISTENING. */
  interruptedHoldMs: number;
}
export const SESSION_DEFAULTS: SessionOptions = {
  idleTimeoutMs: 15_000,
  noSpeechTimeoutMs: 8_000,
  thinkingTimeoutMs: 8_000,
  maxReconnectAttempts: 3,
  reconnectBaseDelayMs: 500,
  interruptedHoldMs: 450,
};

export interface SessionDeps {
  streaming: AudioStreamingService;
  memory: ConversationMemoryService;
  fetchToken(req: VoiceTokenRequest): Promise<VoiceTokenResponse>;
  /** Allocates globally unique turn ids (shared with typed turns so the UI never merges two turns). */
  nextTurnId(): number;
  createLive?: () => GeminiLiveService;
  hooks: SessionHooks;
  opts?: Partial<SessionOptions>;
}

type TimerName = "noSpeech" | "idle" | "thinking" | "hold";

/**
 * One wake-to-standby conversation. Owns the Live socket and turns raw Live events into phases,
 * transcripts, barge-in, timeouts and reconnection. Does not touch the microphone device or wake word.
 */
export class ConversationSessionService {
  private readonly opts: SessionOptions;
  private live: GeminiLiveService | null = null;
  private token: VoiceTokenResponse | null = null;
  private handle: string | null = null;
  private req: VoiceTokenRequest = {};
  private active = false;
  private reconnecting = false;
  private gen = 0;
  private phase: SessionPhase = "listening";
  private turnId = 0;
  private turnUsed = false;
  private userBuf = "";
  private modelBuf = "";
  private userSpoke = false;
  private dropAudio = false;
  private awaitingDrain = false;
  private farewell = false;
  private readonly timers = new Map<TimerName, ReturnType<typeof setTimeout>>();
  private unsubs: (() => void)[] = [];

  constructor(private readonly deps: SessionDeps) {
    this.opts = { ...SESSION_DEFAULTS, ...deps.opts };
  }

  get isActive(): boolean {
    return this.active;
  }

  async start(req: VoiceTokenRequest = {}): Promise<void> {
    if (this.active) return;
    const { streaming } = this.deps;
    this.active = true;
    this.req = req;
    this.token = null;
    this.handle = null;
    this.reconnecting = false;
    this.userBuf = this.modelBuf = "";
    this.userSpoke = this.dropAudio = this.awaitingDrain = this.farewell = this.turnUsed = false;
    this.turnId = this.deps.nextTurnId();
    this.setPhase("connecting");

    // Hold audio from now (the user keeps talking after the wake word) and flush once the socket is open.
    streaming.beginCapture((b64) => this.live?.sendAudio(b64));
    this.unsubs = [streaming.onSpeech((s) => this.onUserSpeech(s)), streaming.onDrain(() => this.onDrain())];

    try {
      this.token = await this.deps.fetchToken(req);
      if (!this.active) return;
      await this.connect(this.token, null);
    } catch (e) {
      this.fail(e);
      return;
    }
    if (!this.active) return;
    this.setPhase("listening");
    this.startTimer("noSpeech", this.opts.noSpeechTimeoutMs, () => this.end("no-speech"));
  }

  end(reason: SessionEndReason = "user"): void {
    if (!this.active) return;
    this.active = false;
    this.gen++;
    for (const n of [...this.timers.keys()]) this.clearTimer(n);
    for (const u of this.unsubs) u();
    this.unsubs = [];
    this.live?.close();
    this.live = null;
    if (reason !== "farewell") this.deps.streaming.interruptPlayback();
    this.deps.streaming.endCapture();
    this.deps.hooks.onEnded(reason);
  }

  /** Stop ULTRON mid-sentence (UI button). Server VAD handles voice barge-in on its own. */
  interrupt(): void {
    if (!this.active || (this.phase !== "speaking" && this.phase !== "thinking")) return;
    this.deps.streaming.interruptPlayback();
    // Audio the server is still generating for this turn is discarded until it reports the turn over.
    this.dropAudio = true;
    this.clearTimer("thinking");
    this.finalizeTurn();
    this.enterInterrupted();
  }

  /** Typed turn inside a live session. Throws if there is no open socket. */
  sendText(text: string): void {
    const live = this.live;
    if (!this.active || !live?.connected) throw new VoiceServiceError("live-disconnected", "No active voice session.");
    this.clearTimer("noSpeech");
    this.clearTimer("idle");
    this.finalizeTurn();
    this.deps.memory.add("user", text);
    this.deps.hooks.onTranscript(this.turnId, "user", text, true);
    this.turnUsed = true;
    this.dropAudio = false;
    live.sendText(text);
    this.enterThinking();
  }

  setMuted(muted: boolean): void {
    this.deps.streaming.setMuted(muted);
    if (muted) this.live?.sendAudioStreamEnd();
  }

  // ---------------- connection ----------------
  private async connect(token: VoiceTokenResponse, resumeHandle: string | null): Promise<GeminiLiveService | null> {
    const live = (this.deps.createLive ?? (() => new GeminiLiveService()))();
    const myGen = ++this.gen;
    await live.connect(
      {
        token: token.token,
        apiVersion: token.apiVersion,
        model: token.model,
        voice: token.voice,
        languageHint: token.languageHint,
        endTool: token.endTool,
        resumeHandle,
      },
      this.handlersFor(myGen),
    );
    if (!this.active || myGen !== this.gen) {
      live.close();
      return null;
    }
    this.live = live;
    this.deps.streaming.openGate();
    return live;
  }

  private handlersFor(myGen: number): LiveHandlers {
    const live = (fn: () => void) => () => {
      if (this.active && myGen === this.gen) fn();
    };
    return {
      onAudio: (b64) => this.active && myGen === this.gen && this.onAudio(b64),
      onInterrupted: live(() => this.onInterrupted()),
      onTurnComplete: live(() => this.onTurnComplete()),
      onTranscript: (role, text) => this.active && myGen === this.gen && this.onTranscript(role, text),
      onToolCall: (c) => this.active && myGen === this.gen && this.onToolCall(c),
      onGoAway: live(() => void this.reconnect()),
      onResumable: (h) => {
        if (this.active && myGen === this.gen) this.handle = h;
      },
      onClose: (info) => {
        if (this.active && myGen === this.gen && !info.clean) void this.reconnect();
      },
      onError: (m) => this.active && myGen === this.gen && this.deps.hooks.onNotice(`Live connection issue: ${m}`),
    };
  }

  private async reconnect(): Promise<void> {
    if (!this.active || this.reconnecting) return;
    this.reconnecting = true;
    const { streaming, hooks, memory } = this.deps;
    streaming.closeGate(); // keep what the user says while we reconnect
    this.live?.close();
    this.live = null;
    hooks.onNotice("Connection dropped. Reconnecting…");
    this.setPhase("reconnecting");

    for (let attempt = 1; attempt <= this.opts.maxReconnectAttempts; attempt++) {
      if (attempt > 1) await new Promise((r) => setTimeout(r, this.opts.reconnectBaseDelayMs * 2 ** (attempt - 2)));
      if (!this.active) return;
      try {
        const tok = this.token;
        const tokenUsable = tok && Date.parse(tok.expiresAt) > Date.now() + 5_000;
        let resumed = false;
        if (tokenUsable && this.handle && tok.resume) {
          try {
            await this.connect(tok, this.handle);
            resumed = true;
          } catch {
            /* resume rejected: fall through to a fresh session */
          }
        }
        if (!resumed) {
          this.token = await this.deps.fetchToken(this.req);
          this.handle = null;
          const fresh = await this.connect(this.token, null);
          const seed = memory.seedText();
          if (seed) fresh?.seedContext(seed);
        }
        if (!this.active) return;
        this.reconnecting = false;
        this.setPhase(streaming.playing ? "speaking" : "listening");
        return;
      } catch {
        /* retry */
      }
    }
    this.reconnecting = false;
    this.fail(new VoiceServiceError("live-disconnected", "Lost the connection to Gemini Live and could not reconnect."));
  }

  private fail(e: unknown): void {
    const err =
      e instanceof VoiceServiceError ? e : new VoiceServiceError("live-error", e instanceof Error ? e.message : "Voice session failed.");
    if (!this.active) return;
    this.deps.hooks.onError(err);
    this.end("error");
  }

  // ---------------- Live events ----------------
  private onAudio(b64: string): void {
    if (this.dropAudio) return;
    this.flushUser(); // the model is answering, so the user's words are final
    this.clearTimer("noSpeech");
    this.clearTimer("idle");
    this.clearTimer("thinking");
    this.clearTimer("hold");
    if (this.phase !== "speaking") this.setPhase("speaking");
    this.deps.streaming.enqueue(b64);
  }

  private onInterrupted(): void {
    this.deps.streaming.interruptPlayback();
    this.dropAudio = false;
    this.awaitingDrain = false;
    this.clearTimer("thinking");
    this.finalizeTurn();
    this.enterInterrupted();
  }

  private onTurnComplete(): void {
    this.clearTimer("thinking");
    this.dropAudio = false;
    this.finalizeTurn();
    if (this.deps.streaming.playing) this.awaitingDrain = true;
    else this.afterTurn();
  }

  private onDrain(): void {
    if (!this.awaitingDrain) return;
    this.awaitingDrain = false;
    this.afterTurn();
  }

  private afterTurn(): void {
    if (this.farewell) return this.end("farewell");
    this.setPhase("listening");
    this.startTimer("idle", this.opts.idleTimeoutMs, () => this.end("idle"));
  }

  private onTranscript(role: "user" | "model", text: string): void {
    if (role === "user") {
      this.clearTimer("noSpeech");
      this.clearTimer("idle");
      this.userBuf += text;
      this.deps.hooks.onTranscript(this.turnId, "user", this.userBuf, false);
    } else {
      this.flushUser();
      this.modelBuf += text;
      this.deps.hooks.onTranscript(this.turnId, "model", this.modelBuf, false);
    }
  }

  private onToolCall(call: { id: string; name: string }): void {
    if (call.name === END_CONVERSATION_TOOL) {
      this.live?.sendToolResponse(call.id, call.name);
      this.farewell = true; // end once the goodbye has been spoken
    } else {
      this.live?.sendToolResponse(call.id, call.name, { error: "unsupported" });
    }
  }

  private flush(role: "user" | "model"): void {
    const text = (role === "user" ? this.userBuf : this.modelBuf).trim();
    if (role === "user") this.userBuf = "";
    else this.modelBuf = "";
    if (!text) return;
    this.deps.memory.add(role, text);
    this.deps.hooks.onTranscript(this.turnId, role, text, true);
    this.turnUsed = true;
  }
  private flushUser(): void {
    this.flush("user");
  }

  /** Commit both sides of the exchange and move to a fresh turn id. */
  private finalizeTurn(): void {
    this.flush("user");
    this.flush("model");
    if (this.turnUsed) this.turnId = this.deps.nextTurnId();
    this.turnUsed = false;
    this.userSpoke = false;
  }

  // ---------------- client-side activity (UI state + false-trigger guard only) ----------------
  private onUserSpeech(speaking: boolean): void {
    if (!this.active || this.reconnecting) return;
    if (speaking) {
      this.clearTimer("noSpeech");
      this.clearTimer("idle");
      this.userSpoke = true;
      if (this.phase === "thinking") {
        this.clearTimer("thinking");
        this.setPhase("listening");
      }
    } else if (this.userSpoke && this.phase === "listening") {
      this.enterThinking();
    }
  }

  private enterThinking(): void {
    this.setPhase("thinking");
    this.startTimer("thinking", this.opts.thinkingTimeoutMs, () => {
      this.setPhase("listening");
      this.startTimer("idle", this.opts.idleTimeoutMs, () => this.end("idle"));
    });
  }

  private enterInterrupted(): void {
    this.setPhase("interrupted");
    this.startTimer("hold", this.opts.interruptedHoldMs, () => {
      if (this.phase === "interrupted") this.setPhase("listening");
    });
  }

  // ---------------- plumbing ----------------
  private setPhase(p: SessionPhase): void {
    if (this.phase === p) return;
    this.phase = p;
    this.deps.hooks.onPhase(p);
  }

  private startTimer(name: TimerName, ms: number, fn: () => void): void {
    this.clearTimer(name);
    this.timers.set(
      name,
      setTimeout(() => {
        this.timers.delete(name);
        if (this.active) fn();
      }, ms),
    );
  }

  private clearTimer(name: TimerName): void {
    const t = this.timers.get(name);
    if (t) clearTimeout(t);
    this.timers.delete(name);
  }
}
