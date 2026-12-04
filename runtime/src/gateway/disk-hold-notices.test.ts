import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import type { ResourceDiskAlertEvent } from "../infra/resource-monitor.js";
import {
  acquireTurnSlot,
  configureTurnBudget,
  resetTurnBudgetForTests,
  setTurnBackgroundHold,
} from "../process/turn-budget.js";
import type { appendSystemEntryInSessionLane } from "./system-entry.js";

const hoisted = vi.hoisted(() => ({
  diskAlertCb: undefined as ((event: ResourceDiskAlertEvent) => void) | undefined,
  warnings: [] as string[],
}));

vi.mock("../infra/resource-monitor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/resource-monitor.js")>()),
  onResourceDiskAlert: (cb: (event: ResourceDiskAlertEvent) => void) => {
    hoisted.diskAlertCb = cb;
    return () => {
      hoisted.diskAlertCb = undefined;
    };
  },
}));

vi.mock("../logging/subsystem.js", () => {
  const logger = {
    subsystem: "test",
    isEnabled: () => true,
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: (message: string) => {
      hoisted.warnings.push(message);
    },
    error: () => {},
    fatal: () => {},
    raw: () => {},
    child: () => logger,
  };
  return { createSubsystemLogger: () => logger };
});

const { installDiskHoldNotices } = await import("./disk-hold-notices.js");

const OPERATOR_MAIN = "agent:main:main";
const OPS_LEAD = "agent:ops-manager:subagent:a2a-f4b40d95";
const ARC_LEAD = "agent:arc-manager:subagent:a2a-c43eb3df";
const ROLLER = "agent:daedalus:subagent:a2a-d92f021b";

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

function criticalDiskAlert(): ResourceDiskAlertEvent {
  return {
    action: { kind: "open-chat", level: "critical", tier: "critical", episodeId: 1 },
    snapshot: {
      v: 1,
      atMs: 1_796_216_573_000,
      state: "ok",
      sampleIntervalMs: 2_000,
      cgroupMode: "v2",
      memory: { currentBytes: 1, workingSetBytes: 1, limitBytes: 2, fraction: 0.5 },
      cpu: { percent: 10, throttledPercent: 0, cpuLimit: 4 },
      activity: { activeTasks: 1, queuedTasks: 1 },
      topProcesses: [],
      projectedMsToLimit: null,
      disk: {
        state: "critical",
        atMs: 1_796_216_573_000,
        fraction: 0.96,
        mounts: [
          {
            path: "/data/state",
            label: "state",
            totalBytes: 242 * 1024 ** 3,
            freeBytes: 10 * 1024 ** 3,
            fraction: 0.96,
          },
        ],
      },
    },
    openChatAtCritical: true,
  };
}

