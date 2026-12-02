"use client";

import { motion } from "framer-motion";
import { useEffect, useId, useMemo, useRef } from "react";
import type { VoiceEngine, VoiceState } from "@/contracts/voice";
import type { ParticleDensity } from "@/state/settings";

interface Target {
  speed: number; // rotation multiplier
  glow: number; // ambient red light 0..1
  orb: number; // orb base scale
  accent: number; // 0 = red-led, 1 = cyan-led
  spread: number; // ring radius multiplier
}

const TARGETS: Record<VoiceState, Target> = {
  STANDBY: { speed: 0.3, glow: 0.32, orb: 0.9, accent: 0.15, spread: 1 },
  WAKE_DETECTED: { speed: 3.4, glow: 1, orb: 1.08, accent: 0.6, spread: 1.05 },
  LISTENING: { speed: 0.85, glow: 0.55, orb: 0.95, accent: 1, spread: 0.97 },
  THINKING: { speed: 3, glow: 0.8, orb: 0.92, accent: 0.35, spread: 1 },
  SPEAKING: { speed: 1.25, glow: 1, orb: 1, accent: 0.1, spread: 1.02 },
  INTERRUPTED: { speed: -2.2, glow: 0.7, orb: 0.88, accent: 0.5, spread: 0.94 },
  ERROR: { speed: 0.04, glow: 0.22, orb: 0.72, accent: 0, spread: 0.98 },
};

const ARIA: Record<VoiceState, string> = {
  STANDBY: "ULTRON on standby. Activate to start a voice session.",
  WAKE_DETECTED: "ULTRON wake word detected.",
  LISTENING: "ULTRON is listening.",
  THINKING: "ULTRON is thinking.",
  SPEAKING: "ULTRON is speaking. Activate to interrupt.",
  INTERRUPTED: "ULTRON was interrupted.",
  ERROR: "ULTRON hit a fault. Activate to retry.",
};

const COUNTS: Record<ParticleDensity, number> = { low: 20, medium: 40, high: 70 };

// Deterministic so server and client markup match.
function makeParticles(n: number) {
  let s = 1337;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const bands: [number, number][] = [
    [90, 116],
    [126, 156],
    [164, 196],
  ];
  return bands.map(([lo, hi], b) => {
    const count = Math.round((n * (b === 0 ? 0.25 : b === 1 ? 0.35 : 0.4)));
    return Array.from({ length: count }, () => {
      const a = rnd() * Math.PI * 2;
      const r = lo + rnd() * (hi - lo);
      return {
        x: +(200 + r * Math.cos(a)).toFixed(2),
        y: +(200 + r * Math.sin(a)).toFixed(2),
        size: +(0.7 + rnd() * 1.7).toFixed(2),
        delay: +(rnd() * 4).toFixed(2),
        cyan: rnd() > 0.62,
      };
    });
  });
}

// per-layer: parallax depth (px), level reaction (scale per 1.0 level), rotation deg/s
const LAYERS = {
  tick: { depth: 3, react: 0.012, rot: 3.5 },
  arcs: { depth: 6, react: 0.025, rot: -8 },
  nodes: { depth: 9, react: 0.03, rot: 13 },
  band: { depth: 12, react: 0.045, rot: -24 },
  hex: { depth: 15, react: 0.05, rot: 6 },
  p0: { depth: 18, react: 0.06, rot: 20 },
  p1: { depth: 11, react: 0.04, rot: -12 },
  p2: { depth: 5, react: 0.02, rot: 7 },
  orb: { depth: 22, react: 0.2, rot: 0 },
} as const;
type LayerId = keyof typeof LAYERS;

interface Props {
  state: VoiceState;
  engine: VoiceEngine;
  reducedMotion: boolean;
  parallax: boolean;
  density: ParticleDensity;
  onActivate: () => void;
}

