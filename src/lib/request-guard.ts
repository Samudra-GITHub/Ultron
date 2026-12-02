import { errorResponse } from "./http";

/**
 * Rejects cross-site browser requests. This is CSRF-style protection, NOT authentication:
 * non-browser clients that send no Origin are allowed. Add real auth before exposing the app publicly.
 */
export function rejectCrossSite(req: Request): Response | null {
  const site = req.headers.get("sec-fetch-site");
  // Browsers always send this header. "same-site" (a sibling subdomain) is rejected too.
  if (site && site !== "same-origin" && site !== "none")
    return errorResponse(403, "forbidden_origin", "Cross-site requests are not allowed.");
  const origin = req.headers.get("origin");
  if (origin) {
    let originHost: string;
    try {
      originHost = new URL(origin).host;
    } catch {
      return errorResponse(403, "forbidden_origin", "Invalid Origin header.");
    }
    const host = req.headers.get("host") ?? new URL(req.url).host;
    if (originHost !== host) return errorResponse(403, "forbidden_origin", "Cross-origin requests are not allowed.");
  }
  return null;
}

export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  /** Returns true if the call is allowed. In-memory and per-instance (not shared across serverless instances). */
  take(key: string, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.max) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 1000) for (const [k, v] of this.hits) if (!v.some((t) => now - t < this.windowMs)) this.hits.delete(k);
    return true;
  }
}

export function clientKey(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
}
