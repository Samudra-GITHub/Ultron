"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { VoiceEngine, VoiceSettings, VoiceSnapshot } from "@/contracts/voice";
import { BrowserFallbackEngine } from "@/services/voice/browser-engine";
import { loadJson, removeKey, saveJson } from "@/services/storage";
import type { HealthResponse } from "@/types/chat";
import { addEntry, removeEntry, sanitizeEntries, togglePin, type MemoryEntry } from "./memory";
import { DEFAULT_SETTINGS, sanitizeSettings, type AppSettings, type UiSettings } from "./settings";
import { MAX_EVENTS, transitions, type EventKind, type SystemEvent } from "./telemetry";

export type ViewId = "command" | "memory" | "voice" | "integrations" | "settings";
export const VIEWS: readonly ViewId[] = ["command", "memory", "voice", "integrations", "settings"];

export interface UiMessage {
  id: string;
  turnId: number;
  role: "user" | "model";
  text: string;
  ts: number;
  failed?: boolean;
}

export interface Toast {
  id: number;
  kind: "error" | "notice";
  message: string;
}

export type HealthState = HealthResponse | "offline" | "checking";

interface UltronContextValue {
  engine: VoiceEngine;
  voice: VoiceSnapshot;
  view: ViewId;
  setView: (v: ViewId) => void;
  settings: AppSettings;
  updateUi: (patch: Partial<UiSettings>) => void;
  updateVoice: (patch: Partial<Omit<VoiceSettings, "wakeWord">> & { wakeWord?: Partial<VoiceSettings["wakeWord"]> }) => void;
  resetSettings: () => void;
  /** Ask the engine to enable/disable wake-word standby; persists only on success. */
  setWakeWord: (enabled: boolean) => Promise<void>;
  reducedMotion: boolean;
  messages: UiMessage[];
  caption: { role: "user" | "model"; text: string } | null;
  clearConversation: () => void;
  /** Lifecycle log for the instrument panels, newest last. Not persisted. */
  events: SystemEvent[];
  /** Epoch ms when the current voice session opened, or null. */
  sessionStartedAt: number | null;
  memory: MemoryEntry[];
  pinMemory: (id: string) => void;
  deleteMemory: (id: string) => void;
  clearMemory: () => void;
  health: HealthState;
  refreshHealth: () => void;
  toast: Toast | null;
  dismissToast: () => void;
  pushToast: (kind: Toast["kind"], message: string) => void;
}

const Ctx = createContext<UltronContextValue | null>(null);

const SETTINGS_KEY = "ultron.settings.v1";
const MEMORY_KEY = "ultron.memory.v1";

export function useUltron(): UltronContextValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useUltron must be used inside <UltronProvider>");
  return v;
}

