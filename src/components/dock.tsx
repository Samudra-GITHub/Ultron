"use client";

import { useUltron, type ViewId } from "@/state/ultron-provider";
import { Icon, type IconName } from "./icons";

const ITEMS: { id: ViewId; label: string; icon: IconName }[] = [
  { id: "command", label: "Command", icon: "core" },
  { id: "memory", label: "Memory", icon: "memory" },
  { id: "voice", label: "Voice", icon: "voice" },
  { id: "integrations", label: "Systems", icon: "plug" },
  { id: "settings", label: "Config", icon: "gear" },
];

export function Dock() {
  const { view, setView, voice } = useUltron();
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
            onClick={() => setView(item.id)}
          >
            <Icon name={item.icon} className="size-[18px]" />
            <span>{item.label}</span>
            {item.id === "command" && voice.sessionActive && <span className="dock-live" aria-label="Voice session active" />}
          </button>
        );
      })}
    </nav>
  );
}
