// REAL @google/genai SDK, MOCKED network: proves what we actually put on the wire when minting a token.
// It does NOT prove how Google's server interprets it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mintLiveToken } from "@/lib/live-token";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function capture() {
  const calls: { url: string; method: string; headers: Headers; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const text = await req.clone().text();
      calls.push({ url: req.url, method: req.method, headers: req.headers, body: text ? JSON.parse(text) : null });
      return new Response(JSON.stringify({ name: "auth_tokens/wire-test" }), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

describe("ephemeral token request as the SDK sends it", () => {
  it("POSTs to /v1beta/auth_tokens with the key in a header and a field mask that locks our fields but not sessionResumption", async () => {
    vi.stubEnv("GEMINI_API_KEY", "AIza-wire-test");
    const calls = await capture();
    const t = await mintLiveToken({ voice: "Puck", languageHint: "en-IN" }, Date.parse("2026-12-01T00:00:00Z"));
    expect(t.token).toBe("auth_tokens/wire-test");

    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    expect(c.method).toBe("POST");
    expect(new URL(c.url).pathname).toBe("/v1beta/auth_tokens");
    expect(c.headers.get("x-goog-api-key")).toBe("AIza-wire-test");
    expect(c.url).not.toContain("AIza"); // key not in the URL

    const body = c.body as { uses: number; expireTime: string; newSessionExpireTime: string; fieldMask: unknown; bidiGenerateContentSetup: Record<string, unknown> };
    expect(body.uses).toBe(1);
    expect(body.expireTime).toBe("2026-12-01T00:30:00.000Z");
    expect(body.newSessionExpireTime).toBe("2026-12-01T00:01:00.000Z");

    const setup = body.bidiGenerateContentSetup;
    expect(setup.model).toBe("models/gemini-3.8-live");
    expect(JSON.stringify(setup)).toContain("Puck");
    expect(JSON.stringify(setup)).toContain("en-IN");
    expect(JSON.stringify(setup)).toContain("end_conversation");
    expect(setup.sessionResumption).toBeUndefined();

    // The mask is what makes the server lock these fields while leaving the rest to the client.
    expect(typeof body.fieldMask).toBe("string");
    const mask = (body.fieldMask as string).split(",");
    expect(mask).toContain("model");
    expect(mask.some((m) => m.startsWith("systemInstruction"))).toBe(true);
    expect(mask.some((m) => m.includes("speechConfig"))).toBe(true);
    expect(mask).toContain("tools");
    expect(mask.some((m) => m.startsWith("sessionResumption"))).toBe(false);
  });

  it("honours GEMINI_LIVE_API_VERSION on the wire", async () => {
    vi.stubEnv("GEMINI_API_KEY", "AIza-wire-test");
    vi.stubEnv("GEMINI_LIVE_API_VERSION", "v1alpha");
    const calls = await capture();
    await mintLiveToken();
    expect(new URL(calls[0]!.url).pathname).toBe("/v1alpha/auth_tokens");
  });
});
