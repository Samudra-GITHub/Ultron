/**
 * Flip a flag to true only after the feature has been verified with real hardware and credentials.
 * The UI labels anything still false as "unverified" and never claims it works.
 */
export const VERIFIED_ON_REAL_HARDWARE = {
  wakeWord: false,
  geminiLiveAudio: false,
} as const;
