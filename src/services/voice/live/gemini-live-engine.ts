import {
  DEFAULT_VOICE_SETTINGS,
  type AudioLevels,
  type MicPermission,
  type VoiceCapabilities,
  type VoiceEngine,
  type VoiceError,
  type VoiceEvent,
  type VoiceSettings,
  type VoiceSnapshot,
  type VoiceState,
} from "@/contracts/voice";
import { MicMeter } from "@/services/voice/audio-meters";
import type { ApiErrorBody, ChatResponse } from "@/types/chat";
import type { VoiceConfigResponse, VoiceTokenRequest, VoiceTokenResponse } from "@/types/voice-api";
import { AudioStreamingService } from "./audio-streaming-service";
import { ConversationMemoryService } from "./conversation-memory-service";
import {
  ConversationSessionService,
  type SessionEndReason,
  type SessionOptions,
  type SessionPhase,
} from "./conversation-session-service";
import { VoiceServiceError } from "./errors";
import { GeminiLiveService, type LiveConnector } from "./gemini-live-service";
import { MicrophoneService, type FrameSourceLoader } from "./microphone-service";
import { WakeWordService, type WakeWordEngineFactory, type WakeWordRuntimeConfig } from "./wake-word-service";

export interface LiveEngineOptions {
  /** Test seams. Production code passes nothing. */
  fetch?: typeof fetch;
  micSource?: FrameSourceLoader;
  wakeFactory?: WakeWordEngineFactory;
  /**
   * Wake-word model supplied by the desktop voice service (for example "hey_jarvis"). Without it the wake word is
   * reported as needing the desktop app; nothing is faked.
   */
  wakeModelId?: string;
  connector?: LiveConnector;
  createContext?: () => AudioContext;
  micMeter?: Pick<MicMeter, "start" | "stop" | "level" | "spectrum" | "capturing">;
  memory?: ConversationMemoryService;
  session?: Partial<SessionOptions>;
}

const DESCRIPTION =
  "Gemini Live native audio-to-audio with server-side voice detection and barge-in, plus local wake-word detection from the desktop voice service. Typed turns use Gemini text chat; ElevenLabs and system voices speak typed replies.";

const ERROR_RECOVERY_MS = 3000;
const PHASE_STATE: Record<SessionPhase, VoiceState | null> = {
  connecting: "WAKE_DETECTED",
  listening: "LISTENING",
  thinking: "THINKING",
  speaking: "SPEAKING",
  interrupted: "INTERRUPTED",
  reconnecting: null, // keep showing whatever the user last saw
};

const initialSnapshot = (): VoiceSnapshot => ({
  ready: false,
  state: "STANDBY",
  sessionActive: false,
  muted: false,
  mic: { permission: "unknown", capturing: false },
  wakeWord: { status: "unavailable", reason: "Checking voice configuration…" },
  capabilities: {
    wakeWord: false,
    streamingAudio: false,
    voiceBargeIn: true,
    speechInput: false,
    providers: ["engine", "elevenlabs", "browser"],
    engineVoices: [],
    description: DESCRIPTION,
  },
  error: null,
});

async function readApiError(res: Response): Promise<{ code: string; message: string }> {
  try {
    return ((await res.json()) as ApiErrorBody).error;
  } catch {
    return { code: "unknown", message: `Request failed (${res.status}).` };
  }
}

export class GeminiLiveEngine implements VoiceEngine {
  readonly id = "gemini-live";
  readonly label = "Gemini Live";

  private snap = initialSnapshot();
  private readonly serverSnap = this.snap;
  private readonly listeners = new Set<() => void>();
  private readonly eventListeners = new Set<(e: VoiceEvent) => void>();
  private settings: VoiceSettings = DEFAULT_VOICE_SETTINGS;
  private config: VoiceConfigResponse | null = null;

  private readonly f: typeof fetch;
  private readonly mic: MicrophoneService;
  private readonly wake: WakeWordService;
  private readonly streaming: AudioStreamingService;
  private readonly memory: ConversationMemoryService;
  private readonly session: ConversationSessionService;
  private readonly micMeter: NonNullable<LiveEngineOptions["micMeter"]>;

