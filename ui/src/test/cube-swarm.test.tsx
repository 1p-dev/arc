/** @vitest-environment jsdom */

import { act, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import CubeSwarm from "@/components/animations/cube-swarm/CubeSwarm";
import { createCubeSwarmGL } from "@/components/animations/cube-swarm/cubeSwarmGL";
import { nextRunStrands, strandsForSteps } from "@/components/animations/cube-swarm/runStrands";
import {
  STREAM_IN_MS,
  STREAM_IN_STAGGER_MS,
  STREAM_OUT_MS,
  STREAM_OUT_STAGGER_MS,
  createStreamFades,
} from "@/components/animations/cube-swarm/streamFades";

describe("stream fades", () => {
  it("brings new streams in one after another, each over the full fade", () => {
    const fades = createStreamFades();
    fades.retarget(2, 0);
    fades.step(0, 0);
    // Stream 1 starts at once, stream 2 a stagger later.
    fades.step(STREAM_IN_STAGGER_MS, STREAM_IN_STAGGER_MS);
    expect(fades.eased[0]).toBeGreaterThan(0);
    expect(fades.eased[1]).toBe(0);
    fades.step(STREAM_IN_STAGGER_MS + STREAM_IN_MS, STREAM_IN_MS);
    expect(fades.eased[0]).toBe(1);
    expect(fades.eased[1]).toBeGreaterThan(0.9);
    expect(fades.eased[2]).toBe(0);
  });

  it("adds a stream mid-run without disturbing the ones already showing", () => {
    const fades = createStreamFades();
    fades.retarget(1, 0);
    fades.step(STREAM_IN_MS, STREAM_IN_MS);
    fades.retarget(2, STREAM_IN_MS);
    fades.step(STREAM_IN_MS + 100, 100);
    // The new stream is the first to rise in this change, so it starts at once.
    expect(fades.eased[0]).toBe(1);
    expect(fades.eased[1]).toBeGreaterThan(0);
  });

  it("takes the highest stream away first and settles once all are out", () => {
    const fades = createStreamFades();
    fades.retarget(4, 0);
    expect(fades.step(10_000, 10_000)).toBe(true);
    fades.retarget(0, 10_000);
    fades.step(10_000 + STREAM_OUT_STAGGER_MS, STREAM_OUT_STAGGER_MS);
    expect(fades.eased[3]).toBeLessThan(1);
    expect(fades.eased[0]).toBe(1);
    expect(fades.step(10_000 + 4 * STREAM_OUT_STAGGER_MS + STREAM_OUT_MS, 4 * STREAM_OUT_STAGGER_MS + STREAM_OUT_MS)).toBe(false);
    expect(Array.from(fades.eased)).toEqual([0, 0, 0, 0]);
  });
});

describe("strands per run", () => {
  it("starts with one and opens one more with each step, up to four", () => {
    expect([0, 1, 2, 3, 4, 9].map((steps) => strandsForSteps(steps))).toEqual([1, 2, 3, 4, 4, 4]);
  });

  it("stops at two on a phone", () => {
    expect([0, 1, 2, 5].map((steps) => strandsForSteps(steps, 2))).toEqual([1, 2, 2, 2]);
  });

  it("never takes a strand away mid-run, and starts the next run from one", () => {
    let run = nextRunStrands({ active: false, strands: 1 }, true, 0);
    expect(run.strands).toBe(1);
    run = nextRunStrands(run, true, 2);
    expect(run.strands).toBe(3);
    // The overlay gives way to the durable row with fewer parts for a moment.
    run = nextRunStrands(run, true, 1);
    expect(run.strands).toBe(3);
    run = nextRunStrands(run, false, 1);
    run = nextRunStrands(run, true, 0);
    expect(run.strands).toBe(1);
  });
});

/** A WebGL2 context that accepts every call, so the render loop really runs. */
function workingGl(opts: { loseContext?: () => void; parallel?: { ready: () => boolean } ; drawElements?: () => void } = {}): RenderingContext {
  const COMPLETION_STATUS_KHR = 0x91b1;
  return new Proxy(
    {},
    {
      get: (_t, key) => {
        if (key === "getExtension")
          return (name: string) =>
            name === "WEBGL_lose_context"
              ? { loseContext: opts.loseContext ?? (() => {}) }
              : name === "KHR_parallel_shader_compile" && opts.parallel
                ? { COMPLETION_STATUS_KHR }
                : null;
        if (key === "getProgramParameter")
          return (_p: unknown, pname: number) => (pname === COMPLETION_STATUS_KHR ? opts.parallel!.ready() : true);
        if (key === "getShaderParameter") return () => true;
        if (key === "getAttribLocation") return () => 0;
        if (key === "drawElements") return opts.drawElements ?? (() => undefined);
        if (key === "canvas") return { width: 0, height: 0 };
        if (typeof key === "string" && key.startsWith("create")) return () => ({});
        return typeof key === "string" && key === key.toUpperCase() ? 1 : () => undefined;
      },
    },
  ) as unknown as RenderingContext;
}

const LAYOUT = { width: 1200, height: 160, dpr: 1, axisY: 90 };
const THEME = { dark: true, background: [0, 0, 0] as [number, number, number] };

describe("the swarm's shaders", () => {
  it("never waits on the driver: nothing is drawn until the programs report they are linked", () => {
    // A link-status query blocks until the driver has finished, and on Windows
    // these shaders compile slowly enough that the wait showed as a stutter at
    // the start of every run. With KHR_parallel_shader_compile the engine only
    // asks for the status once the driver says it is done.
    let linked = false;
    const draws = vi.fn();
    const gl = workingGl({ parallel: { ready: () => linked }, drawElements: draws }) as WebGL2RenderingContext;
    const engine = createCubeSwarmGL(gl, THEME)!;
    engine.resize(LAYOUT);
    engine.frame(0.016, 0.016, [1, 0, 0, 0]);
    engine.frame(0.032, 0.016, [1, 0, 0, 0]);
    expect(engine.state()).toBe("compiling");
    expect(draws).not.toHaveBeenCalled();
    linked = true;
    engine.frame(0.048, 0.016, [1, 0, 0, 0]);
    expect(engine.state()).toBe("ready");
    // One school and its glow strip; the hidden schools' strips are not drawn.
    expect(draws).toHaveBeenCalledTimes(2);
  });
});

describe("CubeSwarm canvas", () => {
  let getContext: ReturnType<typeof vi.spyOn>;
  beforeAll(() => {
    // jsdom's canvas throws "not implemented" rather than answering null.
    getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  });
  beforeEach(() => {
    getContext.mockReturnValue(null);
    getContext.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const canvasOf = (container: HTMLElement) => container.querySelector("canvas");

  // A WebGL canvas is a compositor layer for as long as it is laid out. Left in
  // the tree while idle it forced the composer, the sidebar and every popup
  // over it on to transparent layers, and their text lost ClearType on Windows
  // (2026-09-18). Idle means out of the render tree.
  it("makes nothing until the chat's first run, then shows its canvas", () => {
    getContext.mockReturnValue(workingGl());
    const idle = render(<CubeSwarm active={false} streams={1} axisY={90} />);
    expect(canvasOf(idle.container)).toBeNull();
    expect(getContext).not.toHaveBeenCalled();
    const working = render(<CubeSwarm active streams={1} axisY={90} />);
    expect(canvasOf(working.container)?.style.display).toBe("block");
  });

  it("leaves no canvas behind when there is no WebGL2 to draw with", () => {
    const { container } = render(<CubeSwarm active streams={2} axisY={90} />);
    expect(canvasOf(container)).toBeNull();
  });

  it("hands its WebGL context back when it cannot make shaders, and on unmount", () => {
    // A browser allows about sixteen live contexts per page and every chat
    // opened mounts a swarm; one left alive per navigation froze the page
    // after a dozen sidebar clicks (2026-09-16). Every exit path releases.
    const loseContext = vi.fn();
    const broken = {
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      getExtension: (name: string) => (name === "WEBGL_lose_context" ? { loseContext } : null),
      createShader: () => null,
      createProgram: () => null,
      deleteShader: () => undefined,
      deleteProgram: () => undefined,
    };
    getContext.mockReturnValue(broken as unknown as RenderingContext);
    const first = render(<CubeSwarm active streams={1} axisY={90} />);
    expect(loseContext).toHaveBeenCalledTimes(1);
    expect(canvasOf(first.container)).toBeNull();

    const released = vi.fn();
    getContext.mockReturnValue(workingGl({ loseContext: released }));
    const { unmount } = render(<CubeSwarm active streams={1} axisY={90} />);
    expect(released).not.toHaveBeenCalled();
    unmount();
    expect(released).toHaveBeenCalledTimes(1);
  });

  it("hides its canvas between runs but keeps its context, so the next run starts without compiling", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    const released = vi.fn();
    getContext.mockReturnValue(workingGl({ loseContext: released }));
    const { container, rerender, unmount } = render(<CubeSwarm active streams={1} axisY={90} />);
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    rerender(<CubeSwarm active streams={3} axisY={90} />);
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(canvasOf(container)?.style.display).toBe("block");

    rerender(<CubeSwarm active={false} streams={3} axisY={90} />);
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(canvasOf(container)?.style.display).toBe("none");
    expect(released).not.toHaveBeenCalled();

    rerender(<CubeSwarm active streams={1} axisY={90} />);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(canvasOf(container)?.style.display).toBe("block");
    expect(getContext).toHaveBeenCalledTimes(1);
    unmount();
    expect(released).toHaveBeenCalledTimes(1);
  });
});

describe("CubeSwarm in a worker", () => {
  // The page's own work (a streaming reply, a long render) stalled the swarm
  // when it drew on the main thread; in a worker it draws on its own clock.
  type Sent = { type: string; count?: number };
  let workers: FakeWorker[] = [];
  class FakeWorker {
    sent: Sent[] = [];
    transferred: unknown[] = [];
    terminated = false;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      workers.push(this);
    }
    postMessage(message: Sent, transfer?: unknown[]) {
      this.sent.push(message);
      if (transfer) this.transferred.push(...transfer);
    }
    terminate() {
      this.terminated = true;
    }
    reply(data: unknown) {
      act(() => this.onmessage?.({ data }));
    }
  }

  let getContext: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    workers = [];
    vi.stubGlobal("Worker", FakeWorker);
    (HTMLCanvasElement.prototype as unknown as { transferControlToOffscreen: () => object }).transferControlToOffscreen = () => ({ offscreen: true });
    getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (HTMLCanvasElement.prototype as unknown as { transferControlToOffscreen?: unknown }).transferControlToOffscreen;
    getContext.mockRestore();
  });

  it("hands its canvas to a worker and sends it every change", () => {
    const { container, rerender, unmount } = render(<CubeSwarm active streams={1} axisY={90} />);
    expect(workers).toHaveLength(1);
    const w = workers[0];
    expect(w.sent[0].type).toBe("init");
    expect(w.transferred).toEqual([{ offscreen: true }]);
    expect(getContext).not.toHaveBeenCalled();
    rerender(<CubeSwarm active streams={3} axisY={90} />);
    expect(w.sent.filter((m) => m.type === "retarget").map((m) => m.count)).toEqual([1, 3]);
    expect(container.querySelector("canvas")?.style.display).toBe("block");
    unmount();
    expect(w.sent.at(-1)?.type).toBe("dispose");
    expect(w.terminated).toBe(true);
  });

  it("only hides the canvas for an idle report if nothing new has been asked for since", () => {
    const { container, rerender } = render(<CubeSwarm active streams={2} axisY={90} />);
    const w = workers[0];
    const canvas = () => container.querySelector("canvas") as HTMLCanvasElement;
    rerender(<CubeSwarm active={false} streams={2} axisY={90} />);
    // A new run starts before the worker's idle report from the last one arrives.
    rerender(<CubeSwarm active streams={1} axisY={90} />);
    w.reply({ type: "idle" });
    expect(canvas().style.display).toBe("block");
    rerender(<CubeSwarm active={false} streams={1} axisY={90} />);
    w.reply({ type: "idle" });
    expect(canvas().style.display).toBe("none");
  });

  it("draws on the page instead when the worker cannot", () => {
    getContext.mockReturnValue(workingGl());
    const { container } = render(<CubeSwarm active streams={2} axisY={90} />);
    const w = workers[0];
    w.reply({ type: "unsupported" });
    expect(w.terminated).toBe(true);
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll("canvas")).toHaveLength(1);
    expect(container.querySelector("canvas")?.style.display).toBe("block");
  });
});
