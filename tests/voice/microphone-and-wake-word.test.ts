// MOCKED: fake frame source and fake wake detector. Real-device coverage is listed in docs/DESKTOP_MIGRATION_PROPOSAL.md (Phase G).
import { describe, expect, it, vi } from "vitest";
import { MicrophoneService, mapMicError } from "@/services/voice/live/microphone-service";
import { WakeWordService, type WakeWordHooks, type WakeWordRuntimeConfig } from "@/services/voice/live/wake-word-service";
import { VoiceServiceError } from "@/services/voice/live/errors";
import { domError, FakeFrameSource } from "./helpers";

describe("MicrophoneService", () => {
  it("opens once, fans frames out, and truly releases on stop", async () => {
    const src = new FakeFrameSource();
    const mic = new MicrophoneService(async () => src);
    const a = vi.fn();
    const b = vi.fn();
    mic.addListener(a);
    const offB = mic.addListener(b);

    await Promise.all([mic.start(), mic.start()]); // concurrent starts subscribe once
    expect(src.subscribeCalls).toBe(1);
    expect(mic.capturing).toBe(true);

    src.frame(4, 7);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    offB();
    src.frame();
    expect(b).toHaveBeenCalledTimes(1);

    await mic.stop();
    await mic.stop(); // idempotent
    expect(src.unsubscribeCalls).toBe(1);
    expect(src.open).toBe(false);
    expect(mic.capturing).toBe(false);
    src.frame();
    expect(a).toHaveBeenCalledTimes(2); // nothing delivered once released
  });

  it.each([
    ["NotAllowedError", "mic-denied"],
    ["SecurityError", "mic-denied"],
    ["NotFoundError", "mic-missing"],
    ["OverconstrainedError", "mic-missing"],
    ["AbortError", "mic-error"],
  ])("maps %s to %s", (name, code) => {
    expect(mapMicError(domError(name)).code).toBe(code);
  });

  it("start() rejects with a typed error when permission is denied and can retry", async () => {
    const src = new FakeFrameSource();
    src.failWith = domError("NotAllowedError", "Permission denied");
    const mic = new MicrophoneService(async () => src);
    await expect(mic.start()).rejects.toMatchObject({ code: "mic-denied" });
    expect(mic.capturing).toBe(false);
    src.failWith = null;
    await mic.start();
    expect(mic.capturing).toBe(true);
  });
});

const cfg = (over: Partial<WakeWordRuntimeConfig> = {}): WakeWordRuntimeConfig => ({
  modelId: "hey_jarvis",
  sensitivity: 0.5,
  ...over,
});

function wakeHarness(config: WakeWordRuntimeConfig | null = cfg()) {
  const src = new FakeFrameSource();
  const mic = new MicrophoneService(async () => src);
  let now = 10_000;
  const engines: { cfg: WakeWordRuntimeConfig; hooks: WakeWordHooks; frames: number; released: boolean }[] = [];
  const wake = new WakeWordService({
    mic,
    now: () => now,
    factory: async (c, hooks) => {
      const e = { cfg: c, hooks, frames: 0, released: false };
      engines.push(e);
      return { process: () => void e.frames++, release: async () => void (e.released = true) };
    },
  });
  wake.configure(config, "needs setup");
  return { src, mic, wake, engines, advance: (ms: number) => (now += ms), get engine() { return engines[engines.length - 1]!; } };
}