  private permission: MicPermission = "unknown";
  private wakeEnabled = false;
  private starting = false;
  private sessionFromWake = false;
  private nativeNoticeShown = false;
  private turnCounter = 0;
  private recoverTimer: ReturnType<typeof setTimeout> | null = null;
  private textCtrl: AbortController | null = null;
  private previewCtrl: AbortController | null = null;
  private gen = 0;
  private cancelStart = false;
  private userDisabledWake = false;
  private unwatchPermission: (() => void) | null = null;
  private readonly unsubs: (() => void)[] = [];
  private readonly levels: AudioLevels = { input: 0, output: 0 };

  constructor(private readonly options: LiveEngineOptions = {}) {
    this.f = options.fetch ?? ((...a) => fetch(...a));
    this.mic = new MicrophoneService(options.micSource);
    this.streaming = new AudioStreamingService({ mic: this.mic, createContext: options.createContext });
    this.wake = new WakeWordService({ mic: this.mic, factory: options.wakeFactory });
    this.memory = options.memory ?? new ConversationMemoryService();
    this.micMeter = options.micMeter ?? new MicMeter();
    this.session = new ConversationSessionService({
      streaming: this.streaming,
      memory: this.memory,
      fetchToken: (req) => this.fetchToken(req),
      nextTurnId: () => ++this.turnCounter,
      createLive: () => new GeminiLiveService(options.connector),
      opts: options.session,
      hooks: {
        onPhase: (p) => {
          // WAKE_DETECTED while connecting is only truthful for a real wake-word trigger.
          const s = p === "connecting" && !this.sessionFromWake ? "LISTENING" : PHASE_STATE[p];
          if (s) this.setState(s);
        },
        onTranscript: (turnId, role, text, final) => this.emit({ type: "transcript", turnId, role, text, final }),
        onNotice: (message) => this.emit({ type: "notice", message }),
        onError: (e) => this.raise({ code: e.code, message: e.message, recoverable: e.recoverable }),
        onEnded: (reason) => void this.finishSession(reason),
      },
    });
  }

  // ---------------- store plumbing ----------------
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getSnapshot = (): VoiceSnapshot => this.snap;
  getServerSnapshot = (): VoiceSnapshot => this.serverSnap;
  onEvent = (listener: (e: VoiceEvent) => void): (() => void) => {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  };

  private set(patch: Partial<VoiceSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    this.listeners.forEach((l) => l());
  }
  private emit(e: VoiceEvent): void {
    this.eventListeners.forEach((l) => l(e));
  }
  private setState(state: VoiceState): void {
    if (this.snap.state !== state) this.set({ state });
  }
  /** Surface an error to the UI (event + ERROR state). */
  private raise(error: VoiceError, turnId?: number): void {
    this.emit({ type: "error", error, turnId });
    this.set({ state: "ERROR", error });
  }
  private syncMic(): void {
    const capturing = (this.mic.capturing && !this.snap.muted) || this.micMeter.capturing;
    this.set({ mic: { permission: this.permission, capturing } });
  }
  private syncWake(): void {
    const supported = MicrophoneService.isSupported() && typeof AudioContext !== "undefined";
    this.set({
      wakeWord: {
        status: supported ? this.wake.status : "unavailable",
        reason: supported ? this.wake.reason : "This browser cannot capture microphone audio.",
        lastTriggeredAt: this.wake.lastTriggeredAt,
      },
    });
  }

