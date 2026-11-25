/**
 * The command lanes report to the queue counters under their kind, and the lane
 * snapshot says who holds a busy lane and who waits on it.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { __testing as queueMetricsTesting, readQueueWindows } from "../infra/queue-metrics.js";
import {
  clearCommandLane,
  enqueueCommandInLane,
  resetAllLanes,
  setCommandLaneConcurrency,
  snapshotCommandLanes,
} from "./command-queue.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function laneWindow(name: string) {
  return readQueueWindows().find((w) => w.name === name);
}

beforeEach(() => {
  resetAllLanes();
  queueMetricsTesting.reset();
});

describe("command lane metrics", () => {
  it("counts enqueue, start with its wait, and finish under the lane's kind", async () => {
    const gate = deferred();
    setCommandLaneConcurrency("qmtest:a", 1);
    const first = enqueueCommandInLane("qmtest:a", async () => gate.promise, { source: "turn@a#1" });
    const second = enqueueCommandInLane("qmtest:a", async () => undefined, { source: "turn@a#2" });

    expect(laneWindow("lane:qmtest")).toMatchObject({ enqueued: 2, started: 1, depth: 1 });

    const [snap] = snapshotCommandLanes().filter((l) => l.lane === "qmtest:a");
    expect(snap).toMatchObject({ queued: 1, active: 1, maxConcurrent: 1 });
    expect(snap?.holders.map((h) => h.source)).toEqual(["turn@a#1"]);
    expect(snap?.waiters.map((w) => w.source)).toEqual(["turn@a#2"]);

    gate.resolve();
    await first;
    await second;
    expect(laneWindow("lane:qmtest")).toMatchObject({ enqueued: 2, started: 2, finished: 2, depth: 0 });
    expect(snapshotCommandLanes().some((l) => l.lane === "qmtest:a")).toBe(false);
  });

  it("charges cleared and withdrawn tasks as dropped, so depth returns to zero", async () => {
    const gate = deferred();
    setCommandLaneConcurrency("qmtest:b", 1);
    const running = enqueueCommandInLane("qmtest:b", async () => gate.promise);
    const controller = new AbortController();
    const withdrawn = enqueueCommandInLane("qmtest:b", async () => undefined, { signal: controller.signal });
    const cleared = enqueueCommandInLane("qmtest:b", async () => undefined);
    controller.abort();
    await expect(withdrawn).rejects.toThrow();
    expect(clearCommandLane("qmtest:b")).toBe(1);
    await expect(cleared).rejects.toThrow();

    expect(laneWindow("lane:qmtest")).toMatchObject({ enqueued: 3, started: 1, dropped: 2, depth: 0 });
    gate.resolve();
    await running;
  });
});
