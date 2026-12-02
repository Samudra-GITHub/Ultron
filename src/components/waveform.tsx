"use client";

import { useEffect, useRef } from "react";
import type { VoiceEngine, VoiceState } from "@/contracts/voice";

interface Props {
  engine: VoiceEngine;
  state: VoiceState;
  /** Which signal to draw. "auto" follows the conversation state. */
  source?: "input" | "output" | "auto";
  reducedMotion: boolean;
  className?: string;
  height?: number;
}

const BARS = 56;

/** Real audio only: spectrum bins when the engine can provide them, otherwise scrolling level history. */
export function Waveform({ engine, state, source = "auto", reducedMotion, className, height = 56 }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    const canvas = ref.current;
    const g = canvas?.getContext("2d");
    if (!canvas || !g) return;
    const bins = new Uint8Array(256);
    const hist = new Float32Array(BARS);
    const smooth = new Float32Array(BARS);
    let raf = 0;
    let lastPush = 0;
    let shown = "";

    const resize = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const { width, height: h } = canvas.getBoundingClientRect();
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(h * dpr);
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);

    const css = getComputedStyle(document.documentElement);
    const red = css.getPropertyValue("--color-ultron").trim() || "#ff3b35";
    const amber = css.getPropertyValue("--color-amber").trim() || "#ffb36a";

    const draw = (now: number) => {
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      g.clearRect(0, 0, w, h);
      const st = stateRef.current;
      const src = source === "auto" ? (st === "SPEAKING" ? "output" : "input") : source;
      const levels = engine.getLevels();
      const level = src === "input" ? levels.input : levels.output;

      // Old audio must not linger after the signal changes or output is interrupted.
      const signal = st === "INTERRUPTED" ? "cut" : src;
      if (signal !== shown) {
        shown = signal;
        hist.fill(0);
        smooth.fill(0);
      }
      const hasSpectrum = engine.getSpectrum(src, bins);

      if (hasSpectrum) {
        // Log-ish bin mapping, bass at the centre, mirrored outward.
        for (let i = 0; i < BARS; i++) {
          const idx = Math.floor(Math.pow(i / BARS, 1.6) * 110);
          const v = (bins[idx] ?? 0) / 255;
          smooth[i] = (smooth[i] ?? 0) + (v - (smooth[i] ?? 0)) * 0.35;
        }
      } else {
        if (now - lastPush > 40) {
          hist.copyWithin(0, 1);
          hist[BARS - 1] = level;
          lastPush = now;
        }
        for (let i = 0; i < BARS; i++) smooth[i] = (smooth[i] ?? 0) + ((hist[i] ?? 0) - (smooth[i] ?? 0)) * 0.4;
      }

      const gap = 2;
      const bw = Math.max(1, (w - gap * (BARS - 1)) / BARS);
      const mid = h / 2;
      g.fillStyle = src === "input" ? amber : red;
      for (let i = 0; i < BARS; i++) {
        const fromCentre = 1 - Math.abs(i - BARS / 2) / (BARS / 2);
        const v = hasSpectrum ? (smooth[i] ?? 0) * (0.55 + fromCentre * 0.6) : (smooth[i] ?? 0) * (0.6 + fromCentre * 0.4);
        const bh = Math.max(2, v * h * 0.95);
        g.globalAlpha = 0.25 + Math.min(0.75, v * 1.3);
        g.fillRect(i * (bw + gap), mid - bh / 2, bw, bh);
      }
      g.globalAlpha = 1;
      if (!reducedMotion) raf = requestAnimationFrame(draw);
    };

    if (reducedMotion) {
      // One calm frame, redrawn slowly: still shows real level without continuous animation.
      const t = setInterval(() => draw(performance.now()), 250);
      draw(performance.now());
      return () => {
        clearInterval(t);
        ro.disconnect();
      };
    }
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [engine, source, reducedMotion]);

  return <canvas ref={ref} className={className} style={{ width: "100%", height }} aria-hidden />;
}
