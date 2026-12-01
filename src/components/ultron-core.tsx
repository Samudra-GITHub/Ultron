import type { CoreState } from "@/types/chat";

const LABEL: Record<CoreState, string> = {
  idle: "ULTRON is idle",
  thinking: "ULTRON is thinking",
  speaking: "ULTRON is speaking",
  error: "ULTRON hit an error",
};

export function UltronCore({ state, size = "11rem" }: { state: CoreState; size?: string }) {
  return (
    <div
      className="core"
      data-state={state}
      role="img"
      aria-label={LABEL[state]}
      style={{ "--core-size": size } as React.CSSProperties}
    >
      <span className="core-ring core-ring-a" />
      <span className="core-ring core-ring-b" />
      <span className="core-orb" />
    </div>
  );
}
