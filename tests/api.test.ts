import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as chat } from "@/app/api/chat/route";
import { POST as speech } from "@/app/api/speech/route";
import { GET as health } from "@/app/api/health/route";
import { mapGeminiError } from "@/lib/gemini";
import { ApiError } from "@google/genai";

const post = (url: string, body: unknown) =>
  new Request(url, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });

const KEYS = ["GEMINI_API_KEY", "ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID"];

beforeEach(() => {
  for (const k of KEYS) vi.stubEnv(k, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("POST /api/chat", () => {
  it("400 on malformed JSON", async () => {
    const res = await chat(post("http://x/api/chat", "{bad"));
    expect(res.status).toBe(400);
  });
  it("400 on invalid body", async () => {
    const res = await chat(post("http://x/api/chat", { message: "" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("invalid_request");
  });
  it("503 with actionable message when GEMINI_API_KEY missing", async () => {
    const res = await chat(post("http://x/api/chat", { message: "hello" }));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.code).toBe("missing_config");
    expect(body.error.message).toContain("GEMINI_API_KEY");
  });
});

describe("POST /api/speech", () => {
  it("400 on empty text", async () => {
    expect((await speech(post("http://x/api/speech", { text: "" }))).status).toBe(400);
  });
  it("503 naming missing ElevenLabs vars", async () => {
    const res = await speech(post("http://x/api/speech", { text: "hello" }));
    expect(res.status).toBe(503);
    const msg = (await res.json()).error.message as string;
    expect(msg).toContain("ELEVENLABS_API_KEY");
    expect(msg).toContain("ELEVENLABS_VOICE_ID");
  });
  it("streams audio from upstream and never leaks the key in the response", async () => {
    vi.stubEnv("ELEVENLABS_API_KEY", "test-key-not-real");
    vi.stubEnv("ELEVENLABS_VOICE_ID", "voice123");
    const fetchMock = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await speech(post("http://x/api/speech", { text: "hello" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/text-to-speech/voice123/stream");
    expect((init.headers as Record<string, string>)["xi-api-key"]).toBe("test-key-not-real");
    expect([...res.headers.values()].join(" ")).not.toContain("test-key-not-real");
  });
  it.each([
    [401, "elevenlabs_auth", 502],
    [404, "elevenlabs_voice", 502],
    [429, "rate_limited", 429],
    [500, "elevenlabs_error", 502],
  ])("maps upstream %i to %s", async (upstream, code, status) => {
    vi.stubEnv("ELEVENLABS_API_KEY", "k");
    vi.stubEnv("ELEVENLABS_VOICE_ID", "v");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("nope", { status: upstream })));
    const res = await speech(post("http://x/api/speech", { text: "hello" }));
    expect(res.status).toBe(status);
    expect((await res.json()).error.code).toBe(code);
  });
});

describe("mapGeminiError", () => {
  it("maps rate limits and server errors", () => {
    expect(mapGeminiError(new ApiError({ message: "x", status: 429 })).code).toBe("rate_limited");
    expect(mapGeminiError(new ApiError({ message: "x", status: 503 })).code).toBe("gemini_unavailable");
    expect(mapGeminiError(new ApiError({ message: "x", status: 403 })).code).toBe("gemini_auth");
    expect(mapGeminiError(new Error("boom")).code).toBe("gemini_error");
  });
});

describe("GET /api/health", () => {
  it("reports false without keys and exposes no values", async () => {
    expect(await health().json()).toEqual({ gemini: false, elevenlabs: false });
  });
  it("reports true when configured", async () => {
    vi.stubEnv("GEMINI_API_KEY", "secret-abc");
    const body = await health().json();
    expect(body.gemini).toBe(true);
    expect(JSON.stringify(body)).not.toContain("secret-abc");
  });
});

describe.each([
  ["chat", chat],
  ["speech", speech],
])("request guard on /api/%s", (name, route) => {
  const url = `http://localhost:3000/api/${name}`;
  const call = (headers: Record<string, string>) =>
    route(new Request(url, { method: "POST", headers: { host: "localhost:3000", ...headers }, body: "{}" }));

  it("403 on a foreign Origin", async () => {
    expect((await call({ origin: "https://evil.example" })).status).toBe(403);
  });
  it("403 on a cross-site fetch", async () => {
    expect((await call({ "sec-fetch-site": "cross-site" })).status).toBe(403);
  });
  it("429 after 30 calls a minute, even with a rotating x-forwarded-for", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await call({ "x-forwarded-for": `10.0.0.${i}` })).status);
    expect(statuses.at(-1)).toBe(429);
    // earlier calls in this file share the window, but the first few of this loop must still get through
    expect(statuses[0]).toBe(400);
  });
});
