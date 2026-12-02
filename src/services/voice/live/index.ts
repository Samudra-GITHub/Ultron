/**
 * Entry point for the Gemini Live voice backend.
 *
 *   <UltronProvider engine={createLiveEngine()}>
 *
 * Create it once per page (e.g. in a client module or `useState(() => createLiveEngine())`).
 * Safe to construct during SSR: no browser API is touched until `init()` runs on the client.
 */
import { GeminiLiveEngine, type LiveEngineOptions } from "./gemini-live-engine";

export function createLiveEngine(options?: LiveEngineOptions): GeminiLiveEngine {
  return new GeminiLiveEngine(options);
}

export { GeminiLiveEngine } from "./gemini-live-engine";
export type { LiveEngineOptions } from "./gemini-live-engine";
export { VoiceServiceError } from "./errors";
export { ConversationMemoryService } from "./conversation-memory-service";
export type { MemoryStore, MemoryTurn } from "./conversation-memory-service";
