import { describe, expect, it } from "vitest";
import {
  describeMemoryCeiling,
  NODE_AVAILABLE_HEADROOM_MIB,
  resolveMemoryCeiling,
  type MemoryCeilingInput,
} from "./resource-memory-ceiling.js";
import { DEFAULT_PRESSURE_THRESHOLDS, levelForFraction } from "./resource-pressure.js";

/**
 * The ceiling is what this instance can actually have. Exec admission works to
 * it now; the pressure fraction keeps dividing by the nominal cgroup limit
 * until a soak has run (see `resource-memory-ceiling.ts`), so the cases below
 * that compute a fraction are describing the ceiling's own arithmetic and what
 * the reported figure would become, not what the tracker does today.
 *
 * Every case is a real shape: the tenant that was evicted at a reported 0.40
 * (fix-memory-eviction-195), the #185 evidence snapshot that must not move,
 * and the ordinary install whose numbers must not move either.
 */

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/** Tenant 1a2b3c4e, the shape the eviction happened in. */
const TENANT = {
  limitMiB: 6144, // container limit, larger than the node can honour
  nodeTotalMiB: 7747, // node capacity 7933248 KiB
  requestMiB: 1536,
  idleWorkingSetMiB: 1536,
  burstWorkingSetMiB: 4300,
  availableBeforeBurstMiB: 4123,
  availableAtBurstMiB: 1201,
  availableAtEvictionMiB: 208, // the kubelet fired here, against its 250 MiB threshold
};

function input(over: Partial<MemoryCeilingInput> = {}): MemoryCeilingInput {
  return {
    limitBytes: 4 * GIB,
    workingSetBytes: GIB,
    nodeTotalBytes: 16 * GIB,
    nodeAvailableBytes: 8 * GIB,
    requestBytes: null,
    ...over,
  };
}

function tenant(over: Partial<MemoryCeilingInput> = {}): MemoryCeilingInput {
  return input({
    limitBytes: TENANT.limitMiB * MIB,
    nodeTotalBytes: TENANT.nodeTotalMiB * MIB,
    workingSetBytes: TENANT.idleWorkingSetMiB * MIB,
    nodeAvailableBytes: TENANT.availableBeforeBurstMiB * MIB,
    requestBytes: TENANT.requestMiB * MIB,
    ...over,
  });
}

function fraction(c: { ceilingBytes: number | null }, workingSetBytes: number): number | null {
  return c.ceilingBytes && c.ceilingBytes > 0 ? workingSetBytes / c.ceilingBytes : null;
}

describe("resolveMemoryCeiling: an install the node can honour is untouched", () => {
  it("is the cgroup limit, to the byte, when the node has room to spare", () => {
    const resolved = resolveMemoryCeiling(input());
    expect(resolved.ceilingBytes).toBe(4 * GIB);
    expect(resolved.boundBy).toBe("limit");
    // The pin the whole change rests on: same inputs, same fraction as today.
    expect(fraction(resolved, GIB)).toBe(GIB / (4 * GIB));
  });

  it("has no ceiling at all where the cgroup has no limit, exactly as today", () => {
    const resolved = resolveMemoryCeiling(input({ limitBytes: null }));
    expect(resolved.ceilingBytes).toBeNull();
    expect(resolved.boundBy).toBe("none");
    expect(fraction(resolved, GIB)).toBeNull();
  });

  it("ignores /proc/meminfo when it is the container's own view (lxcfs)", () => {
    // With lxcfs mounted, MemTotal IS the cgroup limit and MemAvailable is
    // limit minus usage. Believing it would drop every ceiling to just under
    // the limit on every such host, for no node reason at all.
    const resolved = resolveMemoryCeiling(input({ nodeTotalBytes: 4 * GIB, nodeAvailableBytes: 3 * GIB }));
    expect(resolved.ceilingBytes).toBe(4 * GIB);
    expect(resolved.boundBy).toBe("limit");
    expect(resolved.nodeCeilingBytes).toBeNull();
  });

  it("ignores an unreadable /proc/meminfo rather than guessing", () => {
    const resolved = resolveMemoryCeiling(input({ nodeTotalBytes: null, nodeAvailableBytes: null }));
    expect(resolved.ceilingBytes).toBe(4 * GIB);
    expect(resolved.boundBy).toBe("limit");
  });

  it("does not raise the ceiling above the limit when the node is roomy", () => {
    const resolved = resolveMemoryCeiling(input({ nodeAvailableBytes: 15 * GIB }));
    expect(resolved.ceilingBytes).toBe(4 * GIB);
  });

  it("leaves the #185 evidence snapshot reading 31%", () => {
    // anon 982 MiB + shmem 18, file 1228, of a 4096 MiB limit: working set
    // 1280 MiB. Phantom pressure came from moving this number; the ceiling
    // must not move it back.
    const workingSetBytes = 1280 * MIB;
    const resolved = resolveMemoryCeiling(
      input({ limitBytes: 4096 * MIB, workingSetBytes, nodeAvailableBytes: 8 * GIB }),
    );
    expect(resolved.ceilingBytes).toBe(4096 * MIB);
    expect(fraction(resolved, workingSetBytes)).toBeCloseTo(0.3125, 4);
    expect(levelForFraction(fraction(resolved, workingSetBytes) ?? 1, DEFAULT_PRESSURE_THRESHOLDS)).toBe("ok");
  });
});

