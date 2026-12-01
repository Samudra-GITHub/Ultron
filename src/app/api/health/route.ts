import { missingConfig } from "@/lib/config";
import type { HealthResponse } from "@/types/chat";

export const dynamic = "force-dynamic";

// Reports only whether keys are configured, never their values.
export function GET(): Response {
  const body: HealthResponse = {
    gemini: missingConfig("gemini").length === 0,
    elevenlabs: missingConfig("elevenlabs").length === 0,
  };
  return Response.json(body, { headers: { "Cache-Control": "no-store" } });
}
