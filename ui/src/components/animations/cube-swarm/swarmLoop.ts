import { createCubeSwarmGL, type CubeSwarmLayout, type CubeSwarmTheme } from "./cubeSwarmGL";
import { createStreamFades, STREAM_COUNT } from "./streamFades";

/** The frame clock of whichever thread draws: the page's window or a worker's own. */
export type FrameScheduler = {
  request(cb: (now: number) => void): number;
  cancel(handle: number): void;
  now(): number;
};

export interface SwarmLoop {
  /** Show the first `count` schools (0 fades them all out). */
  retarget(count: number): void;
  resize(layout: CubeSwarmLayout): void;
  setTheme(theme: CubeSwarmTheme): void;
  dispose(): void;
}

/**
 * The swarm's frame loop: the four schools' fades, the clock, and a frame for
 * every animation frame while anything shows. Once every school has faded out
 * it stops asking for frames and calls `onIdle`; the context and its compiled
 * shaders stay, so the next run starts without compiling again. `onBroken` is
 * called if the shaders fail to link. The same loop runs in the worker and,
 * where the page cannot hand its canvas to a worker, on the page itself.
 */
export function createSwarmLoop(
  gl: WebGL2RenderingContext,
  theme: CubeSwarmTheme,
  clock: FrameScheduler,
  events: { onIdle: () => void; onBroken: () => void },
): SwarmLoop | null {
  const engine = createCubeSwarmGL(gl, theme);
  if (!engine) return null;
  const fades = createStreamFades();
  let handle = 0;
  let last = 0;
  let time = 0;
  let disposed = false;

  const tick = (now: number) => {
    handle = 0;
    if (disposed) return;
    // A frame that comes late moves everything on by the time that passed, so
    // the motion keeps its speed; past a tenth of a second it is held there.
    const dtMs = last ? Math.min(100, Math.max(0, now - last)) : 0;
    last = now;
    time += dtMs / 1000;
    const alive = fades.step(now, dtMs);
    engine.frame(time, dtMs / 1000, fades.eased);
    if (engine.state() === "broken") {
      events.onBroken();
      return;
    }
    if (!alive) {
      last = 0;
      events.onIdle();
      return;
    }
    handle = clock.request(tick);
  };

  return {
    retarget(count) {
      if (disposed) return;
      fades.retarget(Math.max(0, Math.min(STREAM_COUNT, count)), clock.now());
      if (!handle) handle = clock.request(tick);
    },
    resize(layout) {
      engine.resize(layout);
    },
    setTheme(next) {
      engine.setTheme(next);
    },
    dispose() {
      disposed = true;
      if (handle) clock.cancel(handle);
      handle = 0;
      engine.dispose();
    },
  };
}

/** Messages from the page to the swarm's worker. */
export type ToSwarmWorker =
  | { type: "init"; canvas: OffscreenCanvas; theme: CubeSwarmTheme; layout: CubeSwarmLayout }
  | { type: "retarget"; count: number }
  | { type: "resize"; layout: CubeSwarmLayout }
  | { type: "theme"; theme: CubeSwarmTheme }
  | { type: "dispose" };

/** Messages from the worker: it has gone idle, or it cannot draw at all and the page should draw instead. */
export type FromSwarmWorker = { type: "idle" } | { type: "unsupported" } | { type: "broken" };

export const CONTEXT_ATTRIBUTES: WebGLContextAttributes = {
  alpha: true,
  antialias: true,
  premultipliedAlpha: true,
  depth: true,
};
