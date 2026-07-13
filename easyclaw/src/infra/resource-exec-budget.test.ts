import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  applyExecNodeHeap,
  releaseExecMemoryReservation,
  reserveExecMemoryBudget,
  resetExecMemoryReservationsForTests,
  resolveExecMemoryAdmission,
  resolveExecMemoryConfig,
} from "./resource-exec-budget.js";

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
    expect(admission.budget.nodeHeapMiB).toBe(
      Math.floor(admission.budget.memoryLimitBytes / MIB) - 256,
    );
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
    expect(second.allowed && second.budget?.memoryLimitBytes).toBe(
      Math.floor(6 * GIB * 0.5) - firstLimit,
    );

    const exhausted = decide({ activeReservedBytes: Math.floor(6 * GIB * 0.5) });
    expect(exhausted.allowed).toBe(false);
    if (!exhausted.allowed) {
      expect(exhausted.reason).toContain("Command not started");
      expect(exhausted.reason).toContain("protected exec budget");
      expect(exhausted.reason).toContain("not a report of free system memory");
      expect(exhausted.reason).toContain("other commands");
    }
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

  it("reserves 25% or 1 GiB for Easy and never inflates unsafe headroom to the floor", () => {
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
    const cfg = { resources: { exec: { enabled: false } } } as unknown as OpenClawConfig;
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
    } as unknown as OpenClawConfig;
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
});

describe("exec Node heap", () => {
  it("replaces the gateway heap while preserving unrelated Node options", () => {
    const env = { NODE_OPTIONS: "--trace-warnings --max-old-space-size=2400" };
    applyExecNodeHeap(env, 1536);
    expect(env.NODE_OPTIONS).toBe("--trace-warnings --max-old-space-size=1536");
  });
});
