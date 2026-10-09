/* eslint-disable react-refresh/only-export-components */
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { animate } from "framer-motion";

import { cn } from "@/lib/utils";

import { SPRING_BODY, useReduce } from "./motion";

/*
 * Helpers the components-b lane's components share and nothing else does:
 * the measured box, the media source check, the audio clock and the live
 * region. The icons, the roving focus, the success tick, the motion
 * constants and the field chrome are the shared ones (icons.ts, roving.ts,
 * Button.tsx, motion.ts, field.tsx). Nothing here is a catalogue component.
 */

/* ---------- the measured box ---------- */

/**
 * A box whose height follows its content: measured, animated with a bounce-0
 * spring and written to the DOM as whole pixels, so whatever sits below never
 * lands on a half pixel. `dep` forces a re-measure; a ResizeObserver covers
 * the rest. `still`: the last change came from a key (DECISIONS 51), so the
 * box takes its new height before the frame paints, with no move, whether
 * `dep` named it or the observer saw it (a held field's "Required" line), and
 * a spring still running from an earlier change stops where it is.
 */
export function Measured({ children, dep, className, still }: { children: ReactNode; dep?: unknown; className?: string; still?: boolean }) {
  const reduce = useReduce();
  const inner = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [h, setH] = useState<number | null>(null);
  const stillNow = useRef(still);
  stillNow.current = still;
  const running = useRef<{ stop: () => void } | null>(null);
  /** Takes `next` before the frame paints when the change came from a key; the spring otherwise. */
  const take = (next: number) => {
    if (stillNow.current && box.current) {
      running.current?.stop();
      box.current.style.height = `${next}px`;
    }
    setH(next);
  };
  useEffect(() => {
    const el = box.current;
    if (!el || h == null) return;
    const from = parseFloat(el.style.height) || h;
    if (reduce || from === h) {
      el.style.height = `${h}px`;
      return;
    }
    const c = animate(from, h, {
      ...SPRING_BODY,
      onUpdate: (v) => {
        el.style.height = `${Math.round(v)}px`;
      },
    });
    running.current = c;
    return () => c.stop();
  }, [h, reduce]);
  useLayoutEffect(() => {
    if (inner.current) take(inner.current.offsetHeight);
  }, [dep]);
  useEffect(() => {
    const el = inner.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (inner.current) take(inner.current.offsetHeight);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div ref={box} className={cn("uc-measured", className)}>
      <div ref={inner}>{children}</div>
    </div>
  );
}

/* ---------- media sources ---------- */

/**
 * Whether a resolved media URL may be drawn: `https:` (the canon's
 * MEDIA_PROTOCOLS) or a path on this origin (what a workspace or avatar handle
 * resolves to, seam S10), never `http:`, `data:`, `javascript:` or an SVG (an
 * SVG can carry script). Shared by Image and AudioPlayer.
 */
export function isSafeMediaUrl(src: unknown): src is string {
  if (typeof src !== "string" || !src.trim()) return false;
  const s = src.trim();
  let pathname: string;
  if (s.startsWith("/") && !s.startsWith("//")) {
    pathname = s.split(/[?#]/)[0];
  } else {
    let url: URL;
    try {
      url = new URL(s);
    } catch {
      return false;
    }
    if (url.protocol !== "https:") return false;
    pathname = url.pathname;
  }
  if (/\.svgz?$/i.test(pathname)) return false;
  return true;
}

/** Human-readable m:ss for the audio player. */
export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s < 10 ? "0" : ""}${s}`;
}

/** A visually hidden live region that exists before its text changes. */
export function LiveRegion({ text }: { text: string }) {
  return (
    <div className="uc-sr" aria-live="polite">
      {text}
    </div>
  );
}
