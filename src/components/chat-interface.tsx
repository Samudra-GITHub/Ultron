"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiErrorBody, ChatResponse, CoreState, HealthResponse } from "@/types/chat";
import { MessageBubble, TypingBubble, type UiMessage } from "./message-bubble";
import { StatusIndicator, type ConnectionStatus } from "./status-indicator";
import { UltronCore } from "./ultron-core";
import { VoiceControls } from "./voice-controls";

// Must match LIMITS in src/lib/config.ts (server enforces the real limits).
const MAX_INPUT = 4000;
const MAX_HISTORY = 40;

async function readError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as ApiErrorBody;
    return body.error.message;
  } catch {
    return `Request failed (${res.status}).`;
  }
}

export function ChatInterface() {
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [input, setInput] = useState("");
  const [phase, setPhase] = useState<"idle" | "thinking" | "speaking">("idle");
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>({ kind: "checking" });
  const [voiceReplies, setVoiceReplies] = useState(false);

  const nextId = useRef(1);
  const busy = useRef(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const speechAbort = useRef<AbortController | null>(null);
  const messagesRef = useRef(messages);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    messagesRef.current = messages;
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, phase]);

  useEffect(() => {
    const ctrl = new AbortController();
    fetch("/api/health", { signal: ctrl.signal })
      .then((r) => (r.ok ? (r.json() as Promise<HealthResponse>) : Promise.reject(new Error("health"))))
      .then((health) => {
        setStatus({ kind: "ready", health });
        setVoiceReplies(health.elevenlabs);
      })
      .catch((e: unknown) => {
        if (!(e instanceof DOMException && e.name === "AbortError")) setStatus({ kind: "offline" });
      });
    return () => ctrl.abort();
  }, []);

  const stopSpeaking = useCallback(() => {
    speechAbort.current?.abort();
    speechAbort.current = null;
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      URL.revokeObjectURL(audio.src);
      audioRef.current = null;
    }
    setPhase("idle");
  }, []);

  useEffect(() => stopSpeaking, [stopSpeaking]);

  const speak = useCallback(
    async (text: string) => {
      stopSpeaking();
      const ctrl = new AbortController();
      speechAbort.current = ctrl;
      setPhase("thinking");
      try {
        const res = await fetch("/api/speech", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: text.slice(0, 2500) }),
          signal: ctrl.signal,
        });
        if (!res.ok) throw new Error(await readError(res));
        const url = URL.createObjectURL(await res.blob());
        const audio = new Audio(url);
        audioRef.current = audio;
        const done = () => {
          URL.revokeObjectURL(url);
          if (audioRef.current === audio) audioRef.current = null;
          setPhase("idle");
        };
        audio.onended = done;
        audio.onerror = () => {
          done();
          setError("Audio playback failed.");
        };
        await audio.play();
        setPhase("speaking");
      } catch (e) {
        if (ctrl.signal.aborted) return;
        setPhase("idle");
        setError(e instanceof Error && e.name !== "NotAllowedError" ? e.message : "Browser blocked audio playback. Click the page and try again.");
      }
    },
    [stopSpeaking],
  );

  const send = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || busy.current) return;
      busy.current = true;
      stopSpeaking();
      setError(null);
      setInput("");

      const history = messagesRef.current
        .filter((m) => !m.failed)
        .slice(-MAX_HISTORY)
        .map(({ role, text }) => ({ role, text }));
      while (history[0]?.role === "model") history.shift();

      const userId = nextId.current++;
      setMessages((m) => [...m, { id: userId, role: "user", text }]);
      setPhase("thinking");

      try {
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: text, history }),
        });
        if (!res.ok) throw new Error(await readError(res));
        const { reply } = (await res.json()) as ChatResponse;
        setMessages((m) => [...m, { id: nextId.current++, role: "model", text: reply }]);
        busy.current = false;
        if (voiceReplies) await speak(reply);
        else setPhase("idle");
      } catch (e) {
        setMessages((m) => m.map((x) => (x.id === userId ? { ...x, failed: true } : x)));
        setError(e instanceof Error ? e.message : "Something went wrong.");
        setPhase("idle");
      } finally {
        busy.current = false;
      }
    },
    [speak, stopSpeaking, voiceReplies],
  );

  const coreState: CoreState = phase !== "idle" ? phase : error ? "error" : "idle";
  const thinkingText = phase === "thinking";
  const canSend = input.trim().length > 0 && !thinkingText;

  return (
    <main className="mx-auto flex h-dvh w-full max-w-3xl flex-col px-4 pb-4 pt-5 sm:px-6">
      <header className="flex flex-col items-center gap-2">
        <h1 className="font-display text-2xl font-bold tracking-[0.5em] text-ultron [text-shadow:0_0_24px_rgb(255_48_70/0.6)] sm:text-3xl">
          ULTRON
        </h1>
        <StatusIndicator status={status} />
      </header>

      <section className="grid shrink-0 place-items-center py-4" aria-label="ULTRON core">
        <UltronCore state={coreState} size="clamp(7.5rem, 22vh, 12rem)" />
      </section>

      <div
        ref={scrollRef}
        className="glass flex-1 space-y-3 overflow-y-auto rounded-2xl p-4"
        role="log"
        aria-live="polite"
        aria-label="Conversation"
      >
        {messages.length === 0 && (
          <p className="mt-6 text-center text-sm text-zinc-500">
            Speak or type, Boss. English or Hinglish — I&apos;m listening.
          </p>
        )}
        {messages.map((m) => (
          <MessageBubble key={m.id} message={m} />
        ))}
        {thinkingText && messages.at(-1)?.role === "user" && <TypingBubble />}
      </div>

      {error && (
        <div role="alert" className="mt-3 flex items-start justify-between gap-3 rounded-xl border border-ultron/50 bg-ultron/10 px-4 py-2.5 text-sm text-red-200">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="shrink-0 text-xs text-zinc-400 underline hover:text-zinc-200">
            Dismiss
          </button>
        </div>
      )}

      <form
        className="mt-3 flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send(input);
        }}
      >
        <VoiceControls disabled={thinkingText} onTranscript={(t) => void send(t)} onError={setError} />
        <label className="sr-only" htmlFor="ultron-input">
          Message ULTRON
        </label>
        <input
          id="ultron-input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          maxLength={MAX_INPUT}
          autoComplete="off"
          placeholder="Message ULTRON…"
          className="glass min-w-0 flex-1 rounded-full px-5 py-3 text-[15px] text-zinc-100 placeholder:text-zinc-500 focus:border-pulse/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-pulse/40"
        />
        {phase === "speaking" ? (
          <button
            type="button"
            onClick={stopSpeaking}
            className="shrink-0 rounded-full border border-white/15 px-5 py-3 text-sm text-zinc-200 hover:border-pulse/60"
          >
            Stop
          </button>
        ) : (
          <button
            type="submit"
            disabled={!canSend}
            className="shrink-0 rounded-full bg-ultron px-5 py-3 text-sm font-semibold text-white shadow-[0_0_20px_rgb(255_48_70/0.4)] transition hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pulse disabled:cursor-not-allowed disabled:opacity-40 disabled:shadow-none"
          >
            {thinkingText ? "…" : "Send"}
          </button>
        )}
      </form>

      <label className="mt-2 flex cursor-pointer items-center justify-center gap-2 text-xs text-zinc-500 select-none">
        <input
          type="checkbox"
          checked={voiceReplies}
          onChange={(e) => {
            setVoiceReplies(e.target.checked);
            if (!e.target.checked) stopSpeaking();
          }}
          className="accent-[#ff3046]"
        />
        Speak replies aloud (ElevenLabs)
      </label>
    </main>
  );
}
