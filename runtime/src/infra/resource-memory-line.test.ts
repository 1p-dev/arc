import { describe, expect, it } from "vitest";
import { formatMemoryPressureLine } from "./resource-memory-line.js";
import type { ResourceSnapshot } from "./resource-monitor.js";

const MIB = 1024 ** 2;

type Line = Pick<ResourceSnapshot, "memory" | "gateway">;

function line(over: Partial<Line["memory"]> = {}, gateway?: Line["gateway"]): string {
  return formatMemoryPressureLine({
    memory: {
      currentBytes: 3600 * MIB,
      workingSetBytes: 3584 * MIB,
      limitBytes: 4096 * MIB,
      fraction: 3584 / 4096,
      ...over,
    },
    ...(gateway ? { gateway } : {}),
  });
}

function heap(usedMiB: number, limitMiB: number): Line["gateway"] {
  return {
    rssBytes: usedMiB * MIB,
    heapTotalBytes: usedMiB * MIB,
    heapUsedBytes: usedMiB * MIB,
    externalBytes: 0,
    arrayBuffersBytes: 0,
    heapLimitBytes: limitMiB * MIB,
    uptimeSeconds: 60,
  };
}

describe("formatMemoryPressureLine", () => {
  it("is the sentence that shipped before the ceiling existed, when nothing else applies", () => {
    expect(line()).toBe("3584 MiB of 4096 MiB (88%)");
  });

  it("keeps the reclaimable cache clause in its place (#185)", () => {
    expect(line({ fileBytes: 1229 * MIB })).toBe("3584 MiB of 4096 MiB (88%), plus 1229 MiB reclaimable file cache");
  });

  it("names reclaimable kernel cache beside the file cache (#99)", () => {
    expect(line({ fileBytes: 1175 * MIB, slabReclaimableBytes: 1229 * MIB })).toBe(
      "3584 MiB of 4096 MiB (88%), plus 1175 MiB reclaimable file cache and 1229 MiB reclaimable kernel cache",
    );
    expect(line({ slabReclaimableBytes: 1229 * MIB })).toBe(
      "3584 MiB of 4096 MiB (88%), plus 1229 MiB reclaimable kernel cache",
    );
  });

  it("says nothing about a ceiling that is the limit", () => {
    const text = line({ ceilingBytes: 4096 * MIB, ceilingBoundBy: "limit" });
    expect(text).toBe("3584 MiB of 4096 MiB (88%)");
    expect(text).not.toContain("container limit");
  });

  it("keeps the percentage on the limit and names the ceiling beside it", () => {
    // The tenant shape: a 6144 MiB limit on a machine that cannot honour it.
    // The percentage is the one the pressure state was decided on, so it is
    // still the limit's; the ceiling is named as what admission works to.
    // Reporting the ceiling AS the denominator here while the tracker used
    // the limit is exactly the contradiction this ordering avoids.
    const text = line({
      workingSetBytes: 4300 * MIB,
      limitBytes: 6144 * MIB,
      ceilingBytes: 5245 * MIB,
      ceilingBoundBy: "node",
      fraction: 4300 / 6144,
      nodeAvailableBytes: 1201 * MIB,
    });
    expect(text).toContain("4300 MiB of 6144 MiB (70%)");
    expect(text).toContain("the machine can honour only 5245 MiB of that today");
    expect(text).toContain("command admission is working to");
  });

  it("names usage above the guaranteed share, which is what a host sheds first", () => {
    const text = line({
      workingSetBytes: 4300 * MIB,
      limitBytes: 6144 * MIB,
      ceilingBytes: 5245 * MIB,
      fraction: 4300 / 6144,
      requestBytes: 1536 * MIB,
    });
    expect(text).toContain("2764 MiB above the 1536 MiB guaranteed to this instance");
    // Under the request there is nothing to report, so nothing is said.
    expect(line({ workingSetBytes: 1024 * MIB, requestBytes: 1536 * MIB })).not.toContain("guaranteed");
  });

  it("reads as one sentence when every clause applies at once", () => {
    const text = line(
      {
        workingSetBytes: 4300 * MIB,
        limitBytes: 6144 * MIB,
        ceilingBytes: 5245 * MIB,
        ceilingBoundBy: "node",
        fraction: 4300 / 6144,
        fileBytes: 310 * MIB,
        requestBytes: 1536 * MIB,
      },
      heap(2100, 2400),
    );
    expect(text).toBe(
      "4300 MiB of 6144 MiB (70%), plus 310 MiB reclaimable file cache; the machine can honour only" +
        " 5245 MiB of that today, which is what command admission is working to; 2764 MiB above the" +
        " 1536 MiB guaranteed to this instance, which is what a host sheds first; Player One's own heap is" +
        " 2100 MiB of its 2400 MiB cap, which is the ceiling the process itself dies at",
    );
  });

  it("names the heap against its cap once it is near it, and not before", () => {
    // The real kill line on every tenant is the uniform 2400 MiB heap cap,
    // whatever the container size. A container figure that reads healthy while
    // the heap is nearly full is how an operator gets misled.
    expect(line({}, heap(2100, 2400))).toContain("Player One's own heap is 2100 MiB of its 2400 MiB cap");
    expect(line({}, heap(600, 2400))).not.toContain("heap");
  });

  it("degrades to the plain line on a marker written before any of this", () => {
    expect(line({ limitBytes: null, fraction: null })).toBe("3584 MiB of unknown");
  });
});
