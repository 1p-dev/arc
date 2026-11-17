import { describe, expect, it } from "vitest";
import { decideHarnessBeat, HARNESS_QUIET_MS, type HarnessBeatFacts } from "./harness-heartbeat.js";

/**
 * The heartbeat's table, one row per case. `now` is a quarter past noon; the
 * process started at ten; a turn began at eleven.
 */

const NOW = Date.UTC(2026, 10, 17, 12, 15);
const STARTED = Date.UTC(2026, 10, 17, 10, 0);
const TURN_BEGAN = Date.UTC(2026, 10, 17, 11, 0);

function facts(over: Partial<HarnessBeatFacts> = {}): HarnessBeatFacts {
  return {
    now: NOW,
    state: "idle",
    stateSince: TURN_BEGAN,
    liveTurn: false,
    queuedInput: false,
    errorSettled: false,
    processStartedAt: STARTED,
    ...over,
  };
}

describe("a running session with nothing running for it", () => {
  it("is an orphan: it is resumed, and the cut-off turn's start names the orphaning", () => {
    expect(decideHarnessBeat(facts({ state: "running" }))).toEqual({ action: "resume-orphan", since: TURN_BEGAN });
  });

  it("is left alone while its own journal, report or endpoint request says it was alive a moment ago", () => {
    for (const signalAt of [NOW - 1_000, NOW - HARNESS_QUIET_MS + 1]) {
      expect(decideHarnessBeat(facts({ state: "running", signalAt }))).toEqual({ action: "leave", why: "alive" });
    }
  });

  it("is an orphan again once the signs have gone quiet", () => {
    expect(decideHarnessBeat(facts({ state: "running", signalAt: NOW - HARNESS_QUIET_MS }))).toMatchObject({
      action: "resume-orphan",
    });
  });

  it("is left alone when its turn only just began: a turn about to take the session is not an orphan", () => {
    expect(decideHarnessBeat(facts({ state: "running", stateSince: NOW - 1_000 }))).toEqual({
      action: "leave",
      why: "alive",
    });
  });
});

describe("a live turn", () => {
  it.each(["running", "idle", "error"] as const)("is never touched, whatever its row says (%s)", (state) => {
    expect(decideHarnessBeat(facts({ state, liveTurn: true }))).toEqual({ action: "leave", why: "live-turn" });
  });

  it("is never touched however long it has been quiet", () => {
    expect(decideHarnessBeat(facts({ state: "running", liveTurn: true, stateSince: NOW - 48 * 3_600_000 }))).toEqual({
      action: "leave",
      why: "live-turn",
    });
  });

  it("is never touched when it is only waiting in the queue to start", () => {
    // `liveTurn` is what the control plane's `hasLiveTurn` says: running or queued.
    expect(decideHarnessBeat(facts({ state: "running", liveTurn: true, signalAt: undefined }))).toMatchObject({
      action: "leave",
    });
  });
});

describe("input already queued for the session", () => {
  it("will start a turn of its own, so nothing is sent beside it", () => {
    expect(decideHarnessBeat(facts({ state: "running", queuedInput: true }))).toEqual({
      action: "leave",
      why: "queued",
    });
  });
});

describe("a session waiting for an account to reset", () => {
  const waiting = (until: number) => ({ until, since: NOW - 3_600_000 });

  it("is left until the reset", () => {
    expect(decideHarnessBeat(facts({ state: "error", waiting: waiting(NOW + 1) }))).toEqual({
      action: "leave",
      why: "waiting",
    });
  });

  it("is sent its continue turn once the reset has come", () => {
    expect(decideHarnessBeat(facts({ state: "error", waiting: waiting(NOW) }))).toEqual({
      action: "resume-reset",
      until: NOW,
      since: NOW - 3_600_000,
    });
  });

  it("is sent on whatever state the cut turn left it in", () => {
    for (const state of ["idle", "error"] as const) {
      expect(decideHarnessBeat(facts({ state, waiting: waiting(NOW - 60_000) }))).toMatchObject({
        action: "resume-reset",
      });
    }
  });

  it("is sent on every time it waits: a second wait with a later reset is its own event", () => {
    const first = decideHarnessBeat(facts({ waiting: { until: NOW - 5, since: NOW - 100 } }));
    const second = decideHarnessBeat(facts({ waiting: { until: NOW - 3, since: NOW - 50 } }));

    expect(first).toMatchObject({ action: "resume-reset", until: NOW - 5 });
    expect(second).toMatchObject({ action: "resume-reset", until: NOW - 3 });
  });
});

describe("a session in error", () => {
  it("is told to its manager when it failed after this process started", () => {
    expect(decideHarnessBeat(facts({ state: "error", stateSince: NOW - 600_000 }))).toEqual({
      action: "tell-error",
      since: NOW - 600_000,
    });
  });

  it("is left as the end notice decided when it already settled this failure, told or skipped", () => {
    expect(decideHarnessBeat(facts({ state: "error", stateSince: NOW - 600_000, errorSettled: true }))).toEqual({
      action: "leave",
      why: "error-settled",
    });
  });

  it("is not told again for an error from before this process: the last one told it", () => {
    expect(decideHarnessBeat(facts({ state: "error", stateSince: STARTED - 1 }))).toEqual({
      action: "leave",
      why: "error-before-start",
    });
  });
});

describe("a session that is idle", () => {
  it("is silence between turns, however long", () => {
    expect(decideHarnessBeat(facts({ state: "idle", stateSince: NOW - 30 * 24 * 3_600_000 }))).toEqual({
      action: "leave",
      why: "idle",
    });
  });
});
