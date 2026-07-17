import { describe, expect, it } from "vitest";
import { PressureTracker } from "./resource-pressure.js";

const GIB = 1024 ** 3;
const LIMIT = 4 * GIB;

function feed(tracker: PressureTracker, fractions: number[], stepMs = 10_000, startMs = 0) {
  let last = tracker.update({ atMs: startMs, usedBytes: fractions[0] * LIMIT, limitBytes: LIMIT });
  for (let i = 1; i < fractions.length; i++) {
    last = tracker.update({
      atMs: startMs + i * stepMs,
      usedBytes: fractions[i] * LIMIT,
      limitBytes: LIMIT,
    });
  }
  return last;
}

describe("PressureTracker", () => {
  it("starts ok and stays ok when stable under the elevated threshold", () => {
    const tracker = new PressureTracker();
    const result = feed(tracker, [0.74, 0.74, 0.74, 0.74, 0.74]);
    expect(result.state).toBe("ok");
    expect(result.changed).toBe(false);
  });

  it("escalates immediately when a threshold is crossed", () => {
    const tracker = new PressureTracker();
    expect(feed(tracker, [0.5, 0.76]).state).toBe("elevated");
    expect(tracker.update({ atMs: 30_000, usedBytes: 0.86 * LIMIT, limitBytes: LIMIT }).state).toBe(
      "high",
    );
    expect(tracker.update({ atMs: 40_000, usedBytes: 0.93 * LIMIT, limitBytes: LIMIT }).state).toBe(
      "critical",
    );
  });

  it("can jump multiple levels in one sample", () => {
    const tracker = new PressureTracker();
    const result = feed(tracker, [0.4, 0.95]);
    expect(result.state).toBe("critical");
    expect(result.previous).toBe("ok");
  });

  it("does not de-escalate inside the hysteresis band", () => {
    const tracker = new PressureTracker();
    feed(tracker, [0.5, 0.87]); // high
    // 0.83 is below the high entry (0.85) but above the exit (0.80): hold.
    const result = tracker.update({ atMs: 30_000, usedBytes: 0.83 * LIMIT, limitBytes: LIMIT });
    expect(result.state).toBe("high");
    expect(result.changed).toBe(false);
  });

  it("de-escalates one level per sample past the exit margin", () => {
    const tracker = new PressureTracker();
    feed(tracker, [0.5, 0.93]); // critical
    // Well below every exit threshold, but decay is stepwise.
    const first = tracker.update({ atMs: 30_000, usedBytes: 0.3 * LIMIT, limitBytes: LIMIT });
    expect(first.state).toBe("high");
    const second = tracker.update({ atMs: 40_000, usedBytes: 0.3 * LIMIT, limitBytes: LIMIT });
    expect(second.state).toBe("elevated");
    const third = tracker.update({ atMs: 50_000, usedBytes: 0.3 * LIMIT, limitBytes: LIMIT });
    expect(third.state).toBe("ok");
  });

  it("flapping around a boundary holds the higher state", () => {
    const tracker = new PressureTracker();
    feed(tracker, [0.5, 0.86]); // high
    const wobble = [0.845, 0.855, 0.84, 0.86, 0.845];
    let state = "high";
    for (let i = 0; i < wobble.length; i++) {
      state = tracker.update({
        atMs: 30_000 + i * 10_000,
        usedBytes: wobble[i] * LIMIT,
        limitBytes: LIMIT,
      }).state;
    }
    expect(state).toBe("high");
  });

  it("escalates one level early when the slope projects hitting the limit soon", () => {
    const tracker = new PressureTracker();
    // Climb 2% of the limit every 10s from 60%: hits 100% in ~200s < 5 min.
    const fractions = [0.6, 0.62, 0.64, 0.66, 0.68, 0.7];
    const result = feed(tracker, fractions);
    expect(result.slopeEscalated).toBe(true);
    expect(result.state).toBe("elevated"); // ok bumped one level
    expect(result.projectedMsToLimit).not.toBeNull();
    expect(result.projectedMsToLimit as number).toBeLessThanOrEqual(300_000);
  });

  it("does not slope-escalate on a slow climb", () => {
    const tracker = new PressureTracker();
    // 0.1% per 10s: projection far beyond 5 minutes.
    const fractions = [0.6, 0.601, 0.602, 0.603, 0.604, 0.605];
    const result = feed(tracker, fractions);
    expect(result.slopeEscalated).toBe(false);
    expect(result.state).toBe("ok");
  });

  it("does not slope-escalate from a near-empty container (boot ramp)", () => {
    const tracker = new PressureTracker();
    // The false-positive class from mai: RSS ramps hard right after boot
    // (5% of the limit per 10s from ~5%), projecting into the limit within
    // 5 minutes while the container sits at ~21% used. Below the floor the
    // projection must not escalate.
    const fractions = [0.05, 0.09, 0.13, 0.17, 0.21];
    const result = feed(tracker, fractions);
    expect(result.projectedMsToLimit).not.toBeNull();
    expect(result.projectedMsToLimit as number).toBeLessThanOrEqual(300_000);
    expect(result.slopeEscalated).toBe(false);
    expect(result.state).toBe("ok");
  });

  it("does not slope-escalate a fast climb that is still only half full", () => {
    const tracker = new PressureTracker();
    // Operator preference: notifications belong close to 75%+. A climb
    // passing 66% projects into the limit soon but must stay quiet.
    const fractions = [0.5, 0.54, 0.58, 0.62, 0.66];
    const result = feed(tracker, fractions);
    expect(result.slopeEscalated).toBe(false);
    expect(result.state).toBe("ok");
  });

  it("slope-escalates the same climb once near the first real threshold", () => {
    const tracker = new PressureTracker();
    // 1% per 10s from 70%: limit in ~4.3 min — early warning fires just
    // under the 75% absolute threshold, not from a half-empty container.
    const fractions = [0.7, 0.71, 0.72, 0.73, 0.74];
    const result = feed(tracker, fractions);
    expect(result.slopeEscalated).toBe(true);
    expect(result.state).toBe("elevated");
  });

  it("fails open to ok when no limit is known", () => {
    const tracker = new PressureTracker();
    feed(tracker, [0.5, 0.95]); // critical with a limit
    const result = tracker.update({ atMs: 30_000, usedBytes: 3.9 * GIB, limitBytes: null });
    expect(result.state).toBe("ok");
    expect(result.fraction).toBeNull();
  });

  it("honors custom thresholds", () => {
    const tracker = new PressureTracker({ elevated: 0.5, high: 0.6, critical: 0.7 });
    expect(feed(tracker, [0.4, 0.55]).state).toBe("elevated");
    expect(tracker.update({ atMs: 30_000, usedBytes: 0.71 * LIMIT, limitBytes: LIMIT }).state).toBe(
      "critical",
    );
  });

  it("reports changed transitions exactly once", () => {
    const tracker = new PressureTracker();
    const first = feed(tracker, [0.5, 0.8]);
    expect(first.changed).toBe(true);
    const second = tracker.update({ atMs: 30_000, usedBytes: 0.8 * LIMIT, limitBytes: LIMIT });
    expect(second.changed).toBe(false);
  });
});

