"use client";

import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useRef, useState } from "react";
import { useUltron } from "@/state/ultron-provider";
import { Icon } from "./icons";

const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function TranscriptRail({ onClose }: { onClose?: () => void }) {
  const { messages, caption: liveCaption, voice, engine, reducedMotion, clearConversation, settings } = useUltron();
  const show = settings.ui.transcripts;
  const caption = show ? liveCaption : null;
  const [draft, setDraft] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const thinking = voice.state === "THINKING";

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: reducedMotion ? "auto" : "smooth" });
  }, [messages, caption, thinking, reducedMotion]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || thinking) return;
    setDraft("");
    void engine.sendText(text);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex items-center justify-between gap-2 px-5 pb-3 pt-5">
        <div>
          <div className="eyebrow">Transcript</div>
          <div className="text-sm text-mute">{messages.length ? `${messages.length} messages` : "Nothing said yet"}</div>
        </div>
        <div className="flex items-center gap-1">
          <button type="button" className="icon-btn" onClick={clearConversation} disabled={!messages.length} aria-label="Clear conversation" title="Clear conversation">
            <Icon name="trash" className="size-4" />
          </button>
          {onClose && (
            <button type="button" className="icon-btn lg:hidden" onClick={onClose} aria-label="Close transcript">
              <Icon name="x" className="size-4" />
            </button>
          )}
        </div>
      </header>

      <div ref={scroller} className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 pb-4" role="log" aria-live="polite" aria-label="Conversation">
        {!show && (
          <p className="pt-6 text-sm leading-relaxed text-mute">Transcripts are hidden. Turn them on in Settings to see what is said.</p>
        )}
        {show && !messages.length && !caption && (
          <p className="pt-6 text-sm leading-relaxed text-mute">
            Start a session or type below. ULTRON understands English and Hinglish.
          </p>
        )}
        <AnimatePresence initial={false}>
          {(show ? messages : []).map((m) => (
            <motion.article
              key={m.id}
              layout={!reducedMotion}
              initial={reducedMotion ? false : { opacity: 0, y: 14, filter: "blur(4px)" }}
              animate={{ opacity: m.failed ? 0.5 : 1, y: 0, filter: "blur(0px)" }}
              transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
              className="msg"
              data-role={m.role}
            >
              <div className="msg-meta">
                <span>{m.role === "user" ? "You" : "ULTRON"}</span>
                <span aria-hidden>·</span>
                <time dateTime={new Date(m.ts).toISOString()}>{time(m.ts)}</time>
                {m.failed && <span className="text-ultron">· not delivered</span>}
              </div>
              <p className="whitespace-pre-wrap break-words">{m.text}</p>
            </motion.article>
          ))}
        </AnimatePresence>

        {caption && (
          <article className="msg msg-live" data-role={caption.role}>
            <div className="msg-meta">
              <span>{caption.role === "user" ? "You" : "ULTRON"}</span>
              <span aria-hidden>·</span>
              <span>hearing…</span>
            </div>
            <p>{caption.text}</p>
          </article>
        )}
        {thinking && (
          <div className="think-row" role="status" aria-label="ULTRON is thinking">
            <span /> <span /> <span /> <span /> <span />
          </div>
        )}
      </div>

      <form onSubmit={submit} className="flex items-center gap-2 border-t border-line px-4 py-3">
        <label htmlFor="ultron-input" className="sr-only">
          Message ULTRON
        </label>
        <input
          id="ultron-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          maxLength={4000}
          autoComplete="off"
          placeholder="Type a message…"
          className="field flex-1"
        />
        <button type="submit" className="icon-btn icon-btn-primary" disabled={!draft.trim() || thinking} aria-label="Send message">
          <Icon name="send" className="size-4" />
        </button>
      </form>
    </div>
  );
}
