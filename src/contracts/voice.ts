/**
 * Frontend <-> voice backend contract.
 *
 * The UI only ever talks to a `VoiceEngine`. The backend conversation
 * (Gemini Live, wake word, memory) implements this interface and is injected
 * through `<UltronProvider engine={...} />`. Until then the app runs on
 * `BrowserFallbackEngine` (Web Speech STT -> /api/chat -> /api/speech or
 * speechSynthesis), which is honest about what it cannot do via `capabilities`.
 *
 * Keep this file dependency-free so both sides can import it.
 */

export const VOICE_STATES = [
  "STANDBY",
  "WAKE_DETECTED",
  "LISTENING",
  "THINKING",
  "SPEAKING",
  "INTERRUPTED",
  "ERROR",
] as const;
export type VoiceState = (typeof VOICE_STATES)[number];

export type TtsProvider = "engine" | "browser" | "elevenlabs";

export interface VoiceSettings {
  /** Who produces the spoken audio. "engine" = backend native voice (e.g. Gemini Live). */
  provider: TtsProvider;
  /** Speak replies aloud at all. */
  voiceOutput: boolean;
  /** Browser voice (SpeechSynthesisVoice.voiceURI), provider "browser". */
  browserVoiceURI: string | null;
  /** Backend native voice name, provider "engine". Must be one of capabilities.engineVoices. */
  engineVoice: string | null;
  rate: number; // 0.5 - 1.6
  pitch: number; // 0.5 - 1.5
  volume: number; // 0 - 1
  /** BCP-47 tag used for speech recognition, e.g. "en-IN", "hi-IN". */
  inputLanguage: string;
  wakeWord: {
    enabled: boolean;
    /** 0 (strict) .. 1 (sensitive). Backend maps this to its own scale. */
    sensitivity: number;
    /** Ignore further triggers for this long after one fires. */
    cooldownMs: number;
  };
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  provider: "browser",
  voiceOutput: true,
  browserVoiceURI: null,
  engineVoice: null,
  rate: 1,
  pitch: 1,
  volume: 1,
  inputLanguage: "en-IN",
  wakeWord: { enabled: false, sensitivity: 0.5, cooldownMs: 2500 },
};

export type MicPermission = "unknown" | "prompt" | "granted" | "denied" | "unavailable";

export interface MicStatus {
  permission: MicPermission;
  /** True only while audio is actually being captured. Drives the privacy indicator. */
  capturing: boolean;
}

export type WakeWordAvailability = "unavailable" | "needs-config" | "ready" | "listening";

export interface WakeWordStatus {
  status: WakeWordAvailability;
  /** Human-readable reason shown in the UI when not ready. */
  reason?: string;
  /** Epoch ms of the last real detection. */
  lastTriggeredAt?: number;
}

export interface VoiceCapabilities {
  /** Engine can detect "Hey ULTRON" itself (never faked by the UI). */
  wakeWord: boolean;
  /** Live streaming audio in/out (Gemini Live style) rather than turn-by-turn. */
  streamingAudio: boolean;
  /** User can talk over ULTRON to interrupt. */
  voiceBargeIn: boolean;
  /** Microphone speech input is possible in this environment. */
  speechInput: boolean;
  /** Which TTS providers this engine can drive. */
  providers: TtsProvider[];
  /** Backend native voice names for provider "engine". */
  engineVoices: string[];
  /** Short engine description for the Integrations screen. */
  description: string;
}

export interface VoiceError {
  code: string;
  message: string;
  /** User can retry / the session can continue. */
  recoverable: boolean;
}

export interface VoiceSnapshot {
  /** False until the engine has probed the environment (client only). */
  ready: boolean;
  state: VoiceState;
  sessionActive: boolean;
  muted: boolean;
  mic: MicStatus;
  wakeWord: WakeWordStatus;
  capabilities: VoiceCapabilities;
  error: VoiceError | null;
}

export type TranscriptRole = "user" | "model";

export type VoiceEvent =
  | { type: "transcript"; turnId: number; role: TranscriptRole; text: string; final: boolean }
  | { type: "error"; error: VoiceError; turnId?: number }
  | { type: "notice"; message: string }
  | { type: "wake"; at: number };

export interface AudioLevels {
  /** 0..1 microphone level. */
  input: number;
  /** 0..1 playback level. */
  output: number;
}

export interface VoiceEngine {
  readonly id: string;
  readonly label: string;

  /** useSyncExternalStore-compatible. */
  subscribe(listener: () => void): () => void;
  getSnapshot(): VoiceSnapshot;
  getServerSnapshot(): VoiceSnapshot;
  /** Discrete events (transcripts, errors, notices). Returns unsubscribe. */
  onEvent(listener: (event: VoiceEvent) => void): () => void;

  /** Probe the environment. Call once on the client after mount. */
  init(): Promise<void>;
  configure(settings: VoiceSettings): void;

  /** Open mic + begin conversation. Must be called from a user gesture. */
  startSession(): Promise<void>;
  endSession(): void;
  setMuted(muted: boolean): void;
  /** Stop ULTRON talking/thinking and return to listening. */
  interrupt(): void;
  /** Typed turn. Works with or without an active voice session. */
  sendText(text: string): Promise<void>;
  /** Enable/disable wake-word standby. Rejects if capability is missing. */
  setWakeWordEnabled(enabled: boolean): Promise<void>;
  /** Speak arbitrary text with the current voice settings (Voice Studio preview). */
  preview(text: string): Promise<void>;
  stopPreview(): void;

  /** Cheap, allocation-free; called from requestAnimationFrame. */
  getLevels(): AudioLevels;
  /** Fill `out` with 0..255 frequency bins. Returns false when no spectrum is available. */
  getSpectrum(source: "input" | "output", out: Uint8Array<ArrayBuffer>): boolean;
  /** Request mic permission without starting a session (Voice Studio mic test). */
  testMic(): Promise<boolean>;
  stopMicTest(): void;

  dispose(): void;
}

export const STATE_LABEL: Record<VoiceState, string> = {
  STANDBY: "Standby",
  WAKE_DETECTED: "Wake detected",
  LISTENING: "Listening",
  THINKING: "Thinking",
  SPEAKING: "Speaking",
  INTERRUPTED: "Interrupted",
  ERROR: "Fault",
};
