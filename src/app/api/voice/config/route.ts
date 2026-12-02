import { getGeminiConfig } from "@/lib/config";
import { getLiveSettings } from "@/lib/live-token";
import { rejectCrossSite } from "@/lib/request-guard";
import type { VoiceConfigResponse } from "@/types/voice-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Never returns the Gemini key.
export function GET(req: Request): Response {
  const blocked = rejectCrossSite(req);
  if (blocked) return blocked;
  const live = getLiveSettings();
  const body: VoiceConfigResponse = {
    live: {
      available: Boolean(getGeminiConfig().apiKey),
      model: live.model,
      apiVersion: live.apiVersion,
      voices: live.voices,
      defaultVoice: live.defaultVoice,
      missing: getGeminiConfig().apiKey ? [] : ["GEMINI_API_KEY"],
    },
  };
  return Response.json(body, { headers: { "Cache-Control": "no-store" } });
}
