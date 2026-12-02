import { DEFAULT_VOICE_SETTINGS, type TtsProvider, type VoiceSettings } from "@/contracts/voice";

export type MotionPreference = "system" | "reduced" | "full";
export type ParticleDensity = "low" | "medium" | "high";

export interface UiSettings {
  motion: MotionPreference;
  particles: ParticleDensity;
  parallax: boolean;
  /** Show live captions and the transcript panel. */
  transcripts: boolean;
}

export interface AppSettings {
  ui: UiSettings;
  voice: VoiceSettings;
}

export const DEFAULT_SETTINGS: AppSettings = {
  ui: { motion: "system", particles: "medium", parallax: true, transcripts: true },
  voice: DEFAULT_VOICE_SETTINGS,
};

const clamp = (v: unknown, min: number, max: number, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(v as T) ? (v as T) : fallback;
const str = (v: unknown, fallback: string | null): string | null => (typeof v === "string" && v ? v : fallback);
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);

export const INPUT_LANGUAGES = [
  { tag: "en-IN", label: "English / Hinglish (India)" },
  { tag: "hi-IN", label: "Hindi" },
  { tag: "en-US", label: "English (US)" },
  { tag: "en-GB", label: "English (UK)" },
] as const;

/** Defensive parse of whatever is in storage; unknown or invalid fields fall back to defaults. */
export function sanitizeSettings(raw: unknown): AppSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as { ui?: Record<string, unknown>; voice?: Record<string, unknown> };
  const ui = r.ui ?? {};
  const v = r.voice ?? {};
  const w = (v.wakeWord && typeof v.wakeWord === "object" ? v.wakeWord : {}) as Record<string, unknown>;
  const d = DEFAULT_SETTINGS;
  return {
    ui: {
      motion: oneOf(ui.motion, ["system", "reduced", "full"], d.ui.motion),
      particles: oneOf(ui.particles, ["low", "medium", "high"], d.ui.particles),
      parallax: bool(ui.parallax, d.ui.parallax),
      transcripts: bool(ui.transcripts, d.ui.transcripts),
    },
    voice: {
      provider: oneOf<TtsProvider>(v.provider, ["engine", "browser", "elevenlabs"], d.voice.provider),
      voiceOutput: bool(v.voiceOutput, d.voice.voiceOutput),
      browserVoiceURI: str(v.browserVoiceURI, null),
      engineVoice: str(v.engineVoice, null),
      rate: clamp(v.rate, 0.5, 1.6, d.voice.rate),
      pitch: clamp(v.pitch, 0.5, 1.5, d.voice.pitch),
      volume: clamp(v.volume, 0, 1, d.voice.volume),
      inputLanguage: oneOf(v.inputLanguage, INPUT_LANGUAGES.map((l) => l.tag), d.voice.inputLanguage),
      wakeWord: {
        enabled: bool(w.enabled, d.voice.wakeWord.enabled),
        sensitivity: clamp(w.sensitivity, 0, 1, d.voice.wakeWord.sensitivity),
        cooldownMs: clamp(w.cooldownMs, 500, 10000, d.voice.wakeWord.cooldownMs),
      },
    },
  };
}
