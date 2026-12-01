export type ChatRole = "user" | "model";

export interface ChatMessage {
  role: ChatRole;
  text: string;
}

export type CoreState = "idle" | "thinking" | "speaking" | "error";

export interface ChatResponse {
  reply: string;
}

export interface ApiErrorBody {
  error: { code: string; message: string };
}

export interface HealthResponse {
  gemini: boolean;
  elevenlabs: boolean;
}
