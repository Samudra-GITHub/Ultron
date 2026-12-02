// Server-only. Mints short-lived ephemeral Gemini tokens so the permanent key never reaches the browser.
import { ApiError, GoogleGenAI } from "@google/genai";
import { getGeminiConfig } from "./config";
import { buildLiveConfig, LIVE_API_VERSION_DEFAULT, LIVE_DEFAULT_VOICE, LIVE_MODEL_DEFAULT, LIVE_VOICES_DEFAULT } from "./live-config";
import type { VoiceTokenRequest, VoiceTokenResponse } from "@/types/voice-api";

export class LiveTokenError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const env = (name: string) => process.env[name]?.trim() || undefined;

export function getLiveSettings() {
  const voices = env("GEMINI_LIVE_VOICES")
    ?.split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  const model = env("GEMINI_LIVE_MODEL") ?? LIVE_MODEL_DEFAULT;
  return {
    model,
    apiVersion: env("GEMINI_LIVE_API_VERSION") ?? LIVE_API_VERSION_DEFAULT,
    voices: voices?.length ? voices : LIVE_VOICES_DEFAULT,
    defaultVoice: LIVE_DEFAULT_VOICE,
    // The extended-thinking model only supports asynchronous function calls; our tool response is synchronous.
    endTool: env("GEMINI_LIVE_END_TOOL") !== "false" && !model.includes("extended-thinking"),
    // false = reconnect with a fresh token + transcript re-seed instead of a resume handle.
    resume: env("GEMINI_LIVE_RESUME") !== "false",
  };
}

const TOKEN_TTL_MS = 30 * 60 * 1000;
const NEW_SESSION_WINDOW_MS = 60 * 1000;

export async function mintLiveToken(req: VoiceTokenRequest = {}, now = Date.now()): Promise<VoiceTokenResponse> {
  const { apiKey } = getGeminiConfig();
  if (!apiKey)
    throw new LiveTokenError(503, "missing_config", "GEMINI_API_KEY is not set. Add it to .env.local and restart the server.");

  const live = getLiveSettings();
  const voice = req.voice && live.voices.includes(req.voice) ? req.voice : live.voices[0] ?? live.defaultVoice;
  const expiresAt = new Date(now + TOKEN_TTL_MS).toISOString();
  const newSessionExpiresAt = new Date(now + NEW_SESSION_WINDOW_MS).toISOString();

  try {
    const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: live.apiVersion } });
    const token = await ai.authTokens.create({
      config: {
        uses: 1,
        expireTime: expiresAt,
        newSessionExpireTime: newSessionExpiresAt,
        liveConnectConstraints: {
          model: live.model,
          config: buildLiveConfig({ voice, languageHint: req.languageHint, endTool: live.endTool, forToken: true }),
        },
        // [] = lock exactly the fields above (an SDK-generated field mask). Leaving this undefined sends no mask,
        // which the API reference says makes the server ignore the client's whole setup message, including
        // the resume handle.
        lockAdditionalFields: [],
      },
    });
    if (!token.name) throw new LiveTokenError(502, "token_empty", "Gemini returned no token.");
    return {
      token: token.name,
      model: live.model,
      apiVersion: live.apiVersion,
      voice,
      languageHint: req.languageHint,
      endTool: live.endTool,
      resume: live.resume,
      expiresAt,
      newSessionExpiresAt,
    };
  } catch (err) {
    if (err instanceof LiveTokenError) throw err;
    if (err instanceof ApiError) {
      if (err.status === 429) throw new LiveTokenError(429, "rate_limited", "Gemini rate limit hit. Wait a moment and try again.");
      if (err.status === 400 || err.status === 401 || err.status === 403 || err.status === 404)
        throw new LiveTokenError(
          502,
          "gemini_auth",
          "Gemini rejected the token request. Check GEMINI_API_KEY, GEMINI_LIVE_MODEL and GEMINI_LIVE_API_VERSION.",
        );
    }
    throw new LiveTokenError(502, "token_failed", "Could not create a Gemini Live token.");
  }
}
