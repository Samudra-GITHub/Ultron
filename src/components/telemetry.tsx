"use client";

// Instrument panels. Every value is read from the VoiceEngine snapshot, /api/health, local settings or the
// in-memory lifecycle log. Anything without a real source says so instead of showing a number.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { STATE_LABEL, VOICE_STATES, type VoiceEngine } from "@/contracts/voice";
import { VERIFIED_ON_REAL_HARDWARE } from "@/contracts/verification";
import { audioRoute, clockTime, formatDuration, ROUTE_LABEL } from "@/state/telemetry";
import { useUltron } from "@/state/ultron-provider";
import { Waveform } from "./waveform";

export type Lamp = "ok" | "live" | "warn" | "bad" | "off";

export function Module({ title, children, className = "" }: { title: string; children: ReactNode; className?: string }) {
  return (
    <section className={`mod ${className}`} aria-label={title}>
      <h2 className="mod-title">{title}</h2>
      {children}
    </section>
  );
}

function Row({ label, value, lamp }: { label: string; value: ReactNode; lamp?: Lamp }) {
  return (
    <div className="tm-row">
      <dt>{label}</dt>
      <dd data-lamp={lamp}>
        {value}
        {lamp && <span className="lamp" aria-hidden />}
      </dd>
    </div>
  );
}

const useServer = () => {
  const { health } = useUltron();
  const up = typeof health === "object";
  const key = (ok: boolean): [string, Lamp] => (ok ? ["Key set", "ok"] : ["Key missing", "warn"]);
  return {
    server: (health === "checking" ? ["Checking", "off"] : health === "offline" ? ["Unreachable", "bad"] : ["Reachable", "ok"]) as [string, Lamp],
    gemini: up ? key(health.gemini) : (["Unknown", "off"] as [string, Lamp]),
    eleven: up ? key(health.elevenlabs) : (["Unknown", "off"] as [string, Lamp]),
  };
};

// ---------- left column ----------
export function Diagnostics() {
  const { voice, engine } = useUltron();
  const { server } = useServer();
  const mode = !voice.ready ? "Probing" : voice.capabilities.streamingAudio ? "Speech to speech" : engine.id === "gemini-live" ? "Typed only" : "Turn based";
  return (
    <Module title="System diagnostics">
      <dl>
        <Row label="Engine" value={voice.ready ? "Ready" : "Initialising"} lamp={voice.ready ? "ok" : "off"} />
        <Row label="State" value={STATE_LABEL[voice.state]} lamp={voice.state === "ERROR" ? "bad" : voice.state === "STANDBY" ? "off" : "live"} />
        <Row label="Server" value={server[0]} lamp={server[1]} />
        <Row label="Mode" value={mode} />
      </dl>
    </Module>
  );
}

const SEGMENTS = 24;

/** Segmented meter driven directly from engine.getLevels(). */
function Meter({ engine, source, label }: { engine: VoiceEngine; source: "input" | "output"; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 20 Hz is plenty for a meter and costs far less than a second rAF loop.
    const t = setInterval(() => {
      const v = engine.getLevels()[source];
      el.style.setProperty("--v", `${Math.round(Math.min(1, v) * SEGMENTS) * (100 / SEGMENTS)}%`);
      el.setAttribute("aria-valuenow", String(Math.round(Math.min(1, v) * 100)));
    }, 50);
    return () => clearInterval(t);
  }, [engine, source]);
  return (
    <div className="tm-meter">
      <span>{label}</span>
      <div ref={ref} className="meter" data-source={source} role="meter" aria-label={`${label} level`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={0} />
    </div>
  );
}

export function AudioAnalysis() {
  const { voice, engine, reducedMotion } = useUltron();
  return (
    <Module title="Audio analysis">
      <Meter engine={engine} source="input" label="Input" />
      <Meter engine={engine} source="output" label="Output" />
      <div className="tm-scope">
        <Waveform engine={engine} state={voice.state} reducedMotion={reducedMotion} height={34} />
      </div>
      <dl>
        <Row
          label="Voice input"
          value={!voice.ready ? "Checking" : voice.capabilities.speechInput ? "Available" : "Unavailable"}
          lamp={!voice.ready ? "off" : voice.capabilities.speechInput ? "ok" : "warn"}
        />
      </dl>
    </Module>
  );
}

function useElapsed(since: number | null): string {
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (since === null) return;
    const tick = () => setNow(Date.now());
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [since]);
  return since === null ? "--:--:--" : formatDuration(now - since);
}

export function SessionMonitor() {
  const { voice, events, messages, sessionStartedAt } = useUltron();
  const elapsed = useElapsed(sessionStartedAt);
  const recent = events.slice(-5).reverse();
  return (
    <Module title="Session monitor">
      <div className="tm-clock" data-live={voice.sessionActive}>
        <span>{elapsed}</span>
        <small>{voice.sessionActive ? "Session open" : "No session"}</small>
      </div>
      <dl>
        <Row label="Interaction" value={voice.muted ? "Muted" : STATE_LABEL[voice.state]} />
        <Row label="Messages" value={messages.length} />
      </dl>
      <ol className="tm-events" aria-label="Recent system events">
        {recent.length === 0 && <li className="tm-none">No events yet</li>}
        {recent.map((e) => (
          <li key={e.id} data-kind={e.kind}>
            <time dateTime={new Date(e.ts).toISOString()}>{clockTime(e.ts)}</time>
            <span title={e.text}>{e.text}</span>
          </li>
        ))}
      </ol>
    </Module>
  );
}

