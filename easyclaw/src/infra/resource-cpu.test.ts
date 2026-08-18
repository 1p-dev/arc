import { describe, expect, it } from "vitest";
import { CpuPressureTracker, joinPressureStates } from "./resource-cpu.js";

const TICK_MS = 10_000;

/** Feed `count` evenly spaced samples of one throttling value. */
function feed(
  tracker: CpuPressureTracker,
  opts: { startMs: number; count: number; throttledPercent: number | null },
) {
  let last = tracker.update({ atMs: opts.startMs, throttledPercent: opts.throttledPercent });
  for (let index = 1; index < opts.count; index += 1) {
    last = tracker.update({
      atMs: opts.startMs + index * TICK_MS,
      throttledPercent: opts.throttledPercent,
    });
  }
  return last;
}

describe("CpuPressureTracker", () => {
  it("stays ok on healthy throttling and on missing data", () => {
    const tracker = new CpuPressureTracker();
    expect(feed(tracker, { startMs: 0, count: 10, throttledPercent: 5 }).state).toBe("ok");
    expect(feed(tracker, { startMs: 200_000, count: 5, throttledPercent: null }).state).toBe("ok");
  });

  it("replaying the Zoe storm profile reaches high within a minute", () => {
    // 2026-07-27 06:43+ profile: 94% CPU, 72% throttled, previously state 0.
    const tracker = new CpuPressureTracker();
    let state = "ok";
    let atMs = 0;
    for (; atMs <= 60_000; atMs += TICK_MS) {
      state = tracker.update({ atMs, throttledPercent: 72 }).state;
    }
    expect(state).toBe("high");
  });

  it("sustained moderate throttling reaches elevated, not high", () => {
    const tracker = new CpuPressureTracker();
    const last = feed(tracker, { startMs: 0, count: 8, throttledPercent: 30 });
    expect(last.state).toBe("elevated");
  });

  it("a short spike does not escalate (window average holds it down)", () => {
    const tracker = new CpuPressureTracker();
    feed(tracker, { startMs: 0, count: 6, throttledPercent: 0 });
    // One spiked sample inside an otherwise calm window.
    const update = tracker.update({ atMs: 60_000, throttledPercent: 90 });
    expect(update.state).toBe("ok");
  });

  it("de-escalates one level per sample with hysteresis", () => {
    const tracker = new CpuPressureTracker();
    feed(tracker, { startMs: 0, count: 8, throttledPercent: 80 });
    expect(tracker.current).toBe("high");
    // Throttling stops; the trailing average decays. The first samples keep
    // the state (average still above exit), then it steps down one level at
    // a time rather than snapping to ok.
    let states: string[] = [];
    for (let index = 1; index <= 12; index += 1) {
      states.push(tracker.update({ atMs: 70_000 + index * TICK_MS, throttledPercent: 0 }).state);
    }
    expect(states).toContain("elevated");
    expect(states[states.length - 1]).toBe("ok");
    const highIndex = states.lastIndexOf("high");
    const elevatedIndex = states.indexOf("elevated");
    expect(elevatedIndex).toBeGreaterThan(highIndex);
  });

  it("data loss fails open to ok and restarts the warmup window", () => {
    const tracker = new CpuPressureTracker();
    feed(tracker, { startMs: 0, count: 8, throttledPercent: 80 });
    expect(tracker.current).toBe("high");
    expect(tracker.update({ atMs: 90_000, throttledPercent: null }).state).toBe("ok");
    // Fresh data needs coverage again before it can escalate.
    const early = tracker.update({ atMs: 100_000, throttledPercent: 90 });
    expect(early.state).toBe("ok");
  });
});

describe("joinPressureStates", () => {
  it("takes the worse of the two states", () => {
    expect(joinPressureStates("ok", "ok")).toBe("ok");
    expect(joinPressureStates("ok", "elevated")).toBe("elevated");
    expect(joinPressureStates("ok", "high")).toBe("high");
    expect(joinPressureStates("high", "elevated")).toBe("high");
    expect(joinPressureStates("critical", "high")).toBe("critical");
    expect(joinPressureStates("elevated", null)).toBe("elevated");
    expect(joinPressureStates("elevated", undefined)).toBe("elevated");
  });
});
