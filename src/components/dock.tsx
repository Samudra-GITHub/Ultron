"use client";

import { motion } from "framer-motion";
import { useUltron, type ViewId } from "@/state/ultron-provider";
import { Icon, type IconName } from "./icons";

const ITEMS: { id: ViewId; label: string; icon: IconName }[] = [
  { id: "command", label: "Core", icon: "core" },
  { id: "memory", label: "Memory", icon: "memory" },
  { id: "voice", label: "Voice", icon: "voice" },
  { id: "integrations", label: "Links", icon: "plug" },
  { id: "settings", label: "Settings", icon: "gear" },
];

export function Dock() {
  const { view, setView, reducedMotion, voice } = useUltron();
  const live = voice.sessionActive;
  return (
    <nav className="dock" aria-label="Primary">
      {ITEMS.map((item) => {
        const active = view === item.id;
        return (
          <button
            key={item.id}
            type="button"
            className="dock-item"
            data-active={active}
            aria-current={active ? "page" : undefined}
            aria-label={item.label}
            onClick={() => setView(item.id)}
          >
            {active && (
              <motion.span
                layoutId="dock-active"
                className="dock-active"
                transition={reducedMotion ? { duration: 0 } : { type: "spring", stiffness: 420, damping: 36 }}
              />
            )}
            <span className="relative z-10 flex items-center gap-2">
              <Icon name={item.icon} className="size-[18px]" />
              {active && (
                <motion.span
                  initial={reducedMotion ? false : { opacity: 0, width: 0 }}
                  animate={{ opacity: 1, width: "auto" }}
                  className="overflow-hidden whitespace-nowrap pr-1 text-[13px] font-medium"
                >
                  {item.label}
                </motion.span>
              )}
            </span>
            {item.id === "command" && live && <span className="dock-live" aria-label="Voice session active" />}
          </button>
        );
      })}
    </nav>
  );
}