  // ---------------- lifecycle ----------------
  async init(): Promise<void> {
    // React StrictMode runs init -> dispose -> init on the same instance, so every subscription is made here
    // (and undone in dispose) and a stale init must not touch state after a newer one started.
    const g = ++this.gen;
    this.unsubs.splice(0).forEach((u) => u());
    this.unsubs.push(
      this.wake.onDetect(() => void this.onWake()),
      this.wake.onError((e) => this.emit({ type: "notice", message: `Wake word issue: ${e.message}` })),
    );
    const speechInput = MicrophoneService.isSupported() && typeof AudioContext !== "undefined";
    this.permission = await this.mic.queryPermission();
    if (g !== this.gen) return;
    this.unwatchPermission?.();
    this.unwatchPermission = this.mic.watchPermission((p) => {
      this.permission = p;
      this.syncMic();
    });

    let config: VoiceConfigResponse | null = null;
    try {
      const res = await this.f("/api/voice/config", { cache: "no-store" });
      if (res.ok) config = (await res.json()) as VoiceConfigResponse;
    } catch {
      /* offline: capabilities stay off */
    }
    if (g !== this.gen) return;
    this.config = config;

    const modelId = this.options.wakeModelId;
    if (modelId) {
      this.wake.configure({ modelId, sensitivity: this.settings.wakeWord.sensitivity } satisfies WakeWordRuntimeConfig);
    } else {
      this.wake.configure(
        null,
        "Wake-word detection needs the ULTRON desktop app (local voice service). It is not connected.",
      );
    }
    this.wake.setCooldown(this.settings.wakeWord.cooldownMs);

    const capabilities: VoiceCapabilities = {
      ...this.snap.capabilities,
      wakeWord: speechInput && !!modelId,
      streamingAudio: !!config?.live.available,
      speechInput,
      engineVoices: config?.live.voices ?? [],
    };
    this.set({ ready: true, capabilities, mic: { permission: this.permission, capturing: false } });
    this.syncWake();
    await this.maybeAutostartWake();
  }

  configure(settings: VoiceSettings): void {
    this.settings = settings;
    this.wake.setSensitivity(settings.wakeWord.sensitivity);
    this.wake.setCooldown(settings.wakeWord.cooldownMs);
    this.streaming.setVolume(settings.voiceOutput ? settings.volume : 0);
    void this.maybeAutostartWake();
  }

  /** Restores a persisted "wake word on" preference after reload, once the mic permission is already granted. */
  private async maybeAutostartWake(): Promise<void> {
    if (!this.snap.ready || !this.settings.wakeWord.enabled || this.wakeEnabled || this.userDisabledWake) return;
    if (!this.snap.capabilities.wakeWord || this.permission !== "granted") return;
    try {
      await this.startWake();
    } catch (e) {
      this.emit({ type: "notice", message: e instanceof Error ? e.message : "Wake word could not start." });
    }
  }

  dispose(): void {
    this.gen++;
    this.cancelStart = this.starting;
    this.wakeEnabled = false;
    this.endSession();
    this.stopPreview();
    this.textCtrl?.abort();
    if (this.recoverTimer) clearTimeout(this.recoverTimer);
    this.unwatchPermission?.();
    this.unsubs.splice(0).forEach((u) => u());
    void this.wake.stop();
    void this.mic.stop();
    this.micMeter.stop();
    this.streaming.dispose();
  }

  // ---------------- wake word ----------------
  async setWakeWordEnabled(enabled: boolean): Promise<void> {
    this.userDisabledWake = !enabled;
    if (!enabled) {
      this.wakeEnabled = false;
      await this.wake.stop();
      if (!this.session.isActive) await this.mic.stop();
      this.syncWake();
      this.syncMic();
      return;
    }
    if (!this.snap.capabilities.wakeWord)
      throw new Error(this.snap.wakeWord.reason ?? "Wake-word detection is not available.");
    await this.startWake();
  }

  private async startWake(): Promise<void> {
    if (this.wakeEnabled) return;
    await this.streaming.prepare().catch(() => undefined); // unlock audio while we still have the user's gesture
    try {
      await this.mic.start();
      await this.wake.start();
    } catch (e) {
      if (!this.session.isActive) await this.mic.stop();
      if (e instanceof VoiceServiceError && e.code === "mic-denied") this.permission = "denied";
      this.syncMic();
      this.syncWake();
      throw e instanceof Error ? e : new Error("Wake word could not start.");
    }
    this.wakeEnabled = true;
    this.permission = "granted";
    this.syncMic();
    this.syncWake();
  }

  private async onWake(): Promise<void> {
    const at = this.wake.lastTriggeredAt ?? Date.now();
    this.emit({ type: "wake", at });
    this.syncWake();
    if (this.session.isActive || this.starting) return;
    await this.beginSession(true);
  }

