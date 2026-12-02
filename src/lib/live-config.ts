// Shared by the server (locks it into the ephemeral token) and the browser (sends the same
// config on connect, so both sides always agree). Contains no secrets.
import { Modality, type LiveConnectConfig } from "@google/genai";
import { buildSystemInstruction } from "./persona/system-instruction";

export const LIVE_MODEL_DEFAULT = "gemini-3.8-live";
export const LIVE_API_VERSION_DEFAULT = "v1beta";
export const LIVE_DEFAULT_VOICE = "Kore";
// Subset of Gemini prebuilt voices. Override with GEMINI_LIVE_VOICES (comma separated).
export const LIVE_VOICES_DEFAULT = ["Kore", "Puck", "Charon", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr"];

export const LIVE_INPUT_RATE = 16000;
export const LIVE_OUTPUT_RATE = 24000;
export const LIVE_INPUT_MIME = `audio/pcm;rate=${LIVE_INPUT_RATE}`;

/** Function the model calls when the user says goodbye. The engine ends the session after the farewell. */
export const END_CONVERSATION_TOOL = "end_conversation";

export interface LiveConfigOptions {
  voice?: string;
  languageHint?: string;
  /** Declare the end_conversation tool. Default true. */
  endTool?: boolean;
  /**
   * Build the config that gets locked into an ephemeral token. `sessionResumption` is deliberately left
   * out: if it were locked, the client could not send a resume handle when reconnecting.
   */
  forToken?: boolean;
}

export function buildLiveConfig(opts: LiveConfigOptions = {}): LiveConnectConfig {
  return {
    responseModalities: [Modality.AUDIO],
    systemInstruction: buildSystemInstruction({
      channel: "voice",
      languageHint: opts.languageHint,
      endTool: opts.endTool === false ? undefined : END_CONVERSATION_TOOL,
    }),
    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: opts.voice ?? LIVE_DEFAULT_VOICE } } },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    // Server VAD stays on: it provides natural turn-taking and barge-in (`interrupted`).
    realtimeInputConfig: { automaticActivityDetection: { disabled: false, silenceDurationMs: 700 } },
    ...(opts.forToken ? {} : { sessionResumption: {} }),
    contextWindowCompression: { slidingWindow: {} },
    ...(opts.endTool === false
      ? {}
      : {
          tools: [
            {
              functionDeclarations: [
                {
                  name: END_CONVERSATION_TOOL,
                  description: "Ends the voice conversation. Call after saying goodbye when the user wants to stop.",
                },
              ],
            },
          ],
        }),
  };
}
