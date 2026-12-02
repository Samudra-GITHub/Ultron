import type { WakeWordAvailability } from "@/contracts/voice";
import { VoiceServiceError } from "./errors";
import type { MicrophoneService } from "./microphone-service";

export interface WakeWordRuntimeConfig {
  /** Model id from the voice service manifest (for example "hey_jarvis"). */
  modelId: string;
  /** 0..1, higher = more sensitive. Mapped to a detection threshold by the detector. */
  sensitivity: number;
}

export interface WakeWordEngine {
  process(frame: Int16Array): void;
  release(): Promise<void>;
}
export interface WakeWordHooks {
  onDetect(label: string): void;
  onError(error: Error): void;
}
export type WakeWordEngineFactory = (cfg: WakeWordRuntimeConfig, hooks: WakeWordHooks) => Promise<WakeWordEngine>;

export interface WakeDetection {
  label: string;
  at: number;
}

/**
 * Detection runs in the local desktop voice service (openWakeWord), not in the page. Until the desktop
 * client supplies a factory there is nothing to start, and we say so instead of pretending.
 */
const unavailableFactory: WakeWordEngineFactory = async () => {
  throw new VoiceServiceError(
    "wake-word-unavailable",
    "Wake-word detection runs in the ULTRON desktop voice service, which is not connected.",
  );
};

export class WakeWordService {
  private cfg: WakeWordRuntimeConfig | null = null;
  private notConfiguredReason = "Wake word is not configured.";
  private engine: WakeWordEngine | null = null;
  private unlisten: (() => void) | null = null;
  private running = false;
  private paused = false;
  private blockedUntil = 0;
  private cooldownMs = 2500;
  private lastAt: number | undefined;
  private chain: Promise<void> = Promise.resolve();
  private readonly detectListeners = new Set<(d: WakeDetection) => void>();
  private readonly errorListeners = new Set<(e: Error) => void>();

  constructor(
    private readonly deps: { mic: Pick<MicrophoneService, "addListener">; factory?: WakeWordEngineFactory; now?: () => number },
  ) {}

  private now = () => (this.deps.now ?? Date.now)();

  get status(): WakeWordAvailability {
    return this.running ? "listening" : this.cfg ? "ready" : "needs-config";
  }
  get reason(): string | undefined {
    return this.cfg ? undefined : this.notConfiguredReason;
  }
  get lastTriggeredAt(): number | undefined {
    return this.lastAt;
  }
  get isRunning(): boolean {
    return this.running;
  }

  configure(cfg: WakeWordRuntimeConfig | null, reason?: string): void {
    this.cfg = cfg;
    if (reason) this.notConfiguredReason = reason;
  }

  onDetect(fn: (d: WakeDetection) => void): () => void {
    this.detectListeners.add(fn);
    return () => this.detectListeners.delete(fn);
  }
  onError(fn: (e: Error) => void): () => void {
    this.errorListeners.add(fn);
    return () => this.errorListeners.delete(fn);
  }

  setCooldown(ms: number): void {
    this.cooldownMs = Math.max(0, ms);
  }

  /** Applies a new sensitivity. The detector is rebuilt so the new threshold takes effect cleanly. */
  setSensitivity(value: number): void {
    const v = Math.min(1, Math.max(0, value));
    if (!this.cfg || Math.abs(this.cfg.sensitivity - v) < 0.01) return;
    this.cfg = { ...this.cfg, sensitivity: v };
    if (this.running) this.enqueue(async () => {
      await this.teardown();
      await this.build();
    });
  }

  /** Begins listening. The microphone must already be started by the caller. */
  start(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.cfg) throw new VoiceServiceError("wake-word-unconfigured", this.notConfiguredReason);
      if (this.running) return;
      await this.build();
    });
  }

  stop(): Promise<void> {
    return this.enqueue(() => this.teardown());
  }

  /** Stop feeding audio to the detector (e.g. during a conversation). Engine stays loaded. */
  pause(): void {
    this.paused = true;
  }

  resume(cooldownMs = this.cooldownMs): void {
    this.paused = false;
    this.blockedUntil = this.now() + cooldownMs;
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const next = this.chain.then(job);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async build(): Promise<void> {
    const cfg = this.cfg;
    if (!cfg) return;
    let engine: WakeWordEngine;
    try {
      engine = await (this.deps.factory ?? unavailableFactory)(cfg, {
        onDetect: (label) => this.detected(label),
        onError: (e) => this.errorListeners.forEach((l) => l(e)),
      });
    } catch (e) {
      if (e instanceof VoiceServiceError) throw e;
      throw new VoiceServiceError(
        "wake-word-failed",
        `Wake word failed to start: ${e instanceof Error ? e.message : "unknown error"}.`,
      );
    }
    this.engine = engine;
    this.unlisten = this.deps.mic.addListener((frame) => {
      if (!this.paused) engine.process(frame);
    });
    this.running = true;
  }

  private async teardown(): Promise<void> {
    this.unlisten?.();
    this.unlisten = null;
    const engine = this.engine;
    this.engine = null;
    this.running = false;
    this.paused = false;
    try {
      await engine?.release();
    } catch {
      /* worker already gone */
    }
  }

  private detected(label: string): void {
    const t = this.now();
    // False-trigger protection: ignore detections while paused (session active) or inside the cooldown window.
    if (!this.running || this.paused || t < this.blockedUntil) return;
    this.lastAt = t;
    this.blockedUntil = t + this.cooldownMs;
    for (const l of this.detectListeners) l({ label, at: t });
  }
}
