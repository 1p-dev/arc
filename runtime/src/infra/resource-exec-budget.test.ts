import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { EXEC_SCOPE_MEMORY_BUDGET_HIGH_HEADROOM_BYTES } from "./exec-systemd-scope.js";
import {
  EXEC_SMALL_COMMAND_ALLOWANCE_MIB,
  resolveExecScopeAdmissionEnvelope,
  applyExecNodeHeap,
  bindExecMemoryReservation,
  EXEC_MEMORY_RESERVATION_PENDING_TTL_MS,
  getExecMemoryReservationDiagnostics,
  releaseExecMemoryReservation,
  releaseExecMemoryReservationWhenSettled,
  reconcileExecMemoryReservations,
  reserveExecMemoryBudget,
  reserveExecMemoryBudgetWithWait,
  resetExecMemoryReservationsForTests,
  resolveExecMemoryAdmission,
  resolveExecMemoryConfig,
} from "./resource-exec-budget.js";
import { resolveMemoryCeiling } from "./resource-memory-ceiling.js";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

function decide(overrides: Partial<Parameters<typeof resolveExecMemoryAdmission>[0]> = {}) {
  return resolveExecMemoryAdmission({
    containerLimitBytes: 6 * GIB,
    containerWorkingSetBytes: 0.8 * GIB,
    activeReservedBytes: 0,
    ...overrides,
  });
}

afterEach(() => {
  resetExecMemoryReservationsForTests();
});

