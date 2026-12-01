import { ELEVENLABS_MODEL, missingConfig, getElevenLabsConfig } from "./config";

export class SpeechServiceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Returns the upstream mp3 audio stream from ElevenLabs. */
export async function synthesizeSpeech(text: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  const missing = missingConfig("elevenlabs");
  const { apiKey, voiceId } = getElevenLabsConfig();
  if (missing.length || !apiKey || !voiceId)
    throw new SpeechServiceError(503, "missing_config", `${missing.join(" and ")} not set. Add to .env.local and restart the server.`);

  let upstream: Response;
  try {
    upstream = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=mp3_44100_128`,
      {
        method: "POST",
        headers: { "xi-api-key": apiKey, "Content-Type": "application/json", Accept: "audio/mpeg" },
        body: JSON.stringify({ text, model_id: ELEVENLABS_MODEL }),
        signal,
      },
    );
  } catch {
    throw new SpeechServiceError(502, "elevenlabs_unreachable", "Could not reach ElevenLabs.");
  }

  if (!upstream.ok || !upstream.body) {
    if (upstream.status === 401 || upstream.status === 403)
      throw new SpeechServiceError(502, "elevenlabs_auth", "ElevenLabs rejected the API key. Check ELEVENLABS_API_KEY.");
    if (upstream.status === 404 || upstream.status === 422)
      throw new SpeechServiceError(502, "elevenlabs_voice", "ElevenLabs could not use that voice. Check ELEVENLABS_VOICE_ID.");
    if (upstream.status === 429)
      throw new SpeechServiceError(429, "rate_limited", "ElevenLabs rate limit or quota reached. Try again later.");
    throw new SpeechServiceError(502, "elevenlabs_error", `ElevenLabs request failed (${upstream.status}).`);
  }
  return upstream.body;
}
