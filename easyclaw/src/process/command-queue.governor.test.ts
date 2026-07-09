import { afterEach, describe, expect, it } from "vitest";
import {
  enqueueCommandInLane,
  redrainAllLanes,
  setCommandLaneConcurrency,
  setLaneWidthGovernor,
} from "./command-queue.js";

// The lane-width governor hook (#138 Phase 3): dispatch reads the effective
// width per pump iteration, so narrowing applies to the NEXT dispatch and
// loosening applies on redrainAllLanes(). Fail-open: bad governors are
// clamped or ignored. Each test uses its own lane — lane state is a
// process-wide singleton.

function deferred() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

afterEach(() => {
  setLaneWidthGovernor(null);
  redrainAllLanes();
});

describe("lane width governor hook", () => {
  it("narrows dispatch without touching running tasks, and redrain releases", async () => {
    const lane = "governor-test-narrow";
    setCommandLaneConcurrency(lane, 3);
    setLaneWidthGovernor((candidate, configured) => (candidate === lane ? 1 : configured));

    const gates = [deferred(), deferred()];
    let started = 0;
    const tasks = gates.map((entry) =>
      enqueueCommandInLane(lane, async () => {
        started += 1;
        await entry.gate;
      }),
    );
    await tick();
    // Width 1: only the first task dispatched.
    expect(started).toBe(1);

    // Governor loosens; nothing happens until a redrain kicks the pump.
    setLaneWidthGovernor(null);
    await tick();
    expect(started).toBe(1);
    redrainAllLanes();
    await tick();
    expect(started).toBe(2);

    for (const entry of gates) {
      entry.release();
    }
    await Promise.all(tasks);
  });

  it("clamps a zero/negative governor result to 1 and ignores widening", async () => {
    const lane = "governor-test-clamp";
    setCommandLaneConcurrency(lane, 2);
    setLaneWidthGovernor(() => 0);

    const gates = [deferred(), deferred(), deferred()];
    let started = 0;
    const tasks = [
      enqueueCommandInLane(lane, async () => {
        started += 1;
        await gates[0]?.gate;
      }),
      enqueueCommandInLane(lane, async () => {
        started += 1;
        await gates[1]?.gate;
      }),
    ];
    await tick();
    // Clamped to 1, never 0: work still flows.
    expect(started).toBe(1);

    setLaneWidthGovernor(() => 99);
    tasks.push(
      enqueueCommandInLane(lane, async () => {
        started += 1;
        await gates[2]?.gate;
      }),
    );
    redrainAllLanes();
    await tick();
    // Clamped to the configured width (2): one more dispatch, third waits.
    expect(started).toBe(2);

    for (const entry of gates) {
      entry.release();
    }
    await Promise.all(tasks);
  });

  it("falls back to the configured width when the governor throws", async () => {
    const lane = "governor-test-throw";
    setCommandLaneConcurrency(lane, 2);
    setLaneWidthGovernor(() => {
      throw new Error("governor bug");
    });

    const gates = [deferred(), deferred()];
    let started = 0;
    const tasks = gates.map((entry) =>
      enqueueCommandInLane(lane, async () => {
        started += 1;
        await entry.gate;
      }),
    );
    await tick();
    expect(started).toBe(2);
    for (const entry of gates) {
      entry.release();
    }
    await Promise.all(tasks);
  });
});
