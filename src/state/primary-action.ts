import type { VoiceState } from "@/contracts/voice";

export type PrimaryAction = "start" | "interrupt" | "end";

/**
 * What the core / main button does right now. Busy comes first: a typed reply can be thinking or
 * speaking with no voice session, and the user must still be able to stop it.
 */
export function primaryAction(state: VoiceState, sessionActive: boolean): PrimaryAction {
  if (state === "THINKING" || state === "SPEAKING") return "interrupt";
  return sessionActive ? "end" : "start";
}
