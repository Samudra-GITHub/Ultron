/** Microphone capture + level metering. Owns the MediaStream; stop() releases the device. */
export class MicError extends Error {
  constructor(
    public readonly code: "mic-denied" | "mic-missing" | "mic-unsupported" | "mic-error",
    message: string,
  ) {
    super(message);
  }
}

const rms = (buf: Uint8Array<ArrayBuffer>): number => {
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = ((buf[i] ?? 128) - 128) / 128;
    sum += v * v;
  }
  return Math.min(1, Math.sqrt(sum / buf.length) * 3.2);
};

function createAnalyser(ctx: AudioContext): { analyser: AnalyserNode; time: Uint8Array<ArrayBuffer> } {
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  analyser.smoothingTimeConstant = 0.75;
  return { analyser, time: new Uint8Array(analyser.fftSize) };
}

export class MicMeter {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private time: Uint8Array<ArrayBuffer> | null = null;

  get active(): boolean {
    return this.stream?.getAudioTracks().some((t) => t.readyState === "live") ?? false;
  }

  /** True only while audio is really flowing (live and not muted). */
  get capturing(): boolean {
    return this.stream?.getAudioTracks().some((t) => t.readyState === "live" && t.enabled) ?? false;
  }

  async start(): Promise<void> {
    if (this.active) return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia)
      throw new MicError("mic-unsupported", "This browser cannot access the microphone.");
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (e) {
      const name = e instanceof DOMException ? e.name : "";
      if (name === "NotAllowedError" || name === "SecurityError")
        throw new MicError("mic-denied", "Microphone access was blocked. Allow it in your browser's site settings.");
      if (name === "NotFoundError" || name === "OverconstrainedError")
        throw new MicError("mic-missing", "No microphone found.");
      throw new MicError("mic-error", "Could not open the microphone.");
    }
    this.ctx = new AudioContext();
    const { analyser, time } = createAnalyser(this.ctx);
    this.ctx.createMediaStreamSource(this.stream).connect(analyser);
    this.analyser = analyser;
    this.time = time;
  }

  setMuted(muted: boolean): void {
    this.stream?.getAudioTracks().forEach((t) => (t.enabled = !muted));
  }

  level(): number {
    if (!this.analyser || !this.time || !this.capturing) return 0;
    this.analyser.getByteTimeDomainData(this.time);
    return rms(this.time);
  }

  spectrum(out: Uint8Array<ArrayBuffer>): boolean {
    if (!this.analyser || !this.capturing) return false;
    this.analyser.getByteFrequencyData(out);
    return true;
  }

  /** Releases the device so the browser's recording indicator turns off. */
  stop(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
    this.analyser = null;
    this.time = null;
  }
}

/** Meters an <audio> element (ElevenLabs playback). */
export class PlaybackMeter {
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private source: MediaElementAudioSourceNode | null = null;
  private time: Uint8Array<ArrayBuffer> | null = null;

  get attached(): boolean {
    return this.analyser !== null;
  }

  attach(audio: HTMLAudioElement): void {
    this.detach();
    try {
      this.ctx ??= new AudioContext();
      void this.ctx.resume();
      const { analyser, time } = createAnalyser(this.ctx);
      this.source = this.ctx.createMediaElementSource(audio);
      this.source.connect(analyser);
      analyser.connect(this.ctx.destination);
      this.analyser = analyser;
      this.time = time;
    } catch {
      // Metering is cosmetic; playback must still work without it.
      this.detach();
    }
  }

  detach(): void {
    try {
      this.source?.disconnect();
      this.analyser?.disconnect();
    } catch {
      /* already disconnected */
    }
    this.source = this.analyser = this.time = null;
  }

  level(): number {
    if (!this.analyser || !this.time) return 0;
    this.analyser.getByteTimeDomainData(this.time);
    return rms(this.time);
  }

  spectrum(out: Uint8Array<ArrayBuffer>): boolean {
    if (!this.analyser) return false;
    this.analyser.getByteFrequencyData(out);
    return true;
  }

  dispose(): void {
    this.detach();
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
  }
}