describe("installDiskHoldNotices", () => {
  beforeEach(() => {
    resetTurnBudgetForTests();
    configureTurnBudget({ budget: 4, reservedInteractive: 1 });
    hoisted.diskAlertCb = undefined;
    hoisted.warnings.length = 0;
  });

  afterEach(() => {
    resetTurnBudgetForTests();
  });

  it("notifies sender, target lead, and operator once per disk-critical episode when no disk alert fired", async () => {
    const append = vi.fn<typeof appendSystemEntryInSessionLane>(async () => ({ ok: true }));
    const notifyOperator = vi.fn(async () => undefined);
    const entries: Record<string, SessionEntry> = {
      [ROLLER]: {
        sessionId: "sess-roller",
        updatedAt: 1_796_216_570_000,
        displayName: "Roll 42 roller",
        label: "roller-42",
        reportsTo: OPS_LEAD,
      },
    };
    const unsub = installDiskHoldNotices({
      append,
      notifyOperator,
      resolveMainSessionKey: () => OPERATOR_MAIN,
      loadSessionEntry: (key) => ({ entry: entries[key] }),
    });

    try {
      setTurnBackgroundHold("disk-critical", "disk critical: free space is nearly exhausted");
      const first = acquireTurnSlot({
        class: "background",
        sessionKey: ROLLER,
        senderSessionKey: ARC_LEAD,
        lane: "subagent",
        runId: "run-1",
      });
      // Second turn to the same target from the same sender in the same episode must dedupe.
      const second = acquireTurnSlot({
        class: "background",
        sessionKey: ROLLER,
        senderSessionKey: ARC_LEAD,
        lane: "subagent",
        runId: "run-2",
      });
      await drainMicrotasks();

      const targets = append.mock.calls.map(([params]) => ({
        sessionKey: params.sessionKey,
        type: params.type,
        text: params.text,
      }));
      expect(targets.map((t) => t.sessionKey)).toEqual([ARC_LEAD, OPS_LEAD, OPERATOR_MAIN]);
      for (const call of append.mock.calls) {
        expect(call[0]).toMatchObject({ type: "resource-pressure" });
        expect(call[1]).toMatchObject({ allowWhileDraining: true });
      }
      expect(append.mock.calls[0]?.[0]?.text).toContain("Roll 42 roller");
      expect(append.mock.calls[0]?.[0]?.text).toContain("paused");
      expect(append.mock.calls[1]?.[0]?.text).toContain("Roll 42 roller");
      expect(append.mock.calls[2]?.[0]?.text).toContain("Background turns are paused");
      expect(notifyOperator).toHaveBeenCalledTimes(1);

      // Clearing the hold appends one recovery entry to the operator's main chat and lets turns run.
      setTurnBackgroundHold("disk-critical", null);
      await drainMicrotasks();
      expect(append).toHaveBeenCalledTimes(4);
      expect(append.mock.calls[3]?.[0]).toMatchObject({
        sessionKey: OPERATOR_MAIN,
        type: "resource-pressure",
        severity: "info",
      });
      expect(append.mock.calls[3]?.[0]?.text).toContain("resumed");

      (await first)();
      (await second)();
    } finally {
      unsub();
    }
  });

  it("does not double-alert the operator when onResourceDiskAlert already alerted for the episode", async () => {
    const append = vi.fn<typeof appendSystemEntryInSessionLane>(async () => ({ ok: true }));
    const notifyOperator = vi.fn(async () => undefined);
    const unsub = installDiskHoldNotices({
      append,
      notifyOperator,
      resolveMainSessionKey: () => OPERATOR_MAIN,
      loadSessionEntry: () => ({
        entry: { sessionId: "s1", updatedAt: 1, label: "roller-42", reportsTo: OPS_LEAD },
      }),
    });

    try {
      // Resource monitor emits onResourceDiskAlert right before setting the disk-critical hold.
      hoisted.diskAlertCb?.(criticalDiskAlert());
      setTurnBackgroundHold("disk-critical", "disk critical: free space is nearly exhausted");
      const held = acquireTurnSlot({
        class: "background",
        sessionKey: ROLLER,
        senderSessionKey: OPS_LEAD,
        lane: "subagent",
        runId: "run-1",
      });
      await drainMicrotasks();

      // Sender (= lead, deduped to one entry) is notified; operator is NOT double-notified.
      expect(append).toHaveBeenCalledTimes(1);
      expect(append.mock.calls[0]?.[0]?.sessionKey).toBe(OPS_LEAD);
      expect(notifyOperator).not.toHaveBeenCalled();

      setTurnBackgroundHold("disk-critical", null);
      await drainMicrotasks();
      (await held)();
    } finally {
      unsub();
    }
  });

  it("re-alerts on a second episode after the hold clears and re-enters", async () => {
    const append = vi.fn<typeof appendSystemEntryInSessionLane>(async () => ({ ok: true }));
    const notifyOperator = vi.fn(async () => undefined);
    const unsub = installDiskHoldNotices({
      append,
      notifyOperator,
      resolveMainSessionKey: () => OPERATOR_MAIN,
      loadSessionEntry: () => ({
        entry: { sessionId: "s1", updatedAt: 1, label: "roller-42", reportsTo: OPS_LEAD },
      }),
    });

    try {
      // Episode 1
      setTurnBackgroundHold("disk-critical", "disk critical: free space is nearly exhausted");
      const first = acquireTurnSlot({
        class: "background",
        sessionKey: ROLLER,
        senderSessionKey: OPS_LEAD,
        runId: "run-1",
      });
      await drainMicrotasks();
      expect(notifyOperator).toHaveBeenCalledTimes(1);
      setTurnBackgroundHold("disk-critical", null);
      await drainMicrotasks();
      (await first)();

      // Episode 2 (e.g. high -> critical re-entry)
      setTurnBackgroundHold("disk-critical", "disk critical: free space is nearly exhausted");
      const second = acquireTurnSlot({
        class: "background",
        sessionKey: ROLLER,
        senderSessionKey: OPS_LEAD,
        runId: "run-2",
      });
      await drainMicrotasks();
      expect(notifyOperator).toHaveBeenCalledTimes(2);
      setTurnBackgroundHold("disk-critical", null);
      await drainMicrotasks();
      (await second)();
    } finally {
      unsub();
    }
  });

  it("ignores non-disk holds such as operator pause", async () => {
    const append = vi.fn<typeof appendSystemEntryInSessionLane>(async () => ({ ok: true }));
    const notifyOperator = vi.fn(async () => undefined);
    const unsub = installDiskHoldNotices({
      append,
      notifyOperator,
      resolveMainSessionKey: () => OPERATOR_MAIN,
      loadSessionEntry: () => ({
        entry: { sessionId: "s1", updatedAt: 1, label: "roller-42", reportsTo: OPS_LEAD },
      }),
    });

    try {
      setTurnBackgroundHold("operator", "paused by the operator");
      const held = acquireTurnSlot({
        class: "background",
        sessionKey: ROLLER,
        senderSessionKey: OPS_LEAD,
        runId: "run-op",
      });
      await drainMicrotasks();
      expect(append).not.toHaveBeenCalled();
      expect(notifyOperator).not.toHaveBeenCalled();
      setTurnBackgroundHold("operator", null);
      (await held)();
    } finally {
      unsub();
    }
  });
});
