import {
  DEFAULT_VOICE_SETTINGS,
  type AudioLevels,
  type VoiceCapabilities,
  type VoiceEngine,
  type VoiceError,
  type VoiceEvent,
  type VoiceSettings,
  type VoiceSnapshot,
  type VoiceState,
} from "@/contracts/voice";
import type { ApiErrorBody, ChatMessage, ChatResponse } from "@/types/chat";
import { MicError, MicMeter, PlaybackMeter } from "./audio-meters";

// ---- minimal Web Speech API typing (not in lib.dom) ----
interface RecResult {
  isFinal: boolean;
  [index: number]: { transcript: string } | undefined;
}
interface RecEvent {
  resultIndex: number;
  results: ArrayLike<RecResult>;
}
interface Recognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: RecEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  abort(): void;
}
type RecognitionCtor = new () => Recognition;

const getRecognitionCtor = (): RecognitionCtor | null => {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

const FATAL_REC_ERRORS: Record<string, string> = {
  "not-allowed": "Microphone access was blocked. Allow it in your browser's site settings.",
  "service-not-allowed": "Speech recognition is blocked for this page.",
  "audio-capture": "No microphone found.",
  network: "Speech recognition needs a network connection.",
};

const MAX_HISTORY = 40;
const BASE_CAPS: VoiceCapabilities = {
  wakeWord: false,
  streamingAudio: false,
  voiceBargeIn: false,
  speechInput: false,
  providers: ["browser", "elevenlabs"],
  engineVoices: [],
  description:
    "Browser pipeline: Web Speech recognition, Gemini chat via /api/chat, and ElevenLabs or system voices. Turn-based, no wake word.",
};

const initialSnapshot = (): VoiceSnapshot => ({
  ready: false,
  state: "STANDBY",
  sessionActive: false,
  muted: false,
  mic: { permission: "unknown", capturing: false },
  wakeWord: {
    status: "unavailable",
    reason: "Wake-word detection runs in the backend voice engine, which is not connected yet.",
  },
  capabilities: BASE_CAPS,
  error: null,
});

async function readApiError(res: Response): Promise<string> {
  try {
    return ((await res.json()) as ApiErrorBody).error.message;
  } catch {
    return `Request failed (${res.status}).`;
  }
}

const sentences = (text: string): string[] =>
  (text.match(/[^.!?।\n]+[.!?।]*\s*/g) ?? [text]).map((s) => s.trim()).filter(Boolean);

export class BrowserFallbackEngine implements VoiceEngine {
  readonly id = "browser-fallback";
  readonly label = "Browser pipeline";

  private snap = initialSnapshot();
  private readonly serverSnap = this.snap;
  private readonly listeners = new Set<() => void>();
  private readonly eventListeners = new Set<(e: VoiceEvent) => void>();
  private settings: VoiceSettings = DEFAULT_VOICE_SETTINGS;

  private readonly mic = new MicMeter();
  private readonly playback = new PlaybackMeter();
  private rec: Recognition | null = null;
  private recStarts: number[] = [];
  private history: ChatMessage[] = [];
  private turnId = 0;
  private turnCtrl: AbortController | null = null;
  private previewCtrl: AbortController | null = null;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  private synthPulse = 0;
  private synthActive = false;
  private readonly levels: AudioLevels = { input: 0, output: 0 };

  // ---------- store plumbing ----------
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
  private fail(error: VoiceError, turnId?: number): void {
    this.emit({ type: "error", error, turnId });
    this.set({ state: "ERROR", error });
  }
  private clearResume(): void {
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
  }

  // ---------- lifecycle ----------
  async init(): Promise<void> {
    const speechInput = getRecognitionCtor() !== null && typeof navigator.mediaDevices?.getUserMedia === "function";
    let permission = this.snap.mic.permission;
    try {
      const status = await navigator.permissions.query({ name: "microphone" as PermissionName });
      const map = (s: PermissionState) => (s === "granted" ? "granted" : s === "denied" ? "denied" : "prompt");
      permission = map(status.state);
      status.onchange = () => this.set({ mic: { ...this.snap.mic, permission: map(status.state) } });
    } catch {
      permission = speechInput ? "prompt" : "unavailable";
    }
    this.set({ ready: true, capabilities: { ...BASE_CAPS, speechInput }, mic: { ...this.snap.mic, permission } });
  }

  configure(settings: VoiceSettings): void {
    this.settings = settings;
  }

  dispose(): void {
    this.endSession();
    this.stopPreview();
    this.playback.dispose();
  }

  // ---------- session ----------
  async startSession(): Promise<void> {
    if (this.snap.sessionActive) return;
    if (!this.snap.capabilities.speechInput) {
      this.fail({
        code: "unsupported",
        message: "Voice input is not supported in this browser. Use Chrome or Edge, or type instead.",
        recoverable: true,
      });
      return;
    }
    try {
      await this.mic.start();
    } catch (e) {
      const err = e instanceof MicError ? e : new MicError("mic-error", "Could not open the microphone.");
      this.set({ mic: { permission: err.code === "mic-denied" ? "denied" : this.snap.mic.permission, capturing: false } });
      this.fail({ code: err.code, message: err.message, recoverable: true });
      return;
    }
    this.mic.setMuted(false);
    this.set({
      sessionActive: true,
      muted: false,
      error: null,
      mic: { permission: "granted", capturing: this.mic.capturing },
    });
    this.listen();
  }

  endSession(): void {
    this.turnId++;
    this.clearResume();
    this.turnCtrl?.abort();
    this.turnCtrl = null;
    this.stopRecognition();
    this.mic.stop();
    this.set({
      sessionActive: false,
      muted: false,
      state: "STANDBY",
      error: null,
      mic: { ...this.snap.mic, capturing: false },
    });
  }

  setMuted(muted: boolean): void {
    if (!this.snap.sessionActive) return;
    this.mic.setMuted(muted);
    this.set({ muted, mic: { ...this.snap.mic, capturing: this.mic.capturing } });
    if (muted) {
      this.stopRecognition();
      if (this.snap.state === "LISTENING") this.setState("STANDBY");
    } else if (this.snap.state === "STANDBY") {
      this.listen();
    }
  }

  interrupt(): void {
    const { state } = this.snap;
    if (state !== "THINKING" && state !== "SPEAKING") return;
    this.turnId++;
    this.turnCtrl?.abort();
    this.turnCtrl = null;
    this.setState("INTERRUPTED");
    this.clearResume();
    this.resumeTimer = setTimeout(() => this.resume(), 450);
  }

  async setWakeWordEnabled(): Promise<void> {
    throw new Error(this.snap.wakeWord.reason ?? "Wake-word detection is not available.");
  }

  // ---------- listening ----------
  private resume(): void {
    if (this.snap.sessionActive && !this.snap.muted) this.listen();
    else this.setState("STANDBY");
  }

  private stopRecognition(): void {
    const rec = this.rec;
    this.rec = null;
    try {
      rec?.abort();
    } catch {
      /* already stopped */
    }
  }

  private listen(): void {
    const Ctor = getRecognitionCtor();
    if (!Ctor || !this.snap.sessionActive || this.snap.muted) return;
    this.stopRecognition();

    // Guard against a tight restart loop when the recognizer keeps failing instantly.
    const now = Date.now();
    this.recStarts = this.recStarts.filter((t) => now - t < 4000);
    if (this.recStarts.length >= 6) {
      this.endSession();
      this.fail({ code: "recognizer-loop", message: "Speech recognition keeps stopping. Try again.", recoverable: true });
      return;
    }
    this.recStarts.push(now);

    const rec = new Ctor();
    rec.lang = this.settings.inputLanguage;
    rec.interimResults = true;
    rec.continuous = false;
    rec.onresult = (e) => {
      let interim = "";
      let final = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const t = r?.[0]?.transcript ?? "";
        if (r?.isFinal) final += t;
        else interim += t;
      }
      if (final.trim()) {
        this.rec = null; // stop auto-restart; the turn takes over
        void this.runTurn(final.trim());
      } else if (interim.trim()) {
        this.emit({ type: "transcript", turnId: this.turnId + 1, role: "user", text: interim.trim(), final: false });
      }
    };
    rec.onerror = (e) => {
      const fatal = FATAL_REC_ERRORS[e.error];
      if (!fatal || this.rec !== rec) return; // no-speech / aborted: onend restarts
      this.endSession();
      this.set({ mic: { ...this.snap.mic, permission: e.error === "not-allowed" ? "denied" : this.snap.mic.permission } });
      this.fail({ code: e.error, message: fatal, recoverable: true });
    };
    rec.onend = () => {
      if (this.rec !== rec) return;
      this.rec = null;
      if (this.snap.sessionActive && !this.snap.muted && this.snap.state === "LISTENING") {
        this.clearResume();
        this.resumeTimer = setTimeout(() => this.listen(), 250);
      }
    };
    this.rec = rec;
    try {
      rec.start();
      this.set({ state: "LISTENING", error: null });
    } catch {
      this.rec = null;
      this.fail({ code: "recognizer-start", message: "Could not start voice input.", recoverable: true });
    }
  }

  // ---------- turn pipeline: chat -> speech ----------
  async sendText(text: string): Promise<void> {
    const clean = text.trim();
    if (clean) await this.runTurn(clean);
  }

  private async runTurn(text: string): Promise<void> {
    this.stopRecognition();
    this.clearResume();
    this.turnCtrl?.abort();
    const ctrl = new AbortController();
    this.turnCtrl = ctrl;
    const id = ++this.turnId;
    const current = () => this.turnId === id;

    this.emit({ type: "transcript", turnId: id, role: "user", text, final: true });
    this.set({ state: "THINKING", error: null });

    let reply: string;
    try {
      const history = this.history.slice(-MAX_HISTORY);
      while (history[0]?.role === "model") history.shift();
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: text, history }),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(await readApiError(res));
      reply = ((await res.json()) as ChatResponse).reply;
    } catch (e) {
      if (!current()) return;
      this.fail(
        { code: "chat-failed", message: e instanceof Error ? e.message : "Something went wrong.", recoverable: true },
        id,
      );
      this.clearResume();
      this.resumeTimer = setTimeout(() => current() && this.resume(), 2200);
      return;
    }
    if (!current()) return;

    this.history.push({ role: "user", text }, { role: "model", text: reply });
    this.emit({ type: "transcript", turnId: id, role: "model", text: reply, final: true });

    if (this.settings.voiceOutput) {
      this.setState("SPEAKING");
      try {
        await this.speak(reply, ctrl.signal);
      } catch (e) {
        if (!current()) return;
        this.emit({
          type: "error",
          error: { code: "tts-failed", message: e instanceof Error ? e.message : "Speech playback failed.", recoverable: true },
          turnId: id,
        });
      }
    }
    if (current()) this.resume();
  }

  // ---------- speech output ----------
  async preview(text: string): Promise<void> {
    this.stopPreview();
    const ctrl = new AbortController();
    this.previewCtrl = ctrl;
    try {
      await this.speak(text, ctrl.signal);
    } finally {
      if (this.previewCtrl === ctrl) this.previewCtrl = null;
    }
  }

  stopPreview(): void {
    this.previewCtrl?.abort();
    this.previewCtrl = null;
  }

  private async speak(text: string, signal: AbortSignal): Promise<void> {
    if (this.settings.provider === "elevenlabs") {
      try {
        const res = await fetch("/api/speech", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: text.slice(0, 2500) }),
          signal,
        });
        if (!res.ok) throw new Error(await readApiError(res));
        await this.playBlob(await res.blob(), signal);
        return;
      } catch (e) {
        if (signal.aborted) return;
        this.emit({
          type: "notice",
          message: `ElevenLabs unavailable (${e instanceof Error ? e.message : "error"}). Using the system voice.`,
        });
      }
    }
    await this.speakWithSynthesis(text, signal);
  }

  private async playBlob(blob: Blob, signal: AbortSignal): Promise<void> {
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    audio.volume = this.settings.volume;
    this.playback.attach(audio);
    try {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          audio.pause();
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        audio.onended = () => resolve();
        audio.onerror = () => reject(new Error("Audio playback failed."));
        audio.play().catch((err: unknown) =>
          reject(
            err instanceof DOMException && err.name === "NotAllowedError"
              ? new Error("The browser blocked audio playback. Interact with the page and retry.")
              : err,
          ),
        );
      });
    } finally {
      this.playback.detach();
      URL.revokeObjectURL(url);
    }
  }

  private async speakWithSynthesis(text: string, signal: AbortSignal): Promise<void> {
    if (typeof speechSynthesis === "undefined") throw new Error("This browser has no speech synthesis.");
    const voice = speechSynthesis.getVoices().find((v) => v.voiceURI === this.settings.browserVoiceURI) ?? null;
    this.synthActive = true;
    const onAbort = () => speechSynthesis.cancel();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      for (const part of sentences(text)) {
        if (signal.aborted) return;
        await new Promise<void>((resolve) => {
          const u = new SpeechSynthesisUtterance(part);
          if (voice) {
            u.voice = voice;
            u.lang = voice.lang;
          }
          u.rate = this.settings.rate;
          u.pitch = this.settings.pitch;
          u.volume = this.settings.volume;
          u.onboundary = () => (this.synthPulse = 1);
          u.onend = () => resolve();
          u.onerror = () => resolve();
          // Do not rely on cancel() firing an event: some browsers stay silent, which would hang the turn.
          signal.addEventListener("abort", () => resolve(), { once: true });
          speechSynthesis.speak(u);
        });
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      this.synthActive = false;
    }
  }

  // ---------- metering ----------
  getLevels(): AudioLevels {
    this.levels.input = this.mic.level();
    if (this.playback.attached) this.levels.output = this.playback.level();
    else if (this.synthActive) {
      // System voices expose no audio stream: approximate from word-boundary events.
      this.synthPulse *= 0.9;
      this.levels.output = this.synthPulse * 0.7;
    } else this.levels.output = 0;
    return this.levels;
  }

  getSpectrum(source: "input" | "output", out: Uint8Array<ArrayBuffer>): boolean {
    return source === "input" ? this.mic.spectrum(out) : this.playback.spectrum(out);
  }

  async testMic(): Promise<boolean> {
    try {
      await this.mic.start();
      this.set({ mic: { permission: "granted", capturing: this.mic.capturing } });
      return true;
    } catch (e) {
      if (e instanceof MicError && e.code === "mic-denied") this.set({ mic: { permission: "denied", capturing: false } });
      return false;
    }
  }

  stopMicTest(): void {
    if (this.snap.sessionActive) return;
    this.mic.stop();
    this.set({ mic: { ...this.snap.mic, capturing: false } });
  }
}
