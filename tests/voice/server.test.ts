// MOCKED: GoogleGenAI is faked. No Gemini call is made.
import { ApiError } from "@google/genai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { create, ctor } = vi.hoisted(() => ({
  create: vi.fn(),
  ctor: vi.fn(),
}));

vi.mock("@google/genai", async (orig) => ({
  ...(await orig<typeof import("@google/genai")>()),
  GoogleGenAI: class {
    authTokens = { create };
    constructor(opts: unknown) {
      ctor(opts);
    }
  },
}));

import { GET as configRoute } from "@/app/api/voice/config/route";
import { POST as tokenRoute } from "@/app/api/voice/token/route";
import { RateLimiter } from "@/lib/request-guard";

const SECRET = "AIza-super-secret-permanent-key";
let ip = 0;
const post = (body: unknown = {}, headers: Record<string, string> = {}) =>
  tokenRoute(
    new Request("http://localhost:3000/api/voice/token", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { host: "localhost:3000", "x-forwarded-for": `10.0.0.${++ip}`, ...headers },
    }),
  );

beforeEach(() => {
  for (const k of [
    "GEMINI_API_KEY", "GEMINI_LIVE_MODEL", "GEMINI_LIVE_API_VERSION", "GEMINI_LIVE_VOICES", "GEMINI_LIVE_END_TOOL", "GEMINI_LIVE_RESUME",
  ])
    vi.stubEnv(k, "");
  create.mockReset();
  ctor.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("POST /api/voice/token", () => {
  it("503 with an actionable message when GEMINI_API_KEY is missing", async () => {
    const res = await post();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.code).toBe("missing_config");
    expect(body.error.message).toContain("GEMINI_API_KEY");
    expect(create).not.toHaveBeenCalled();
  });

  it("mints a single-use ephemeral token with the config locked server-side, and never leaks the permanent key", async () => {
    vi.stubEnv("GEMINI_API_KEY", SECRET);
    create.mockResolvedValue({ name: "auth_tokens/abc123" });
    const before = Date.now();
    const res = await post({ voice: "Kore", languageHint: "en-IN" });
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(text).not.toContain(SECRET);
    const body = JSON.parse(text);
    expect(body).toMatchObject({ token: "auth_tokens/abc123", model: "gemini-3.8-live", apiVersion: "v1beta", voice: "Kore", languageHint: "en-IN" });

    expect(ctor).toHaveBeenCalledWith({ apiKey: SECRET, httpOptions: { apiVersion: "v1beta" } });
    const cfg = create.mock.calls[0]![0].config;
    expect(cfg.uses).toBe(1);
    expect(Date.parse(cfg.expireTime)).toBeGreaterThan(before + 29 * 60_000);
    expect(Date.parse(cfg.newSessionExpireTime)).toBeLessThan(before + 2 * 60_000);
    expect(cfg.liveConnectConstraints.model).toBe("gemini-3.8-live");
    const locked = cfg.liveConnectConstraints.config;
    expect(locked.responseModalities).toEqual(["AUDIO"]);
    expect(locked.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Kore");
    expect(JSON.stringify(locked.systemInstruction)).toContain("ULTRON");
    expect(JSON.stringify(locked.systemInstruction)).toContain("en-IN");
    // Only the fields we send are locked (an explicit empty list makes the SDK send a field mask).
    // sessionResumption is deliberately NOT locked so the client can send a resume handle.
    expect(cfg.lockAdditionalFields).toEqual([]);
    expect(locked.sessionResumption).toBeUndefined();
    expect(body).toMatchObject({ endTool: true, resume: true });
    expect(JSON.stringify(locked.tools)).toContain("end_conversation");
  });

  it("disables the goodbye tool for the extended-thinking model (async-only function calls) and honours GEMINI_LIVE_RESUME", async () => {
    vi.stubEnv("GEMINI_API_KEY", SECRET);
    vi.stubEnv("GEMINI_LIVE_MODEL", "gemini-3.8-live-extended-thinking");
    vi.stubEnv("GEMINI_LIVE_RESUME", "false");
    create.mockResolvedValue({ name: "auth_tokens/x" });
    const body = await (await post()).json();
    expect(body).toMatchObject({ endTool: false, resume: false });
    expect(create.mock.calls[0]![0].config.liveConnectConstraints.config.tools).toBeUndefined();
  });

  it("honours model/api-version overrides and the end-tool switch", async () => {
    vi.stubEnv("GEMINI_API_KEY", SECRET);
    vi.stubEnv("GEMINI_LIVE_MODEL", "gemini-2.5-flash-native-audio-preview-12-2025");
    vi.stubEnv("GEMINI_LIVE_API_VERSION", "v1alpha");
    vi.stubEnv("GEMINI_LIVE_END_TOOL", "false");
    create.mockResolvedValue({ name: "auth_tokens/x" });
    const body = await (await post()).json();
    expect(body.model).toBe("gemini-2.5-flash-native-audio-preview-12-2025");
    expect(body.apiVersion).toBe("v1alpha");
    expect(ctor.mock.calls[0]![0].httpOptions.apiVersion).toBe("v1alpha");
    expect(create.mock.calls[0]![0].config.liveConnectConstraints.config.tools).toBeUndefined();
  });

  it("only accepts voices on the allow-list", async () => {
    vi.stubEnv("GEMINI_API_KEY", SECRET);
    create.mockResolvedValue({ name: "auth_tokens/x" });
    expect((await (await post({ voice: "Puck" })).json()).voice).toBe("Puck");
    expect((await (await post({ voice: "Not-A-Voice" })).json()).voice).toBe("Kore");
  });

  it.each([
    [new ApiError({ message: "bad key", status: 403 }), 502, "gemini_auth"],
    [new ApiError({ message: "bad model", status: 404 }), 502, "gemini_auth"],
    [new ApiError({ message: "slow down", status: 429 }), 429, "rate_limited"],
    [new Error("socket hang up"), 502, "token_failed"],
  ])("maps Gemini failure %# to a safe error", async (err, status, code) => {
    vi.stubEnv("GEMINI_API_KEY", SECRET);
    create.mockRejectedValue(err);
    const res = await post();
    expect(res.status).toBe(status);
    const text = await res.text();
    expect(JSON.parse(text).error.code).toBe(code);
    expect(text).not.toContain(SECRET);
  });

  it("502 when Gemini returns no token", async () => {
    vi.stubEnv("GEMINI_API_KEY", SECRET);
    create.mockResolvedValue({});
    expect((await post()).status).toBe(502);
  });

  it("validates the body", async () => {
    vi.stubEnv("GEMINI_API_KEY", SECRET);
    create.mockResolvedValue({ name: "auth_tokens/x" });
    expect((await post("{bad")).status).toBe(400);
    expect((await post({ voice: 123 })).status).toBe(400);
    expect((await post("")).status).toBe(200); // empty body allowed
  });

  it("blocks cross-site browser requests before touching Gemini", async () => {
    vi.stubEnv("GEMINI_API_KEY", SECRET);
    expect((await post({}, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post({}, { "sec-fetch-site": "same-site" })).status).toBe(403); // sibling subdomain is not us
    expect((await post({}, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post({}, { origin: "not a url" })).status).toBe(403);
    expect(create).not.toHaveBeenCalled();
    create.mockResolvedValue({ name: "auth_tokens/x" });
    expect((await post({}, { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" })).status).toBe(200);
  });

  it("rate-limits token minting per client", async () => {
    vi.stubEnv("GEMINI_API_KEY", SECRET);
    create.mockResolvedValue({ name: "auth_tokens/x" });
    const h = { "x-forwarded-for": "203.0.113.9" };
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await post({}, h)).status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(10);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });
});

describe("RateLimiter", () => {
  it("slides its window", () => {
    const r = new RateLimiter(2, 1000);
    expect(r.take("a", 0)).toBe(true);
    expect(r.take("a", 10)).toBe(true);
    expect(r.take("a", 20)).toBe(false);
    expect(r.take("b", 20)).toBe(true);
    expect(r.take("a", 1001)).toBe(true);
  });
});

describe("GET /api/voice/config", () => {
  const get = (headers: Record<string, string> = {}) =>
    configRoute(new Request("http://localhost:3000/api/voice/config", { headers: { host: "localhost:3000", ...headers } }));

  it("reports what is missing without any credentials", async () => {
    const body = await get().json();
    expect(body.live).toMatchObject({ available: false, missing: ["GEMINI_API_KEY"] });
    expect(body).not.toHaveProperty("wakeWord"); // wake-word detection is owned by the desktop voice service
  });

  it("never returns the Gemini key", async () => {
    vi.stubEnv("GEMINI_API_KEY", SECRET);
    const text = await get().text();
    expect(text).not.toContain(SECRET);
    expect(JSON.parse(text).live.available).toBe(true);
  });

  it("blocks cross-site reads", async () => {
    expect((await get({ origin: "https://evil.example" })).status).toBe(403);
    expect((await get({ "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await get({ "sec-fetch-site": "same-site" })).status).toBe(403);
  });
});
