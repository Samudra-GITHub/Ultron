import { LIVE_INPUT_RATE, LIVE_OUTPUT_RATE } from "@/lib/live-config";
import type { MicrophoneService } from "./microphone-service";
import { base64ToInt16, int16ToBase64, int16ToFloat32, rmsInt16 } from "./pcm";

export interface AudioStreamingOptions {
  /** Audio kept from wake detection until the Live socket is open, then flushed. */
  preRollMs: number;
  /** Absolute RMS (0..1) below which input is never "speech". */
  speechMinLevel: number;
  /** Speech must exceed the tracked noise floor by this factor. */
  speechRatio: number;
  /** Speech counts as ended after this much quiet. */
  hangoverMs: number;
}
const DEFAULTS: AudioStreamingOptions = { preRollMs: 3000, speechMinLevel: 0.02, speechRatio: 3, hangoverMs: 600 };

/**
 * Both audio directions for a Live session.
 *  - Capture: frames are only forwarded while a sink is attached (`beginCapture`), so standby audio is
 *    never sent anywhere. Frames arriving before the socket is open are held in a bounded pre-roll buffer.
 *  - Playback: 24 kHz PCM chunks are scheduled back-to-back on one AudioContext; `interruptPlayback`
 *    silences everything instantly (barge-in).
 */
export class AudioStreamingService {
  private readonly opts: AudioStreamingOptions;
  // capture
  private sink: ((b64: string) => void) | null = null;
  private gateOpen = false;
  private muted = false;
  private preRoll: Int16Array[] = [];
  private preRollSamples = 0;
  private unlisten: (() => void) | null = null;
  private level = 0;
  private noiseFloor = 0.005;
  private speaking = false;
  private lastLoud = 0;
  private readonly speechListeners = new Set<(speaking: boolean) => void>();
  // playback
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private time: Uint8Array<ArrayBuffer> | null = null;
  private nextStart = 0;
  private readonly sources = new Set<AudioBufferSourceNode>();
  private volume = 1;
  private readonly drainListeners = new Set<() => void>();

  constructor(
    private readonly deps: { mic: Pick<MicrophoneService, "addListener">; createContext?: () => AudioContext; now?: () => number },
    opts: Partial<AudioStreamingOptions> = {},
  ) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  private now = () => (this.deps.now ?? Date.now)();

  // ---------------- capture ----------------
  /** Start holding frames. Nothing is sent until `openGate()`. */
  beginCapture(sink: (b64: string) => void): void {
    this.endCapture();
    this.sink = sink;
    this.gateOpen = false;
    this.unlisten = this.deps.mic.addListener(this.onFrame);
  }

  /** Flush the pre-roll buffer, then stream live. */
  openGate(): void {
    if (!this.sink) return;
    for (const f of this.preRoll) this.sink(int16ToBase64(f));
    this.preRoll = [];
    this.preRollSamples = 0;
    this.gateOpen = true;
  }

  /** Back to buffering (used while reconnecting). */
  closeGate(): void {
    this.gateOpen = false;
  }

  endCapture(): void {
    this.unlisten?.();
    this.unlisten = null;
    this.sink = null;
    this.gateOpen = false;
    this.preRoll = [];
    this.preRollSamples = 0;
    this.level = 0;
    if (this.speaking) {
      this.speaking = false;
      this.speechListeners.forEach((l) => l(false));
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) this.level = 0;
  }

  /** Client-side activity detector. Used only for UI state (listening vs thinking) and the no-speech timeout. */
  onSpeech(fn: (speaking: boolean) => void): () => void {
    this.speechListeners.add(fn);
    return () => this.speechListeners.delete(fn);
  }

  getInputLevel(): number {
    return this.level;
  }

