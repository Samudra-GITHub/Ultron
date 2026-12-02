/** HTTP contract between the browser voice engine and the server (`/api/voice/*`). */

export interface VoiceConfigResponse {
  live: {
    available: boolean;
    model: string;
    apiVersion: string;
    voices: string[];
    defaultVoice: string;
    /** Env vars to set when `available` is false. */
    missing: string[];
  };
}

export interface VoiceTokenRequest {
  voice?: string;
  languageHint?: string;
}

export interface VoiceTokenResponse {
  /** Ephemeral Gemini token (`auth_tokens/...`). Single use, short lived. Pass as `apiKey` to the browser SDK. */
  token: string;
  model: string;
  apiVersion: string;
  voice: string;
  languageHint?: string;
  /** Whether the end_conversation tool is part of the locked config. */
  endTool: boolean;
  /** Whether reconnects should try a session-resumption handle first. */
  resume: boolean;
  /** Latest time the session may keep running with this token. ISO-8601. */
  expiresAt: string;
  /** Latest time a NEW session may be opened with this token. ISO-8601. */
  newSessionExpiresAt: string;
}
