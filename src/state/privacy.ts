import type { TtsProvider, VoiceCapabilities, WakeWordStatus } from "@/contracts/voice";

export interface PrivacyPoint {
  title: string;
  body: string;
}

/** Privacy statements derived from what the active engine actually does, never from a fixed script. */
export function privacyPoints(
  caps: VoiceCapabilities,
  wake: WakeWordStatus,
  provider: TtsProvider,
  voiceOutput: boolean,
): PrivacyPoint[] {
  const points: PrivacyPoint[] = [];

  points.push(
    wake.status === "listening"
      ? {
          title: "The mic is open while wake-word mode is on.",
          body: "Audio is analysed on this device to hear the wake word and is not sent to Gemini until a session starts. Mute or turn wake-word mode off to release the mic.",
        }
      : {
          title: "The mic is only open during a session or a mic test.",
          body: "The indicator is on only while audio is actually captured. Ending the session releases the device.",
        },
  );

  points.push(
    caps.streamingAudio
      ? {
          title: "During a session your voice is streamed to Gemini.",
          body: "Raw microphone audio goes to Google's Gemini Live service, and ULTRON answers in Gemini's native voice. Typed messages go to Gemini as text.",
        }
      : {
          title: "Speech recognition is done by your browser.",
          body: "Chrome and Edge may send audio to their own cloud service to transcribe it. Only the resulting text goes to Gemini.",
        },
  );

  if (voiceOutput && provider === "elevenlabs")
    points.push({
      title: "ElevenLabs receives reply text.",
      body: caps.streamingAudio
        ? "Typed replies are voiced by ElevenLabs. Live sessions do not use it."
        : "Replies are voiced by ElevenLabs, which receives the reply text.",
    });

  points.push(
    caps.wakeWord
      ? wake.status === "listening"
        ? { title: "Wake word is on.", body: "Turn it off in Voice Studio or with the wake-word button." }
        : { title: "Wake word is off.", body: "Nothing listens while ULTRON is idle." }
      : { title: "No wake-word listening.", body: "This engine has no wake word, so nothing records while idle." },
  );

  return points;
}
