import type { VoiceEngine } from "@/contracts/voice";
import { BrowserFallbackEngine } from "./browser-engine";
import { createLiveEngine } from "./live";

/** "live" = Gemini Live (primary). "browser" = turn-based fallback, only ever chosen explicitly. */
export type EngineKind = "live" | "browser";

/** Anything that is not exactly "browser" selects the primary engine; the fallback is never automatic. */
export const parseEngineKind = (value: unknown): EngineKind => (value === "browser" ? "browser" : "live");

export const createEngine = (kind: EngineKind): VoiceEngine =>
  kind === "browser" ? new BrowserFallbackEngine() : createLiveEngine();
