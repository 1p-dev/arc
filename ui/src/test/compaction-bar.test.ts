import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BAR_PITCH,
  BAR_WIDTH,
  COMPACTION_BAR_HEIGHT,
  CROSSING_MS,
  compactionBarState,
  compactionBarTitle,
  compactionSavingsLabel,
  createSweepEngine,
  drawSweep,
  elapsedForTravel,
  layoutBars,
  parseCssColour,
  sweepColours,
  sweepTravel,
  type SweepEngine,
} from "@/lib/compaction-bar";
import { COMPACTION_STATUS_STATES } from "@/lib/compaction-episode";
import {
  createRecordedContext,
  installAnimateDouble,
  installCanvasDouble,
  installFrameDouble,
  installVisibilityDouble,
  mockBarWidth,
} from "./compaction-bar-doubles";

/**
 * The Classic compaction bar, below React: the state each lifecycle state
 * shows, the words, the sweep's maths, and the engine that keeps ONE clock
 * across resizes and state changes. The operator's binding constraints from
 * the handoff (2026-09-16): the sweep phase is preserved through resizing, a
 * historical result never replays the animation, the hidden tab pauses rather
 * than jumping ahead, reduced motion replaces movement with a pulse.
 */

const brightest = (colours: Float32Array): number => {
  let best = 0;
  for (let i = 0; i < colours.length / 4; i++) {
    if (colours[i * 4 + 3] > colours[best * 4 + 3]) best = i;
  }
  return best;
};

describe("phase to state", () => {
  it("maps every lifecycle state to one of the bar's three states", () => {
    expect(compactionBarState("requested")).toBe("requested");
    expect(compactionBarState("running")).toBe("working");
    for (const state of ["completed", "cancelled", "failed", "skipped"] as const) {
      expect(compactionBarState(state)).toBe("result");
    }
    // Every state the transcript can carry has an answer; a new one must be placed.
    for (const state of COMPACTION_STATUS_STATES) expect(compactionBarState(state)).toBeTruthy();
  });

  it("has a title for every state and the design's words for the three main ones", () => {
    expect(compactionBarTitle({ state: "requested" })).toBe("Compaction requested");
    expect(compactionBarTitle({ state: "running" })).toBe("Compacting. Please wait.");
    expect(compactionBarTitle({ state: "completed" })).toBe("Context compacted");
    expect(compactionBarTitle({ state: "cancelled" })).toBe("Compaction stopped");
    expect(compactionBarTitle({ state: "failed" })).toBe("Compaction failed");
    expect(compactionBarTitle({ state: "skipped" })).toBe("Compaction was not needed");
  });

  it("shows the real saved-token figure, and only for a completed compaction", () => {
    const reduction = { sourcePrefixTokens: 394_423, replacementTokens: 6_573, savingsTokens: 387_850 };
    expect(compactionSavingsLabel({ state: "completed", completion: { reduction } })).toBe(
      "~387.9k tokens saved",
    );
    expect(compactionSavingsLabel({ state: "completed", completion: {} })).toBeUndefined();
    expect(compactionSavingsLabel({ state: "completed" })).toBeUndefined();
    // A failed compaction saved nothing, whatever its entry happens to carry.
    expect(compactionSavingsLabel({ state: "failed", completion: { reduction } })).toBeUndefined();
  });
});