  private onFrame = (frame: Int16Array): void => {
    if (this.muted) return;
    const rms = rmsInt16(frame);
    this.level = Math.max(Math.min(1, rms * 3.2), this.level * 0.85);
    const t = this.now();
    if (rms > Math.max(this.opts.speechMinLevel, this.noiseFloor * this.opts.speechRatio)) {
      this.lastLoud = t;
      if (!this.speaking) {
        this.speaking = true;
        this.speechListeners.forEach((l) => l(true));
      }
    } else {
      this.noiseFloor = this.noiseFloor * 0.98 + rms * 0.02;
      if (this.speaking && t - this.lastLoud > this.opts.hangoverMs) {
        this.speaking = false;
        this.speechListeners.forEach((l) => l(false));
      }
    }
    if (!this.sink) return;
    if (this.gateOpen) {
      this.sink(int16ToBase64(frame));
      return;
    }
    const copy = frame.slice();
    this.preRoll.push(copy);
    this.preRollSamples += copy.length;
    const max = (LIVE_INPUT_RATE * this.opts.preRollMs) / 1000;
    while (this.preRollSamples > max && this.preRoll.length > 1) this.preRollSamples -= this.preRoll.shift()?.length ?? 0;
  };

  // ---------------- playback ----------------
  /** Create/resume the AudioContext. Call from a user gesture (or after one) so autoplay policy allows sound. */
  async prepare(): Promise<void> {
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") await ctx.resume().catch(() => undefined);
  }

  private ensureContext(): AudioContext {
    if (this.ctx) return this.ctx;
    const ctx = this.deps.createContext?.() ?? new AudioContext();
    const gain = ctx.createGain();
    gain.gain.value = this.volume;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.75;
    gain.connect(analyser);
    analyser.connect(ctx.destination);
    this.ctx = ctx;
    this.gain = gain;
    this.analyser = analyser;
    this.time = new Uint8Array(analyser.fftSize);
    return ctx;
  }

  setVolume(v: number): void {
    this.volume = Math.min(1, Math.max(0, v));
    if (this.gain) this.gain.gain.value = this.volume;
  }

  get playing(): boolean {
    return this.sources.size > 0;
  }

  /** Queue a base64 24 kHz PCM chunk for gapless playback. */
  enqueue(b64: string): void {
    const pcm = base64ToInt16(b64);
    if (pcm.length === 0) return;
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    const buf = ctx.createBuffer(1, pcm.length, LIVE_OUTPUT_RATE);
    buf.copyToChannel(int16ToFloat32(pcm), 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.gain as GainNode);
    const at = Math.max(ctx.currentTime + 0.02, this.nextStart);
    src.onended = () => {
      this.sources.delete(src);
      if (this.sources.size === 0) this.drainListeners.forEach((l) => l());
    };
    this.sources.add(src);
    src.start(at);
    this.nextStart = at + buf.duration;
  }

  /** Silence playback immediately and drop everything queued. Does not fire drain listeners. */
  interruptPlayback(): void {
    const old = [...this.sources];
    this.sources.clear();
    for (const s of old) {
      s.onended = null;
      try {
        s.stop();
        s.disconnect();
      } catch {
        /* already finished */
      }
    }
    this.nextStart = 0;
  }

  /** Fires when the queue empties by playing out (not when interrupted). */
  onDrain(fn: () => void): () => void {
    this.drainListeners.add(fn);
    return () => this.drainListeners.delete(fn);
  }

  getOutputLevel(): number {
    if (!this.analyser || !this.time || this.sources.size === 0) return 0;
    this.analyser.getByteTimeDomainData(this.time);
    let sum = 0;
    for (let i = 0; i < this.time.length; i++) {
      const v = ((this.time[i] ?? 128) - 128) / 128;
      sum += v * v;
    }
    return Math.min(1, Math.sqrt(sum / this.time.length) * 3.2);
  }

  getOutputSpectrum(out: Uint8Array<ArrayBuffer>): boolean {
    if (!this.analyser || this.sources.size === 0) return false;
    this.analyser.getByteFrequencyData(out);
    return true;
  }

  dispose(): void {
    this.endCapture();
    this.interruptPlayback();
    void this.ctx?.close().catch(() => undefined);
    this.ctx = this.gain = this.analyser = this.time = null;
  }
}
