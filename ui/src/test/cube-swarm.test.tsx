/** @vitest-environment jsdom */

import { act, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import CubeSwarm from "@/components/animations/cube-swarm/CubeSwarm";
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
function workingGl(loseContext: () => void = () => {}): RenderingContext {
  return new Proxy(
    {},
    {
      get: (_t, key) => {
        if (key === "getExtension") return (name: string) => (name === "WEBGL_lose_context" ? { loseContext } : null);
        if (key === "getShaderParameter" || key === "getProgramParameter") return () => true;
        if (key === "getAttribLocation") return () => 0;
        if (key === "canvas") return { width: 0, height: 0 };
        if (typeof key === "string" && key.startsWith("create")) return () => ({});
        return typeof key === "string" && key === key.toUpperCase() ? 1 : () => undefined;
      },
    },
  ) as unknown as RenderingContext;
}

describe("CubeSwarm canvas", () => {
  beforeAll(() => {
    // jsdom's canvas throws "not implemented" rather than answering null.
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // A WebGL canvas is a compositor layer for as long as it is laid out. Left in
  // the tree while idle it forced the composer, the sidebar and every popup
  // over it on to transparent layers, and their text lost ClearType on Windows
  // (2026-09-18). Idle means out of the render tree.
  it("is out of the render tree when idle and in it when active", () => {
    const idle = render(<CubeSwarm active={false} streams={1} cardTop={96} />);
    expect(idle.container.querySelector("canvas")).toBeNull();
    const working = render(<CubeSwarm active streams={1} cardTop={96} />);
    expect(working.container.querySelector("canvas")).not.toBeNull();
  });

  it("leaves the tree when the run ends even with no WebGL to draw with", () => {
    const { container, rerender } = render(<CubeSwarm active streams={2} cardTop={96} />);
    expect(container.querySelector("canvas")).not.toBeNull();
    rerender(<CubeSwarm active={false} streams={2} cardTop={96} />);
    expect(container.querySelector("canvas")).toBeNull();
  });

  it("hands its WebGL context back when its shaders will not compile, and on unmount", () => {
    // A browser allows about sixteen live contexts per page and every chat
    // opened mounts a swarm; one left alive per navigation froze the page
    // after a dozen sidebar clicks (2026-09-16). Every exit path releases.
    const loseContext = vi.fn();
    const broken = {
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      getExtension: (name: string) => (name === "WEBGL_lose_context" ? { loseContext } : null),
      createShader: () => null,
    };
    const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(broken as unknown as RenderingContext);
    try {
      render(<CubeSwarm active streams={1} cardTop={96} />);
      expect(loseContext).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockReturnValue(null);
    }

    const released = vi.fn();
    spy.mockReturnValue(workingGl(released));
    try {
      const { unmount } = render(<CubeSwarm active streams={1} cardTop={96} />);
      expect(released).not.toHaveBeenCalled();
      unmount();
      expect(released).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockReturnValue(null);
    }
  });

  it("gives its context back and leaves the tree once the last school has faded, and returns on the next run", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    const released = vi.fn();
    const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(workingGl(released));
    try {
      const { container, rerender } = render(<CubeSwarm active streams={1} cardTop={96} />);
      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      rerender(<CubeSwarm active streams={3} cardTop={96} />);
      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      expect(container.querySelector("canvas")).not.toBeNull();

      rerender(<CubeSwarm active={false} streams={3} cardTop={96} />);
      act(() => {
        vi.advanceTimersByTime(3_000);
      });
      expect(container.querySelector("canvas")).toBeNull();
      expect(released).toHaveBeenCalledTimes(1);

      rerender(<CubeSwarm active streams={1} cardTop={96} />);
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(container.querySelector("canvas")).not.toBeNull();
    } finally {
      spy.mockReturnValue(null);
    }
  });
});