describe("the sweep's geometry", () => {
  it("lays 6 px bars on a 10 px pitch, centred in the shell", () => {
    expect(BAR_WIDTH).toBe(6);
    expect(BAR_PITCH).toBe(10);
    expect(COMPACTION_BAR_HEIGHT).toBe(40);
    expect(layoutBars(720)).toEqual({ count: 71, start: 10 });
    expect(layoutBars(264)).toEqual({ count: 25, start: 12 });
    expect(layoutBars(5)).toEqual({ count: 1, start: 2.5 });
  });

  it("bounces the head on a cosine, one crossing per 1.6 s", () => {
    expect(CROSSING_MS).toBe(1600);
    expect(sweepTravel(0)).toBeCloseTo(0);
    expect(sweepTravel(800)).toBeCloseTo(0.5);
    expect(sweepTravel(1600)).toBeCloseTo(1);
    expect(sweepTravel(2400)).toBeCloseTo(0.5);
    expect(sweepTravel(3200)).toBeCloseTo(0);
  });

  it("inverts the bounce for scrubbing without flipping the direction", () => {
    // Outward leg and return leg give the same travel; the inverse must land
    // on the leg the sweep is currently on.
    for (const elapsed of [300, 1200, 2000, 2900]) {
      expect(elapsedForTravel(sweepTravel(elapsed), elapsed)).toBeCloseTo(elapsed, 5);
    }
  });

  it("lights six bars at the head and trails the colour behind it", () => {
    const left = sweepColours({ elapsedMs: 0, count: 71 });
    expect(left).toHaveLength(71 * 4);
    // Head at the left edge: bars 0..5 fully lit. The trail has gathered at
    // the turnaround, so the next few bars carry a faint glow and the far
    // field is dark.
    for (let i = 0; i < 6; i++) expect(left[i * 4 + 3]).toBeCloseTo(1);
    expect(left[10 * 4 + 3]).toBeGreaterThan(0);
    expect(left[10 * 4 + 3]).toBeLessThan(0.2);
    expect(left[20 * 4 + 3]).toBe(0);

    const right = sweepColours({ elapsedMs: CROSSING_MS, count: 71 });
    expect(brightest(right)).toBeGreaterThanOrEqual(65);
    // The afterglow follows the head in time: bars just behind it still glow,
    // bars far behind have faded out.
    expect(right[60 * 4 + 3]).toBeGreaterThan(0);
    expect(right[60 * 4 + 3]).toBeLessThan(right[67 * 4 + 3]);
    expect(right[5 * 4 + 3]).toBe(0);
    // The head is the brand red, the tail turns towards its lighter step.
    const [hr, hg, hb] = [right[67 * 4], right[67 * 4 + 1], right[67 * 4 + 2]];
    expect(hr).toBeGreaterThan(hg);
    expect(hg).toBeGreaterThan(hb);
    expect(right[60 * 4 + 1]).toBeGreaterThan(hg);
  });

  it("keeps the head at the same travel when the field is resized", () => {
    // The same elapsed time puts the head at the same fraction of the field,
    // whatever the width. That is the phase surviving a resize.
    const wide = sweepColours({ elapsedMs: 400, count: 71 });
    const narrow = sweepColours({ elapsedMs: 400, count: 41 });
    expect(brightest(wide) / 70).toBeCloseTo(brightest(narrow) / 40, 1);
  });

  it("replaces movement with a stationary three-colour pulse under reduced motion", () => {
    const rest = sweepColours({ elapsedMs: 0, count: 31, reducedMotion: true });
    const later = sweepColours({ elapsedMs: 1000, count: 31, reducedMotion: true });
    // Every bar shares one strength; nothing is a head.
    for (let i = 0; i < 31; i++) expect(rest[i * 4 + 3]).toBeCloseTo(0.3);
    for (let i = 0; i < 31; i++) expect(later[i * 4 + 3]).toBeCloseTo(0.46);
    // The colour runs from the brand red to its deeper step across the field and does not move.
    expect(rest[0]).toBeCloseTo(242 / 255);
    expect(rest[30 * 4 + 2]).toBeCloseTo(15 / 255);
    for (let i = 0; i < 31; i++) expect(later[i * 4]).toBeCloseTo(rest[i * 4]);
  });

  it("draws one rounded bar per cell from the computed colours", () => {
    const context = createRecordedContext();
    const colours = sweepColours({ elapsedMs: 0, count: 5 });
    drawSweep(context, colours, {
      width: 60,
      height: 40,
      barHeight: 30,
      count: 5,
      start: 10,
      dpr: 2,
      ink: [0, 0, 0],
    });
    expect(context.clearRect).toHaveBeenCalledWith(0, 0, 60, 40);
    expect(context.roundRect).toHaveBeenCalledTimes(5);
    expect(context.roundRect.mock.calls[0]).toEqual([7, 5, 6, 30, 2]);
    expect(context.roundRect.mock.calls[4]).toEqual([47, 5, 6, 30, 2]);
    const [red, green, blue, alpha] = context.fills[0].match(/[\d.]+/g)!.map(Number);
    expect([red, green, blue, alpha].map((v) => Math.round(v))).toEqual([242, 48, 27, 1]);
    expect(context.shadowBlur).toBe(10);
  });

  it("reads hex tokens and computed rgb colours", () => {
    expect(parseCssColour("#d9a14a")).toEqual([217, 161, 74]);
    expect(parseCssColour(" #fff ")).toEqual([255, 255, 255]);
    expect(parseCssColour("rgb(35, 35, 81)")).toEqual([35, 35, 81]);
    expect(parseCssColour("rgba(35, 35, 81, 0.5)")).toEqual([35, 35, 81]);
    expect(parseCssColour("")).toBeUndefined();
    expect(parseCssColour("hsl(220 14% 96%)")).toBeUndefined();
  });
});

