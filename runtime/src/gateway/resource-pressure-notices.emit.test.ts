import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GovernorPostureChangeEvent } from "../infra/resource-governor.js";
import type { ResourceDiskAlertEvent, ResourcePressureAlertEvent } from "../infra/resource-monitor.js";

// What this file pins: the resource notices no longer carry a transcript write
// on the emitter's own stack.
//
// All three subscribers are invoked SYNCHRONOUSLY -- the memory and disk ones
// from inside the resource monitor's sampling tick, the governor one from
// inside the load governor's reconcile, which that same tick calls. Before this
// lane each of them called `appendSystemEntry`, which loads and parses the
// whole target transcript synchronously. On the 0.3.194 tenant that produced
// one 10628 ms `[event-loop] blocked` warning covering both writes, 19 of 199
// timed-out readiness samples and a kubelet readiness failure, with four
// concurrent turns as bystanders.
//
// So the property under test is not "the notice is written" -- it still is --
// but "the emit returns without waiting for the write".

const hoisted = vi.hoisted(() => ({
  captured: {} as {
    alert?: (event: ResourcePressureAlertEvent) => void;
    disk?: (event: ResourceDiskAlertEvent) => void;
    posture?: (event: GovernorPostureChangeEvent) => void;
  },
  warnings: [] as string[],
}));

vi.mock("../infra/resource-monitor.js", () => ({
  onResourcePressureAlert: (cb: (event: ResourcePressureAlertEvent) => void) => {
    hoisted.captured.alert = cb;
    return () => {
      hoisted.captured.alert = undefined;
    };
  },
  onResourceDiskAlert: (cb: (event: ResourceDiskAlertEvent) => void) => {
    hoisted.captured.disk = cb;
    return () => {
      hoisted.captured.disk = undefined;
    };
  },
}));

