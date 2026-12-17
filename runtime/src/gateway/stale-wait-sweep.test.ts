import { describe, expect, it, vi } from "vitest";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { STALE_WAIT_AGE_MS } from "../agents/stale-wait-check.js";
import type { AgedNamedWait } from "../journal/open-waits.js";
import { OPEN_WAIT_TYPE } from "./open-wait-check.js";
import { sweepStaleJournalWaits, type StaleWaitSweepDeps, type StaleWaitSessionMeta } from "./stale-wait-sweep.js";

/**
 * Periodic stale-wait sweep for `session` and `task` waits with no time set
 * (T-1202-runtime-flags-stale-waits-and-overloaded-workers): flags both the task's
 * lead and the operator's chat once per entry, batched per recipient, skipping
 * halted/trashed sessions, and retrying cleanly on delivery failure.
 */

const HOUR = 60 * 60_000;
const NOW = Date.UTC(2026, 11, 2, 21, 0, 0);
const ROOT = "agent:main:aa:root";
const ARC_LEAD = "agent:arc-manager:subagent:lead";
const OPS_LEAD = "agent:ops-manager:subagent:lead";
const WORKER = "agent:agy-pc:acp:w1";
const DIRECT_HELPER = "agent:agy-pc:acp:direct";
const CODER = "agent:arc-coder:acp:c1";

function makeWait(overrides: Partial<AgedNamedWait> & { entryId: number; taskId: string }): AgedNamedWait {
  return {
    at: NOW - 6 * HOUR,
    who: "agy-pc:w1",
    sessionKey: WORKER,
    managerKey: ARC_LEAD,
    rootKey: ROOT,
    project: "proj-1",
    status: "waiting",
    note: "waiting on coder",
    headline: "Router chain waiting on coder",
    waitsOn: { kind: "session", ref: CODER },
    ...overrides,
  };
}

function makeDeps(params: {
  waits: AgedNamedWait[];
  sessions: Record<string, StaleWaitSessionMeta | undefined>;
  deliver?: (input: DeliverSessionInputParams) => Promise<void>;
}) {
  const delivered: DeliverSessionInputParams[] = [];
  const marked: Array<{ entryId: number; sessionKey: string }> = [];
  const deliver = vi.fn(async (input: DeliverSessionInputParams) => {
    if (params.deliver) {
      await params.deliver(input);
    }
    delivered.push(input);
  });
  const deps: StaleWaitSweepDeps = {
    now: () => NOW,
    readAgedWaits: () => params.waits,
    readSession: (key) => params.sessions[key],
    deliver,
    markFlagged: async (entries) => {
      marked.push(...entries);
    },
  };
  return { deps, delivered, marked, deliver };
}

const LIVE_SESSIONS: Record<string, StaleWaitSessionMeta> = {
  [ROOT]: { canonicalKey: ROOT, row: { label: "Operator" }, trashed: false },
  [ARC_LEAD]: {
    canonicalKey: ARC_LEAD,
    row: { label: "arc:lead", role: "manager", spawnedBy: ROOT, rootSessionKey: ROOT },
    trashed: false,
  },
  [OPS_LEAD]: {
    canonicalKey: OPS_LEAD,
    row: { label: "ops:lead", role: "manager", spawnedBy: ROOT, rootSessionKey: ROOT },
    trashed: false,
  },
  [WORKER]: {
    canonicalKey: WORKER,
    row: { label: "worker-1", role: "worker", spawnedBy: ARC_LEAD, rootSessionKey: ROOT },
    trashed: false,
  },
  [DIRECT_HELPER]: {
    canonicalKey: DIRECT_HELPER,
    row: { label: "direct-1", role: "worker", spawnedBy: ROOT, rootSessionKey: ROOT },
    trashed: false,
  },
};