describe("the engine", () => {
  let canvasDouble: ReturnType<typeof installCanvasDouble>;
  let frames: ReturnType<typeof installFrameDouble>;
  let animations: ReturnType<typeof installAnimateDouble>;
  let bar: HTMLDivElement;
  let canvas: HTMLCanvasElement;
  let scrub: HTMLInputElement;
  let engine: SweepEngine | undefined;

  beforeEach(() => {
    canvasDouble = installCanvasDouble();
    frames = installFrameDouble();
    animations = installAnimateDouble();
    bar = document.createElement("div");
    canvas = document.createElement("canvas");
    scrub = document.createElement("input");
    scrub.type = "range";
    scrub.min = "0";
    scrub.max = "100";
    scrub.step = "0.1";
    bar.append(canvas, scrub);
    document.body.append(bar);
    mockBarWidth(bar, 720);
  });

  afterEach(() => {
    engine?.destroy();
    engine = undefined;
    bar.remove();
    canvasDouble.restore();
    frames.restore();
    animations.restore();
  });

  it("keeps the sweep phase through a resize", () => {
    engine = createSweepEngine({ bar, canvas, scrub });
    engine.setState("working", { animate: false });
    expect(frames.pending()).toBe(1);
    frames.step(1000);
    frames.step(1400);
    expect(engine.elapsed()).toBe(400);
    const wideHead = brightest(sweepColours({ elapsedMs: 400, count: layoutBars(720).count }));
    expect(canvasDouble.context.roundRect).toHaveBeenCalled();

    mockBarWidth(bar, 420);
    canvasDouble.context.roundRect.mockClear();
    engine.resize();

    expect(engine.elapsed()).toBe(400);
    // The backing store follows the new box, and the frame is repainted at
    // once with the same phase: the head sits at the same fraction of the field.
    expect(canvas.width).toBe(420 * (window.devicePixelRatio || 1));
    expect(canvasDouble.context.roundRect).toHaveBeenCalledTimes(layoutBars(420).count);
    const narrowHead = brightest(sweepColours({ elapsedMs: 400, count: layoutBars(420).count }));
    expect(narrowHead / (layoutBars(420).count - 1)).toBeCloseTo(wideHead / (layoutBars(720).count - 1), 1);
  });

  it("mounts a result without a single animation frame", () => {
    engine = createSweepEngine({ bar, canvas, scrub });
    engine.setState("result", { animate: false });
    expect(frames.requested()).toBe(0);
    expect(canvasDouble.context.roundRect).not.toHaveBeenCalled();
  });

  it("stops the loop when the episode reaches its result and keeps the clock", () => {
    engine = createSweepEngine({ bar, canvas, scrub });
    engine.setState("working", { animate: false });
    frames.step(0);
    frames.step(500);
    engine.setState("result");
    expect(frames.pending()).toBe(0);
    expect(engine.elapsed()).toBe(500);
  });

  it("animates the width between states on the one shell, and not under reduced motion", () => {
    mockBarWidth(bar, 264);
    engine = createSweepEngine({ bar, canvas, scrub });
    engine.setState("requested", { animate: false });
    expect(animations.animations).toHaveLength(0);

    mockBarWidth(bar, 720);
    engine.setState("working");
    expect(animations.animations).toHaveLength(1);
    expect(animations.animations[0].keyframes).toEqual([{ width: "264px" }, { width: "720px" }]);
    expect(animations.animations[0].options).toEqual({ duration: 240, easing: "cubic-bezier(.22,1,.36,1)" });

    engine.setReducedMotion(true);
    mockBarWidth(bar, 344);
    engine.setState("result");
    expect(animations.animations).toHaveLength(1);
    // A rapid change cancels the previous transition rather than stacking.
    expect(animations.animations[0].cancel).toHaveBeenCalled();
  });

  it("pauses the clock while the tab is hidden and resumes without jumping ahead", () => {
    const visibility = installVisibilityDouble();
    try {
      engine = createSweepEngine({ bar, canvas, scrub });
      engine.setState("working", { animate: false });
      frames.step(0);
      frames.step(500);
      expect(engine.elapsed()).toBe(500);

      visibility.hide();
      expect(frames.pending()).toBe(0);

      visibility.show();
      expect(frames.pending()).toBe(1);
      frames.step(60_000);
      expect(engine.elapsed()).toBe(500);
      frames.step(60_100);
      expect(engine.elapsed()).toBe(600);
    } finally {
      visibility.restore();
    }
  });

  it("lets the range control steer the head and resumes from there", () => {
    engine = createSweepEngine({ bar, canvas, scrub });
    engine.setState("working", { animate: false });
    frames.step(0);
    frames.step(200);
    expect(engine.elapsed()).toBe(200);
    // The control follows the sweep while nobody holds it.
    expect(Number(scrub.value)).toBeCloseTo(sweepTravel(200) * 100, 0);

    scrub.dispatchEvent(new Event("pointerdown"));
    scrub.value = "50";
    scrub.dispatchEvent(new Event("input"));
    expect(engine.elapsed()).toBeCloseTo(800);
    // Held: the clock does not advance under the pointer.
    frames.step(1000);
    frames.step(1500);
    expect(engine.elapsed()).toBeCloseTo(800);

    scrub.dispatchEvent(new Event("pointerup"));
    frames.step(2000);
    frames.step(2100);
    expect(engine.elapsed()).toBeCloseTo(900);
  });

  it("releases everything once, and only once", () => {
    engine = createSweepEngine({ bar, canvas, scrub });
    engine.setState("working", { animate: false });
    expect(frames.pending()).toBe(1);
    engine.destroy();
    expect(frames.pending()).toBe(0);
    engine.destroy();
    engine.setState("working");
    expect(frames.pending()).toBe(0);
    engine = undefined;
  });
});
