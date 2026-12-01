export interface UiMessage {
  id: number;
  role: "user" | "model";
  text: string;
  failed?: boolean;
}

export function MessageBubble({ message }: { message: UiMessage }) {
  const isUser = message.role === "user";
  return (
    <div className={`msg-in flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-4 py-2.5 text-[15px] leading-relaxed ${
          isUser
            ? "border border-ultron/40 bg-ultron/15 text-zinc-100"
            : "glass text-zinc-200"
        } ${message.failed ? "opacity-50" : ""}`}
      >
        {!isUser && <div className="mb-1 font-display text-[10px] tracking-[0.25em] text-ultron">ULTRON</div>}
        {message.text}
        {message.failed && <div className="mt-1 text-xs text-ultron">Not delivered</div>}
      </div>
    </div>
  );
}

export function TypingBubble() {
  return (
    <div className="msg-in flex justify-start" aria-label="ULTRON is thinking">
      <div className="glass flex items-center gap-1.5 rounded-2xl px-4 py-3">
        {[0, 1, 2].map((i) => (
          <span
            key={i}
            className="size-1.5 rounded-full bg-ultron"
            style={{ animation: "dot 1.2s infinite", animationDelay: `${i * 0.15}s` }}
          />
        ))}
      </div>
    </div>
  );
}
