"use client";

import { motion } from "framer-motion";
import { useState, type ReactNode } from "react";
import { VERIFIED_ON_REAL_HARDWARE } from "@/contracts/verification";
import { copyText } from "@/services/browser-io";
import { switchEngine } from "@/services/voice/switch-engine";
import { useUltron } from "@/state/ultron-provider";
import { Icon } from "../icons";
import { ScreenShell, StatusChip, type Tone } from "../ui";

interface Row {
  id: string;
  name: string;
  role: string;
  tone: Tone;
  status: string;
  detail: ReactNode;
  env?: string[];
  action?: { label: string; run: () => void };
}

function EnvVar({ name }: { name: string }) {
  const { pushToast } = useUltron();
  return (
    <button
      type="button"
      className="env"
      onClick={async () => pushToast("notice", (await copyText(name)) ? `Copied ${name}` : "Copy failed.")}
      title="Copy variable name"
    >
      <code>{name}</code>
      <Icon name="copy" className="size-3.5" />
    </button>
  );
}

export function IntegrationsScreen() {
  const { engine, voice, health, refreshHealth, reducedMotion, pushToast } = useUltron();
  const [probing, setProbing] = useState(false);
  const caps = voice.capabilities;
  const h = typeof health === "object" ? health : null;

  const requestMic = async () => {
    setProbing(true);
    const ok = await engine.testMic();
    engine.stopMicTest();
    setProbing(false);
    pushToast(ok ? "notice" : "error", ok ? "Microphone access granted." : "Microphone unavailable or blocked.");
  };

  const serverTone = (ok: boolean | undefined): Tone => (health === "checking" ? "off" : health === "offline" ? "bad" : ok ? "ok" : "warn");

  const rows: Row[] = [
    {
      id: "gemini",
      name: "Gemini",
      role: "Reasoning · chat replies",
      tone: serverTone(h?.gemini),
      status: health === "checking" ? "Checking" : health === "offline" ? "Server unreachable" : h?.gemini ? "Connected" : "Key missing",
      detail: "Generates ULTRON's replies through the existing /api/chat route. The key stays on the server.",
      env: h?.gemini ? undefined : ["GEMINI_API_KEY"],
    },
    {
      id: "elevenlabs",
      name: "ElevenLabs",
      role: "Optional voice provider",
      tone: serverTone(h?.elevenlabs),
      status: health === "checking" ? "Checking" : health === "offline" ? "Server unreachable" : h?.elevenlabs ? "Connected" : "Keys missing",
      detail: "Speaks replies through /api/speech. Optional: the system voice works without it.",
      env: h?.elevenlabs ? undefined : ["ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID"],
    },
    {
      id: "engine",
      name: voice.ready ? engine.label : "Voice engine",
      role: "Speech-to-speech pipeline",
      tone: caps.streamingAudio ? "ok" : "signal",
      status: caps.streamingAudio ? `Streaming${VERIFIED_ON_REAL_HARDWARE.geminiLiveAudio ? "" : " · unverified"}` : "Turn-based",
      action:
        engine.id === "gemini-live" && voice.ready && !caps.streamingAudio
          ? { label: "Use browser fallback", run: () => switchEngine("browser", "integrations") }
          : engine.id === "browser-fallback"
            ? { label: "Switch to Gemini Live", run: () => switchEngine("live", "integrations") }
            : undefined,
      detail: `${caps.description} Streaming audio: ${caps.streamingAudio ? "yes" : "no"} · voice barge-in: ${caps.voiceBargeIn ? "yes" : "no"}. A backend engine implementing the shared voice contract replaces this without UI changes.`,
    },
    {
      id: "wake",
      name: "Wake word",
      role: "“Hey ULTRON” · on-device",
      tone: voice.wakeWord.status === "listening" ? "signal" : caps.wakeWord ? "ok" : "off",
      status: caps.wakeWord
        ? `${voice.wakeWord.status}${VERIFIED_ON_REAL_HARDWARE.wakeWord ? "" : " · unverified"}`
        : "Not connected",
      detail: caps.wakeWord
        ? "Detected on this device by the connected engine. Not yet verified with a real microphone. It only runs while this tab is open and awake."
        : `${voice.wakeWord.reason ?? ""} The UI never simulates detection. Browser wake word only runs while this tab is open and awake.`,
    },
    {
      id: "stt",
      name: "Speech recognition",
      role: "Browser Web Speech API",
      tone: !voice.ready ? "off" : caps.speechInput ? "ok" : "warn",
      status: !voice.ready ? "Checking" : caps.speechInput ? "Supported" : "Unsupported",
      detail: caps.speechInput ? "Used for voice input in this browser." : "Not available here. Use Chrome or Edge, or type to ULTRON.",
    },
    {
      id: "mic",
      name: "Microphone",
      role: "Browser permission",
      tone: voice.mic.permission === "granted" ? "ok" : voice.mic.permission === "denied" ? "bad" : "off",
      status: voice.mic.permission === "prompt" ? "Not asked yet" : voice.mic.permission,
      detail:
        voice.mic.permission === "denied"
          ? "Blocked. Re-enable it from the lock icon in the address bar, then re-check."
          : "Opens only during a voice session or a mic test.",
      action: voice.mic.permission === "granted" ? undefined : { label: probing ? "Asking…" : "Grant access", run: () => void requestMic() },
    },
  ];

  return (
    <ScreenShell
      eyebrow="Integrations"
      title="Everything ULTRON is wired to"
      lead="Live status of each service. Keys never reach the browser; this page only knows whether they are set."
      actions={
        <button type="button" className="chip-btn" onClick={refreshHealth} disabled={health === "checking"}>
          <Icon name="refresh" className="size-4" /> Re-check
        </button>
      }
    >
      <ul className="rows">
        {rows.map((r, i) => (
          <motion.li
            key={r.id}
            className="row"
            initial={reducedMotion ? false : { opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: reducedMotion ? 0 : i * 0.05, duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
          >
            <div className="row-head">
              <div>
                <h2 className="font-display text-lg font-medium tracking-tight text-ink">{r.name}</h2>
                <div className="eyebrow mt-0.5">{r.role}</div>
              </div>
              <StatusChip tone={r.tone}>{r.status}</StatusChip>
            </div>
            <p className="mt-3 max-w-2xl text-[14px] leading-relaxed text-mute">{r.detail}</p>
            {(r.env || r.action) && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {r.env && <span className="text-[13px] text-mute">Set in .env.local:</span>}
                {r.env?.map((n) => <EnvVar key={n} name={n} />)}
                {r.action && (
                  <button type="button" className="chip-btn" onClick={r.action.run} disabled={probing}>
                    {r.action.label}
                  </button>
                )}
              </div>
            )}
          </motion.li>
        ))}
      </ul>
    </ScreenShell>
  );
}
