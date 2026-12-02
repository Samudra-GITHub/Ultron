import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_VOICE_SETTINGS, type VoiceEvent, type VoiceState } from "@/contracts/voice";
import { BrowserFallbackEngine } from "@/services/voice/browser-engine";

const silent = { ...DEFAULT_VOICE_SETTINGS, voiceOutput: false };

function setup(fetchImpl: typeof fetch) {
  vi.stubGlobal("fetch", fetchImpl);
  const engine = new BrowserFallbackEngine();
  engine.configure(silent);
  const events: VoiceEvent[] = [];
  const states: VoiceState[] = [engine.getSnapshot().state];
  engine.onEvent((e) => events.push(e));
  engine.subscribe(() => {
    const s = engine.getSnapshot().state;
    if (states.at(-1) !== s) states.push(s);
  });
  return { engine, events, states };
}

afterEach(() => vi.unstubAllGlobals());

describe("BrowserFallbackEngine", () => {
  it("starts on STANDBY and never claims wake-word support", () => {
    const { engine } = setup(vi.fn() as unknown as typeof fetch);
    const snap = engine.getSnapshot();
    expect(snap.state).toBe("STANDBY");
    expect(snap.capabilities.wakeWord).toBe(false);
    expect(snap.wakeWord.status).toBe("unavailable");
    expect(snap.mic.capturing).toBe(false);
  });

  it("rejects wake-word enable instead of faking it", async () => {
    const { engine } = setup(vi.fn() as unknown as typeof fetch);
    await expect(engine.setWakeWordEnabled()).rejects.toThrow(/backend/i);
  });

  it("runs a typed turn: THINKING -> transcripts -> STANDBY, and sends history on the next turn", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ reply: "Hello Boss." }))
      .mockResolvedValueOnce(Response.json({ reply: "Still here." }));
    const { engine, events, states } = setup(fetchMock as unknown as typeof fetch);

    await engine.sendText("hi");
    expect(states).toEqual(["STANDBY", "THINKING", "STANDBY"]);
    const finals = events.filter((e) => e.type === "transcript" && e.final);
    expect(finals.map((e) => (e.type === "transcript" ? `${e.role}:${e.text}` : ""))).toEqual(["user:hi", "model:Hello Boss."]);

    await engine.sendText("again");
    const body = JSON.parse((fetchMock.mock.calls[1]?.[1] as RequestInit).body as string);
    expect(body.message).toBe("again");
    expect(body.history).toEqual([
      { role: "user", text: "hi" },
      { role: "model", text: "Hello Boss." },
    ]);
  });

  it("surfaces API errors with the failing turn id and recovers", async () => {
    vi.useFakeTimers();
    const { engine, events } = setup(
      vi.fn().mockResolvedValue(Response.json({ error: { code: "missing_config", message: "GEMINI_API_KEY is not set." } }, { status: 503 })) as unknown as typeof fetch,
    );
    await engine.sendText("hi");
    const err = events.find((e) => e.type === "error");
    expect(err?.type === "error" && err.error.message).toContain("GEMINI_API_KEY");
    expect(err?.type === "error" && err.turnId).toBe(1);
    expect(engine.getSnapshot().state).toBe("ERROR");
    await vi.advanceTimersByTimeAsync(2500);
    expect(engine.getSnapshot().state).toBe("STANDBY");
    vi.useRealTimers();
  });

  it("ignores empty text and keeps levels at zero without a mic", async () => {
    const f = vi.fn();
    const { engine } = setup(f as unknown as typeof fetch);
    await engine.sendText("   ");
    expect(f).not.toHaveBeenCalled();
    expect(engine.getLevels()).toEqual({ input: 0, output: 0 });
  });
});
