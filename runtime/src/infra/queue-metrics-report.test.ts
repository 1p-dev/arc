/**
 * The minute lines: one per queue, method and event that moved, nothing for a
 * quiet minute, and a roll only once the minute has passed.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __testing,
  formatWindowLines,
  maybeRollQueueReport,
  QUEUE_REPORT_WINDOW_MS,
  recentLoopBlocks,
  recordLoopBlock,
  RECENT_BLOCKS_KEPT,
} from "./queue-metrics-report.js";
import { __testing as queueTesting, queueEnqueued, queueStarted } from "./queue-metrics.js";
import { __testing as wsTesting, recordWsFanout, recordWsHandler } from "./ws-metrics.js";

beforeEach(() => {
  queueTesting.reset();
  wsTesting.reset();
  __testing.reset(1_000_000);
});

describe("queue report", () => {
  it("does not roll before the minute and logs nothing for a quiet one", () => {
    const log = { info: vi.fn() };
    expect(maybeRollQueueReport(1_000_000 + QUEUE_REPORT_WINDOW_MS - 1, log)).toBeNull();
    expect(maybeRollQueueReport(1_000_000 + QUEUE_REPORT_WINDOW_MS, log)).not.toBeNull();
    expect(log.info).not.toHaveBeenCalled();
  });

  it("writes one stable line per queue, method and event that moved", () => {
    queueEnqueued("lane:main", 3);
    queueStarted("lane:main", 2_500);
    queueEnqueued("cron");
    queueStarted("cron", 0);
    recordWsHandler("chat.send", 45, true);
    recordWsFanout("sessions.changed", 4, 0.3, 0, 0);
    const log = { info: vi.fn() };
    const closed = maybeRollQueueReport(1_000_000 + QUEUE_REPORT_WINDOW_MS, log);
    const lines = log.info.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(
      '[queues] lvl=info evt=queue-window queue=cron depth=0 depthMax=1 enqueued=1 started=1 finished=0 dropped=0 waitMs="p50=0 p90=0 max=0" runMs="p50=0 p90=0 max=0"',
    );
    expect(lines[1]).toContain("evt=queue-window queue=lane:main depth=2 depthMax=3");
    expect(lines[2]).toContain("evt=ws-method-window method=chat.send count=1 errors=0");
    expect(lines[3]).toContain("evt=ws-fanout-window event=sessions.changed events=1");
    expect(closed     expect(formatWindowLines(closed!)).toHaveLength(4);    expect(formatWindowLines(closed!)).toHaveLength(4); formatWindowLines(closed)).toHaveLength(4);
  });

  it("keeps only the newest blocks", () => {
    for (let i = 0; i < RECENT_BLOCKS_KEPT + 5; i += 1) {
      recordLoopBlock({ endedAtMs: i, lagMs: 300, suspect: "cpu" });
    }
    const blocks = recentLoopBlocks();
    expect(blocks).toHaveLength(RECENT_BLOCKS_KEPT);
    expect(blocks[0]?.endedAtMs).toBe(5);
  });
});
