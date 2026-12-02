/**
 * Error codes surfaced to the UI through `VoiceError.code`.
 * mic-denied | mic-missing | mic-unsupported | mic-error      microphone
 * wake-word-unconfigured | wake-word-failed                   local wake word
 * missing-config | token-failed | rate-limited                server / credentials
 * live-connect-failed | live-disconnected | live-error        Gemini Live
 */
export class VoiceServiceError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly recoverable = true,
  ) {
    super(message);
    this.name = "VoiceServiceError";
  }
}