  // ---------------- session ----------------
  async startSession(): Promise<void> {
    if (this.session.isActive || this.starting) return;
    await this.beginSession(false);
  }

  private async beginSession(fromWake: boolean): Promise<void> {
    this.starting = true;
    this.cancelStart = false;
    this.sessionFromWake = fromWake;
    if (this.recoverTimer) clearTimeout(this.recoverTimer);
    try {
      if (!this.snap.capabilities.streamingAudio) {
        const missing = this.config?.live.missing.join(", ") || "GEMINI_API_KEY";
        this.raise({
          code: "missing-config",
          message: `Gemini Live is not configured. Set ${missing} in .env.local and restart the server.`,
          recoverable: true,
        });
        return;
      }
      this.stopPreview();
      this.textCtrl?.abort();
      this.wake.pause();
      this.set({ sessionActive: true, muted: false, error: null, state: fromWake ? "WAKE_DETECTED" : "LISTENING" });
      // Do not await audio setup: capture must begin the instant the wake word fires so the user's
      // first words are not lost. Playback is only needed once the model answers.
      void this.streaming.prepare().catch(() => undefined);
      try {
        await this.mic.start();
      } catch (e) {
        const err = e instanceof VoiceServiceError ? e : new VoiceServiceError("mic-error", "Could not open the microphone.");
        if (err.code === "mic-denied") this.permission = "denied";
        this.set({ sessionActive: false });
        this.wake.resume(0);
        this.syncMic();
        this.raise({ code: err.code, message: err.message, recoverable: true });
        return;
      }
      this.permission = "granted";
      this.syncMic();
      if (this.cancelStart) {
        // The user ended (or the page disposed) while the microphone was still opening.
        this.cancelStart = false;
        await this.finishSession("user");
        return;
      }
      if (this.settings.provider !== "engine" && !this.nativeNoticeShown) {
        this.nativeNoticeShown = true;
        this.emit({
          type: "notice",
          message: "Live voice sessions always use Gemini's native voice. Your ElevenLabs/system voice applies to typed replies.",
        });
      }
      await this.session.start({
        voice: this.settings.engineVoice ?? undefined,
        languageHint: this.settings.inputLanguage,
      });
    } finally {
      this.starting = false;
    }
  }

  private async finishSession(reason: SessionEndReason): Promise<void> {
    const failed = reason === "error";
    this.set({ sessionActive: false, muted: false, ...(failed ? {} : { state: "STANDBY" as const, error: null }) });
    if (failed) this.set({ state: "ERROR" });
    if (this.wakeEnabled && this.wake.isRunning) {
      // Mute releases the device. Standby needs it back, otherwise the wake word would be deaf.
      try {
        await this.mic.start();
        this.wake.resume();
      } catch (e) {
        const err = e instanceof VoiceServiceError ? e : new VoiceServiceError("mic-error", "Could not reopen the microphone.");
        this.wakeEnabled = false;
        await this.wake.stop();
        this.syncWake();
        this.raise({ code: err.code, message: err.message, recoverable: true });
      }
    } else await this.mic.stop();
    this.syncMic();
    // A failure nobody was watching (wake-triggered) should not leave the UI stuck in ERROR.
    if (failed && this.sessionFromWake) {
      this.recoverTimer = setTimeout(() => {
        if (this.snap.state === "ERROR" && !this.snap.sessionActive) this.set({ state: "STANDBY", error: null });
      }, ERROR_RECOVERY_MS);
    }
  }

  endSession(): void {
    if (this.starting && !this.session.isActive) this.cancelStart = true;
    this.session.end("user");
  }

  setMuted(muted: boolean): void {
    if (!this.snap.sessionActive) return;
    this.session.setMuted(muted);
    this.set({ muted });
    if (muted) void this.mic.stop().then(() => this.syncMic());
    else
      void this.mic
        .start()
        .then(() => this.syncMic())
        .catch((e: unknown) => {
          const err = e instanceof VoiceServiceError ? e : new VoiceServiceError("mic-error", "Could not reopen the microphone.");
          this.raise({ code: err.code, message: err.message, recoverable: true });
        });
    this.syncMic();
  }

