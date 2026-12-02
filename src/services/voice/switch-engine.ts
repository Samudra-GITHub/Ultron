import type { EngineKind } from "./create-engine";

/**
 * Full page load on purpose: the engine instance is created once per page and holds the microphone,
 * sockets and audio contexts. A client-side route change would keep the old instance alive.
 */
export function switchEngine(kind: EngineKind, view = ""): void {
  const query = kind === "browser" ? "?engine=browser" : "";
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- see above
  window.location.assign(`${window.location.pathname}${query}${view ? `#${view}` : ""}`);
}