export function UltronProvider({ children, engine: injected }: { children: ReactNode; engine?: VoiceEngine }) {
  const [engine] = useState<VoiceEngine>(() => injected ?? new BrowserFallbackEngine());
  const voice = useSyncExternalStore(engine.subscribe, engine.getSnapshot, engine.getServerSnapshot);

  const [view, setViewState] = useState<ViewId>("command");
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [hydrated, setHydrated] = useState(false);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [caption, setCaption] = useState<UltronContextValue["caption"]>(null);
  const [memory, setMemory] = useState<MemoryEntry[]>([]);
  const [health, setHealth] = useState<HealthState>("checking");
  const [toast, setToast] = useState<Toast | null>(null);
  const [systemReduced, setSystemReduced] = useState(false);
  const toastId = useRef(0);
  const [events, setEvents] = useState<SystemEvent[]>([]);
  const [sessionStartedAt, setSessionStartedAt] = useState<number | null>(null);
  const eventId = useRef(0);
  const logEvent = useCallback((kind: EventKind, text: string) => {
    const entry = { id: ++eventId.current, ts: Date.now(), kind, text };
    setEvents((list) => [...list.slice(1 - MAX_EVENTS), entry]);
  }, []);

  // ---- hydrate persisted state once on the client ----
  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect -- browser-only storage is unknown during SSR */
    setSettings(sanitizeSettings(loadJson<unknown>(SETTINGS_KEY, null)));
    setMemory(sanitizeEntries(loadJson<unknown>(MEMORY_KEY, [])));
    const hash = window.location.hash.slice(1) as ViewId;
    if (VIEWS.includes(hash)) setViewState(hash);
    setHydrated(true);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, []);

  useEffect(() => {
    if (hydrated) saveJson(SETTINGS_KEY, settings);
  }, [hydrated, settings]);
  useEffect(() => {
    if (hydrated) saveJson(MEMORY_KEY, memory);
  }, [hydrated, memory]);

  // ---- toasts ----
  const pushToast = useCallback((kind: Toast["kind"], message: string) => {
    setToast({ id: ++toastId.current, kind, message });
  }, []);
  const dismissToast = useCallback(() => setToast(null), []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast((cur) => (cur?.id === toast.id ? null : cur)), toast.kind === "error" ? 9000 : 5000);
    return () => clearTimeout(t);
  }, [toast]);

  // ---- engine lifecycle ----
  // React Strict Mode (dev) runs effect -> cleanup -> effect on the same engine instance. Engines
  // unregister internal listeners in dispose(), so dispose is deferred a tick and cancelled if the
  // effect re-runs; init() runs once per instance.
  const lifecycle = useRef<{ engine: VoiceEngine | null; dispose: ReturnType<typeof setTimeout> | null }>({
    engine: null,
    dispose: null,
  });
  useEffect(() => {
    const lc = lifecycle.current;
    if (lc.dispose) clearTimeout(lc.dispose);
    lc.dispose = null;
    if (lc.engine !== engine) {
      lc.engine = engine;
      engine.init().catch((e: unknown) => pushToast("error", e instanceof Error ? e.message : "Voice engine failed to start."));
    }
    return () => {
      lc.dispose = setTimeout(() => {
        engine.dispose();
        lc.engine = null;
      }, 0);
    };
  }, [engine, pushToast]);
  useEffect(() => engine.configure(settings.voice), [engine, settings.voice]);

  // ---- reduced motion (system preference + manual override) ----
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setSystemReduced(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  const reducedMotion = settings.ui.motion === "reduced" || (settings.ui.motion === "system" && systemReduced);
  useEffect(() => {
    document.documentElement.dataset.motion = reducedMotion ? "reduced" : "full";
  }, [reducedMotion]);

  // ---- engine state changes -> lifecycle log + session clock ----
  useEffect(() => {
    let prev = engine.getSnapshot();
    return engine.subscribe(() => {
      const next = engine.getSnapshot();
      for (const t of transitions(prev, next)) logEvent(t.kind, t.text);
      if (prev.sessionActive !== next.sessionActive) setSessionStartedAt(next.sessionActive ? Date.now() : null);
      prev = next;
    });
  }, [engine, logEvent]);

  // ---- engine events -> conversation + memory ----
  useEffect(() => {
    return engine.onEvent((e) => {
      // The log carries no message text, so it stays safe when transcripts are hidden.
      if (e.type === "transcript" && e.final) logEvent(e.role === "user" ? "command" : "response", e.role === "user" ? "Command received" : "Response delivered");
      else if (e.type === "wake") logEvent("wake", "Wake word detected");
      else if (e.type === "error") logEvent("fault", e.error.message);
      else if (e.type === "notice") logEvent("notice", e.message);

      if (e.type === "transcript") {
        if (!e.final) return setCaption({ role: e.role, text: e.text });
        setCaption(null);
        const ts = Date.now();
        const id = `${e.role === "user" ? "u" : "m"}${e.turnId}-${ts}`;
        setMessages((m) => [...m, { id, turnId: e.turnId, role: e.role, text: e.text, ts }]);
        setMemory((m) => addEntry(m, { id, ts, role: e.role, text: e.text, pinned: false }));
      } else if (e.type === "error") {
        pushToast("error", e.error.message);
        const failedTurn = e.turnId;
        if (failedTurn !== undefined)
          setMessages((m) => m.map((x) => (x.turnId === failedTurn && x.role === "user" ? { ...x, failed: true } : x)));
      } else if (e.type === "notice") {
        pushToast("notice", e.message);
      }
    });
  }, [engine, pushToast, logEvent]);

  // ---- health ----
  const refreshHealth = useCallback(() => {
    setHealth("checking");
    fetch("/api/health", { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<HealthResponse>) : Promise.reject(new Error("health"))))
      .then(setHealth)
      .catch(() => setHealth("offline"));
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sets "checking" before the fetch
    refreshHealth();
  }, [refreshHealth]);

  // ---- actions ----
  const setView = useCallback((v: ViewId) => {
    setViewState(v);
    window.history.replaceState(null, "", v === "command" ? window.location.pathname : `#${v}`);
  }, []);

  const updateUi = useCallback((patch: Partial<UiSettings>) => setSettings((s) => ({ ...s, ui: { ...s.ui, ...patch } })), []);
  const updateVoice = useCallback<UltronContextValue["updateVoice"]>(
    (patch) =>
      setSettings((s) => {
        const { wakeWord, ...rest } = patch;
        return { ...s, voice: { ...s.voice, ...rest, wakeWord: { ...s.voice.wakeWord, ...wakeWord } } };
      }),
    [],
  );
  const resetSettings = useCallback(() => {
    removeKey(SETTINGS_KEY);
    setSettings(DEFAULT_SETTINGS);
  }, []);

  const setWakeWord = useCallback(
    async (enabled: boolean) => {
      try {
        await engine.setWakeWordEnabled(enabled);
        updateVoice({ wakeWord: { enabled } });
      } catch (e) {
        pushToast("notice", e instanceof Error ? e.message : "Wake-word mode could not be changed.");
      }
    },
    [engine, updateVoice, pushToast],
  );

  const value = useMemo<UltronContextValue>(
    () => ({
      engine,
      voice,
      view,
      setView,
      settings,
      updateUi,
      updateVoice,
      resetSettings,
      setWakeWord,
      reducedMotion,
      messages,
      caption,
      clearConversation: () => setMessages([]),
      events,
      sessionStartedAt,
      memory,
      pinMemory: (id) => setMemory((m) => togglePin(m, id)),
      deleteMemory: (id) => setMemory((m) => removeEntry(m, id)),
      clearMemory: () => {
        setMemory([]);
        removeKey(MEMORY_KEY);
      },
      health,
      refreshHealth,
      toast,
      dismissToast,
      pushToast,
    }),
    [engine, voice, view, setView, settings, updateUi, updateVoice, resetSettings, setWakeWord, reducedMotion, messages, caption, events, sessionStartedAt, memory, health, refreshHealth, toast, dismissToast, pushToast],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