describe("PressureTracker PSI guard", () => {
  const stall = { someAvg10: 25, fullAvg10: 8 };
  const calm = { someAvg10: 3, fullAvg10: 1 };

  it("escalates one level on a reclaim stall even at a low byte fraction", () => {
    const tracker = new PressureTracker();
    // The case the byte fix deliberately stops seeing: a hot file working
    // set refault-grinding while anon stays low (#185).
    const result = tracker.update({
      atMs: 0,
      usedBytes: 0.3 * LIMIT,
      limitBytes: LIMIT,
      psi: stall,
    });
    expect(result.state).toBe("elevated");
    expect(result.psiEscalated).toBe(true);
    // The reported fraction stays byte-based: PSI never inflates the gauge.
    expect(result.fraction).toBeCloseTo(0.3);
  });

  it("refuses de-escalation while PSI stays elevated, then decays normally", () => {
    const tracker = new PressureTracker();
    feed(tracker, [0.5, 0.87]); // high
    const held = tracker.update({
      atMs: 30_000,
      usedBytes: 0.3 * LIMIT,
      limitBytes: LIMIT,
      psi: stall,
    });
    expect(held.state).toBe("high");
    const released = tracker.update({
      atMs: 40_000,
      usedBytes: 0.3 * LIMIT,
      limitBytes: LIMIT,
      psi: calm,
    });
    expect(released.state).toBe("elevated");
  });

  it("ignores PSI below the stall thresholds and when absent", () => {
    const tracker = new PressureTracker();
    const withCalmPsi = tracker.update({
      atMs: 0,
      usedBytes: 0.3 * LIMIT,
      limitBytes: LIMIT,
      psi: calm,
    });
    expect(withCalmPsi.state).toBe("ok");
    expect(withCalmPsi.psiEscalated).toBe(false);
    const withNullPsi = tracker.update({
      atMs: 10_000,
      usedBytes: 0.3 * LIMIT,
      limitBytes: LIMIT,
      psi: null,
    });
    expect(withNullPsi.state).toBe("ok");
    expect(withNullPsi.psiEscalated).toBe(false);
  });

  it("bumps the byte-derived level by one, not straight to critical", () => {
    const tracker = new PressureTracker();
    const result = tracker.update({
      atMs: 0,
      usedBytes: 0.76 * LIMIT,
      limitBytes: LIMIT,
      psi: stall,
    });
    expect(result.state).toBe("high");
    expect(result.psiEscalated).toBe(true);
  });
});
