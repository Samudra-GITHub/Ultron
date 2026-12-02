import type { MicPermission } from "@/contracts/voice";
import { VoiceServiceError } from "./errors";

export type FrameListener = (frame: Int16Array) => void;

/** A source of 16 kHz mono Int16 frames. The desktop voice service implements this over local IPC. */
export interface FrameEngine {
  postMessage(msg: { command: string; inputFrame: Int16Array }): void;
}
export interface FrameSource {
  subscribe(engine: FrameEngine): Promise<void>;
  unsubscribe(engine: FrameEngine): Promise<void>;
}
export type FrameSourceLoader = () => Promise<FrameSource>;

/** Microphone capture is owned by the desktop voice service. Without it there is no audio source. */
const unavailableSource: FrameSourceLoader = async () => {
  throw new VoiceServiceError(
    "mic-unsupported",
    "Microphone capture is provided by the ULTRON desktop voice service, which is not connected.",
  );
};

export function mapMicError(err: unknown): VoiceServiceError {
  const name = (err as { name?: string } | null)?.name ?? "";
  const msg = String((err as { message?: string } | null)?.message ?? "");
  if (/NotAllowed|Security|PermissionDenied/i.test(name) || /denied|not allowed|permission/i.test(msg))
    return new VoiceServiceError("mic-denied", "Microphone access was blocked. Allow it in your browser's site settings.");
  if (/NotFound|Overconstrained|DevicesNotFound/i.test(name) || /not found|no (audio )?input/i.test(msg))
    return new VoiceServiceError("mic-missing", "No microphone found.");
  return new VoiceServiceError("mic-error", "Could not open the microphone.");
}

/**
 * Owns the single physical microphone. Everything that needs audio (wake word, Gemini streaming)
 * registers a frame listener; the device is opened by start() and truly released by stop().
 */
export class MicrophoneService {
  private source: FrameSource | null = null;
  private active = false;
  private starting: Promise<void> | null = null;
  private readonly listeners = new Set<FrameListener>();
  private readonly engine: FrameEngine = {
    postMessage: (msg) => {
      if (msg.command === "process") for (const l of this.listeners) l(msg.inputFrame);
    },
  };

  constructor(private readonly loadSource: FrameSourceLoader = unavailableSource) {}

  get capturing(): boolean {
    return this.active;
  }

  static isSupported(): boolean {
    return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
  }

  async queryPermission(): Promise<MicPermission> {
    if (!MicrophoneService.isSupported()) return "unavailable";
    try {
      const s = await navigator.permissions.query({ name: "microphone" as PermissionName });
      return s.state === "granted" ? "granted" : s.state === "denied" ? "denied" : "prompt";
    } catch {
      return "prompt"; // Permissions API missing (e.g. Safari): the prompt appears on first use.
    }
  }

  /** Calls `cb` when the user changes the site's microphone permission. Returns an unsubscribe function. */
  watchPermission(cb: (p: MicPermission) => void): () => void {
    let status: PermissionStatus | null = null;
    let live = true;
    const map = (s: PermissionState): MicPermission => (s === "granted" ? "granted" : s === "denied" ? "denied" : "prompt");
    navigator.permissions
      ?.query({ name: "microphone" as PermissionName })
      .then((s) => {
        if (!live) return;
        status = s;
        s.onchange = () => cb(map(s.state));
      })
      .catch(() => undefined);
    return () => {
      live = false;
      if (status) status.onchange = null;
    };
  }

  addListener(fn: FrameListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Opens the device (shows the permission prompt if needed). Idempotent. */
  start(): Promise<void> {
    if (this.active) return Promise.resolve();
    this.starting ??= (async () => {
      try {
        this.source ??= await this.loadSource();
        await this.source.subscribe(this.engine);
        this.active = true;
      } catch (e) {
        throw e instanceof VoiceServiceError ? e : mapMicError(e);
      } finally {
        this.starting = null;
      }
    })();
    return this.starting;
  }

  /** Releases the device so the browser's recording indicator turns off. Idempotent. */
  async stop(): Promise<void> {
    await this.starting?.catch(() => undefined);
    if (!this.active || !this.source) return;
    this.active = false;
    try {
      await this.source.unsubscribe(this.engine);
    } catch {
      /* already released */
    }
  }
}