// ---------- right column ----------
export function VoiceEnginePanel() {
  const { voice, engine, settings } = useUltron();
  const live = engine.id === "gemini-live";
  const link: [string, Lamp] = !live
    ? ["Not in use", "off"]
    : !voice.ready
      ? ["Checking", "off"]
      : !voice.capabilities.streamingAudio
        ? ["Not configured", "warn"]
        : voice.sessionActive
          ? ["Session open", "live"]
          : ["Idle", "ok"];
  const provider = settings.voice.provider === "engine" ? "Engine native" : settings.voice.provider === "elevenlabs" ? "ElevenLabs" : "System voice";
  return (
    <Module title="Voice engine">
      <dl>
        <Row label="Active" value={engine.label} />
        <Row label="Gemini Live" value={link[0]} lamp={link[1]} />
        <Row label={voice.capabilities.streamingAudio ? "Typed voice" : "Provider"} value={settings.voice.voiceOutput ? provider : "Silent"} />
        <Row label="Session" value={voice.sessionActive ? "Active" : "Closed"} lamp={voice.sessionActive ? "live" : "off"} />
      </dl>
    </Module>
  );
}

export function WakePanel() {
  const { voice } = useUltron();
  const { wakeWord, capabilities } = voice;
  const listening = wakeWord.status === "listening";
  return (
    <Module title="Wake system">
      <dl>
        <Row label="Engine" value={capabilities.wakeWord ? "Local detector" : "Not connected"} lamp={capabilities.wakeWord ? "ok" : "off"} />
        <Row label="Phrase" value="Hey ULTRON" />
        <Row label="Listening" value={listening ? "Enabled" : "Disabled"} lamp={listening ? "live" : "off"} />
        <Row label="Last detection" value={wakeWord.lastTriggeredAt ? clockTime(wakeWord.lastTriggeredAt) : "None"} />
      </dl>
      {capabilities.wakeWord && !VERIFIED_ON_REAL_HARDWARE.wakeWord && <p className="tm-note">Unverified on real hardware.</p>}
    </Module>
  );
}

export function RoutingPanel() {
  const { voice } = useUltron();
  const route = audioRoute(voice);
  const lanes: [string, boolean][] = [
    ["Local standby", route === "standby"],
    ["Active capture", voice.mic.capturing],
    [voice.capabilities.streamingAudio ? "Gemini stream" : "Browser recognition", route === "stream" || route === "recognition"],
    ["Playback", voice.state === "SPEAKING"],
  ];
  return (
    <Module title="Audio routing">
      <p className="tm-route" data-live={voice.mic.capturing}>
        {ROUTE_LABEL[route]}
      </p>
      <ul className="tm-lanes">
        {lanes.map(([label, on]) => (
          <li key={label} data-on={on}>
            <span className="lamp" aria-hidden />
            {label}
            <span className="sr-only">{on ? ": active" : ": idle"}</span>
          </li>
        ))}
      </ul>
    </Module>
  );
}

export function HealthPanel() {
  const { voice, refreshHealth, health } = useUltron();
  const { server, gemini, eleven } = useServer();
  const perm = voice.mic.permission;
  const caps = voice.capabilities;
  return (
    <Module title="System health">
      <dl>
        <Row label="Backend" value={server[0]} lamp={server[1]} />
        <Row label="Desktop IPC" value="Unavailable" lamp="off" />
        <Row
          label="Microphone"
          value={perm === "prompt" ? "Not asked" : perm}
          lamp={perm === "granted" ? "ok" : perm === "denied" || perm === "unavailable" ? "bad" : "off"}
        />
        <Row label="Gemini" value={gemini[0]} lamp={gemini[1]} />
        <Row label="ElevenLabs" value={eleven[0]} lamp={eleven[1]} />
      </dl>
      <ul className="tm-caps" aria-label="Active capabilities">
        {(
          [
            ["Streaming", caps.streamingAudio],
            ["Barge-in", caps.voiceBargeIn && caps.streamingAudio],
            ["Wake word", caps.wakeWord],
            ["Speech input", caps.speechInput],
          ] as [string, boolean][]
        ).map(([label, on]) => (
          <li key={label} data-on={on}>
            {label}
            <span className="sr-only">{on ? ": available" : ": unavailable"}</span>
          </li>
        ))}
      </ul>
      <button type="button" className="tm-link" onClick={refreshHealth} disabled={health === "checking"}>
        Re-check services
      </button>
    </Module>
  );
}

/** The seven engine states as a lamp strip; only the real current state is lit. */
export function StateLadder() {
  const { voice } = useUltron();
  return (
    <ol className="ladder" aria-hidden>
      {VOICE_STATES.map((s) => (
        <li key={s} data-on={voice.state === s} data-state={s}>
          {STATE_LABEL[s]}
        </li>
      ))}
    </ol>
  );
}
