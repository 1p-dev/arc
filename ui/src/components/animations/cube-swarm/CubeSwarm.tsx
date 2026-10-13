import { useEffect, useRef, useState } from "react";
import { useTheme } from "next-themes";

import { createCubeSwarmGL, type CubeSwarmGL, type CubeSwarmTheme } from "./cubeSwarmGL";
import { createStreamFades, STREAM_COUNT } from "./streamFades";

/** The page colours the swarm was designed on, used when the real one cannot be read. */
const FALLBACK_BG: Record<"light" | "dark", [number, number, number]> = {
  light: [0xf6 / 255, 0xf6 / 255, 0xf8 / 255],
  dark: [0x0f / 255, 0x10 / 255, 0x14 / 255],
};

/**
 * The first opaque background behind `el`, 0 to 1 per channel: the far side of
 * the rope sinks towards it, so it must be the colour actually behind the
 * canvas, not a token's guess.
 */
function backgroundBehind(el: Element | null, dark: boolean): [number, number, number] {
  for (let node = el; node; node = node.parentElement) {
    const match = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/.exec(
      getComputedStyle(node).backgroundColor,
    );
    if (!match) continue;
    const alpha = match[4] === undefined ? 1 : Number.parseFloat(match[4]) / (match[4].endsWith("%") ? 100 : 1);
    if (alpha < 0.99) continue;
    return [Number(match[1]) / 255, Number(match[2]) / 255, Number(match[3]) / 255];
  }
  return FALLBACK_BG[dark ? "dark" : "light"];
}

/**
 * The "working" animation: four schools of cubes migrating right, braided over
 * and under each other (cubeSwarmGL.ts). `streams` is how many schools show
 * while active, 1 to 4; each arrives and leaves on its own (streamFades.ts).
 *
 * The canvas exists only while there is something to draw. A WebGL canvas is a
 * compositor layer for as long as it is laid out, and everything painted over
 * it (the composer, the transcript, popups) is then pushed on to layers of its
 * own whose text loses ClearType on Windows (2026-09-18). So the canvas and its
 * context are made when a run starts and given back once the last school has
 * faded out, and on unmount: a browser allows about sixteen live WebGL contexts
 * per page, and one left per chat opened froze the page (2026-09-16).
 */
export default function CubeSwarm({
  active,
  streams,
  cardTop,
  className,
}: {
  active: boolean;
  /** How many schools show while active, 1 to 4. */
  streams: number;
  /** The composer card's top edge, in px down from this element's top edge. */
  cardTop: number;
  className?: string;
}) {
  const { resolvedTheme } = useTheme();
  const dark = resolvedTheme === "dark";
  const [showing, setShowing] = useState(active);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wantRef = useRef({ active, streams, cardTop, dark });
  wantRef.current = { active, streams, cardTop, dark };
  // Set while a run's loop is alive; the prop effects poke it.
  const liveRef = useRef<{ retarget: () => void; relayout: () => void; retheme: () => void } | null>(null);

  useEffect(() => {
    if (active && !showing) {
      setShowing(true);
      return;
    }
    if (liveRef.current) liveRef.current.retarget();
    // No context to draw with (no WebGL2): nothing will ever settle the
    // loop, so leave the tree as soon as the run is over.
    else if (!active && showing) setShowing(false);
  }, [active, streams, showing]);

  useEffect(() => {
    liveRef.current?.relayout();
  }, [cardTop]);

  useEffect(() => {
    liveRef.current?.retheme();
  }, [dark]);

  useEffect(() => {
    if (!showing) return;
    const canvas = canvasRef.current;
    const wrapper = wrapperRef.current;
    if (!canvas || !wrapper) return;
    const gl = canvas.getContext("webgl2", { alpha: true, antialias: true, premultipliedAlpha: true, depth: true });
    if (!gl) return;
    const release = () => gl.getExtension("WEBGL_lose_context")?.loseContext();
    const theme = (): CubeSwarmTheme => ({ dark: wantRef.current.dark, background: backgroundBehind(wrapper, wantRef.current.dark) });
    const engine: CubeSwarmGL | null = createCubeSwarmGL(gl, theme());
    if (!engine) {
      release();
      return;
    }

    const fades = createStreamFades();
    let raf = 0;
    let last = 0;
    let time = 0;
    let finished = false;
    const target = () => (wantRef.current.active ? Math.min(STREAM_COUNT, Math.max(1, wantRef.current.streams)) : 0);
    const relayout = () =>
      engine.resize({
        width: wrapper.clientWidth,
        height: wrapper.clientHeight,
        dpr: Math.min(window.devicePixelRatio || 1, 2),
        cardTop: wantRef.current.cardTop,
      });
    const ro = new ResizeObserver(relayout);
    ro.observe(wrapper);
    relayout();

    const finish = () => {
      if (finished) return;
      finished = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      engine.dispose();
      release();
      liveRef.current = null;
    };

    const tick = (now: number) => {
      const dtMs = last ? Math.min(100, Math.max(0, now - last)) : 0;
      last = now;
      time += dtMs / 1000;
      const alive = fades.step(now, dtMs);
      engine.frame(time, dtMs / 1000, fades.eased);
      if (!alive) {
        finish();
        setShowing(false);
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    const start = () => {
      if (!raf) raf = requestAnimationFrame(tick);
    };

    liveRef.current = {
      retarget: () => {
        fades.retarget(target(), performance.now());
        start();
      },
      relayout,
      retheme: () => engine.setTheme(theme()),
    };
    fades.retarget(target(), performance.now());
    start();
    return finish;
  }, [showing]);

  if (!showing) return null;
  return (
    <div ref={wrapperRef} className={className} style={{ position: "absolute", inset: 0 }}>
      <canvas ref={canvasRef} style={{ display: "block", width: "100%", height: "100%" }} />
    </div>
  );
}