describe("resolveMemoryCeiling: a limit the node cannot honour", () => {
  it("falls to what the node can give, and says the node bound it", () => {
    const resolved = resolveMemoryCeiling(tenant());
    const expected = (TENANT.idleWorkingSetMiB + TENANT.availableBeforeBurstMiB - NODE_AVAILABLE_HEADROOM_MIB) * MIB;
    expect(resolved.ceilingBytes).toBe(expected);
    expect(resolved.boundBy).toBe("node");
    expect(resolved.limitBytes).toBe(TENANT.limitMiB * MIB);
    expect(resolved.nodeAvailableBytes).toBe(TENANT.availableBeforeBurstMiB * MIB);
    expect(resolved.requestBytes).toBe(TENANT.requestMiB * MIB);
  });

  it("still reads ok at the tenant's idle usage: the ceiling is not a demotion", () => {
    const resolved = resolveMemoryCeiling(tenant());
    const f = fraction(resolved, TENANT.idleWorkingSetMiB * MIB) ?? 1;
    expect(f).toBeCloseTo(0.284, 3);
    expect(levelForFraction(f, DEFAULT_PRESSURE_THRESHOLDS)).toBe("ok");
  });

  it("would reach elevated at the burst the kubelet evicted for, where the limit says ok", () => {
    const workingSetBytes = TENANT.burstWorkingSetMiB * MIB;
    const resolved = resolveMemoryCeiling(
      tenant({ workingSetBytes, nodeAvailableBytes: TENANT.availableAtBurstMiB * MIB }),
    );
    const before = workingSetBytes / (TENANT.limitMiB * MIB);
    const after = fraction(resolved, workingSetBytes) ?? 0;
    expect(before).toBeCloseTo(0.7, 2);
    expect(levelForFraction(before, DEFAULT_PRESSURE_THRESHOLDS)).toBe("ok");
    expect(after).toBeCloseTo(0.766, 3);
    expect(levelForFraction(after, DEFAULT_PRESSURE_THRESHOLDS)).toBe("elevated");
    // MemAvailable was still 1201 MiB here; the kubelet did not act until 208.
    expect(TENANT.availableAtBurstMiB).toBeGreaterThan(250);
  });

  it("never reports a fraction lower than the limit alone would", () => {
    // The ceiling can only ever be at or below the limit, so it can only ever
    // raise the reported fraction. Nothing it does can hide pressure.
    for (const availableMiB of [0, 208, 1201, 2048, 4123, 12288]) {
      for (const workingSetMiB of [512, 1536, 3072, 4300, 5800]) {
        const resolved = resolveMemoryCeiling(
          tenant({ workingSetBytes: workingSetMiB * MIB, nodeAvailableBytes: availableMiB * MIB }),
        );
        expect(resolved.ceilingBytes).not.toBeNull();
        expect(resolved.ceilingBytes ?? 0).toBeLessThanOrEqual(TENANT.limitMiB * MIB);
        expect(fraction(resolved, workingSetMiB * MIB) ?? 0).toBeGreaterThanOrEqual(
          (workingSetMiB * MIB) / (TENANT.limitMiB * MIB),
        );
      }
    }
  });
});

