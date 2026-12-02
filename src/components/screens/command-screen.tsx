"use client";

import { AnimatePresence, motion } from "framer-motion";
import { useState } from "react";
import { STATE_LABEL, type VoiceState } from "@/contracts/voice";
import { VERIFIED_ON_REAL_HARDWARE } from "@/contracts/verification";
import { primaryAction } from "@/state/primary-action";
import { useUltron } from "@/state/ultron-provider";
import { Icon, type IconName } from "../icons";
import { PrivacyBadge } from "../privacy-badge";
import { AudioAnalysis, Diagnostics, HealthPanel, RoutingPanel, SessionMonitor, StateLadder, VoiceEnginePanel, WakePanel } from "../telemetry";
import { CommandInput, TranscriptLog } from "../transcript-rail";
import { UltronCore } from "../ultron-core";

const HINT: Record<VoiceState, string> = {
  STANDBY: "Activate the reactor to open a voice session.",
  WAKE_DETECTED: "Wake phrase received.",
  LISTENING: "Listening. English or Hinglish.",
  THINKING: "Processing the request.",
  SPEAKING: "Responding. Activate the reactor to interrupt.",
  INTERRUPTED: "Output halted.",
  ERROR: "A fault occurred.",
};

function Key({ icon, label, ...props }: { icon: IconName; label: string } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className="key" {...props}>
      <Icon name={icon} className="size-5" />
      <span>{label}</span>
    </button>
  );
}

export function CommandScreen() {
  const { voice, engine, settings, reducedMotion, messages, caption, setWakeWord, setView } = useUltron();
  const [logOpen, setLogOpen] = useState(false);
  const { state, sessionActive, muted, wakeWord, capabilities } = voice;
  // Truth comes from the engine: a saved "enabled" preference is not the same as actually listening.
  const wakeOn = wakeWord.status === "listening";

  // Busy wins so typed replies (no voice session) can still be stopped.
  const kind = primaryAction(state, sessionActive);
  const activate = () => (kind === "interrupt" ? engine.interrupt() : kind === "end" ? engine.endSession() : void engine.startSession());

  const hint = state === "ERROR" && voice.error ? voice.error.message : HINT[state];
  const lastModel = [...messages].reverse().find((m) => m.role === "model");
  const stageCaption = settings.ui.transcripts ? (caption?.text ?? (state === "SPEAKING" || state === "THINKING" ? lastModel?.text : undefined)) : undefined;

  return (
    <motion.div className="command" initial={reducedMotion ? false : { opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.25 }}>
      <header className="masthead">
        <div className="brand">
          <strong>ULTRON</strong>
          <span>Reactor command</span>
        </div>
        <div className="masthead-state" data-state={state} aria-live="polite">
          {STATE_LABEL[state]}
        </div>
        <div className="masthead-tools">
          <button type="button" className="chip-btn" onClick={() => setLogOpen(true)}>
            <Icon name="chat" className="size-4" />
            <span>Transcript{messages.length ? ` · ${messages.length}` : ""}</span>
          </button>
          <PrivacyBadge />
        </div>
      </header>

      <section className="core-column" aria-label="ULTRON command core">
        <div className="reactor-bay">
          <UltronCore state={state} engine={engine} reducedMotion={reducedMotion} parallax={settings.ui.parallax} density={settings.ui.particles} onActivate={activate} />
        </div>

        <StateLadder />
        <div className="readout">
          <p className="hint" data-error={state === "ERROR"}>
            {hint}
          </p>
          <p className="stage-caption">{stageCaption}</p>
        </div>

        <div className="deck">
          <div className="keys" role="group" aria-label="Session controls">
            <Key
              icon={muted ? "micOff" : "mic"}
              label={muted ? "Unmute" : "Mute"}
              onClick={() => engine.setMuted(!muted)}
              disabled={!sessionActive}
              aria-pressed={muted}
            />
            <Key icon="stop" label="Interrupt" onClick={() => engine.interrupt()} disabled={kind !== "interrupt"} />
            <button type="button" className="key key-primary" data-active={sessionActive} onClick={() => void engine.startSession()} disabled={sessionActive || kind !== "start"}>
              <Icon name="mic" className="size-5" />
              <span>{sessionActive ? "Session live" : "Start session"}</span>
            </button>
            <Key icon="power" label="End" onClick={() => engine.endSession()} disabled={!sessionActive} aria-label="End session" />
            <Key
              icon="wake"
              label={capabilities.wakeWord ? "Wake" : "Wake n/a"}
              onClick={() => (capabilities.wakeWord ? void setWakeWord(!wakeOn) : setView("integrations"))}
              aria-pressed={capabilities.wakeWord ? wakeOn : undefined}
              aria-label={capabilities.wakeWord ? "Toggle wake-word mode" : "Wake word unavailable: open integrations"}
              title={capabilities.wakeWord ? "Toggle “Hey ULTRON” wake-word mode" : (wakeWord.reason ?? "Wake word unavailable")}
            />
          </div>
          <CommandInput />
          <p className="wake-note">
            {capabilities.wakeWord
              ? wakeOn
                ? `Listening for “Hey ULTRON”${VERIFIED_ON_REAL_HARDWARE.wakeWord ? "." : " (unverified on real hardware)."}`
                : "Wake word off."
              : (wakeWord.reason ?? "Wake word unavailable.")}
          </p>
        </div>
      </section>

      <aside className="column column-left" aria-label="Diagnostics">
        <Diagnostics />
        <AudioAnalysis />
        <SessionMonitor />
        <section className="mod mod-log" aria-label="Intelligence activity">
          <TranscriptLog onExpand={() => setLogOpen(true)} />
        </section>
      </aside>

      <aside className="column column-right" aria-label="Telemetry">
        <VoiceEnginePanel />
        <WakePanel />
        <RoutingPanel />
        <HealthPanel />
      </aside>

      <AnimatePresence>
        {logOpen && (
          <motion.aside
            className="drawer"
            role="dialog"
            aria-label="Transcript"
            onKeyDown={(e: React.KeyboardEvent) => e.key === "Escape" && setLogOpen(false)}
            initial={reducedMotion ? false : { x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
          >
            <TranscriptLog onClose={() => setLogOpen(false)} />
          </motion.aside>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
