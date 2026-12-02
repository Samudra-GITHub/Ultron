"use client";

// Conversation as an intelligence activity log (incoming commands vs outgoing responses) plus the command line.
import { useEffect, useRef, useState } from "react";
import { clockTime } from "@/state/telemetry";
import { useUltron } from "@/state/ultron-provider";
import { Icon } from "./icons";

const who = (role: "user" | "model") => (role === "user" ? "Command" : "ULTRON");

export function TranscriptLog({ onClose, onExpand }: { onClose?: () => void; onExpand?: () => void }) {
  const { messages, caption: liveCaption, voice, reducedMotion, clearConversation, settings, sessionStartedAt } = useUltron();
  const show = settings.ui.transcripts;
  const caption = show ? liveCaption : null;
  const scroller = useRef<HTMLDivElement>(null);
  const thinking = voice.state === "THINKING";

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: reducedMotion ? "auto" : "smooth" });
  }, [messages, caption, thinking, reducedMotion]);

  return (
    <div className="log">
      <header className="log-head">
        <h2 className="mod-title">Intelligence activity</h2>
        <div className="flex items-center gap-1">
          {onExpand && (
            <button type="button" className="tm-link" onClick={onExpand}>
              Open log
            </button>
          )}
          <button type="button" className="icon-btn" onClick={clearConversation} disabled={!messages.length} aria-label="Clear conversation" title="Clear conversation">
            <Icon name="trash" className="size-4" />
          </button>
          {onClose && (
            <button type="button" className="icon-btn" onClick={onClose} aria-label="Close transcript">
              <Icon name="x" className="size-4" />
            </button>
          )}
        </div>
      </header>

      <div ref={scroller} className="log-body" role="log" aria-live="polite" aria-label="Conversation">
        {!show && <p className="log-empty">Transcripts are hidden. Turn them on in Settings to see what is said.</p>}
        {show && !messages.length && !caption && (
          <p className="log-empty">No exchanges yet. Start a session or enter a command. English and Hinglish are understood.</p>
        )}
        {(show ? messages : []).map((m) => (
          <article key={m.id} className="entry" data-role={m.role} data-failed={m.failed}>
            <div className="entry-meta">
              <span className="entry-who">{who(m.role)}</span>
              <time dateTime={new Date(m.ts).toISOString()}>{clockTime(m.ts)}</time>
              {sessionStartedAt !== null && m.ts >= sessionStartedAt && <span>In session</span>}
              {m.failed && <span className="text-ultron">Not delivered</span>}
            </div>
            <p>{m.text}</p>
          </article>
        ))}
        {caption && (
          <article className="entry entry-live" data-role={caption.role}>
            <div className="entry-meta">
              <span className="entry-who">{who(caption.role)}</span>
              <span>Receiving</span>
            </div>
            <p>{caption.text}</p>
          </article>
        )}
        {thinking && (
          <p className="entry-processing" role="status">
            Processing
          </p>
        )}
      </div>
    </div>
  );
}

export function CommandInput() {
  const { voice, engine } = useUltron();
  const [draft, setDraft] = useState("");
  const thinking = voice.state === "THINKING";

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || thinking) return;
    setDraft("");
    void engine.sendText(text);
  };

  return (
    <form onSubmit={submit} className="cmdline">
      <label htmlFor="ultron-input">Command</label>
      <input
        id="ultron-input"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        maxLength={4000}
        autoComplete="off"
        placeholder="Enter a command"
      />
      <button type="submit" disabled={!draft.trim() || thinking} aria-label="Send command">
        <Icon name="send" className="size-4" />
        <span>Send</span>
      </button>
    </form>
  );
}
