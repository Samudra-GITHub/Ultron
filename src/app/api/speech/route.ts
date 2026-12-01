import { SpeechServiceError, synthesizeSpeech } from "@/lib/elevenlabs";
import { errorResponse } from "@/lib/http";
import { parseBody, speechRequestSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  const parsed = await parseBody(req, speechRequestSchema);
  if (!parsed.ok) return errorResponse(400, "invalid_request", parsed.message);

  try {
    const audio = await synthesizeSpeech(parsed.data.text, req.signal);
    return new Response(audio, {
      headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" },
    });
  } catch (err) {
    if (err instanceof SpeechServiceError) return errorResponse(err.status, err.code, err.message);
    return errorResponse(500, "internal_error", "Unexpected server error.");
  }
}