describe("resolveMemoryCeiling: no self-inflicted pressure", () => {
  it("never falls below current usage plus the reserve", () => {
    const workingSetBytes = TENANT.burstWorkingSetMiB * MIB;
    const resolved = resolveMemoryCeiling(
      tenant({ workingSetBytes, nodeAvailableBytes: TENANT.availableAtEvictionMiB * MIB }),
    );
    expect(resolved.reserveBytes).not.toBeNull();
    expect(resolved.ceilingBytes ?? 0).toBeGreaterThanOrEqual(workingSetBytes + (resolved.reserveBytes ?? 0));
    expect(resolved.boundBy).toBe("floor");
  });

  it("could not by itself escalate past elevated, on any node reading", () => {
    // The invariant that makes the eventual switch safe on every instance: a
    // collapsed or nonsensical node reading could put the governor into
    // conserve, never into shed or halt. High and critical stay the business
    // of the working set against the real limit. Until the switch this bounds
    // nothing customer-visible, and it is the property the soak is checking.
    for (const availableMiB of [0, 1, 64, 208, 512]) {
      for (const workingSetMiB of [256, 1536, 3072, 4300]) {
        const resolved = resolveMemoryCeiling(
          tenant({ workingSetBytes: workingSetMiB * MIB, nodeAvailableBytes: availableMiB * MIB }),
        );
        const f = fraction(resolved, workingSetMiB * MIB) ?? 0;
        expect(f).toBeLessThan(DEFAULT_PRESSURE_THRESHOLDS.high);
        expect(["ok", "elevated"]).toContain(levelForFraction(f, DEFAULT_PRESSURE_THRESHOLDS));
      }
    }
  });

  it("keeps high and critical reachable from the working set against the limit", () => {
    const workingSetBytes = 5800 * MIB; // 94% of a 6144 MiB limit
    const resolved = resolveMemoryCeiling(
      tenant({ workingSetBytes, nodeAvailableBytes: TENANT.availableAtEvictionMiB * MIB }),
    );
    const f = fraction(resolved, workingSetBytes) ?? 0;
    expect(levelForFraction(f, DEFAULT_PRESSURE_THRESHOLDS)).toBe("critical");
  });
});

describe("resolveMemoryCeiling: the request is reported, never a divisor", () => {
  it("does not move the ceiling when a request is published", () => {
    const withRequest = resolveMemoryCeiling(tenant());
    const without = resolveMemoryCeiling(tenant({ requestBytes: null }));
    expect(withRequest.ceilingBytes).toBe(without.ceilingBytes);
    expect(withRequest.requestBytes).toBe(TENANT.requestMiB * MIB);
    expect(without.requestBytes).toBeNull();
  });

  it("reports usage over the request, which is what the kubelet ranks on", () => {
    const resolved = resolveMemoryCeiling(tenant({ workingSetBytes: TENANT.burstWorkingSetMiB * MIB }));
    expect(resolved.overRequestBytes).toBe((TENANT.burstWorkingSetMiB - TENANT.requestMiB) * MIB);
    const idle = resolveMemoryCeiling(tenant({ workingSetBytes: 1024 * MIB }));
    expect(idle.overRequestBytes).toBe(0);
  });
});

describe("describeMemoryCeiling", () => {
  it("names every input once, so a boot log answers which one bound", () => {
    const line = describeMemoryCeiling(resolveMemoryCeiling(tenant()));
    expect(line).toContain("ceiling 5403 MiB");
    expect(line).toContain("bound by node");
    expect(line).toContain("limit 6144 MiB");
    expect(line).toContain("node available 4123 MiB");
    expect(line).toContain("request 1536 MiB");
  });

  it("says so plainly when there is nothing to measure against", () => {
    expect(describeMemoryCeiling(resolveMemoryCeiling(input({ limitBytes: null })))).toContain("no limit");
  });
});
