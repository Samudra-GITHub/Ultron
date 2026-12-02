// Pure derivations for the instrument panels. Everything here comes from the VoiceSnapshot: nothing is invented.
import { STATE_LABEL, type VoiceSnapshot } from "@/contracts/voice";

export type EventKind = "state" | "session" | "mic" | "command" | "response" | "wake" | "notice" | "fault";

export interface SystemEvent {
  id: number;
  ts: number;
  kind: EventKind;
  text: string;
}

export const MAX_EVENTS = 50;

export type RouteId = "closed" | "muted" | "standby" | "stream" | "recognition" | "test";

export const ROUTE_LABEL: Record<RouteId, string> = {
  closed: "Mic closed",
  muted: "Muted",
  standby: "Local standby",
  stream: "Gemini stream",
  recognition: "Browser recognition",
  test: "Local capture",
};

/** Where microphone audio is going right now. */
export function audioRoute(v: VoiceSnapshot): RouteId {
  if (v.mic.capturing) {
    if (v.sessionActive && !v.muted) return v.capabilities.streamingAudio ? "stream" : "recognition";
    if (!v.sessionActive && v.wakeWord.status === "listening") return "standby";
    return "test";
  }
  return v.sessionActive && v.muted ? "muted" : "closed";
}

/** Log lines for what changed between two engine snapshots. */
export function transitions(prev: VoiceSnapshot, next: VoiceSnapshot): { kind: EventKind; text: string }[] {
  const out: { kind: EventKind; text: string }[] = [];
  if (!prev.ready && next.ready) out.push({ kind: "state", text: "Engine ready" });
  if (prev.sessionActive !== next.sessionActive)
    out.push({ kind: "session", text: next.sessionActive ? "Session opened" : "Session closed" });
  if (prev.state !== next.state) out.push({ kind: "state", text: STATE_LABEL[next.state] });
  if (prev.mic.capturing !== next.mic.capturing)
    out.push({ kind: "mic", text: next.mic.capturing ? "Microphone open" : "Microphone released" });
  return out;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}

export const clockTime = (ts: number): string =>
  new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
