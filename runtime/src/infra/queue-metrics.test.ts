/**
 * The queue counters: each moves when its queue moves, and none of them can
 * grow memory, whatever the callers do.
 */

import { beforeEach, describe, expect, it } from "vitest";
import {
  __testing,
  deepestQueue,
  MAX_QUEUE_SERIES,
  OVERFLOW_SERIES_NAME,
  queueDepthIs,
  queueDropped,
  queueEnqueued,
  queueFinished,
  queueStarted,
  readQueueWindows,
  registerQueueDepthProvider,
  rollQueueWindows,
} from "./queue-metrics.js";
import { WINDOW_SAMPLE_RING, WindowSampler } from "./window-sampler.js";

beforeEach(() => {
  __testing.reset();
});

function windowOf(name: string) {
  return readQueueWindows().find((w) => w.name === name);
}

describe("window sampler", () => {
  it("gives exact count, mean and max, and percentiles of what it holds", () => {
    const s = new WindowSampler();
    for (let i = 1; i <= 100; i += 1) {
      s.add(i);
    }
    expect(s.summary()).toEqual({ count: 100, p50: 50, p90: 90, max: 100, mean: 50.5 });
  });

  it("keeps a fixed ring: percentiles describe the newest samples, max the whole window", () => {
    const s = new WindowSampler();
    s.add(10_000);
    for (let i = 0; i < WINDOW_SAMPLE_RING * 4; i += 1) {
      s.add(1);
    }
    const summary = s.summary();
    expect(summary.count).toBe(WINDOW_SAMPLE_RING * 4 + 1);
    expect(summary.p90).toBe(1);
    expect(summary.max).toBe(10_000);
  });

  it("treats a negative duration (a clock step) as zero", () => {
    const s = new WindowSampler();
    s.add(-5);
    expect(s.summary().max).toBe(0);
  });
});

describe("queue metrics", () => {
  it("moves depth, wait and run with the queue", () => {
    queueEnqueued("lane:session");
    queueEnqueued("lane:session");
    expect(windowOf("lane:session")).toMatchObject({ depth: 2, depthMax: 2, enqueued: 2 });

    queueStarted("lane:session", 120);
    queueFinished("lane:session", 30);
    queueDropped("lane:session");

    const w = windowOf("lane:session");
    expect(w).toMatchObject({ depth: 0, depthMax: 2, started: 1, finished: 1, dropped: 1 });
    expect(w?.waitMs).toMatchObject({ count: 1, max: 120 });
    expect(w?.runMs).toMatchObject({ count: 1, max: 30 });
  });

  it("never reports a negative depth for a queue that outlived the process", () => {
    queueStarted("session-input", 5_000);
    queueDropped("session-input", 3);
    expect(windowOf("session-input")?.depth).toBe(0);
  });

  it("rolls the window: counts restart, depth carries, high-water restarts from depth", () => {
    queueEnqueued("cron", 3);
    queueStarted("cron", 10);
    const closed = rollQueueWindows();
    expect(closed.find((w) => w.name === "cron")).toMatchObject({ enqueued: 3, started: 1, depth: 2, depthMax: 3 });
    expect(windowOf("cron")).toMatchObject({ enqueued: 0, started: 0, depth: 2, depthMax: 2 });
    expect(windowOf("cron")?.waitMs.count).toBe(0);
  });

  it("reads a provider's depth only when the windows are read, and survives one that throws", () => {
    let rows = 7;
    let reads = 0;
    registerQueueDepthProvider("session-input", () => {
      reads += 1;
      return rows;
    });
    registerQueueDepthProvider("broken", () => {
      throw new Error("db closed");
    });
    queueEnqueued("session-input");
    queueStarted("session-input", 1);
    expect(reads).toBe(0);

    expect(windowOf("session-input")?.depth).toBe(7);
    rows = 2;
    expect(windowOf("session-input")).toMatchObject({ depth: 2, depthMax: 7 });
    expect(windowOf("broken")?.depth).toBe(0);
  });

  it("names the deepest queue for the event-loop line", () => {
    expect(deepestQueue()).toBeNull();
    queueEnqueued("lane:main", 4);
    queueEnqueued("lane:session", 9);
    expect(deepestQueue()).toEqual({ name: "lane:session", depth: 9 });
  });

  it("caps the series: names past the cap are charged to other", () => {
    for (let i = 0; i < MAX_QUEUE_SERIES * 3; i += 1) {
      queueEnqueued(`queue-${i}`);
    }
    const windows = readQueueWindows();
    expect(windows.length).toBeLessThanOrEqual(MAX_QUEUE_SERIES + 1);
    expect(windows.find((w) => w.name === OVERFLOW_SERIES_NAME)?.enqueued).toBe(MAX_QUEUE_SERIES * 2);
  });

  it("stays bounded and cheap under a burst", () => {
    const records = 200_000;
    const startedAt = performance.now();
    for (let i = 0; i < records; i += 1) {
      const name = `lane:${i % 8}`;
      queueEnqueued(name);
      queueStarted(name, i % 500);
      queueFinished(name, i % 300);
    }
    const perRecordUs = ((performance.now() - startedAt) * 1000) / (records * 3);
    const windows = readQueueWindows();
    expect(windows).toHaveLength(8);
    expect(windows.reduce((sum, w) => sum + w.started, 0)).toBe(records);
    // A loose ceiling for a shared runner: the point is microseconds, not milliseconds.
    expect(perRecordUs).toBeLessThan(5);
  });

  it("sets depth outright for an owner that knows it", () => {
    queueDepthIs("acp-actor", 5);
    queueDepthIs("acp-actor", 1);
    expect(windowOf("acp-actor")).toMatchObject({ depth: 1, depthMax: 5 });
  });
});