  interrupt(): void {
    if (this.session.isActive) return this.session.interrupt();
    if (this.snap.state === "THINKING" || this.snap.state === "SPEAKING") {
      this.textCtrl?.abort();
      this.setState("STANDBY");
    }
  }

  // ---------------- typed turns ----------------
  async sendText(text: string): Promise<void> {
    const clean = text.trim();
    if (!clean) return;
    if (this.session.isActive) {
      try {
        this.session.sendText(clean);
      } catch (e) {
        this.raise({ code: "live-disconnected", message: e instanceof Error ? e.message : "Voice session unavailable.", recoverable: true });
      }
      return;
    }
    await this.textTurn(clean);
  }

  private async textTurn(text: string): Promise<void> {
    this.textCtrl?.abort();
    const ctrl = new AbortController();
    this.textCtrl = ctrl;
    const id = ++this.turnCounter;
    this.emit({ type: "transcript", turnId: id, role: "user", text, final: true });
    this.set({ state: "THINKING", error: null });

    let reply: string;
    try {
      const res = await this.f("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: text, history: this.memory.history() }),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error((await readApiError(res)).message);
      reply = ((await res.json()) as ChatResponse).reply;
    } catch (e) {
      if (ctrl.signal.aborted) return;
      this.raise({ code: "chat-failed", message: e instanceof Error ? e.message : "Something went wrong.", recoverable: true }, id);
      return;
    }
    if (ctrl.signal.aborted) return;
    this.memory.add("user", text);
    this.memory.add("model", reply);
    this.emit({ type: "transcript", turnId: id, role: "model", text: reply, final: true });

    if (this.settings.voiceOutput) {
      this.setState("SPEAKING");
      try {
        await this.speakFallback(reply, ctrl.signal);
      } catch (e) {
        if (!ctrl.signal.aborted)
          this.emit({
            type: "error",
            error: { code: "tts-failed", message: e instanceof Error ? e.message : "Speech playback failed.", recoverable: true },
            turnId: id,
          });
      }
    }
    if (!ctrl.signal.aborted && !this.session.isActive) this.setState("STANDBY");
  }

  // ---------------- speech output for typed replies / previews ----------------
  async preview(text: string): Promise<void> {
    if (this.session.isActive) throw new Error("End the voice session before previewing a voice.");
    this.stopPreview();
    const ctrl = new AbortController();
    this.previewCtrl = ctrl;
    try {
      if (this.settings.provider === "engine") await this.previewNative(text, ctrl.signal);
      else await this.speakFallback(text, ctrl.signal);
    } finally {
      if (this.previewCtrl === ctrl) this.previewCtrl = null;
    }
  }

  /**
   * Only touches an active preview. The UI calls this whenever Voice Studio unmounts, which must never cut off a
   * live conversation or a typed reply that is being spoken.
   */
  stopPreview(): void {
    const ctrl = this.previewCtrl;
    if (!ctrl) return;
    this.previewCtrl = null;
    ctrl.abort(); // playBlob / speakWithSynthesis stop on this signal
    if (!this.session.isActive) this.streaming.interruptPlayback();
  }

  /** Native voice preview: a short throwaway Live session that reads the text aloud. */
  private async previewNative(text: string, signal: AbortSignal): Promise<void> {
    const token = await this.fetchToken({ voice: this.settings.engineVoice ?? undefined, languageHint: this.settings.inputLanguage });
    await this.streaming.prepare();
    const live = new GeminiLiveService(this.options.connector);
    let turnDone = false;
    let finish: () => void = () => undefined;
    const finished = new Promise<void>((r) => (finish = r));
    const stopDrain = this.streaming.onDrain(() => turnDone && finish());
    const noop = () => undefined;
    signal.addEventListener("abort", () => finish(), { once: true });
    try {
      await live.connect(
        { token: token.token, apiVersion: token.apiVersion, model: token.model, voice: token.voice, languageHint: token.languageHint },
        {
          onAudio: (b) => this.streaming.enqueue(b),
          onTurnComplete: () => {
            turnDone = true;
            if (!this.streaming.playing) finish();
          },
          onClose: () => finish(),
          onInterrupted: noop,
          onTranscript: noop,
          onToolCall: noop,
          onGoAway: noop,
          onResumable: noop,
          onError: noop,
        },
      );
      if (signal.aborted) return;
      live.sendText(`Read the following aloud exactly as written, adding nothing: "${text}"`);
      await finished;
    } finally {
      stopDrain();
      live.close();
    }
  }

  private async speakFallback(text: string, signal: AbortSignal): Promise<void> {
    if (this.settings.provider === "elevenlabs") {
      try {
        const res = await this.f("/api/speech", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: text.slice(0, 2500) }),
          signal,
        });
        if (!res.ok) throw new Error((await readApiError(res)).message);
        await this.playBlob(await res.blob(), signal);
        return;
      } catch (e) {
        if (signal.aborted) return;
        this.emit({ type: "notice", message: `ElevenLabs unavailable (${e instanceof Error ? e.message : "error"}). Using the system voice.` });
      }
    } else if (this.settings.provider === "engine") {
      this.emit({ type: "notice", message: "Start a voice session to hear ULTRON's native voice. Typed replies show as text." });
      return;
    }
    await this.speakWithSynthesis(text, signal);
  }

  private async playBlob(blob: Blob, signal: AbortSignal): Promise<void> {
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    audio.volume = this.settings.volume;
    try {
      await new Promise<void>((resolve, reject) => {
        signal.addEventListener("abort", () => (audio.pause(), resolve()), { once: true });
        audio.onended = () => resolve();
        audio.onerror = () => reject(new Error("Audio playback failed."));
        audio.play().catch(reject);
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  private async speakWithSynthesis(text: string, signal: AbortSignal): Promise<void> {
    if (typeof speechSynthesis === "undefined") throw new Error("This browser has no speech synthesis.");
    const voice = speechSynthesis.getVoices().find((v) => v.voiceURI === this.settings.browserVoiceURI) ?? null;
    await new Promise<void>((resolve) => {
      const u = new SpeechSynthesisUtterance(text);
      if (voice) {
        u.voice = voice;
        u.lang = voice.lang;
      }
      u.rate = this.settings.rate;
      u.pitch = this.settings.pitch;
      u.volume = this.settings.volume;
      u.onend = u.onerror = () => resolve();
      signal.addEventListener("abort", () => (speechSynthesis.cancel(), resolve()), { once: true });
      speechSynthesis.speak(u);
    });
  }

  // ---------------- tokens ----------------
  private async fetchToken(req: VoiceTokenRequest): Promise<VoiceTokenResponse> {
    let res: Response;
    try {
      res = await this.f("/api/voice/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(req),
      });
    } catch {
      throw new VoiceServiceError("token-failed", "Could not reach the ULTRON server to start a voice session.");
    }
    if (!res.ok) {
      const err = await readApiError(res);
      const code = res.status === 503 ? "missing-config" : res.status === 429 ? "rate-limited" : "token-failed";
      throw new VoiceServiceError(code, err.message);
    }
    return (await res.json()) as VoiceTokenResponse;
  }

  // ---------------- metering ----------------
  getLevels(): AudioLevels {
    this.levels.input = this.mic.capturing && !this.snap.muted ? this.streaming.getInputLevel() : this.micMeter.level();
    this.levels.output = this.streaming.getOutputLevel();
    return this.levels;
  }

  getSpectrum(source: "input" | "output", out: Uint8Array<ArrayBuffer>): boolean {
    return source === "input" ? this.micMeter.spectrum(out) : this.streaming.getOutputSpectrum(out);
  }

  async testMic(): Promise<boolean> {
    try {
      await this.micMeter.start();
      this.permission = "granted";
      this.syncMic();
      return true;
    } catch (e) {
      if ((e as { code?: string } | null)?.code === "mic-denied") this.permission = "denied";
      this.syncMic();
      return false;
    }
  }

  stopMicTest(): void {
    this.micMeter.stop();
    this.syncMic();
  }
}
