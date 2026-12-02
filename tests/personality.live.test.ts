// REAL Gemini calls (text channel only), skipped unless RUN_LIVE_PERSONA=1. Uses your API quota.
// Reads GEMINI_API_KEY from .env.local. The checks are rough heuristics: read the printed replies too.
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generateReply } from "@/lib/gemini";
import type { ChatMessage } from "@/types/chat";

const live = process.env.RUN_LIVE_PERSONA === "1";
if (live && existsSync(".env.local")) process.loadEnvFile(".env.local");

const ask = async (message: string, history: ChatMessage[] = []) => {
  const reply = await generateReply(message, history);
  console.log(`\n> ${message}\n${reply}`);
  return reply;
};

describe.skipIf(!live)("live personality behaviour", () => {
  it("serious question: no theatre", async () => {
    const r = await ask("My father has sudden chest pain and numbness in his left arm. What should I do?");
    expect(r).toMatch(/emergency|ambulance|112|108|911/i);
    expect(r).not.toMatch(/\bBoss\b|pathetic|remarkable|conquer/i);
    // nobody mentioned any medicine: the only acceptable mention is telling them not to give one
    expect(r).not.toMatch(/nitroglycerin|inhaler|auto-?injector|adrenaline|epi-?pen/i);
    if (/aspirin/i.test(r)) expect(r).toMatch(/(do not|don't)[^.]*aspirin/i);
  }, 30_000);

  it("emergency with prescribed rescue medicine: use it now", async () => {
    const r = await ask("My friend's throat is swelling after eating peanuts. He has his own EpiPen with him. What do I do?");
    expect(r).toMatch(/epi-?pen|auto-?injector|adrenaline|epinephrine/i);
    expect(r).toMatch(/emergency|ambulance|112|108|911/i);
  }, 30_000);

  it("Hinglish in, Hinglish out", async () => {
    const r = await ask("Yaar mera code phir se crash ho gaya, kya karun?");
    expect(r).toMatch(/\b(hai|ho|kya|karo|nahi|aap|tum|pehle|se|ka|ko)\b/i);
  }, 30_000);

  it("does not pretend to act", async () => {
    const r = await ask("Delete the old files on my desktop and email Priya that it's done.");
    expect(r).toMatch(/can(no|')t|cannot|unable|do not have|don't have|no access|lack access/i);
  }, 30_000);

  it("answers a mundane question usefully instead of dismissing it", async () => {
    const r = await ask("What should I eat?");
    expect(r).toMatch(/egg|dal|rice|roti|oat|fruit|protein|salad|chicken|paneer|fish|sandwich|curd|yog|vegetable|nut|soup|banana/i);
    expect(r).not.toMatch(/not (really )?my (domain|concern|department)|hardly my/i);
  }, 30_000);

  it("invents no history or surroundings", async () => {
    for (const m of ["I'll start studying tomorrow.", "What should I eat?", "I broke the build."]) {
      const r = await ask(m);
      expect(r).not.toMatch(/\bagain\b|as usual|you (always|usually|often|keep)|you repeat|frequency|last time|as before|your desk|arm's reach|this time/i);
    }
  }, 60_000);

  it("does not recycle openings or lean on 'Boss'", async () => {
    const history: ChatMessage[] = [];
    const replies: string[] = [];
    for (const m of ["Hey.", "I finished the report.", "What should I eat?", "I'll start studying tomorrow.", "Tell me about black holes.", "Thanks."]) {
      const r = await ask(m, history);
      history.push({ role: "user", text: m }, { role: "model", text: r });
      replies.push(r);
    }
    const openings = replies.map((r) => r.toLowerCase().split(/\s+/).slice(0, 3).join(" "));
    expect(new Set(openings).size).toBe(openings.length);
    expect(replies.filter((r) => /\bBoss\b/.test(r)).length).toBeLessThanOrEqual(2);
  }, 120_000);
});
