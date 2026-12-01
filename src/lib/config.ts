// Server-only. Never import from client components.
export const LIMITS = {
  messageChars: 4000,
  historyMessages: 40,
  speechChars: 2500,
} as const;

export const GEMINI_MODEL_DEFAULT = "gemini-2.5-flash";
export const ELEVENLABS_MODEL = "eleven_multilingual_v2";

const read = (name: string): string | undefined => {
  const v = process.env[name]?.trim();
  return v ? v : undefined;
};

export const getGeminiConfig = () => ({
  apiKey: read("GEMINI_API_KEY"),
  model: read("GEMINI_MODEL") ?? GEMINI_MODEL_DEFAULT,
});

export const getElevenLabsConfig = () => ({
  apiKey: read("ELEVENLABS_API_KEY"),
  voiceId: read("ELEVENLABS_VOICE_ID"),
});

export function missingConfig(service: "gemini" | "elevenlabs"): string[] {
  if (service === "gemini") return getGeminiConfig().apiKey ? [] : ["GEMINI_API_KEY"];
  const c = getElevenLabsConfig();
  const missing: string[] = [];
  if (!c.apiKey) missing.push("ELEVENLABS_API_KEY");
  if (!c.voiceId) missing.push("ELEVENLABS_VOICE_ID");
  return missing;
}
