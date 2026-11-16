import { describe, expect, it } from "vitest";
import { JOURNAL_PRUNE_BATCH, JOURNAL_RECLAIM_MIN_FREE_PAGES, JOURNAL_RECLAIM_PAGES, pruneJournal } from "./prune.js";

/**
 * The prune runs on the gateway's event loop. Its write-slot calls resolve at
 * once when nobody holds the lock, so awaiting them alone runs only
 * microtasks: a 200k-entry run held the loop for 5.8 s with no timer firing
 * (review of lane C, finding 1). The prune must hand the loop back between
 * batches and between reclaim steps. A store whose calls are already settled
 * is the worst case; each call here also spends a few milliseconds on the
 * thread, as SQLite does, so a timer is due, and the timer counts the turns
 * it got.
 */

/** Hold the thread as a synchronous SQLite statement does. */
function work(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // busy, as the C call is
  }
}

const BATCHES = 6;

function settledStore(trace: string[], ticks: () => number) {
  let batches = 0;
  let free = JOURNAL_RECLAIM_PAGES * 3;
  return {
    capBoundary: () => ({ at: 1e12, id: 1e6 }),
    freePages: () => JOURNAL_RECLAIM_MIN_FREE_PAGES * 4,
    pruneBatch: ({ batch }: { batch: number }) => {
      work(3);
      trace.push(`batch@${ticks()}`);
      batches += 1;
      return Promise.resolve({ deleted: batches < BATCHES ? batch : 0 });
    },
    reclaim: (pages: number) => {
      work(3);
      trace.push(`reclaim@${ticks()}`);
      const before = free;
      free = Math.max(0, free - pages);
      return Promise.resolve(before);
    },
  };
}

describe("the journal prune and the event loop", () => {
  it("lets a timer fire between batches and between reclaim steps", async () => {
    let ticks = 0;
    let running = true;
    const tick = () => {
      ticks += 1;
      if (running) {
        setTimeout(tick, 0);
      }
    };
    setTimeout(tick, 0);
    const trace: string[] = [];
    try {
      await pruneJournal({ store: settledStore(trace, () => ticks) });
    } finally {
      running = false;
    }
    expect(trace.filter((step) => step.startsWith("batch"))).toHaveLength(BATCHES);
    expect(trace.filter((step) => step.startsWith("reclaim")).length).toBeGreaterThan(1);
    // `setImmediate` may run before a due timer on the first turn (the check
    // phase can come first), so the rule is per pair of steps: no two steps
    // in a row pass without a timer firing. Without the yield every step saw 0.
    const seen = trace.map((step) => Number(step.split("@")[1]));
    for (let index = 2; index < seen.length; index += 1) {
      expect(seen[index], trace.join(" ")).toBeGreaterThan(seen[index - 2]);
    }
  });

  it("deletes in batches small enough to hold the write lock for tens of milliseconds, not seconds", () => {
    // Measured at about 29 µs an entry on a WAL file (review, finding 1).
    expect(JOURNAL_PRUNE_BATCH).toBeLessThanOrEqual(1_000);
  });
});
