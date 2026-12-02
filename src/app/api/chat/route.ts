import { generateReply, ChatServiceError } from "@/lib/gemini";
import { errorResponse } from "@/lib/http";
import { RateLimiter, rejectCrossSite } from "@/lib/request-guard";
import { chatRequestSchema, parseBody } from "@/lib/validation";
import type { ChatResponse } from "@/types/chat";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// One shared bucket: single-operator app, and x-forwarded-for is caller-controlled.
const limiter = new RateLimiter(30, 60_000);

export async function POST(req: Request): Promise<Response> {
  const blocked = rejectCrossSite(req);
  if (blocked) return blocked;
  if (!limiter.take("all"))
    return errorResponse(429, "rate_limited", "Too many messages. Wait a minute and retry.");

  const parsed = await parseBody(req, chatRequestSchema);
  if (!parsed.ok) return errorResponse(400, "invalid_request", parsed.message);

  try {
    const reply = await generateReply(parsed.data.message, parsed.data.history);
    const body: ChatResponse = { reply };
    return Response.json(body, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof ChatServiceError) return errorResponse(err.status, err.code, err.message);
    return errorResponse(500, "internal_error", "Unexpected server error.");
  }
}
