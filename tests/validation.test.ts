import { describe, expect, it } from "vitest";
import { LIMITS } from "@/lib/config";
import { chatRequestSchema, parseBody, speechRequestSchema } from "@/lib/validation";

const req = (body: string) => new Request("http://x/api", { method: "POST", body });

describe("chatRequestSchema", () => {
  it("accepts a message and defaults history", () => {
    const r = chatRequestSchema.parse({ message: "  hi  " });
    expect(r).toEqual({ message: "hi", history: [] });
  });
  it("rejects empty / whitespace messages", () => {
    expect(chatRequestSchema.safeParse({ message: "   " }).success).toBe(false);
  });
  it("rejects over-long messages", () => {
    expect(chatRequestSchema.safeParse({ message: "a".repeat(LIMITS.messageChars + 1) }).success).toBe(false);
  });
  it("rejects bad roles and oversized history", () => {
    expect(chatRequestSchema.safeParse({ message: "x", history: [{ role: "system", text: "x" }] }).success).toBe(false);
    const big = Array.from({ length: LIMITS.historyMessages + 1 }, () => ({ role: "user", text: "x" }));
    expect(chatRequestSchema.safeParse({ message: "x", history: big }).success).toBe(false);
  });
});

describe("speechRequestSchema", () => {
  it("rejects empty and excessive text", () => {
    expect(speechRequestSchema.safeParse({ text: "" }).success).toBe(false);
    expect(speechRequestSchema.safeParse({ text: "a".repeat(LIMITS.speechChars + 1) }).success).toBe(false);
    expect(speechRequestSchema.safeParse({ text: "hello" }).success).toBe(true);
  });
});

describe("parseBody", () => {
  it("flags malformed JSON", async () => {
    const r = await parseBody(req("{nope"), chatRequestSchema);
    expect(r).toEqual({ ok: false, message: "Request body must be valid JSON." });
  });
  it("names the invalid field", async () => {
    const r = await parseBody(req(JSON.stringify({ message: "" })), chatRequestSchema);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("message");
  });
});
