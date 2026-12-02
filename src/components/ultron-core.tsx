"use client";

// The reactor. Each mechanical ring is its own SVG layer so rotation is a compositor transform, not a repaint.
// Ring markings, particles and the scan beam are decorative. The radial bars and core swell follow real
// engine audio levels only.
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import type { VoiceEngine, VoiceState } from "@/contracts/voice";
import type { ParticleDensity } from "@/state/settings";

interface Target {
  speed: number; // rotation multiplier
  glow: number; // internal illumination 0..1
  iris: number; // 0 closed .. 1 open
  beam: number; // scan beam opacity
}

const TARGETS: Record<VoiceState, Target> = {
  STANDBY: { speed: 0.3, glow: 0.34, iris: 0.34, beam: 0.35 },
  WAKE_DETECTED: { speed: 1.6, glow: 0.9, iris: 1, beam: 0.9 },
  LISTENING: { speed: 0.8, glow: 0.7, iris: 1, beam: 0.8 },
  THINKING: { speed: 1.5, glow: 0.68, iris: 0.56, beam: 0.55 },
  SPEAKING: { speed: 0.9, glow: 0.9, iris: 0.86, beam: 0.25 },
  INTERRUPTED: { speed: 0.25, glow: 0.26, iris: 0.22, beam: 0 },
  ERROR: { speed: 0.06, glow: 0.28, iris: 0.14, beam: 0 },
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

const COUNTS: Record<ParticleDensity, number> = { low: 24, medium: 48, high: 84 };
const BARS = 72;
const C = 300;

// ---------- geometry (rounded so server and client markup match) ----------
const r2 = (n: number) => Math.round(n * 100) / 100;
const at = (r: number, deg: number): [number, number] => {
  const a = ((deg - 90) * Math.PI) / 180;
  return [r2(C + r * Math.cos(a)), r2(C + r * Math.sin(a))];
};
const pt = (r: number, deg: number) => at(r, deg).join(" ");
const arc = (r: number, a0: number, a1: number) => `M${pt(r, a0)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${pt(r, a1)}`;
const sector = (r0: number, r1: number, a0: number, a1: number) => {
  const big = a1 - a0 > 180 ? 1 : 0;
  return `M${pt(r1, a0)}A${r1} ${r1} 0 ${big} 1 ${pt(r1, a1)}L${pt(r0, a1)}A${r0} ${r0} 0 ${big} 0 ${pt(r0, a0)}Z`;
};
const ticks = (count: number, r0: number, r1: number, every = 0, rLong = r0) =>
  Array.from({ length: count }, (_, i) => {
    const a = (i * 360) / count;
    return `M${pt(every && i % every === 0 ? rLong : r0, a)}L${pt(r1, a)}`;
  }).join("");
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

function makeParticles(n: number) {
  let s = 1337;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  return range(n).map(() => {
    const [x, y] = at(rnd() > 0.5 ? 200 : 188, rnd() * 360);
    return { x, y, size: r2(0.8 + rnd() * 1.6), delay: r2(rnd() * 5) };
  });
}

// per layer: rotation deg/s at speed 1, parallax depth in px
const LAYERS = {
  housing: { rot: 0, depth: 0 },
  scale: { rot: 3, depth: 1 },
  segments: { rot: -5, depth: 2 },
  cells: { rot: 7, depth: 3 },
  orbit: { rot: 14, depth: 4 },
  mech: { rot: -11, depth: 5 },
  beam: { rot: 52, depth: 5 },
  bars: { rot: 0, depth: 6 },
  chamber: { rot: 0, depth: 6 },
  iris: { rot: 2, depth: 7 },
  filament: { rot: -34, depth: 8 },
} as const;
type LayerId = keyof typeof LAYERS;

function Layer({ id, children, under }: { id: LayerId; children?: ReactNode; under?: boolean }) {
  return (
    <span className="rx-layer" data-layer={id} data-under={under}>
      {children !== undefined && (
        <svg viewBox="0 0 600 600" focusable="false">
          {children}
        </svg>
      )}
    </span>
  );
}

interface Props {
  state: VoiceState;
  engine: VoiceEngine;
  reducedMotion: boolean;
  parallax: boolean;
  density: ParticleDensity;
  onActivate: () => void;
}

export function UltronCore({ state, engine, reducedMotion, parallax, density, onActivate }: Props) {
  const rootRef = useRef<HTMLButtonElement>(null);
  const particles = useMemo(() => makeParticles(COUNTS[density]), [density]);
  const pointer = useRef({ x: 0, y: 0 });
  // Smoothed values, mutated in the rAF loop (no React re-render per frame).
  const cur = useRef({ speed: 0.3, glow: 0.34, iris: 0.34, beam: 0.35, lvl: 0, px: 0, py: 0 });
  const angles = useRef<Partial<Record<LayerId, number>>>({});

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const layers = [...root.querySelectorAll<HTMLElement>("[data-layer]")].map((el) => [el.dataset.layer as LayerId, el] as const);
    const blades = [...root.querySelectorAll<SVGGElement>("[data-blade]")];
    const bars = [...root.querySelectorAll<SVGLineElement>("[data-bar]")];
    const spectrum = new Uint8Array(256);
    const history = new Float32Array(BARS / 2);
    const smooth = new Float32Array(BARS / 2);
    const c = cur.current;
    const t = TARGETS[state];
    const audio = state === "LISTENING" ? "input" : state === "SPEAKING" ? "output" : null;

    const paint = (moving: boolean) => {
      root.style.setProperty("--glow", c.glow.toFixed(3));
      root.style.setProperty("--lvl", c.lvl.toFixed(3));
      root.style.setProperty("--beam", (moving ? c.beam : 0).toFixed(3));
      for (const [id, el] of layers) {
        const L = LAYERS[id];
        const x = moving ? c.px * L.depth : 0;
        const y = moving ? c.py * L.depth : 0;
        const a = moving ? (angles.current[id] ?? 0) : 0;
        el.style.transform = `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) rotate(${a.toFixed(2)}deg)`;
      }
      for (const blade of blades) blade.setAttribute("transform", `rotate(${(c.iris * -34).toFixed(2)} ${blade.dataset.blade})`);
    };
    const drawBars = () => {
      for (let i = 0; i < bars.length; i++) {
        const v = smooth[i < BARS / 2 ? i : BARS - 1 - i] ?? 0;
        const [x, y] = at(141 + v * 46, (i * 360) / BARS);
        bars[i]?.setAttribute("x2", String(x));
        bars[i]?.setAttribute("y2", String(y));
        bars[i]?.setAttribute("opacity", v < 0.01 ? "0" : String(r2(0.35 + v * 0.65)));
      }
    };

    // Leaving an audio state drops the audio visuals at once: nothing lingers after an interrupt.
    if (!audio) c.lvl = 0;
    if (state === "INTERRUPTED") Object.assign(c, { glow: t.glow, iris: t.iris, beam: 0 });
    drawBars();

    if (reducedMotion) {
      // Static pose: state is conveyed through aperture, light and colour only.
      Object.assign(c, { glow: t.glow, iris: t.iris, lvl: 0, px: 0, py: 0 });
      paint(false);
      return;
    }

    let raf = 0;
    let last = performance.now();
    let pushed = 0;
    const loop = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const ease = (k: number) => 1 - Math.exp(-k * dt);
      const levels = engine.getLevels();
      const level = audio === "input" ? levels.input : audio === "output" ? levels.output : 0;

      c.speed += (t.speed - c.speed) * ease(3);
      c.glow += (t.glow - c.glow) * ease(4);
      c.iris += (t.iris - c.iris) * ease(4);
      c.beam += (t.beam - c.beam) * ease(4);
      c.lvl += (level - c.lvl) * ease(level > c.lvl ? 22 : 8);
      const p = parallax ? pointer.current : { x: 0, y: 0 };
      c.px += (p.x - c.px) * ease(4);
      c.py += (p.y - c.py) * ease(4);
      for (const id of Object.keys(LAYERS) as LayerId[])
        angles.current[id] = ((angles.current[id] ?? 0) + LAYERS[id].rot * c.speed * dt) % 360;

      if (audio) {
        if (engine.getSpectrum(audio, spectrum)) {
          for (let i = 0; i < history.length; i++) history[i] = (spectrum[Math.floor((i / history.length) ** 1.5 * 110)] ?? 0) / 255;
        } else if (now - pushed > 45) {
          history.copyWithin(1, 0);
          history[0] = level;
          pushed = now;
        }
        for (let i = 0; i < smooth.length; i++) smooth[i] = (smooth[i] ?? 0) + ((history[i] ?? 0) - (smooth[i] ?? 0)) * 0.35;
        drawBars();
      }

      paint(true);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [engine, reducedMotion, parallax, particles, state]);

  const onMove = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    pointer.current = { x: ((e.clientX - r.left) / r.width) * 2 - 1, y: ((e.clientY - r.top) / r.height) * 2 - 1 };
  };

  return (
    <button
      ref={rootRef}
      type="button"
      className="reactor"
      data-state={state}
      aria-label={ARIA[state]}
      onClick={onActivate}
      onPointerMove={onMove}
      onPointerLeave={() => (pointer.current = { x: 0, y: 0 })}
    >
      <span className="rx" aria-hidden>
        <span className="rx-halo" />

        <Layer id="housing">
          <circle cx={C} cy={C} r="296" className="rx-hair" />
          <circle cx={C} cy={C} r="284" className="rx-bezel" />
          <circle cx={C} cy={C} r="276" className="rx-hair" />
          {range(8).map((i) => (
            <g key={i}>
              <path d={sector(274, 298, i * 45 - 6, i * 45 + 6)} className="rx-clamp" />
              <path d={arc(292, i * 45 - 3, i * 45 + 3)} className="rx-clamp-lamp" />
            </g>
          ))}
        </Layer>

        <Layer id="scale">
          <path d={ticks(180, 264, 270, 15, 255)} className="rx-ticks" />
          {range(4).map((i) => (
            <path key={i} d={`M${pt(252, i * 90)}L${pt(272, i * 90)}`} className="rx-index" />
          ))}
        </Layer>

        <Layer id="segments">
          {range(12).map((i) => (
            <g key={i}>
              <path d={sector(224, 248, i * 30 + 2, i * 30 + 28)} className="rx-segment" />
              <path d={arc(242, i * 30 + 6, i * 30 + 24)} className="rx-hair" />
              <path d={arc(230, i * 30 + 8, i * 30 + 22)} className="rx-lamp" style={{ animationDelay: `${r2(i * 0.12)}s` }} />
            </g>
          ))}
        </Layer>

        <Layer id="cells">
          {range(48).map((i) => (
            <path key={i} d={sector(212, 218, i * 7.5 + 1, i * 7.5 + 6)} className="rx-cell" style={{ animationDelay: `${r2(i * 0.05)}s` }} />
          ))}
        </Layer>

        <Layer id="orbit">
          <circle cx={C} cy={C} r="200" className="rx-orbit" />
          <circle cx={C} cy={C} r="188" className="rx-orbit rx-orbit-dash" />
          {particles.map((p, i) => (
            <circle key={i} cx={p.x} cy={p.y} r={p.size} className="rx-particle" style={{ animationDelay: `${p.delay}s` }} />
          ))}
        </Layer>

        <Layer id="mech">
          {range(3).map((i) => (
            <g key={i}>
              <path d={arc(170, i * 120 + 8, i * 120 + 92)} className="rx-arm" />
              <path d={arc(170, i * 120 + 14, i * 120 + 86)} className="rx-arm-line" />
              <path d={sector(160, 181, i * 120 + 96, i * 120 + 106)} className="rx-clamp" />
            </g>
          ))}
          {range(6).map((i) => (
            <path key={i} d={`M${pt(152, i * 60 + 30)}L${pt(206, i * 60 + 30)}`} className="rx-strut" />
          ))}
        </Layer>

        <Layer id="beam" under />

        <Layer id="bars">
          {range(BARS).map((i) => {
            const [x, y] = at(141, (i * 360) / BARS);
            return <line key={i} data-bar x1={x} y1={y} x2={x} y2={y} className="rx-bar" opacity="0" />;
          })}
        </Layer>

        <Layer id="chamber">
          <circle cx={C} cy={C} r="138" className="rx-chamber-edge" />
          <circle cx={C} cy={C} r="124" className="rx-chamber" />
          <path d={ticks(72, 128, 134, 6, 126)} className="rx-ticks rx-ticks-warm" />
        </Layer>

        <span className="rx-core">
          <span className="rx-plasma" />
          <span className="rx-heart" />
        </span>

        <Layer id="filament">
          {range(3).map((i) => (
            <path key={i} d={arc(48 + i * 15, i * 118, i * 118 + 130 - i * 22)} className="rx-filament" />
          ))}
        </Layer>

        <Layer id="iris">
          <defs>
            <clipPath id="rx-aperture">
              <circle cx={C} cy={C} r="118" />
            </clipPath>
          </defs>
          <g clipPath="url(#rx-aperture)">
            {range(8).map((i) => {
              const a = i * 45;
              return (
                <g key={i} data-blade={pt(122, a)}>
                  <path d={`M${pt(122, a)}A122 122 0 0 1 ${pt(122, a + 64)}L${pt(16, a + 112)}Z`} className="rx-blade" />
                  <path d={`M${pt(122, a)}L${pt(16, a + 112)}`} className="rx-blade-edge" />
                </g>
              );
            })}
          </g>
          <circle cx={C} cy={C} r="119" className="rx-rim" />
        </Layer>

        <span className="rx-scanpulse" />
      </span>
    </button>
  );
}
