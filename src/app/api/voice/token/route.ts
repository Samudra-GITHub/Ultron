import { errorResponse } from "@/lib/http";
import { LiveTokenError, mintLiveToken } from "@/lib/live-token";
import { clientKey, RateLimiter, rejectCrossSite } from "@/lib/request-guard";
import { parseBody } from "@/lib/validation";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const limiter = new RateLimiter(10, 60_000);
const schema = z.object({
  voice: z.string().trim().max(40).optional(),
  languageHint: z.string().trim().max(20).optional(),
});

export async function POST(req: Request): Promise<Response> {
  const blocked = rejectCrossSite(req);
  if (blocked) return blocked;
  if (!limiter.take(clientKey(req)))
    return errorResponse(429, "rate_limited", "Too many voice sessions started. Wait a minute and retry.");

  // Empty body is fine (all fields optional); malformed JSON is not.
  const text = await req.text();
  const parsed = await parseBody(new Request(req.url, { method: "POST", body: text || "{}" }), schema);
  if (!parsed.ok) return errorResponse(400, "invalid_request", parsed.message);

  try {
    return Response.json(await mintLiveToken(parsed.data), { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof LiveTokenError) return errorResponse(err.status, err.code, err.message);
    return errorResponse(500, "internal_error", "Unexpected server error.");
  }
}