describe("WakeWordService", () => {
  it("refuses to start without configuration and says why", async () => {
    const h = wakeHarness(null);
    expect(h.wake.status).toBe("needs-config");
    await expect(h.wake.start()).rejects.toMatchObject({ code: "wake-word-unconfigured", message: "needs setup" });
  });

  it("reports ready -> listening and feeds mic frames to the detector", async () => {
    const h = wakeHarness();
    expect(h.wake.status).toBe("ready");
    await h.mic.start();
    await h.wake.start();
    expect(h.wake.status).toBe("listening");
    h.src.frame();
    h.src.frame();
    expect(h.engine.frames).toBe(2);
  });

  it("emits a detection with label and time", async () => {
    const h = wakeHarness();
    await h.mic.start();
    await h.wake.start();
    const onDetect = vi.fn();
    h.wake.onDetect(onDetect);
    h.engine.hooks.onDetect("Hey ULTRON");
    expect(onDetect).toHaveBeenCalledWith({ label: "Hey ULTRON", at: 10_000 });
    expect(h.wake.lastTriggeredAt).toBe(10_000);
  });

  it("false-trigger protection: cooldown, pause and post-session block", async () => {
    const h = wakeHarness();
    h.wake.setCooldown(2000);
    await h.mic.start();
    await h.wake.start();
    const onDetect = vi.fn();
    h.wake.onDetect(onDetect);

    h.engine.hooks.onDetect("x");
    h.advance(500);
    h.engine.hooks.onDetect("x"); // inside cooldown
    expect(onDetect).toHaveBeenCalledTimes(1);

    h.advance(2000);
    h.wake.pause(); // session active
    h.engine.hooks.onDetect("x");
    const before = h.engine.frames;
    h.src.frame();
    expect(h.engine.frames).toBe(before); // detector is not even fed while paused
    expect(onDetect).toHaveBeenCalledTimes(1);

    h.wake.resume(); // session over: blocked for the cooldown, e.g. ULTRON saying its own name
    h.engine.hooks.onDetect("x");
    expect(onDetect).toHaveBeenCalledTimes(1);
    h.advance(2001);
    h.engine.hooks.onDetect("x");
    expect(onDetect).toHaveBeenCalledTimes(2);
  });

  it("rebuilds the engine when sensitivity changes (the detector applies it at creation)", async () => {
    const h = wakeHarness();
    await h.mic.start();
    await h.wake.start();
    const first = h.engine;
    h.wake.setSensitivity(0.5); // unchanged: no rebuild
    h.wake.setSensitivity(0.8);
    await h.wake.start(); // queued after the rebuild
    expect(h.engines).toHaveLength(2);
    expect(first.released).toBe(true);
    expect(h.engine.cfg.sensitivity).toBe(0.8);
    h.src.frame();
    expect(first.frames).toBe(0);
    expect(h.engine.frames).toBe(1);
  });

  it("stop() releases the engine and stops feeding it", async () => {
    const h = wakeHarness();
    await h.mic.start();
    await h.wake.start();
    const e = h.engine;
    await h.wake.stop();
    expect(e.released).toBe(true);
    expect(h.wake.status).toBe("ready");
    h.src.frame();
    expect(e.frames).toBe(0);
    e.hooks.onDetect("x"); // late callback from the worker is ignored
    expect(h.wake.lastTriggeredAt).toBeUndefined();
  });

  it("wraps engine creation failures in a typed error", async () => {
    const mic = new MicrophoneService(async () => new FakeFrameSource());
    const wake = new WakeWordService({
      mic,
      factory: async () => {
        throw new Error("model file missing");
      },
    });
    wake.configure(cfg());
    const err = await wake.start().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VoiceServiceError);
    expect((err as VoiceServiceError).code).toBe("wake-word-failed");
    expect((err as VoiceServiceError).message).toContain("model file missing");
    expect(wake.status).toBe("ready");
  });
});

describe("wake word without a detector", () => {
  it("default service (no desktop voice service) refuses to start with a clear, typed error", async () => {
    const mic = new MicrophoneService(async () => new FakeFrameSource());
    const wake = new WakeWordService({ mic });
    wake.configure(cfg());
    await expect(wake.start()).rejects.toMatchObject({ code: "wake-word-unavailable", message: expect.stringContaining("desktop voice service") });
    expect(wake.status).toBe("ready");
  });

  it("default microphone (no desktop voice service) refuses to open and never reports capturing", async () => {
    const mic = new MicrophoneService();
    await expect(mic.start()).rejects.toMatchObject({ code: "mic-unsupported" });
    expect(mic.capturing).toBe(false);
  });
});
