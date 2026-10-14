/**
 * Characterisation pins for the `flow_run_waits` store (chunk 17, series 17a).
 *
 * Every suspended flow run is one open row here: the dispatcher resolves a run
 * by matching an event against these rows, and the sweep wakes timers from
 * `awakeAt`. Restart survival is exactly the property that these rows outlive
 * the process, so the store's single-shot rule and the `awakeAt` computation
 * are contract.
 *
 * Existing suites (`resume-lifecycle`, `flow-artifact-runner`,
 * `flow-runtime-asks`, `flow-run-rehydration`) drive create/markMatched
 * through the runtime; nothing pinned `markOrphaned`, `findDueWakes`, the
 * `listOpenWaits` limit clamp, or the `awakeAt` derivation directly.
 *
 * The subject is `runtime/src/flowdown/runtime/run-waits.ts`; plugin modules
 * reach it through the `player-one/plugin-sdk/player-one-flowdown` seam.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  createWait,
  findDueWakes,
  getWait,
  listOpenWaits,
  markMatched,
  markOrphaned,
  markTimedOut,
} from "../../runtime/src/flowdown/runtime/run-waits.js";
import type { EventMatcher } from "../../runtime/src/flowdown/runtime/types.js";

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "run-waits-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

const correlation: EventMatcher = { kind: "correlation", id: "ask_1" };

function makeWait(overrides: Partial<Parameters<typeof createWait>[0]> = {}) {
  return createWait({
    runId: "run_1",
    invocationId: "inv_1",
    matcher: correlation,
    ...overrides,
  });
}

describe("createWait", () => {
  it("opens a row with a wait_-prefixed id and round-trips the matcher", () => {
    const wait = makeWait();
    expect(wait.waitId).toMatch(/^wait_[0-9a-f]{32}$/);
    expect(wait.status).toBe("open");
    expect(wait.matchedEventId).toBeNull();
    expect(wait.resolvedAt).toBeNull();
    expect(wait.matcher).toEqual(correlation);
    expect(Date.parse(wait.createdAt)).not.toBeNaN();
    expect(getWait(wait.waitId)).toEqual(wait);
  });

  it("leaves awakeAt null for an event-only matcher with no timeout", () => {
    expect(makeWait().awakeAt).toBeNull();
    expect(makeWait({ timeoutMs: null }).awakeAt).toBeNull();
    expect(makeWait({ timeoutMs: 0 }).awakeAt).toBeNull();
  });

  it("takes awakeAt from a timer matcher, absolutely", () => {
    const at = new Date(Date.now() + 3_600_000).toISOString();
    const wait = makeWait({ matcher: { kind: "timer", at } });
    expect(wait.awakeAt).toBe(at);
  });

  it("takes the earliest timer out of an any_of, recursively", () => {
    const soon = new Date(Date.now() + 60_000).toISOString();
    const later = new Date(Date.now() + 600_000).toISOString();
    const wait = makeWait({
      matcher: {
        kind: "any_of",
        matchers: [
          { kind: "timer", at: later },
          { kind: "any_of", matchers: [correlation, { kind: "timer", at: soon }] },
        ],
      },
    });
    expect(wait.awakeAt).toBe(soon);
  });

  it("takes the earlier of the matcher timer and the timeout", () => {
    const far = new Date(Date.now() + 3_600_000).toISOString();
    const withTimeout = makeWait({ matcher: { kind: "timer", at: far }, timeoutMs: 1_000 });
    expect(Date.parse(withTimeout.awakeAt!)).toBeLessThan(Date.parse(far));

    const near = new Date(Date.now() + 1_000).toISOString();
    const timerWins = makeWait({ matcher: { kind: "timer", at: near }, timeoutMs: 3_600_000 });
    expect(timerWins.awakeAt).toBe(near);
  });

  it("derives awakeAt from timeoutMs alone for an event matcher", () => {
    const before = Date.now();
    const wait = makeWait({ timeoutMs: 5_000 });
    const awake = Date.parse(wait.awakeAt!);
    expect(awake).toBeGreaterThanOrEqual(before + 5_000);
    expect(awake).toBeLessThanOrEqual(Date.now() + 5_000);
    expect(wait.timeoutMs).toBe(5_000);
  });
});

describe("listOpenWaits", () => {
  it("returns open rows in creation order and filters by run", () => {
    const first = makeWait({ runId: "run_a" });
    const second = makeWait({ runId: "run_a" });
    const other = makeWait({ runId: "run_b" });

    const all = listOpenWaits().map((wait) => wait.waitId);
    expect(all).toEqual([first.waitId, second.waitId, other.waitId]);
    expect(listOpenWaits({ runId: "run_a" }).map((wait) => wait.waitId)).toEqual([
      first.waitId,
      second.waitId,
    ]);
  });

  it("omits every resolved status", () => {
    const matched = makeWait();
    const timedOut = makeWait();
    const orphaned = makeWait();
    const open = makeWait();
    markMatched(matched.waitId, "evt_1");
    markTimedOut(timedOut.waitId);
    markOrphaned(orphaned.waitId);
    expect(listOpenWaits().map((wait) => wait.waitId)).toEqual([open.waitId]);
  });

  it("clamps the limit to [1, 5000] rather than trusting the caller", () => {
    const waits = [makeWait(), makeWait(), makeWait()];
    expect(listOpenWaits({ limit: 2 })).toHaveLength(2);
    // 0 and a negative clamp UP to 1, they do not mean "no limit".
    expect(listOpenWaits({ limit: 0 })).toHaveLength(1);
    expect(listOpenWaits({ limit: -5 })).toHaveLength(1);
    expect(listOpenWaits({ limit: 1_000_000 })).toHaveLength(waits.length);
  });
});

describe("resolution is single-shot", () => {
  it("markMatched records the event and closes the row", () => {
    const wait = makeWait();
    const matched = markMatched(wait.waitId, "evt_1")!;
    expect(matched.status).toBe("matched");
    expect(matched.matchedEventId).toBe("evt_1");
    expect(Date.parse(matched.resolvedAt!)).not.toBeNaN();
  });

  it("a second resolution of any kind is refused, and the first result stands", () => {
    const wait = makeWait();
    markMatched(wait.waitId, "evt_1");

    // The second call returns the row unchanged rather than throwing: the
    // dispatcher races two events onto one wait and the loser must be silent.
    expect(markMatched(wait.waitId, "evt_2")!.matchedEventId).toBe("evt_1");
    expect(markTimedOut(wait.waitId)!.status).toBe("matched");
    expect(getWait(wait.waitId)!.status).toBe("matched");
  });

  it("markOrphaned only closes an open row, and answers with the row either way", () => {
    const open = makeWait();
    expect(markOrphaned(open.waitId)!.status).toBe("orphaned");

    const matched = makeWait();
    markMatched(matched.waitId, "evt_1");
    // Unlike markMatched/markTimedOut this one has no read-before-write guard;
    // the WHERE clause is what makes it single-shot.
    expect(markOrphaned(matched.waitId)!.status).toBe("matched");
  });

  it("answers null for an unknown wait id", () => {
    expect(getWait("wait_missing")).toBeNull();
    expect(markMatched("wait_missing", "evt_1")).toBeNull();
    expect(markTimedOut("wait_missing")).toBeNull();
    expect(markOrphaned("wait_missing")).toBeNull();
  });
});

describe("findDueWakes", () => {
  it("returns only open rows whose awakeAt has passed", () => {
    const past = makeWait({ matcher: { kind: "timer", at: new Date(Date.now() - 1_000).toISOString() } });
    makeWait({ matcher: { kind: "timer", at: new Date(Date.now() + 3_600_000).toISOString() } });
    makeWait(); // no awakeAt at all

    expect(findDueWakes().map((wait) => wait.waitId)).toEqual([past.waitId]);
  });

  it("stops returning a due row once it is resolved", () => {
    const past = makeWait({ matcher: { kind: "timer", at: new Date(Date.now() - 1_000).toISOString() } });
    expect(findDueWakes()).toHaveLength(1);
    markTimedOut(past.waitId);
    expect(findDueWakes()).toEqual([]);
  });

  it("compares awakeAt as an ISO string, so a row exactly at now is due", () => {
    const wait = makeWait({ matcher: { kind: "timer", at: new Date(Date.now() - 1).toISOString() } });
    // Control: a row one hour out is not due, proving the comparison is not
    // returning every row with a non-null awakeAt.
    makeWait({ matcher: { kind: "timer", at: new Date(Date.now() + 3_600_000).toISOString() } });
    expect(findDueWakes().map((entry) => entry.waitId)).toEqual([wait.waitId]);
  });
});

describe("the rows outlive the connection", () => {
  it("a wait created before a close is still open after the store reopens", () => {
    const wait = makeWait({ timeoutMs: 60_000 });
    closeDb();
    // Same file, new connection: this is the restart the runtime depends on.
    const reopened = getWait(wait.waitId);
    expect(reopened).toEqual(wait);
    expect(listOpenWaits({ runId: "run_1" }).map((entry) => entry.waitId)).toEqual([wait.waitId]);
  });

  it("stores the matcher as JSON text, which is what makes it portable", () => {
    const wait = makeWait({ matcher: { kind: "webhook", correlationId: "cid_1" } });
    const row = getDb()
      .prepare("SELECT matcher FROM flow_run_waits WHERE waitId = ?")
      .get(wait.waitId) as { matcher: string };
    expect(JSON.parse(row.matcher)).toEqual({ kind: "webhook", correlationId: "cid_1" });
  });
});
