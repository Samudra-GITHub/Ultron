"use client";

import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useRef, useState } from "react";
import { privacyPoints } from "@/state/privacy";
import { useUltron } from "@/state/ultron-provider";
import { Icon } from "./icons";

/** Always-visible microphone state, with an honest explanation of where audio goes. */
export function PrivacyBadge() {
  const { voice, engine, settings, reducedMotion } = useUltron();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const { capturing, permission } = voice.mic;

  const tone = capturing ? "live" : voice.muted ? "muted" : permission === "denied" ? "denied" : "off";
  const label = capturing ? "Mic live" : voice.muted ? "Mic muted" : permission === "denied" ? "Mic blocked" : "Mic off";

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        className="privacy"
        data-tone={tone}
        aria-expanded={open}
        aria-controls="privacy-panel"
        onClick={() => setOpen((o) => !o)}
      >
        <span className="privacy-dot" aria-hidden />
        <span role="status" aria-live="polite">
          {label}
        </span>
        <Icon name="shield" className="size-3.5 opacity-70" />
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            id="privacy-panel"
            className="popover right-0 top-full mt-2 w-[min(20rem,calc(100vw-2.5rem))]"
            initial={reducedMotion ? false : { opacity: 0, y: -6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.18 }}
          >
            <div className="eyebrow">Privacy</div>
            <div className="mt-1 font-mono text-[11px] text-mute">Engine: {engine.label}</div>
            <ul className="mt-2 space-y-2 text-[13px] leading-snug text-mute">
              {privacyPoints(voice.capabilities, voice.wakeWord, settings.voice.provider, settings.voice.voiceOutput).map((p) => (
                <li key={p.title}>
                  <strong className="font-medium text-ink">{p.title}</strong> {p.body}
                </li>
              ))}
            </ul>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