export function UltronCore({ state, engine, reducedMotion, parallax, density, onActivate }: Props) {
  const uid = useId().replace(/:/g, "");
  const rootRef = useRef<HTMLButtonElement>(null);
  const particles = useMemo(() => makeParticles(COUNTS[density]), [density]);
  const stateRef = useRef(state);
  const pointer = useRef({ x: 0, y: 0 });

  // Smoothed animation values, mutated in the rAF loop (no React re-render per frame).
  const cur = useRef({ speed: 0.3, glow: 0.3, orb: 0.9, accent: 0.15, spread: 1, lvl: 0, px: 0, py: 0 });
  const angles = useRef<Record<string, number>>({});

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const layerEls = new Map<LayerId, { outer: SVGGElement; inner: SVGGElement | null }>();
    root.querySelectorAll<SVGGElement>("[data-layer]").forEach((outer) => {
      const id = outer.dataset.layer as LayerId;
      layerEls.set(id, { outer, inner: outer.querySelector<SVGGElement>("[data-rot]") });
    });

    const setVars = (c: typeof cur.current) => {
      root.style.setProperty("--glow", c.glow.toFixed(3));
      root.style.setProperty("--accent", c.accent.toFixed(3));
      root.style.setProperty("--lvl", c.lvl.toFixed(3));
    };
    const place = (c: typeof cur.current, motion: boolean) => {
      for (const [id, { outer, inner }] of layerEls) {
        const L = LAYERS[id];
        const isOrb = id === "orb";
        const s = (isOrb ? c.orb : c.spread) * (motion ? 1 + c.lvl * L.react : 1);
        const tx = motion ? c.px * L.depth : 0;
        const ty = motion ? c.py * L.depth : 0;
        outer.style.transform = `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${s.toFixed(4)})`;
        if (inner && L.rot !== 0)
          inner.setAttribute("transform", `rotate(${(motion ? (angles.current[id] ?? 0) : 0).toFixed(2)} 200 200)`);
      }
    };

    const c = cur.current;
    if (reducedMotion) {
      // Static pose: state is conveyed through light and colour only.
      const t = TARGETS[stateRef.current];
      Object.assign(c, { glow: t.glow, accent: t.accent, orb: t.orb, spread: 1, lvl: 0, px: 0, py: 0 });
      setVars(c);
      place(c, false);
      return;
    }

    let raf = 0;
    let last = performance.now();
    const loop = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const st = stateRef.current;
      const t = TARGETS[st];
      const ease = (k: number) => 1 - Math.exp(-k * dt);

      const levels = engine.getLevels();
      const lvlTarget =
        st === "LISTENING" ? levels.input
        : st === "SPEAKING" ? levels.output
        : st === "THINKING" ? 0.3 + 0.22 * Math.sin(now / 160)
        : st === "WAKE_DETECTED" ? 0.7
        : 0;

      c.speed += (t.speed - c.speed) * ease(3);
      c.glow += (t.glow - c.glow) * ease(4);
      c.accent += (t.accent - c.accent) * ease(3);
      c.orb += (t.orb - c.orb) * ease(5);
      c.spread += (t.spread - c.spread) * ease(4);
      c.lvl += (lvlTarget - c.lvl) * ease(lvlTarget > c.lvl ? 22 : 7);
      const pt = parallax ? pointer.current : { x: 0, y: 0 };
      c.px += (pt.x - c.px) * ease(4);
      c.py += (pt.y - c.py) * ease(4);

      for (const id of Object.keys(LAYERS) as LayerId[])
        angles.current[id] = ((angles.current[id] ?? 0) + LAYERS[id].rot * c.speed * dt) % 360;

      setVars(c);
      place(c, true);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
    // `state` is a dependency so the static reduced-motion pose re-applies on every state change;
    // in animated mode the loop restarts cheaply and the smoothed values in `cur` carry over.
  }, [engine, reducedMotion, parallax, particles, state]);

  const onMove = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    pointer.current = { x: ((e.clientX - r.left) / r.width) * 2 - 1, y: ((e.clientY - r.top) / r.height) * 2 - 1 };
  };

  const id = (n: string) => `${n}-${uid}`;

  return (
    <motion.button
      ref={rootRef}
      type="button"
      className="core"
      data-state={state}
      aria-label={ARIA[state]}
      onClick={onActivate}
      onPointerMove={onMove}
      onPointerLeave={() => (pointer.current = { x: 0, y: 0 })}
      initial={reducedMotion ? false : { opacity: 0, scale: 0.86 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 1.1, ease: [0.16, 1, 0.3, 1] }}
    >
      <span className="core-ambient" aria-hidden />
      <span className="core-wave" aria-hidden />
      <span className="core-wave" aria-hidden />
      <span className="core-wave" aria-hidden />

      <svg viewBox="0 0 400 400" className="core-svg" aria-hidden focusable="false">
        <defs>
          <radialGradient id={id("orb")} cx="38%" cy="32%" r="75%">
            <stop offset="0" stopColor="#ffd2d6" />
            <stop offset="0.22" stopColor="#ff6071" />
            <stop offset="0.55" stopColor="#ff3046" />
            <stop offset="0.85" stopColor="#7d0d1c" />
            <stop offset="1" stopColor="#2a0409" />
          </radialGradient>
          <radialGradient id={id("shell")} cx="50%" cy="50%" r="50%">
            <stop offset="0.6" stopColor="#0a0b10" stopOpacity="0" />
            <stop offset="1" stopColor="#ff3046" stopOpacity="0.16" />
          </radialGradient>
          <linearGradient id={id("arc")} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#ff3046" />
            <stop offset="1" stopColor="#ff7a86" />
          </linearGradient>
        </defs>

        {/* outer tick ring */}
        <g data-layer="tick" className="layer">
          <g data-rot>
            <circle cx="200" cy="200" r="186" className="ring-ticks" />
            {[0, 90, 180, 270].map((a) => (
              <line key={a} x1="200" y1="8" x2="200" y2="20" className="ring-major" transform={`rotate(${a} 200 200)`} />
            ))}
          </g>
        </g>

        {/* cyan segmented arcs */}
        <g data-layer="arcs" className="layer accent-layer">
          <g data-rot>
            <circle cx="200" cy="200" r="166" className="ring-arcs" />
          </g>
        </g>

        {/* node ring */}
        <g data-layer="nodes" className="layer">
          <g data-rot>
            <circle cx="200" cy="200" r="146" className="ring-dash" />
            {[0, 90, 180, 270].map((a) => (
              <circle key={a} cx="200" cy="54" r="3.2" className="node" transform={`rotate(${a} 200 200)`} />
            ))}
          </g>
        </g>

        {/* hot red band */}
        <g data-layer="band" className="layer">
          <g data-rot>
            <circle cx="200" cy="200" r="124" className="ring-band" stroke={`url(#${id("arc")})`} />
          </g>
        </g>

        {/* hexagon */}
        <g data-layer="hex" className="layer accent-layer">
          <g data-rot>
            <polygon points="200,106 281.4,153 281.4,247 200,294 118.6,247 118.6,153" className="hex" />
            <polygon points="200,128 262.3,164 262.3,236 200,272 137.7,236 137.7,164" className="hex hex-inner" />
          </g>
        </g>

        <circle cx="200" cy="200" r="78" fill={`url(#${id("shell")})`} className="core-shell" />

        {/* particles: three orbital bands */}
        {particles.map((band, bi) => (
          <g key={bi} data-layer={`p${bi}`} className="layer">
            <g data-rot>
              {band.map((p, i) => (
                <circle
                  key={i}
                  cx={p.x}
                  cy={p.y}
                  r={p.size}
                  className={p.cyan ? "particle particle-cyan" : "particle"}
                  style={{ animationDelay: `${p.delay}s` }}
                />
              ))}
            </g>
          </g>
        ))}

        {/* energy core */}
        <g data-layer="orb" className="layer orb-layer">
          <circle cx="200" cy="200" r="56" fill={`url(#${id("orb")})`} className="orb" />
          <circle cx="200" cy="200" r="56" className="orb-rim" />
          <circle cx="188" cy="186" r="14" className="orb-spec" />
        </g>
      </svg>
    </motion.button>
  );
}
