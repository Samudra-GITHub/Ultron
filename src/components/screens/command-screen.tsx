"use client";

import { AnimatePresence, motion } from "framer-motion";
import { useState } from "react";
import { STATE_LABEL, type VoiceState } from "@/contracts/voice";
import { VERIFIED_ON_REAL_HARDWARE } from "@/contracts/verification";
import { primaryAction } from "@/state/primary-action";
import { useUltron } from "@/state/ultron-provider";
import { Icon } from "../icons";
import { PrivacyBadge } from "../privacy-badge";
import { TranscriptRail } from "../transcript-rail";
import { UltronCore } from "../ultron-core";
import { Waveform } from "../waveform";

const HINT: Record<VoiceState, string> = {
  STANDBY: "Press the core to begin a voice session.",
  WAKE_DETECTED: "Wake word heard.",
  LISTENING: "Speak naturally. English or Hinglish.",
  THINKING: "Working on it.",
  SPEAKING: "Press the core to interrupt.",
  INTERRUPTED: "Stopped. Listening again.",
  ERROR: "Something failed.",
};

export function CommandScreen() {
  const { voice, engine, settings, reducedMotion, messages, caption, setWakeWord, setView } = useUltron();
  const [railOpen, setRailOpen] = useState(false);
  const { state, sessionActive, muted, wakeWord, capabilities } = voice;
  // Truth comes from the engine: a saved "enabled" preference is not the same as actually listening.
  const wakeOn = wakeWord.status === "listening";

  // One primary verb at a time. Busy wins so typed replies (no voice session) can still be stopped.
  const kind = primaryAction(state, sessionActive);
  const primary =
    kind === "interrupt"
      ? { label: "Interrupt", icon: "stop" as const, run: () => engine.interrupt() }
      : kind === "end"
        ? { label: "End session", icon: "power" as const, run: () => engine.endSession() }
        : { label: "Start session", icon: "mic" as const, run: () => void engine.startSession() };

  const hint = state === "ERROR" && voice.error ? voice.error.message : HINT[state];
  const lastModel = [...messages].reverse().find((m) => m.role === "model");
  const stageCaption = settings.ui.transcripts ? (caption?.text ?? (state === "SPEAKING" || state === "THINKING" ? lastModel?.text : undefined)) : undefined;
  const wakeTone = wakeWord.status === "listening" ? "listening" : capabilities.wakeWord ? "ready" : "unavailable";

  return (
    <motion.div
      className="command"
      initial={reducedMotion ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.3 }}
    >
      <section className="stage" aria-label="ULTRON command core">
        <header className="hud-top">
          <div>
            <div className="eyebrow">ULTRON / {voice.ready ? "online" : "initialising"}</div>
            <div className="mt-1 h-9 overflow-hidden" aria-live="polite">
              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={state}
                  className="state-label"
                  data-state={state}
                  initial={reducedMotion ? false : { y: 18, opacity: 0 }}
                  animate={{ y: 0, opacity: 1 }}
                  exit={reducedMotion ? { opacity: 0 } : { y: -18, opacity: 0 }}
                  transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                >
                  {STATE_LABEL[state]}
                </motion.div>
              </AnimatePresence>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className="chip-btn lg:hidden" onClick={() => setRailOpen(true)}>
              <Icon name="chat" className="size-4" />
              <span>Transcript{messages.length ? ` · ${messages.length}` : ""}</span>
            </button>
            <PrivacyBadge />
          </div>
        </header>

        <div className="core-wrap">
          <UltronCore
            state={state}
            engine={engine}
            reducedMotion={reducedMotion}
            parallax={settings.ui.parallax}
            density={settings.ui.particles}
            onActivate={primary.run}
          />
        </div>

        <div className="readout">
          <p className="hint" data-error={state === "ERROR"}>
            {hint}
          </p>
          <AnimatePresence mode="wait" initial={false}>
            {stageCaption && (
              <motion.p
                key={stageCaption.slice(0, 24) + (caption ? "live" : "msg")}
                className="stage-caption"
                initial={reducedMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.25 }}
              >
                {stageCaption}
              </motion.p>
            )}
          </AnimatePresence>
          <Waveform engine={engine} state={state} reducedMotion={reducedMotion} className="mx-auto mt-3 max-w-md" height={44} />
        </div>

        <div className="controls" role="group" aria-label="Session controls">
          <button
            type="button"
            className="ctl"
            onClick={() => engine.setMuted(!muted)}
            disabled={!sessionActive}
            aria-pressed={muted}
            aria-label={muted ? "Unmute microphone" : "Mute microphone"}
            title={muted ? "Unmute microphone" : "Mute microphone"}
          >
            <Icon name={muted ? "micOff" : "mic"} />
          </button>

          <button type="button" className="ctl ctl-primary" data-active={sessionActive} onClick={primary.run} aria-label={primary.label} title={primary.label}>
            <Icon name={primary.icon} className="size-6" />
            <span>{primary.label}</span>
          </button>

          <button
            type="button"
            className="ctl"
            data-tone={wakeTone}
            onClick={() => (capabilities.wakeWord ? void setWakeWord(!wakeOn) : setView("integrations"))}
            aria-pressed={capabilities.wakeWord ? wakeOn : undefined}
            aria-label={capabilities.wakeWord ? "Toggle wake-word mode" : "Wake word unavailable: open integrations"}
            title={capabilities.wakeWord ? "Toggle “Hey ULTRON” wake-word mode" : (wakeWord.reason ?? "Wake word unavailable")}
          >
            <Icon name="wake" />
          </button>
        </div>
        <p className="wake-note">
          {capabilities.wakeWord
            ? wakeOn
              ? `Listening for “Hey ULTRON”${VERIFIED_ON_REAL_HARDWARE.wakeWord ? "." : " (unverified on real hardware)."}`
              : "Wake word off."
            : (wakeWord.reason ?? "Wake word unavailable.")}
        </p>
      </section>

      {/* desktop rail */}
      <aside className="rail hidden lg:flex" aria-label="Transcript">
        <TranscriptRail />
      </aside>

      {/* mobile drawer */}
      <AnimatePresence>
        {railOpen && (
          <motion.aside
            className="drawer lg:hidden"
            role="dialog"
            aria-label="Transcript"
            initial={reducedMotion ? false : { y: "100%" }}
            animate={{ y: 0 }}
            exit={{ y: "100%" }}
            transition={{ type: "spring", stiffness: 380, damping: 40 }}
          >
            <TranscriptRail onClose={() => setRailOpen(false)} />
          </motion.aside>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
