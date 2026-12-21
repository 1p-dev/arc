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
    expect(closed ? formatWindowLines(closed) : []).toHaveLength(4);
  });

  it("lists a busy lane's holders and waiters with their ages", () => {
    const lines = formatWindowLines({
      startedAtMs: 0,
      endedAtMs: QUEUE_REPORT_WINDOW_MS,
      queues: [],
      ws: { methods: [], events: [], connections: [], connectionCount: 0, slowCallsSuppressed: 0 },
      lanes: [
        {
          lane: "main",
          queued: 2,
          active: 2,
          maxConcurrent: 12,
          oldestWaitMs: 4_000,
          holders: [
            { source: "turn@agent:ops:main#1a2b3c4d", heldMs: 90_000 },
            { source: "compaction@agent:fold:main#5e6f7a8b", heldMs: 150_000 },
          ],
          waiters: [
            { source: "turn@agent:main:main#9c0d1e2f", waitedMs: 4_000 },
            { source: "-", waitedMs: 10 },
          ],
        },
      ],
    });
    expect(lines).toEqual([
      "evt=lane-window lane=main active=2/12 queued=2 oldestWaitMs=4000 holders=turn@agent:ops:main#1a2b3c4d:90000,compaction@agent:fold:main#5e6f7a8b:150000 waiters=turn@agent:main:main#9c0d1e2f:4000,-:10",
    ]);
  });

  it("keeps only the newest blocks", () => {
    for (let i = 0; i < RECENT_BLOCKS_KEPT + 5; i += 1) {
      recordLoopBlock({ endedAtMs: i, lagMs: 300, suspect: "cpu" });
    }
    const blocks = recentLoopBlocks();
    expect(blocks).toHaveLength(RECENT_BLOCKS_KEPT);
    expect(blocks[0]?.endedAtMs).toBe(5);
  });

  it("always reports providers.connect in ws-method-window when it ran, even past the top-12 busy method cap", () => {
    for (let i = 0; i < 15; i += 1) {
      recordWsHandler(`busy.method.${i}`, 80, true);
      recordWsHandler(`busy.method.${i}`, 80, true);
    }
    recordWsHandler("providers.connect", 8, true);
    const log = { info: vi.fn() };
    maybeRollQueueReport(1_000_000 + QUEUE_REPORT_WINDOW_MS, log);
    const lines = log.info.mock.calls.map((c) => String(c[0]));
    expect(lines.some((line) => line.includes("evt=ws-method-window method=providers.connect count=1 errors=0"))).toBe(
      true,
    );

    // A following quiet minute emits no providers.connect line.
    log.info.mockClear();
    maybeRollQueueReport(1_000_000 + 2 * QUEUE_REPORT_WINDOW_MS, log);
    expect(log.info).not.toHaveBeenCalled();
  });
});
