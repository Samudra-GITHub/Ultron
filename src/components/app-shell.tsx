"use client";

import { AnimatePresence, motion } from "framer-motion";
import { useState } from "react";
import { UltronProvider, useUltron, type ViewId } from "@/state/ultron-provider";
import type { VoiceEngine } from "@/contracts/voice";
import { createEngine, type EngineKind } from "@/services/voice/create-engine";
import { Dock } from "./dock";
import { Icon } from "./icons";
import { CommandScreen } from "./screens/command-screen";
import { IntegrationsScreen } from "./screens/integrations-screen";
import { MemoryScreen } from "./screens/memory-screen";
import { SettingsScreen } from "./screens/settings-screen";
import { VoiceScreen } from "./screens/voice-screen";

const SCREENS: Record<ViewId, () => React.JSX.Element> = {
  command: CommandScreen,
  memory: MemoryScreen,
  voice: VoiceScreen,
  integrations: IntegrationsScreen,
  settings: SettingsScreen,
};

function Toasts() {
  const { toast, dismissToast, reducedMotion } = useUltron();
  return (
    <div className="toast-region" role="status" aria-live="polite">
      <AnimatePresence>
        {toast && (
          <motion.div
            key={toast.id}
            className="toast"
            data-kind={toast.kind}
            role={toast.kind === "error" ? "alert" : undefined}
            initial={reducedMotion ? false : { opacity: 0, y: -12, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.22 }}
          >
            <span className="min-w-0 flex-1">{toast.message}</span>
            <button type="button" className="icon-btn -my-1 -mr-2" onClick={dismissToast} aria-label="Dismiss">
              <Icon name="x" className="size-4" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function Stage() {
  const { view, voice } = useUltron();
  const Screen = SCREENS[view];
  return (
    <div className="shell" data-view={view} data-state={voice.state}>
      <div className="backdrop" aria-hidden />
      <main className="relative z-10 min-h-dvh">
        <AnimatePresence mode="wait" initial={false}>
          <Screen key={view} />
        </AnimatePresence>
      </main>
      <Dock />
      <Toasts />
    </div>
  );
}

/**
 * Built on the client: engine instances hold browser resources and cannot cross the server/client
 * boundary as props, so the server page passes only the engine kind. `engine` is for tests/injection.
 */
export function AppShell({ engineKind = "live", engine }: { engineKind?: EngineKind; engine?: VoiceEngine }) {
  const [instance] = useState(() => engine ?? createEngine(engineKind));
  return (
    <UltronProvider engine={instance}>
      <Stage />
    </UltronProvider>
  );
}
