"use client";

import { useState } from "react";
import { downloadJson } from "@/services/browser-io";
import { switchEngine } from "@/services/voice/switch-engine";
import { useUltron } from "@/state/ultron-provider";
import { Icon } from "../icons";
import { Panel, ScreenShell, Segmented, Toggle } from "../ui";

export function SettingsScreen() {
  const { engine, settings, updateUi, resetSettings, reducedMotion, memory, clearMemory, clearConversation, pushToast } = useUltron();
  const [confirm, setConfirm] = useState<"reset" | "erase" | null>(null);
  const ui = settings.ui;

  return (
    <ScreenShell
      eyebrow="Configuration"
      title="Machine configuration"
      lead="Display and privacy preferences. Voice, language and wake-word settings live in Voice Studio."
    >
      <div className="grid gap-5 lg:grid-cols-2">
        <Panel eyebrow="Engine" title="Voice engine" className="lg:col-span-2">
          <Segmented
            label="Engine"
            value={engine.id === "browser-fallback" ? "browser" : "live"}
            onChange={(kind) => switchEngine(kind, "settings")}
            options={[
              { value: "live", label: "Gemini Live" },
              { value: "browser", label: "Browser pipeline (fallback)" },
            ]}
            hint="Gemini Live is the default. The browser pipeline is a manual, turn-based fallback with no wake word. Switching reloads the page and ends any session."
          />
        </Panel>

        <Panel eyebrow="Display" title="Motion and effects">
          <Segmented
            label="Motion"
            value={ui.motion}
            onChange={(motion) => updateUi({ motion })}
            options={[
              { value: "system", label: "Follow system" },
              { value: "full", label: "Full" },
              { value: "reduced", label: "Reduced" },
            ]}
            hint={reducedMotion ? "Reduced motion is active: the reactor holds still and shows state through aperture and light." : "Full motion: rotating rings, scan beam, parallax."}
          />
          <Segmented
            label="Reactor particle density"
            value={ui.particles}
            onChange={(particles) => updateUi({ particles })}
            options={[
              { value: "low", label: "Low" },
              { value: "medium", label: "Medium" },
              { value: "high", label: "High" },
            ]}
            hint="Lower it on slower devices."
          />
          <Toggle
            label="Pointer parallax"
            description="The reactor's layers shift with your cursor."
            checked={ui.parallax}
            onChange={(parallax) => updateUi({ parallax })}
            disabled={reducedMotion}
          />
          <Toggle
            label="Show transcripts"
            description="Live captions and message text. Off keeps the conversation private on screen."
            checked={ui.transcripts}
            onChange={(transcripts) => updateUi({ transcripts })}
          />
        </Panel>

        <Panel eyebrow="Data" title="Privacy and storage">
          <p className="py-2 text-[13px] leading-relaxed text-mute">
            Settings and the memory log are stored in this browser only. API keys are never stored here. The shield on the Command
            screen explains where audio goes with the engine you are using.
          </p>
          <div className="space-y-3 py-3">
            <button
              type="button"
              className="chip-btn w-full justify-between"
              disabled={!memory.length}
              onClick={() => {
                downloadJson("ultron-memory.json", memory);
                pushToast("notice", "Memory exported.");
              }}
            >
              <span className="flex items-center gap-2">
                <Icon name="download" className="size-4" /> Export memory
              </span>
              <span className="font-mono text-xs text-mute">{memory.length} entries</span>
            </button>
            <button
              type="button"
              className="chip-btn w-full justify-start"
              onClick={() => {
                clearConversation();
                pushToast("notice", "Conversation cleared.");
              }}
            >
              <Icon name="chat" className="size-4" /> Clear current conversation
            </button>
            <DangerButton
              armed={confirm === "erase"}
              onArm={() => setConfirm("erase")}
              onDisarm={() => setConfirm(null)}
              onConfirm={() => {
                clearMemory();
                setConfirm(null);
                pushToast("notice", "Memory erased.");
              }}
              idle="Erase memory"
              armedLabel="Confirm: erase all memory"
              disabled={!memory.length}
            />
            <DangerButton
              armed={confirm === "reset"}
              onArm={() => setConfirm("reset")}
              onDisarm={() => setConfirm(null)}
              onConfirm={() => {
                resetSettings();
                setConfirm(null);
                pushToast("notice", "Settings reset.");
              }}
              idle="Reset all settings"
              armedLabel="Confirm: reset settings"
            />
          </div>
        </Panel>
      </div>
    </ScreenShell>
  );
}

function DangerButton({
  armed,
  onArm,
  onDisarm,
  onConfirm,
  idle,
  armedLabel,
  disabled,
}: {
  armed: boolean;
  onArm: () => void;
  onDisarm: () => void;
  onConfirm: () => void;
  idle: string;
  armedLabel: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className={`chip-btn w-full justify-start ${armed ? "chip-btn-danger" : ""}`}
      disabled={disabled}
      onClick={armed ? onConfirm : onArm}
      onBlur={onDisarm}
    >
      <Icon name="trash" className="size-4" /> {armed ? armedLabel : idle}
    </button>
  );
}
