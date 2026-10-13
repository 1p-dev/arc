import { useEffect, useRef } from "react";
import { useTheme } from "next-themes";

import type { CubeSwarmTheme } from "./cubeSwarmGL";
import { STREAM_COUNT } from "./streamFades";
import { createSwarmController, type SwarmController } from "./swarmController";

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
 * Nothing is made until the chat's first run. From then on the controller
 * (swarmController.ts) keeps one canvas and context for as long as the chat is
 * mounted, draws in a worker where it can, and takes the canvas out of the
 * render tree between runs.
 */
export default function CubeSwarm({
  active,
  streams,
  axisY,
  className,
}: {
  active: boolean;
  /** How many schools show while active, 1 to 4. */
  streams: number;
  /** Where the swarm's axis runs, in px down from this element's top edge. */
  axisY: number;
  className?: string;
}) {
  const { resolvedTheme } = useTheme();
  const dark = resolvedTheme === "dark";
  const hostRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<SwarmController | null>(null);
  const wantRef = useRef({ axisY, dark });
  wantRef.current = { axisY, dark };

  useEffect(() => {
    const count = active ? Math.min(STREAM_COUNT, Math.max(1, streams)) : 0;
    if (!controllerRef.current) {
      const host = hostRef.current;
      if (!count || !host) return;
      controllerRef.current = createSwarmController(host, {
        layout: () => ({
          width: host.clientWidth,
          height: host.clientHeight,
          dpr: Math.min(window.devicePixelRatio || 1, 2),
          axisY: wantRef.current.axisY,
        }),
        theme: (): CubeSwarmTheme => ({
          dark: wantRef.current.dark,
          background: backgroundBehind(host, wantRef.current.dark),
        }),
      });
    }
    controllerRef.current.retarget(count);
  }, [active, streams]);

  useEffect(() => {
    controllerRef.current?.relayout();
  }, [axisY]);

  useEffect(() => {
    controllerRef.current?.retheme();
  }, [dark]);

  useEffect(
    () => () => {
      controllerRef.current?.dispose();
      controllerRef.current = null;
    },
    [],
  );

  return <div ref={hostRef} className={className} style={{ position: "absolute", inset: 0 }} />;
}
