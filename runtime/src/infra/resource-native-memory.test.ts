import { describe, expect, it } from "vitest";
import type { GatewayMemory } from "./resource-monitor.js";
import {
  diagnoseGatewayMemory,
  parseSmapsForNativeMemory,
  type NativeMemoryBreakdown,
} from "./resource-native-memory.js";

const MIB = 1024 * 1024;

/**
 * Shaped like the real thing: a large brk arena, a mid-sized anonymous
 * mapping, a file-backed mapping that must not count, and a reserved-but-
 * untouched region whose Size dwarfs its Rss.
 */
const SMAPS = `3e0cf000-78e19000 rw-p 00000000 00:00 0                                  [heap]
Size:             963880 kB
Rss:              963676 kB
7f0000000000-7f0002000000 rw-p 00000000 00:00 0
Size:              35200 kB
Rss:               35100 kB
7f1000000000-7f1000100000 r-xp 00000000 08:01 1234                       /usr/bin/node
Size:             120000 kB
Rss:              118000 kB
7f2000000000-7f2100000000 rw-p 00000000 00:00 0
Size:            4194304 kB
Rss:                 512 kB
7ffd00000000-7ffd00021000 rw-p 00000000 00:00 0                          [stack]
Size:                136 kB
Rss:                 136 kB
`;

/** The tenant reading that established the root cause, in bytes. */
function tenantGateway(overrides: Partial<GatewayMemory> = {}): GatewayMemory {
  return {
    rssBytes: Math.round(1401.9 * MIB),
    heapTotalBytes: Math.round(249.5 * MIB),
    heapUsedBytes: Math.round(223.5 * MIB),
    externalBytes: Math.round(58.6 * MIB),
    arrayBuffersBytes: Math.round(31.5 * MIB),
    heapLimitBytes: 2592 * MIB,
    uptimeSeconds: 7096,
    ...overrides,
  };
}

const TENANT_NATIVE: NativeMemoryBreakdown = {
  mainArenaBytes: 963676 * 1024,
  largestAnonBytes: 963676 * 1024,
  totalAnonBytes: (963676 + 35100 + 512 + 136) * 1024,
  largeAnonRegions: 2,
};

describe("smaps native memory parsing", () => {
  it("attributes the brk arena and ignores file-backed mappings", () => {
    const parsed = parseSmapsForNativeMemory(SMAPS);

    expect(parsed.mainArenaBytes).toBe(963676 * 1024);
    expect(parsed.largestAnonBytes).toBe(963676 * 1024);
    // 118000 kB of node's text segment is file-backed page cache, not ours.
    expect(parsed.totalAnonBytes).toBe((963676 + 35100 + 512 + 136) * 1024);
  });

  it("counts resident bytes, never the reserved size", () => {
    const parsed = parseSmapsForNativeMemory(SMAPS);

    // The 4 GiB reservation is resident to only 512 kB and must not register
    // as a large region: untouched address space costs nothing.
    expect(parsed.largeAnonRegions).toBe(2);
    expect(parsed.totalAnonBytes).toBeLessThan(2 * 1024 * MIB);
  });

  it("returns a null arena when there is no [heap] mapping", () => {
    const parsed = parseSmapsForNativeMemory(
      "7f0000000000-7f0002000000 rw-p 00000000 00:00 0\nSize: 100 kB\nRss: 100 kB\n",
    );

    expect(parsed.mainArenaBytes).toBeNull();
    expect(parsed.totalAnonBytes).toBe(100 * 1024);
  });

  it("survives a truncated or unexpected smaps without throwing", () => {
    expect(() => parseSmapsForNativeMemory("")).not.toThrow();
    expect(() => parseSmapsForNativeMemory("garbage\nRss: not-a-number kB\n")).not.toThrow();
    expect(parseSmapsForNativeMemory("").totalAnonBytes).toBe(0);
  });
});

describe("gateway memory diagnosis", () => {
  it("identifies the glibc arena case and forbids the misleading next step", () => {
    const diagnosis = diagnoseGatewayMemory({
      gateway: tenantGateway(),
      native: TENANT_NATIVE,
      containerLimitBytes: 4096 * MIB,
    });

    expect(diagnosis.verdict).toBe("native-arena");
    expect(diagnosis.shedableByAgent).toBe(false);
    // The two conclusions this case would otherwise invite, both wrong.
    expect(diagnosis.nextStep).toContain("Do not take a heap snapshot");
    expect(diagnosis.nextStep).toContain("does not replace the process");
    expect(diagnosis.headline).toContain("941");
  });

  it("calls genuine retention a heap-snapshot job", () => {
    const diagnosis = diagnoseGatewayMemory({
      gateway: tenantGateway({
        heapUsedBytes: 1200 * MIB,
        heapTotalBytes: 1300 * MIB,
      }),
      native: null,
      containerLimitBytes: 4096 * MIB,
    });

    expect(diagnosis.verdict).toBe("js-heap");
    expect(diagnosis.nextStep).toContain("debug.heapsnapshot");
  });

  it("still says native when smaps is unavailable", () => {
    const diagnosis = diagnoseGatewayMemory({
      gateway: tenantGateway(),
      native: null,
      containerLimitBytes: 4096 * MIB,
    });

    // Without the arena figure it cannot say which native, but it must not
    // fall back to suggesting a snapshot or shedding work.
    expect(diagnosis.verdict).toBe("native-other");
    expect(diagnosis.shedableByAgent).toBe(false);
    expect(diagnosis.nextStep).toContain("will not show this");
  });

  it("reports a small, mostly-heap gateway as healthy", () => {
    const diagnosis = diagnoseGatewayMemory({
      gateway: {
        rssBytes: 620 * MIB,
        heapTotalBytes: 420 * MIB,
        heapUsedBytes: 330 * MIB,
        externalBytes: 40 * MIB,
        arrayBuffersBytes: 12 * MIB,
        heapLimitBytes: 2592 * MIB,
        uptimeSeconds: 7096,
      },
      native: null,
      containerLimitBytes: 4096 * MIB,
    });

    expect(diagnosis.verdict).toBe("healthy");
    expect(diagnosis.shedableByAgent).toBe(true);
  });

  it("does not claim health from a missing reading", () => {
    const diagnosis = diagnoseGatewayMemory({
      gateway: tenantGateway({ rssBytes: 0 }),
      native: null,
      containerLimitBytes: 4096 * MIB,
    });

    expect(diagnosis.verdict).toBe("unknown");
    expect(diagnosis.shedableByAgent).toBe(false);
  });

  it("caveats a young process instead of escalating boot high-water", () => {
    // Measured on a dev host 75 seconds after a restart: 1,710 MiB resident
    // against 946 MiB once settled. Escalating on that is a false alarm.
    const diagnosis = diagnoseGatewayMemory({
      gateway: tenantGateway({ rssBytes: 1710 * MIB, uptimeSeconds: 75 }),
      native: TENANT_NATIVE,
      containerLimitBytes: 4096 * MIB,
    });

    expect(diagnosis.nextStep).toContain("boot high-water");
    // The verdict itself must not soften, or a genuinely fast leak hides.
    expect(diagnosis.verdict).toBe("native-arena");
    expect(diagnosis.shedableByAgent).toBe(false);
  });

  it("drops the caveat once the process has been up a while", () => {
    const diagnosis = diagnoseGatewayMemory({
      gateway: tenantGateway({ uptimeSeconds: 7096 }),
      native: TENANT_NATIVE,
      containerLimitBytes: 4096 * MIB,
    });

    expect(diagnosis.nextStep).not.toContain("boot high-water");
  });
});
