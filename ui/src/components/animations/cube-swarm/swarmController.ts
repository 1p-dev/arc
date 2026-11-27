import { startModuleWorker } from "@/lib/module-worker";
import type { CubeSwarmLayout, CubeSwarmTheme } from "./cubeSwarmGL";
// The worker's built URL, resolved from this chunk's own: from a UI asset origin it is cross-origin, which
// startModuleWorker allows for.
import cubeSwarmWorkerUrl from "./cubeSwarm.worker.ts?worker&url";
import { CONTEXT_ATTRIBUTES, createSwarmLoop, type FromSwarmWorker, type SwarmLoop, type ToSwarmWorker } from "./swarmLoop";

/** What the page wants drawn, read whenever the controller needs it. */
export type SwarmWants = { layout: () => CubeSwarmLayout; theme: () => CubeSwarmTheme };

export interface SwarmController {
  /** Show the first `count` schools; 0 lets them fade out, after which the canvas leaves the render tree. */
  retarget(count: number): void;
  relayout(): void;
  retheme(): void;
  dispose(): void;
}

/**
 * Owns the swarm's canvas for as long as its chat is mounted.
 *
 * The drawing runs in a worker where the browser allows it (an OffscreenCanvas
 * and a frame clock in workers: Chrome, Edge, Firefox), so the page's own work
 * never interrupts the motion; elsewhere it runs on the page. Either way the
 * context and its compiled shaders are made once and kept between runs, so a
 * run starts without compiling. Between runs the canvas is `display: none`: a
 * laid-out WebGL canvas is a compositor layer, and everything over it loses
 * ClearType on Windows (2026-09-18). The context is given back on dispose: a
 * page allows about sixteen live WebGL contexts (2026-09-16).
 */
export function createSwarmController(host: HTMLElement, wants: SwarmWants): SwarmController {
  let canvas = newCanvas();
  let target = 0;
  let worker: Worker | null = null;
  let loop: SwarmLoop | null = null;
  let gl: WebGL2RenderingContext | null = null;
  let dead = false;

  function newCanvas(): HTMLCanvasElement {
    const el = document.createElement("canvas");
    el.style.display = "none";
    el.style.width = "100%";
    el.style.height = "100%";
    host.appendChild(el);
    return el;
  }

  const show = () => {
    if (!dead) canvas.style.display = "block";
  };
  // An idle report can cross a new run on its way from the worker, so the
  // canvas only leaves the tree if nothing has been asked for since.
  const idle = () => {
    if (target === 0) canvas.style.display = "none";
  };
  const die = () => {
    dead = true;
    releaseWorker();
    releaseLocal();
    canvas.remove();
  };

  function releaseWorker() {
    if (!worker) return;
    worker.postMessage({ type: "dispose" } satisfies ToSwarmWorker);
    worker.terminate();
    worker = null;
  }

  function releaseLocal() {
    loop?.dispose();
    loop = null;
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    gl = null;
  }

  function startLocal() {
    gl = canvas.getContext("webgl2", CONTEXT_ATTRIBUTES);
    if (!gl) {
      die();
      return;
    }
    loop = createSwarmLoop(
      gl,
      wants.theme(),
      {
        request: (cb) => requestAnimationFrame(cb),
        cancel: (h) => cancelAnimationFrame(h),
        now: () => performance.now(),
      },
      { onIdle: idle, onBroken: die },
    );
    if (!loop) {
      die();
      return;
    }
    loop.resize(wants.layout());
    if (target > 0) loop.retarget(target);
  }

  /** The worker cannot draw here: give the page a fresh canvas and draw on it instead. */
  function fallBack() {
    releaseWorker();
    canvas.remove();
    canvas = newCanvas();
    if (target > 0) show();
    startLocal();
  }

  function startWorker(): boolean {
    if (typeof Worker === "undefined" || typeof canvas.transferControlToOffscreen !== "function") return false;
    let w: Worker;
    let offscreen: OffscreenCanvas;
    try {
      w = startModuleWorker(cubeSwarmWorkerUrl);
      offscreen = canvas.transferControlToOffscreen();
    } catch {
      return false;
    }
    worker = w;
    w.onmessage = (event: MessageEvent<FromSwarmWorker>) => {
      if (worker !== w) return;
      if (event.data.type === "idle") idle();
      else if (event.data.type === "unsupported") fallBack();
      else die();
    };
    w.onerror = () => {
      if (worker === w) fallBack();
    };
    w.postMessage(
      { type: "init", canvas: offscreen, theme: wants.theme(), layout: wants.layout() } satisfies ToSwarmWorker,
      [offscreen],
    );
    return true;
  }

  if (!startWorker()) startLocal();

  const ro = new ResizeObserver(() => {
    if (!dead) controller.relayout();
  });
  ro.observe(host);

  const controller: SwarmController = {
    retarget(count) {
      if (dead) return;
      target = count;
      if (count > 0) show();
      if (worker) worker.postMessage({ type: "retarget", count } satisfies ToSwarmWorker);
      else loop?.retarget(count);
    },
    relayout() {
      if (dead) return;
      const layout = wants.layout();
      if (worker) worker.postMessage({ type: "resize", layout } satisfies ToSwarmWorker);
      else loop?.resize(layout);
    },
    retheme() {
      if (dead) return;
      const theme = wants.theme();
      if (worker) worker.postMessage({ type: "theme", theme } satisfies ToSwarmWorker);
      else loop?.setTheme(theme);
    },
    dispose() {
      ro.disconnect();
      die();
    },
  };
  return controller;
}
