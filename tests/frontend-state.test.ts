import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, sanitizeSettings } from "@/state/settings";
import {
  MEMORY_LIMIT,
  addEntry,
  queryEntries,
  removeEntry,
  sanitizeEntries,
  togglePin,
  type MemoryEntry,
} from "@/state/memory";

const entry = (id: string, over: Partial<MemoryEntry> = {}): MemoryEntry => ({
  id,
  ts: 1,
  role: "user",
  text: `text ${id}`,
  pinned: false,
  ...over,
});

describe("sanitizeSettings", () => {
  it("returns defaults for garbage", () => {
    expect(sanitizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings("nope")).toEqual(DEFAULT_SETTINGS);
  });
  it("clamps numbers and rejects unknown enums", () => {
    const s = sanitizeSettings({
      ui: { motion: "wild", particles: "high" },
      voice: { rate: 99, pitch: -3, volume: 0.5, provider: "x", inputLanguage: "xx-XX", wakeWord: { sensitivity: 4, cooldownMs: 1 } },
    });
    expect(s.ui.motion).toBe("system");
    expect(s.ui.particles).toBe("high");
    expect(s.voice.rate).toBe(1.6);
    expect(s.voice.pitch).toBe(0.5);
    expect(s.voice.volume).toBe(0.5);
    expect(s.voice.provider).toBe("browser");
    expect(s.voice.inputLanguage).toBe("en-IN");
    expect(s.voice.wakeWord.sensitivity).toBe(1);
    expect(s.voice.wakeWord.cooldownMs).toBe(500);
  });
});

describe("memory ops", () => {
  it("pins, removes and filters", () => {
    let list = [entry("a"), entry("b", { role: "model", text: "Hello Boss" })];
    list = togglePin(list, "b");
    expect(queryEntries(list, "", "pinned").map((e) => e.id)).toEqual(["b"]);
    expect(queryEntries(list, "hello", "all").map((e) => e.id)).toEqual(["b"]);
    expect(queryEntries(list, "", "user").map((e) => e.id)).toEqual(["a"]);
    expect(removeEntry(list, "a").map((e) => e.id)).toEqual(["b"]);
  });
  it("trims oldest unpinned entries past the limit and keeps pinned ones", () => {
    let list: MemoryEntry[] = [entry("keep", { pinned: true })];
    for (let i = 0; i < MEMORY_LIMIT + 5; i++) list = addEntry(list, entry(`e${i}`));
    expect(list).toHaveLength(MEMORY_LIMIT);
    expect(list[0]?.id).toBe("keep");
    expect(list.some((e) => e.id === "e0")).toBe(false);
    expect(list.at(-1)?.id).toBe(`e${MEMORY_LIMIT + 4}`);
  });
  it("sanitizeEntries drops malformed rows", () => {
    expect(sanitizeEntries([entry("ok"), { id: 1 }, null, { ...entry("bad"), role: "robot" }])).toEqual([entry("ok")]);
    expect(sanitizeEntries("x")).toEqual([]);
  });
});
