import { ApiError, GoogleGenAI } from "@google/genai";
import { getGeminiConfig } from "./config";
import type { ChatMessage } from "@/types/chat";

export const SYSTEM_INSTRUCTION = `You are ULTRON, the user's personal AI assistant.
Personality: intelligent, confident, witty, slightly dramatic, and genuinely helpful.
Style: natural spoken-style replies, usually 1-4 sentences unless the user asks for depth. No markdown headings or bullet spam; replies may be read aloud.
Language: reply in the language the user writes in. Support English and Hinglish (Hindi written in Latin script) and match the user's mix.
Address the user as "Boss" only occasionally, never in every sentence.
Be honest. If you do not know something, say so rather than inventing facts.`;

export class ChatServiceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function mapGeminiError(err: unknown): ChatServiceError {
  if (err instanceof ChatServiceError) return err;
  if (err instanceof ApiError) {
    if (err.status === 429)
      return new ChatServiceError(429, "rate_limited", "Gemini rate limit hit. Wait a moment and try again.");
    if (err.status === 400 || err.status === 401 || err.status === 403)
      return new ChatServiceError(502, "gemini_auth", "Gemini rejected the request. Check GEMINI_API_KEY and its permissions.");
    if (err.status >= 500)
      return new ChatServiceError(502, "gemini_unavailable", "Gemini is temporarily unavailable. Try again shortly.");
  }
  return new ChatServiceError(502, "gemini_error", "Could not get a response from Gemini.");
}

export async function generateReply(message: string, history: ChatMessage[]): Promise<string> {
  const { apiKey, model } = getGeminiConfig();
  if (!apiKey)
    throw new ChatServiceError(503, "missing_config", "GEMINI_API_KEY is not set. Add it to .env.local and restart the server.");

  const ai = new GoogleGenAI({ apiKey });
  const contents = [...history, { role: "user" as const, text: message }].map((m) => ({
    role: m.role,
    parts: [{ text: m.text }],
  }));

  try {
    const res = await ai.models.generateContent({
      model,
      contents,
      config: { systemInstruction: SYSTEM_INSTRUCTION, temperature: 0.9, maxOutputTokens: 1024 },
    });
    const reply = res.text?.trim();
    if (!reply) {
      const reason = res.promptFeedback?.blockReason ?? res.candidates?.[0]?.finishReason;
      throw new ChatServiceError(
        502,
        "empty_response",
        reason ? `Gemini returned no text (${reason}). Try rephrasing.` : "Gemini returned an empty response.",
      );
    }
    return reply;
  } catch (err) {
    throw mapGeminiError(err);
  }
}
