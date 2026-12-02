import { describe, expect, it } from "vitest";
import type { VoiceSnapshot } from "@/contracts/voice";
import { audioRoute, formatDuration, transitions } from "@/state/telemetry";

const snap = (p: Partial<VoiceSnapshot> = {}): VoiceSnapshot => ({
  ready: true,
  state: "STANDBY",
  sessionActive: false,
  muted: false,
  mic: { permission: "granted", capturing: false },
  wakeWord: { status: "ready" },
  capabilities: { wakeWord: true, streamingAudio: true, voiceBargeIn: true, speechInput: true, providers: ["engine"], engineVoices: [], description: "" },
  error: null,
  ...p,
});
const open = { permission: "granted", capturing: true } as const;

describe("audioRoute", () => {
  it("never claims a Gemini stream without an unmuted live session", () => {
    expect(audioRoute(snap())).toBe("closed");
    expect(audioRoute(snap({ mic: open, wakeWord: { status: "listening" } }))).toBe("standby");
    expect(audioRoute(snap({ mic: open }))).toBe("test");
    expect(audioRoute(snap({ mic: open, sessionActive: true }))).toBe("stream");
    expect(audioRoute(snap({ sessionActive: true, muted: true }))).toBe("muted");
    expect(audioRoute(snap({ mic: open, sessionActive: true, muted: true }))).toBe("test");
    const turnBased = { ...snap().capabilities, streamingAudio: false };
    expect(audioRoute(snap({ mic: open, sessionActive: true, capabilities: turnBased }))).toBe("recognition");
  });
});

describe("transitions", () => {
  it("logs only what changed", () => {
    expect(transitions(snap(), snap())).toEqual([]);
    expect(transitions(snap(), snap({ sessionActive: true, state: "LISTENING", mic: open })).map((e) => e.text)).toEqual([
      "Session opened",
      "Listening",
      "Microphone open",
    ]);
  });
});

describe("formatDuration", () => {
  it("formats hh:mm:ss", () => {
    expect(formatDuration(0)).toBe("00:00:00");
    expect(formatDuration(3_725_400)).toBe("01:02:05");
  });
});