describe("exec memory admission", () => {
  it("grants one command 40% of the instance without a fixed ceiling", () => {
    const admission = decide();
    expect(admission.allowed).toBe(true);
    if (!admission.allowed || !admission.budget) {
      return;
    }
    expect(admission.budget.memoryLimitBytes).toBe(Math.floor(6 * GIB * 0.4));
    expect(admission.budget.nodeHeapMiB).toBe(Math.floor(admission.budget.memoryLimitBytes / MIB) - 256);
    expect(admission.budget.sampleMilliseconds).toBe(500);

    const large = decide({
      containerLimitBytes: 16 * GIB,
      containerWorkingSetBytes: 2 * GIB,
    });
    expect(large.allowed && large.budget?.memoryLimitBytes).toBe(Math.floor(16 * GIB * 0.4));
  });

  it("keeps all command reservations inside a 50% shared pool", () => {
    const firstLimit = Math.floor(6 * GIB * 0.4);
    const second = decide({ activeReservedBytes: firstLimit });
    expect(second.allowed && second.budget?.memoryLimitBytes).toBe(Math.floor(6 * GIB * 0.5) - firstLimit);

    const exhausted = decide({ activeReservedBytes: Math.floor(6 * GIB * 0.5) });
    expect(exhausted.allowed).toBe(false);
    if (!exhausted.allowed) {
      expect(exhausted.reason).toContain("Command not started");
      expect(exhausted.reason).toContain("protected exec budget");
      expect(exhausted.reason).toContain("not a report of free system memory");
      expect(exhausted.reason).toContain("other commands");
    }
  });

  describe("explicit memoryMiB cap (#99)", () => {
    // The tenant from #99 as admission saw it before the slab fix: 4 GiB,
    // 2816 MiB working set, 1 GiB reserve, so 256 MiB of headroom.
    const tenant = { containerLimitBytes: 4 * GIB, containerWorkingSetBytes: 2816 * MIB };

    it("refuses a standard command but says a smaller capped one fits", () => {
      const standard = decide(tenant);
      expect(standard.allowed).toBe(false);
      if (!standard.allowed) {
        expect(standard.availableBytes).toBe(256 * MIB);
        expect(standard.reason).toContain(
          "A command that fits in 256 MiB can start now with memoryMiB set to 256 or less.",
        );
      }
    });

    it("admits a capped command against its own size, not the 384 MiB floor", () => {
      const capped = decide({ ...tenant, requestedMemoryMiB: 240 });
      expect(capped.allowed).toBe(true);
      if (capped.allowed && capped.budget) {
        expect(capped.budget.memoryLimitBytes).toBe(240 * MIB);
        expect(capped.budget.nodeHeapMiB).toBe(128);
      }
      expect(decide({ ...tenant, requestedMemoryMiB: 300 }).allowed).toBe(false);
    });

    it("raises a cap below 128 MiB to the lightweight floor", () => {
      const tiny = decide({ ...tenant, requestedMemoryMiB: 64 });
      expect(tiny.allowed && tiny.budget?.memoryLimitBytes).toBe(128 * MIB);
    });

    it("refuses a cap above the per-command limit and names that limit", () => {
      const huge = decide({
        containerLimitBytes: 4 * GIB,
        containerWorkingSetBytes: 0.5 * GIB,
        requestedMemoryMiB: 2000,
      });
      expect(huge.allowed).toBe(false);
      if (!huge.allowed) {
        expect(huge.constraint).toBe("policy");
        expect(huge.reason).toContain("One command may reserve at most 1638 MiB on this instance");
        expect(huge.reason).toContain("memoryMiB set to 1638 or less");
      }
    });

    it("names the per-command limit when headroom also blocks an oversized cap", () => {
      const both = decide({ ...tenant, requestedMemoryMiB: 2000 });
      expect(!both.allowed && both.constraint).toBe("mixed");
      expect(!both.allowed && both.reason).toContain("one command may reserve at most 1638 MiB here");
      expect(!both.allowed && both.reason).toContain("memoryMiB set to 256 or less");
    });

    it("gives no capped-command hint when even 128 MiB does not fit", () => {
      const full = decide({ containerLimitBytes: 4 * GIB, containerWorkingSetBytes: 3000 * MIB });
      expect(!full.allowed && full.reason).not.toContain("memoryMiB");
    });
  });

  it("explains whether measured memory, reservations, or both blocked admission", () => {
    const measured = decide({ containerWorkingSetBytes: 5.5 * GIB });
    expect(!measured.allowed && measured.reason).toContain("Measured cgroup memory");
    expect(!measured.allowed && measured.constraint).toBe("measured-memory");

    const reservations = decide({ activeReservedBytes: Math.floor(6 * GIB * 0.5) });
    expect(!reservations.allowed && reservations.reason).toContain("Active protected-exec reservations");
    expect(!reservations.allowed && reservations.constraint).toBe("reservations");

    const both = decide({
      containerWorkingSetBytes: 5.5 * GIB,
      activeReservedBytes: Math.floor(6 * GIB * 0.5),
    });
    expect(!both.allowed && both.reason).toContain(
      "Both measured cgroup memory and active protected-exec reservations",
    );
    expect(!both.allowed && both.constraint).toBe("mixed");

    const policy = decide({
      cfg: {
        resources: { exec: { aggregateMemoryFraction: 0.1 } },
      } as unknown as PlayerOneConfig,
      containerLimitBytes: 2 * GIB,
      containerWorkingSetBytes: 0,
    });
    expect(!policy.allowed && policy.constraint).toBe("policy");
    // The pool (10% of 2 GiB) is the tighter limit here, and the note names it.
    expect(!policy.allowed && policy.reason).toContain(
      "One command may reserve at most 204 MiB on this instance under the configured protected-exec policy.",
    );
  });

  it("puts the numbers behind '0 MiB remains' in the refusal, per cause (#724)", () => {
    // Reservations: the whole 3072 MiB pool held. "0 MiB remains" is the
    // arithmetic, and the clause now shows it as such.
    const pool = decide({ activeReservedBytes: Math.floor(6 * GIB * 0.5) });
    expect(pool.allowed).toBe(false);
    if (!pool.allowed) {
      expect(pool.availableBytes).toBe(0);
      expect(pool.reason).toContain("0 MiB remains");
      expect(pool.reason).toContain("3072 MiB reserved of the 3072 MiB pool");
      expect(pool.reason).toContain("a command another chat started keeps its share until it exits");
      expect(pool.reason).toContain("resource_status with refresh: true");
      expect(pool.reason).toContain("heal-exec-reservation");
    }

    // Measured memory: the working set sits inside the reserve, so headroom
    // is zero with nothing reserved at all. A different action follows.
    const memory = decide({ containerWorkingSetBytes: 5.5 * GIB });
    expect(memory.allowed).toBe(false);
    if (!memory.allowed) {
      expect(memory.reason).toContain("working set 5632 MiB of the 6144 MiB this instance can use");
      expect(memory.reason).toContain("1536 MiB kept back for Arc itself");
      expect(memory.reason).toContain("real memory in use, not a reservation");
      expect(memory.reason).toContain("resource-guard");
      expect(memory.reason).not.toContain("heal-exec-reservation");
    }
  });

  it("names the holders when a reservation refusal comes from the shared pool (#724)", () => {
    const params = { containerLimitBytes: 6 * GIB, containerWorkingSetBytes: 0.8 * GIB };
    // Two commands from other chats: 2457 MiB then the 614 MiB remainder.
    const first = reserveExecMemoryBudget(params, { agentId: "main", sessionKey: "agent:main:aa:chat-one" });
    const second = reserveExecMemoryBudget(params, { agentId: "main", sessionKey: "agent:main:aa:chat-two" });
    expect(first.allowed && second.allowed).toBe(true);

    const refused = reserveExecMemoryBudget(
      { ...params, requestedMemoryMiB: 256 },
      { sessionKey: "agent:main:aa:mine" },
    );
    expect(refused.allowed).toBe(false);
    if (!refused.allowed) {
      expect(refused.reason).toContain("0 MiB remains");
      expect(refused.reason).toContain("256 MiB command minimum");
      expect(refused.reason).toContain("Held now: 2 reservation(s) totalling 3072 MiB");
      expect(refused.reason).toContain("agent main, session agent:main:aa:chat-one");
      expect(refused.reason).toContain("session agent:main:aa:chat-two");
      // Never the refusing caller's own key: it holds nothing.
      expect(refused.reason).not.toContain("agent:main:aa:mine");
    }

    // Control: a measured-memory refusal with nothing held carries no holder clause.
    resetExecMemoryReservationsForTests();
    const memory = reserveExecMemoryBudget({ containerLimitBytes: 4 * GIB, containerWorkingSetBytes: 3.8 * GIB });
    expect(!memory.allowed && memory.reason).not.toContain("Held now");
  });

  it("admits small commands while larger ones hold the whole pool, up to the allowance", () => {
    const params = { containerLimitBytes: 8 * GIB, containerWorkingSetBytes: 1 * GIB };
    // Four 1 GiB commands hold the 4 GiB pool.
    for (let index = 0; index < 4; index += 1) {
      expect(reserveExecMemoryBudget({ ...params, requestedMemoryMiB: 1024 }).allowed).toBe(true);
    }
    // Anything larger than the lightweight size still waits for the pool.
    expect(reserveExecMemoryBudget(params).allowed).toBe(false);
    expect(reserveExecMemoryBudget({ ...params, requestedMemoryMiB: 129 }).allowed).toBe(false);

    const small = { ...params, requestedMemoryMiB: 128 };
    const first = reserveExecMemoryBudget(small);
    expect(first.allowed && first.budget?.memoryLimitBytes).toBe(128 * MIB);
    expect(reserveExecMemoryBudget(small).allowed).toBe(true);
    // The allowance is spent: the next one waits like any other.
    const third = reserveExecMemoryBudget(small);
    expect(!third.allowed && third.constraint).toBe("reservations");
  });

  it("gives small commands no allowance when measured memory has no room", () => {
    const refused = decide({
      containerWorkingSetBytes: 4.5 * GIB,
      activeReservedBytes: Math.floor(6 * GIB * 0.5),
      requestedMemoryMiB: 128,
    });
    expect(refused.allowed).toBe(false);
    expect(!refused.allowed && refused.constraint).toBe("measured-memory");
  });

  it("keeps the allowance within the headroom the exec scope caps leave above the pool", () => {
    expect(EXEC_SMALL_COMMAND_ALLOWANCE_MIB * MIB).toBeLessThanOrEqual(EXEC_SCOPE_MEMORY_BUDGET_HIGH_HEADROOM_BYTES);
  });

  it("admits a second command within the protected pool on a 4 GiB instance", () => {
    const params = {
      containerLimitBytes: 4 * GIB,
      containerWorkingSetBytes: 0.8 * GIB,
    };
    const first = reserveExecMemoryBudget(params);
    expect(first.allowed && first.budget?.memoryLimitBytes).toBe(Math.floor(4 * GIB * 0.4));

    const second = reserveExecMemoryBudget(params);
    expect(second.allowed && second.budget?.memoryLimitBytes).toBe(
      Math.floor(4 * GIB * 0.5) - Math.floor(4 * GIB * 0.4),
    );
    expect(second.allowed && second.budget?.nodeHeapMiB).toBe(153);

    const exhausted = reserveExecMemoryBudget(params);
    expect(exhausted.allowed).toBe(false);
  });

  it("admits an explicitly capped lightweight command below the standard floor", () => {
    const workingSetBytes = 2.7 * GIB;
    const standard = decide({
      containerLimitBytes: 4 * GIB,
      containerWorkingSetBytes: workingSetBytes,
    });
    expect(standard.allowed).toBe(false);
    expect(!standard.allowed && standard.minimumBytes).toBe(384 * MIB);

    const lightweight = decide({
      containerLimitBytes: 4 * GIB,
      containerWorkingSetBytes: workingSetBytes,
      requestedMemoryMiB: 128,
    });
    expect(lightweight.allowed && lightweight.budget).toMatchObject({
      memoryLimitBytes: 128 * MIB,
      nodeHeapMiB: 128,
    });
  });

  it("keeps the platform reserve authoritative for lightweight commands", () => {
    const admission = decide({
      containerLimitBytes: 4 * GIB,
      containerWorkingSetBytes: 3 * GIB,
      requestedMemoryMiB: 128,
    });
    expect(admission.allowed).toBe(false);
    expect(!admission.allowed && admission.constraint).toBe("measured-memory");
    expect(!admission.allowed && admission.minimumBytes).toBe(128 * MIB);
    expect(!admission.allowed && admission.reason).toContain("128 MiB command minimum");
    expect(!admission.allowed && admission.reason).not.toContain("384 MiB command minimum");
  });

  it("reserves 25% or 1 GiB for Arc and never inflates unsafe headroom to the floor", () => {
    const exactFloor = decide({ containerWorkingSetBytes: 4 * GIB });
    expect(exactFloor.allowed && exactFloor.budget?.memoryLimitBytes).toBe(512 * MIB);

    const tooBusy = decide({ containerWorkingSetBytes: 4.2 * GIB });
    expect(tooBusy.allowed).toBe(false);

    const small = decide({
      containerLimitBytes: 2 * GIB,
      containerWorkingSetBytes: 0.8 * GIB,
    });
    expect(small.allowed).toBe(false);
  });

  it("fails open without real cgroup readings and supports a kill switch", () => {
    expect(decide({ containerLimitBytes: null })).toEqual({ allowed: true, budget: null });
    expect(decide({ containerWorkingSetBytes: null })).toEqual({ allowed: true, budget: null });
    const cfg = { resources: { exec: { enabled: false } } } as unknown as PlayerOneConfig;
    expect(decide({ cfg })).toEqual({ allowed: true, budget: null });
  });

  it("supports explicit operator caps without imposing one by default", () => {
    const cfg = {
      resources: {
        exec: {
          memoryFraction: 0.45,
          aggregateMemoryFraction: 0.6,
          reserveFraction: 0.2,
          minReserveMiB: 512,
          minMemoryMiB: 256,
          maxMemoryMiB: 2048,
          nodeHeapMiB: 1600,
          sampleMilliseconds: 250,
        },
      },
    } as unknown as PlayerOneConfig;
    expect(resolveExecMemoryConfig(cfg)).toMatchObject({
      memoryFraction: 0.45,
      aggregateMemoryFraction: 0.6,
      reserveFraction: 0.2,
      minReserveMiB: 512,
      minMemoryMiB: 256,
      maxMemoryMiB: 2048,
      nodeHeapMiB: 1600,
      sampleMilliseconds: 250,
    });
    const admission = decide({ cfg });
    expect(admission.allowed && admission.budget).toMatchObject({
      memoryLimitBytes: 2048 * MIB,
      nodeHeapMiB: 1600,
      sampleMilliseconds: 250,
    });
    expect(resolveExecMemoryConfig(undefined).maxMemoryMiB).toBeNull();
    expect(resolveExecMemoryConfig(undefined).nodeHeapMiB).toBeNull();
  });

  it("reserves synchronously and releases capacity when a command ends", () => {
    const params = {
      containerLimitBytes: 6 * GIB,
      containerWorkingSetBytes: 0.8 * GIB,
    };
    const first = reserveExecMemoryBudget(params);
    expect(first.allowed && first.reservationId).toBeTruthy();
    const second = reserveExecMemoryBudget(params);
    expect(second.allowed && second.budget?.memoryLimitBytes).toBeLessThan(GIB);

    if (first.allowed && first.reservationId) {
      releaseExecMemoryReservation(first.reservationId);
    }
    const third = reserveExecMemoryBudget(params);
    expect(third.allowed && third.budget?.memoryLimitBytes).toBeGreaterThan(2 * GIB);
  });

  it("records bounded ownership diagnostics without command content", () => {
    const admission = reserveExecMemoryBudget(
      {
        containerLimitBytes: 6 * GIB,
        containerWorkingSetBytes: 0.8 * GIB,
      },
      {
        agentId: `agent-${"x".repeat(200)}`,
        sessionKey: "agent:worker:session",
      },
    );
    expect(admission.allowed && admission.reservationId).toBeTruthy();

    const diagnostics = getExecMemoryReservationDiagnostics({ nowMs: Date.now() });
    expect(diagnostics).toMatchObject({
      reservationCount: 1,
      activeReservedBytes: Math.floor(2.4 * GIB),
    });
    expect(diagnostics.reservations[0]).toMatchObject({
      state: "pending",
      owner: { sessionKey: "agent:worker:session" },
    });
    expect(diagnostics.reservations[0]?.owner.agentId?.length).toBeLessThanOrEqual(160);
    expect(JSON.stringify(diagnostics)).not.toContain("command");
  });

  it("releases normal, aborted and failed reservations when the process settles", async () => {
    const params = {
      containerLimitBytes: 6 * GIB,
      containerWorkingSetBytes: 0.8 * GIB,
    };
    const normal = reserveExecMemoryBudget(params);
    const aborted = reserveExecMemoryBudget(params);
    expect(normal.allowed && normal.reservationId).toBeTruthy();
    expect(aborted.allowed && aborted.reservationId).toBeTruthy();

    if (normal.allowed) {
      releaseExecMemoryReservationWhenSettled(normal.reservationId, Promise.resolve());
    }
    if (aborted.allowed) {
      releaseExecMemoryReservationWhenSettled(aborted.reservationId, Promise.resolve("aborted"));
    }
    await Promise.resolve();
    expect(getExecMemoryReservationDiagnostics({ nowMs: Date.now() }).reservationCount).toBe(0);

    const failed = reserveExecMemoryBudget(params);
    if (failed.allowed) {
      const processFailure = Promise.reject(new Error("process failed"));
      releaseExecMemoryReservationWhenSettled(failed.reservationId, processFailure);
      await expect(processFailure).rejects.toThrow("process failed");
      await Promise.resolve();
    }
    expect(getExecMemoryReservationDiagnostics({ nowMs: Date.now() }).reservationCount).toBe(0);
  });

  it("does not create a reservation for a rejected execution", () => {
    const params = {
      containerLimitBytes: 4 * GIB,
      containerWorkingSetBytes: 0.8 * GIB,
    };
    reserveExecMemoryBudget(params);
    reserveExecMemoryBudget(params);
    const rejected = reserveExecMemoryBudget(params);
    expect(rejected.allowed).toBe(false);
    expect(getExecMemoryReservationDiagnostics({ nowMs: Date.now() }).reservationCount).toBe(2);
  });

  it("waits for transient reservation contention and admits without retrying a command", async () => {
    const params = {
      containerLimitBytes: 4 * GIB,
      containerWorkingSetBytes: 0.8 * GIB,
    };
    const first = reserveExecMemoryBudget(params);
    const second = reserveExecMemoryBudget(params);
    if (!first.allowed || !second.allowed) {
      throw new Error("expected two test reservations");
    }

    let reads = 0;
    const pending = reserveExecMemoryBudgetWithWait({
      readAdmissionInput: () => {
        reads += 1;
        return params;
      },
      maxWaitMs: 1_000,
    });
    await Promise.resolve();
    expect(reads).toBe(1);

    releaseExecMemoryReservation(first.reservationId);
    const admission = await pending;
    expect(admission.allowed).toBe(true);
    expect(admission.allowed && admission.waitedMs).toBeTypeOf("number");
    expect(reads).toBe(2);
    expect(getExecMemoryReservationDiagnostics({ nowMs: Date.now() }).reservationCount).toBe(2);
  });

  it("re-samples measured memory after reservation capacity changes", async () => {
    const base = {
      containerLimitBytes: 4 * GIB,
      containerWorkingSetBytes: 0.8 * GIB,
    };
    const first = reserveExecMemoryBudget(base);
    const second = reserveExecMemoryBudget(base);
    if (!first.allowed || !second.allowed) {
      throw new Error("expected two test reservations");
    }

    let workingSetBytes = base.containerWorkingSetBytes;
    const pending = reserveExecMemoryBudgetWithWait({
      readAdmissionInput: () => ({ ...base, containerWorkingSetBytes: workingSetBytes }),
      maxWaitMs: 1_000,
    });
    await Promise.resolve();
    workingSetBytes = 3.8 * GIB;
    releaseExecMemoryReservation(first.reservationId);

    const admission = await pending;
    expect(admission.allowed).toBe(false);
    expect(!admission.allowed && admission.constraint).toBe("measured-memory");
  });

  it("bounds reservation waiting and explains why a later status can differ", async () => {
    vi.useFakeTimers();
    try {
      const params = {
        containerLimitBytes: 4 * GIB,
        containerWorkingSetBytes: 0.8 * GIB,
      };
      reserveExecMemoryBudget(params);
      reserveExecMemoryBudget(params);
      const pending = reserveExecMemoryBudgetWithWait({
        readAdmissionInput: () => params,
        maxWaitMs: 100,
      });

      await vi.advanceTimersByTimeAsync(100);
      const admission = await pending;
      expect(admission.allowed).toBe(false);
      if (!admission.allowed) {
        expect(admission.constraint).toBe("reservations");
        expect(admission.waitedMs).toBe(100);
        expect(admission.reason).toContain("waited up to 100 ms");
        expect(admission.reason).toContain("later resource status");
        expect(admission.reason).toContain("command was never started");
        expect(admission.reason).toContain("Do not immediately repeat");
      }
      expect(getExecMemoryReservationDiagnostics({ nowMs: Date.now() }).reservationCount).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels reservation waiting without starting or reserving a command", async () => {
    const params = {
      containerLimitBytes: 4 * GIB,
      containerWorkingSetBytes: 0.8 * GIB,
    };
    reserveExecMemoryBudget(params);
    reserveExecMemoryBudget(params);
    const controller = new AbortController();
    const pending = reserveExecMemoryBudgetWithWait({
      readAdmissionInput: () => params,
      signal: controller.signal,
      maxWaitMs: 1_000,
    });
    controller.abort();

    const admission = await pending;
    expect(admission.allowed).toBe(false);
    expect(!admission.allowed && admission.constraint).toBe("cancelled");
    expect(getExecMemoryReservationDiagnostics({ nowMs: Date.now() }).reservationCount).toBe(2);
  });

  it("does not wait when measured memory rather than reservations blocks admission", async () => {
    let reads = 0;
    const admission = await reserveExecMemoryBudgetWithWait({
      readAdmissionInput: () => {
        reads += 1;
        return {
          containerLimitBytes: 4 * GIB,
          containerWorkingSetBytes: 3.8 * GIB,
        };
      },
      maxWaitMs: 1_000,
    });
    expect(admission.allowed).toBe(false);
    expect(!admission.allowed && admission.constraint).toBe("measured-memory");
    expect(reads).toBe(1);
  });

  it("reconciles settled, orphaned and expired-unbound reservations deterministically", () => {
    const params = {
      cfg: { resources: { exec: { memoryFraction: 0.1 } } } as unknown as PlayerOneConfig,
      containerLimitBytes: 6 * GIB,
      containerWorkingSetBytes: 0.8 * GIB,
    };
    const settled = reserveExecMemoryBudget(params);
    const orphaned = reserveExecMemoryBudget(params);
    const invalid = reserveExecMemoryBudget(params);
    if (!settled.allowed || !orphaned.allowed || !invalid.allowed) {
      throw new Error("expected three test reservations");
    }
    bindExecMemoryReservation(settled.reservationId, { runId: "settled-run", pid: 101 });
    bindExecMemoryReservation(orphaned.reservationId, { runId: "orphaned-run", pid: 102 });

    const createdAtMs = getExecMemoryReservationDiagnostics({
      nowMs: Date.now(),
      getRunRecord: (runId) => (runId === "settled-run" || runId === "orphaned-run" ? { state: "running" } : undefined),
      isProcessAlive: () => true,
    }).reservations.find((reservation) => reservation.reservationId === invalid.reservationId)?.createdAtMs;
    expect(createdAtMs).toBeTypeOf("number");
    const result = reconcileExecMemoryReservations({
      nowMs: (createdAtMs ?? 0) + EXEC_MEMORY_RESERVATION_PENDING_TTL_MS,
      getRunRecord: (runId) => (runId === "settled-run" ? { state: "exited" } : undefined),
      isProcessAlive: (pid) => pid === 101,
    });
    expect(result.released).toEqual(
      expect.arrayContaining([
        { reservationId: settled.reservationId, reason: "settled" },
        { reservationId: orphaned.reservationId, reason: "orphaned" },
        { reservationId: invalid.reservationId, reason: "invalid" },
      ]),
    );
    expect(getExecMemoryReservationDiagnostics({ nowMs: Date.now() }).reservationCount).toBe(0);
  });
});

describe("exec Node heap", () => {
  it("replaces the gateway heap while preserving unrelated Node options", () => {
    const env = { NODE_OPTIONS: "--trace-warnings --max-old-space-size=2400" };
    applyExecNodeHeap(env, 1536);
    expect(env.NODE_OPTIONS).toBe("--trace-warnings --max-old-space-size=1536");
  });
});

/**
 * The exec half of the eviction (fix-memory-eviction-195). None of the
 * fractions below move: 40% per command, a 50% shared pool, the greater of
 * 25% or 1 GiB retained, a 384 MiB floor. What moves is the ceiling they are
 * applied to, because 40% of a limit the node cannot honour is a command the
 * node cannot hold, and the refusal these fractions exist to produce never
 * happens.
 */
describe("exec admission against the effective ceiling", () => {
  const tenant = (params: { workingSetMiB: number; nodeAvailableMiB: number }) =>
    resolveMemoryCeiling({
      limitBytes: 6144 * MIB,
      workingSetBytes: params.workingSetMiB * MIB,
      nodeTotalBytes: 7747 * MIB,
      nodeAvailableBytes: params.nodeAvailableMiB * MIB,
      requestBytes: 1536 * MIB,
    });

  it("caps a command to what the node can hold, not to 40% of a limit it cannot", () => {
    const workingSetBytes = 1536 * MIB;
    const ceiling = tenant({ workingSetMiB: 1536, nodeAvailableMiB: 4123 });
    const onTheLimit = decide({ containerLimitBytes: 6144 * MIB, containerWorkingSetBytes: workingSetBytes });
    const onTheCeiling = decide({
      containerLimitBytes: ceiling.ceilingBytes,
      containerWorkingSetBytes: workingSetBytes,
    });
    expect(onTheLimit.allowed).toBe(true);
    expect(onTheCeiling.allowed).toBe(true);
    if (!onTheLimit.allowed || !onTheLimit.budget || !onTheCeiling.allowed || !onTheCeiling.budget) {
      return;
    }
    expect(Math.round(onTheLimit.budget.memoryLimitBytes / MIB)).toBe(2458);
    expect(Math.round(onTheCeiling.budget.memoryLimitBytes / MIB)).toBe(2161);
    // Still generous enough for the compiler work the 40% policy exists to
    // allow: this is a smaller ceiling, not a smaller policy.
    expect(onTheCeiling.budget.memoryLimitBytes).toBeGreaterThan(2 * GIB);
  });

  it("refuses on a node that has no room, where the nominal limit would admit 1.5 GiB", () => {
    // A co-tenant has taken the node down to 1000 MiB available. The limit
    // says there are gigabytes to spare; the machine says there are not.
    const workingSetBytes = 3000 * MIB;
    const ceiling = tenant({ workingSetMiB: 3000, nodeAvailableMiB: 1000 });
    const onTheLimit = decide({ containerLimitBytes: 6144 * MIB, containerWorkingSetBytes: workingSetBytes });
    const onTheCeiling = decide({
      containerLimitBytes: ceiling.ceilingBytes,
      containerWorkingSetBytes: workingSetBytes,
    });
    expect(onTheLimit.allowed).toBe(true);
    expect(onTheLimit.allowed && onTheLimit.budget ? onTheLimit.budget.memoryLimitBytes : 0).toBeGreaterThan(1.5 * GIB);
    expect(onTheCeiling.allowed).toBe(false);
    if (onTheCeiling.allowed) {
      return;
    }
    expect(onTheCeiling.constraint).toBe("measured-memory");
    expect(onTheCeiling.reason).toContain("protected");
  });

  it("is byte-identical on an install whose node can honour the limit", () => {
    const workingSetBytes = 0.8 * GIB;
    const ceiling = resolveMemoryCeiling({
      limitBytes: 6 * GIB,
      workingSetBytes,
      nodeTotalBytes: 32 * GIB,
      nodeAvailableBytes: 20 * GIB,
      requestBytes: 2 * GIB,
    });
    expect(ceiling.ceilingBytes).toBe(6 * GIB);
    const onTheCeiling = decide({
      containerLimitBytes: ceiling.ceilingBytes,
      containerWorkingSetBytes: workingSetBytes,
    });
    const onTheLimit = decide({ containerWorkingSetBytes: workingSetBytes });
    expect(onTheCeiling).toEqual(onTheLimit);
  });
});

describe("resolveExecScopeAdmissionEnvelope (exec scope caps)", () => {
  it("is admission's own pool and per-command limit at the gateway's limit", () => {
    const cfg = { resources: { exec: { maxMemoryMiB: 1024 } } } as PlayerOneConfig;
    const envelope = resolveExecScopeAdmissionEnvelope({ cfg, limitBytes: 8 * GIB, totalMemoryBytes: 32 * GIB });
    expect(envelope).toEqual({ aggregatePoolBytes: 4 * GIB, perCommandLimitBytes: 1024 * MIB });
    // Admission at the same ceiling never admits above it.
    const admission = resolveExecMemoryAdmission({
      cfg,
      containerLimitBytes: 8 * GIB,
      containerWorkingSetBytes: 0,
      activeReservedBytes: 0,
    });
    expect(admission.allowed && admission.budget?.memoryLimitBytes).toBe(1024 * MIB);
  });

  it("uses host RAM when the gateway has no cgroup limit, and the smaller of the two", () => {
    expect(resolveExecScopeAdmissionEnvelope({ limitBytes: null, totalMemoryBytes: 16 * GIB })).toEqual({
      aggregatePoolBytes: 8 * GIB,
      perCommandLimitBytes: Math.floor(16 * GIB * 0.4),
    });
    expect(
      resolveExecScopeAdmissionEnvelope({ limitBytes: 64 * GIB, totalMemoryBytes: 16 * GIB })?.aggregatePoolBytes,
    ).toBe(8 * GIB);
    expect(resolveExecScopeAdmissionEnvelope({ limitBytes: null, totalMemoryBytes: 0 })).toBeNull();
  });
});