describe("sweepStaleJournalWaits", () => {
  it("flags both the division lead and the operator's chat for a worker's stale session wait", async () => {
    expect(STALE_WAIT_AGE_MS).toBe(4 * HOUR);
    const { deps, delivered, marked } = makeDeps({
      waits: [makeWait({ entryId: 101, taskId: "T-router-chain" })],
      sessions: LIVE_SESSIONS,
    });

    const summary = await sweepStaleJournalWaits(deps);
    expect(summary.flaggedEntries).toBe(1);
    expect(summary.deliveredTurns).toBe(2);
    expect(delivered.map((item) => item.sessionKey).toSorted()).toEqual([ARC_LEAD, ROOT].toSorted());
    for (const item of delivered) {
      expect(item.input.kind).toBe("system");
      if (item.input.kind === "system") {
        expect(item.input.type).toBe(OPEN_WAIT_TYPE);
        expect(item.input.text).toContain("T-router-chain");
        expect(item.input.text).toContain("6h");
        expect(item.input.text).toContain(CODER);
        expect(item.input.modelContextLimit).toBe(1);
      }
    }
    expect(marked).toEqual([{ entryId: 101, sessionKey: WORKER }]);
  });

  it("flags both a division lead (holding the wait) and the operator's chat without duplicating", async () => {
    const { deps, delivered, marked } = makeDeps({
      waits: [
        makeWait({
          entryId: 102,
          taskId: "router-tiles-on-mai",
          sessionKey: ARC_LEAD,
          who: "arc:lead",
          managerKey: ROOT,
          rootKey: ROOT,
        }),
      ],
      sessions: LIVE_SESSIONS,
    });

    const summary = await sweepStaleJournalWaits(deps);
    expect(summary.flaggedEntries).toBe(1);
    expect(delivered.map((item) => item.sessionKey).toSorted()).toEqual([ARC_LEAD, ROOT].toSorted());
    expect(marked).toEqual([{ entryId: 102, sessionKey: ARC_LEAD }]);
  });

  it("deduplicates when a worker reports directly to the operator's chat", async () => {
    const { deps, delivered } = makeDeps({
      waits: [
        makeWait({
          entryId: 103,
          taskId: "T-direct",
          sessionKey: DIRECT_HELPER,
          managerKey: ROOT,
          rootKey: ROOT,
        }),
      ],
      sessions: LIVE_SESSIONS,
    });

    await sweepStaleJournalWaits(deps);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.sessionKey).toBe(ROOT);
  });

  it("batches multiple stale waits per recipient into a single turn", async () => {
    const { deps, delivered, marked } = makeDeps({
      waits: [
        makeWait({ entryId: 201, taskId: "T-a", sessionKey: WORKER }),
        makeWait({ entryId: 202, taskId: "T-b", sessionKey: ARC_LEAD, managerKey: ROOT }),
        makeWait({ entryId: 203, taskId: "T-c", sessionKey: OPS_LEAD, managerKey: ROOT }),
      ],
      sessions: LIVE_SESSIONS,
    });

    const summary = await sweepStaleJournalWaits(deps);
    expect(summary.flaggedEntries).toBe(3);
    expect(summary.deliveredTurns).toBe(3); // 1 to ARC_LEAD (T-a + T-b), 1 to OPS_LEAD (T-c), 1 to ROOT (all 3)
    const toRoot = delivered.find((item) => item.sessionKey === ROOT);
    expect(toRoot?.input.text).toContain("T-a");
    expect(toRoot?.input.text).toContain("T-b");
    expect(toRoot?.input.text).toContain("T-c");
    const toArc = delivered.find((item) => item.sessionKey === ARC_LEAD);
    expect(toArc?.input.text).toContain("T-a");
    expect(toArc?.input.text).toContain("T-b");
    expect(toArc?.input.text).not.toContain("T-c");
    expect(marked).toHaveLength(3);
  });

  it("skips trashed or halted writers and skips halted recipients", async () => {
    const { deps, delivered, marked } = makeDeps({
      waits: [
        makeWait({ entryId: 301, taskId: "T-trashed-writer", sessionKey: WORKER }),
        makeWait({ entryId: 302, taskId: "T-live-halted-lead", sessionKey: OPS_LEAD, managerKey: ROOT }),
      ],
      sessions: {
        ...LIVE_SESSIONS,
        [WORKER]: { ...LIVE_SESSIONS[WORKER], trashed: true },
        [OPS_LEAD]: {
          canonicalKey: OPS_LEAD,
          row: { label: "ops:lead", role: "manager", spawnedBy: ROOT, rootSessionKey: ROOT },
          trashed: false,
        },
        [ROOT]: { canonicalKey: ROOT, row: { label: "Operator", haltedAt: NOW - 1000 }, trashed: false },
      },
    });

    await sweepStaleJournalWaits(deps);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.sessionKey).toBe(OPS_LEAD);
    expect(delivered[0]?.input.text).toContain("T-live-halted-lead");
    expect(marked).toEqual([{ entryId: 302, sessionKey: OPS_LEAD }]);
  });

  it("does not mark an entry flagged if one of its recipient deliveries fails", async () => {
    const { deps, marked } = makeDeps({
      waits: [makeWait({ entryId: 401, taskId: "T-retry" })],
      sessions: LIVE_SESSIONS,
      deliver: async (input) => {
        if (input.sessionKey === ROOT) {
          throw new Error("queue busy");
        }
      },
    });

    const summary = await sweepStaleJournalWaits(deps);
    expect(summary.flaggedEntries).toBe(0);
    expect(marked).toEqual([]);
  });

  it("drops a stale wait superseded during async origin lookup or between batches and never flags it", async () => {
    const stillOpen = new Set<number>([501, 502]);
    const { deps, delivered, marked } = makeDeps({
      waits: [
        makeWait({ entryId: 501, taskId: "T-closed-mid-sweep", sessionKey: WORKER }),
        makeWait({ entryId: 502, taskId: "T-still-waiting", sessionKey: OPS_LEAD, managerKey: ROOT }),
      ],
      sessions: LIVE_SESSIONS,
    });
    deps.filterStillOpen = (entryIds) => entryIds.filter((id) => stillOpen.has(id));
    deps.resolveOrigin = async () => {
      // Simulate task 501 closing before delivery of any batch.
      stillOpen.delete(501);
      return {};
    };

    const summary = await sweepStaleJournalWaits(deps);
    expect(summary.flaggedEntries).toBe(1);
    expect(marked).toEqual([{ entryId: 502, sessionKey: OPS_LEAD }]);
    expect(delivered.map((item) => item.sessionKey).toSorted()).toEqual([OPS_LEAD, ROOT].toSorted());
    for (const item of delivered) {
      expect(item.input.text).not.toContain("T-closed-mid-sweep");
      expect(item.input.text).toContain("T-still-waiting");
    }
  });
});