vi.mock("../infra/resource-governor.js", () => ({
  onGovernorPostureChange: (cb: (event: GovernorPostureChangeEvent) => void) => {
    hoisted.captured.posture = cb;
    return () => {
      hoisted.captured.posture = undefined;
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

const { installResourceDiskNotices, installResourceGovernorNotices, installResourcePressureNotices } =
  await import("./resource-pressure-notices.js");

const GIB = 1024 ** 3;
const SESSION_KEY = "agent:main:notice";

function snapshot() {
  return {
    v: 1,
    atMs: 1_000,
    memory: { usedBytes: 3 * GIB, limitBytes: 6 * GIB, fraction: 0.5, source: "cgroup" },
    topProcesses: [],
    activity: { activeTasks: 0, queuedTasks: 0 },
  } as unknown as ResourcePressureAlertEvent["snapshot"];
}

function pressureEvent(): ResourcePressureAlertEvent {
  return {
    action: { kind: "notify", level: "elevated", tier: "normal", episodeId: 1 },
    snapshot: snapshot(),
    openChatAtCritical: false,
  } as unknown as ResourcePressureAlertEvent;
}

function diskEvent(): ResourceDiskAlertEvent {
  return {
    action: { kind: "notify", level: "elevated", tier: "normal", episodeId: 1 },
    snapshot: snapshot(),
    openChatAtCritical: false,
  } as unknown as ResourceDiskAlertEvent;
}

function postureEvent(): GovernorPostureChangeEvent {
  return {
    atMs: 1_000,
    posture: "conserve",
    previous: "normal",
    pressureState: "elevated",
    mode: "enforce",
    stale: false,
    cause: "pressure",
    snapshot: snapshot(),
    restrictions: [],
  } as unknown as GovernorPostureChangeEvent;
}

type AppendResult = { ok: boolean; error?: string };

/** A write that has not finished yet, settled by hand. */
function pendingAppend() {
  let settle: ((result: AppendResult) => void) | undefined;
  const append = vi.fn((_params: unknown, _options?: unknown) => {
    return new Promise<AppendResult>((resolve) => {
      settle = resolve;
    });
  });
  return { append, settle: (result: AppendResult) => settle?.(result) };
}

/** Let the `.then`/`.catch` chain hung off the emit run to completion. */
async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
  }
}

const installers = [
  {
    name: "pressure",
    install: installResourcePressureNotices as (deps: {
      append?: unknown;
      resolveSessionKey?: () => string;
    }) => () => void,
    emit: () => hoisted.captured.alert?.(pressureEvent()),
    warning: "pressure notice",
    rollupKey: "resource:pressure",
  },
  {
    name: "disk",
    install: installResourceDiskNotices as (deps: { append?: unknown; resolveSessionKey?: () => string }) => () => void,
    emit: () => hoisted.captured.disk?.(diskEvent()),
    warning: "disk notice",
    rollupKey: "resource:disk",
  },
  {
    name: "governor",
    install: installResourceGovernorNotices as (deps: {
      append?: unknown;
      resolveSessionKey?: () => string;
    }) => () => void,
    emit: () => hoisted.captured.posture?.(postureEvent()),
    warning: "governor notice",
    rollupKey: "resource:governor",
  },
] as const;

describe("resource notice subscribers", () => {
  beforeEach(() => {
    hoisted.warnings.length = 0;
  });

  for (const subject of installers) {
    describe(subject.name, () => {
      it("returns from the emit without waiting for the transcript write", async () => {
        const writer = pendingAppend();
        const unsub = subject.install({ append: writer.append, resolveSessionKey: () => SESSION_KEY });
        try {
          subject.emit();
          // The write was started and is still in flight: the emitter -- a
          // monitor tick, or a governor reconcile inside one -- has already
          // returned. That is the whole of the fix.
          expect(writer.append).toHaveBeenCalledTimes(1);
          writer.settle({ ok: true });
          await drainMicrotasks();
          expect(hoisted.warnings).toEqual([]);
        } finally {
          unsub();
        }
      });

      it("still writes the notice, to the main session, under its own rollup key", async () => {
        const writer = pendingAppend();
        const unsub = subject.install({ append: writer.append, resolveSessionKey: () => SESSION_KEY });
        try {
          subject.emit();
          writer.settle({ ok: true });
          await drainMicrotasks();
          const params = writer.append.mock.calls[0]?.[0] as {
            sessionKey?: string;
            type?: string;
            rollupKey?: string;
            text?: string;
            idempotencyKey?: string;
          };
          expect(params).toMatchObject({
            sessionKey: SESSION_KEY,
            type: "resource-pressure",
            rollupKey: subject.rollupKey,
          });
          expect(params.text ?? "").not.toBe("");
          // Salted with the sample timestamp, never a per-boot counter.
          expect(params.idempotencyKey ?? "").toContain("1000");
        } finally {
          unsub();
        }
      });

      it("writes even while the runtime is draining", async () => {
        // These notices exist BECAUSE of the drain in the case that matters --
        // a restart under memory pressure -- and the direct writer they
        // replace was never subject to the lane's drain refusal.
        const writer = pendingAppend();
        const unsub = subject.install({ append: writer.append, resolveSessionKey: () => SESSION_KEY });
        try {
          subject.emit();
          expect(writer.append.mock.calls[0]?.[1]).toMatchObject({ allowWhileDraining: true });
          writer.settle({ ok: true });
          await drainMicrotasks();
        } finally {
          unsub();
        }
      });

      it("logs a refused write instead of letting it vanish", async () => {
        const writer = pendingAppend();
        const unsub = subject.install({ append: writer.append, resolveSessionKey: () => SESSION_KEY });
        try {
          subject.emit();
          writer.settle({ ok: false, error: "transcript file not found" });
          await drainMicrotasks();
          expect(hoisted.warnings.join("\n")).toContain(`${subject.warning} not written: transcript file not found`);
        } finally {
          unsub();
        }
      });

      it("survives a write that rejects, and never lets it escape the emit", async () => {
        const append = vi.fn(() => Promise.reject(new Error("lane refused")));
        const unsub = subject.install({ append, resolveSessionKey: () => SESSION_KEY });
        try {
          expect(() => subject.emit()).not.toThrow();
          await drainMicrotasks();
          expect(hoisted.warnings.join("\n")).toContain(`${subject.warning} failed`);
        } finally {
          unsub();
        }
      });

      it("survives a writer that throws synchronously", async () => {
        const append = vi.fn(() => {
          throw new Error("resolve failed");
        });
        const unsub = subject.install({ append, resolveSessionKey: () => SESSION_KEY });
        try {
          expect(() => subject.emit()).not.toThrow();
          expect(hoisted.warnings.join("\n")).toContain(`${subject.warning} failed`);
        } finally {
          unsub();
        }
      });
    });
  }
});
