import type { HealthResponse } from "@/types/chat";

export type ConnectionStatus = { kind: "checking" } | { kind: "offline" } | { kind: "ready"; health: HealthResponse };

function Dot({ tone }: { tone: "ok" | "warn" | "off" }) {
  const color = tone === "ok" ? "bg-pulse shadow-[0_0_8px_var(--color-pulse)]" : tone === "warn" ? "bg-amber-400" : "bg-zinc-600";
  return <span className={`inline-block size-2 rounded-full ${color}`} aria-hidden />;
}

function Item({ label, tone, text }: { label: string; tone: "ok" | "warn" | "off"; text: string }) {
  return (
    <span className="flex items-center gap-2">
      <Dot tone={tone} />
      <span className="text-zinc-400">{label}</span>
      <span className={tone === "ok" ? "text-pulse" : "text-zinc-500"}>{text}</span>
    </span>
  );
}

export function StatusIndicator({ status }: { status: ConnectionStatus }) {
  return (
    <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-1 text-xs tracking-wide" role="status" aria-live="polite">
      {status.kind === "checking" && <Item label="Server" tone="off" text="checking…" />}
      {status.kind === "offline" && <Item label="Server" tone="warn" text="unreachable" />}
      {status.kind === "ready" && (
        <>
          <Item label="Brain" tone={status.health.gemini ? "ok" : "warn"} text={status.health.gemini ? "online" : "needs GEMINI_API_KEY"} />
          <Item label="Voice" tone={status.health.elevenlabs ? "ok" : "warn"} text={status.health.elevenlabs ? "online" : "needs ElevenLabs keys"} />
        </>
      )}
    </div>
  );
}
