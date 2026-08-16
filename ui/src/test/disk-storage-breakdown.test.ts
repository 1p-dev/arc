import { describe, expect, it } from "vitest";
import {
  diskCategoryColorIndex,
  diskCategoryName,
  diskMountBreakdowns,
  diskMountName,
  type DiskMountSample,
  type DiskUsageEntry,
} from "@/monitors/system-resources";

const GIB = 1024 ** 3;

function mount(path: string, label: string, totalGib: number, freeGib: number): DiskMountSample {
  return {
    path,
    label,
    totalBytes: totalGib * GIB,
    freeBytes: freeGib * GIB,
    fraction: (totalGib - freeGib) / totalGib,
  };
}

function entry(label: string, path: string, gib: number, truncated = false): DiskUsageEntry {
  return { label, path, bytes: gib * GIB, truncated };
}

describe("diskCategoryName", () => {
  it("gives consumer names to the gateway's machine labels", () => {
    expect(diskCategoryName("sessions")).toBe("Sessions");
    expect(diskCategoryName("databases")).toBe("Databases");
    expect(diskCategoryName("resource-monitor")).toBe("Monitoring");
    expect(diskCategoryName("memory")).toBe("Agent memory");
  });

  it("capitalises an unknown label instead of showing a raw slug", () => {
    expect(diskCategoryName("custom-mount")).toBe("Custom mount");
    expect(diskCategoryName("")).toBe("");
  });
});

describe("diskCategoryColorIndex", () => {
  it("keeps a category on the same palette slot across samples", () => {
    expect(diskCategoryColorIndex("sessions", 7)).toBe(diskCategoryColorIndex("sessions", 7));
    expect(diskCategoryColorIndex("workspace", 7)).not.toBe(diskCategoryColorIndex("sessions", 7));
  });

  it("keeps every label in range, including unknown ones", () => {
    for (const label of ["workspace", "unknown-thing", "", "zzz"]) {
      const index = diskCategoryColorIndex(label, 7);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(7);
    }
    expect(diskCategoryColorIndex("sessions", 0)).toBe(0);
  });
});

describe("diskMountName", () => {
  it("names the state mount for consumers and leaves custom paths alone", () => {
    expect(diskMountName("state")).toBe("App data");
    expect(diskMountName("workspace")).toBe("Workspace");
    expect(diskMountName("/mnt/extra")).toBe("/mnt/extra");
  });
});

describe("diskMountBreakdowns", () => {
  it("computes used and system bytes, with system covering what no category claims", () => {
    const [breakdown] = diskMountBreakdowns(
      [mount("/data/state", "state", 100, 60)],
      [entry("sessions", "/data/state/agents", 10), entry("media", "/data/state/media", 5)],
    );
    expect(breakdown.usedBytes).toBe(40 * GIB);
    expect(breakdown.entries).toHaveLength(2);
    // 40 used - 15 attributed = 25 unaccounted for.
    expect(breakdown.systemBytes).toBe(25 * GIB);
  });

  it("assigns each entry to the mount with the longest matching path", () => {
    const breakdowns = diskMountBreakdowns(
      [mount("/data/state", "state", 100, 50), mount("/data/state/workspace", "workspace", 200, 100)],
      [
        entry("sessions", "/data/state/agents", 10),
        entry("workspace", "/data/state/workspace/projects", 30),
      ],
    );
    expect(breakdowns[0].entries.map((e) => e.label)).toEqual(["sessions"]);
    expect(breakdowns[1].entries.map((e) => e.label)).toEqual(["workspace"]);
  });

  it("keeps an unmatched entry on the first mount rather than dropping it", () => {
    const [breakdown] = diskMountBreakdowns(
      [mount("/data/state", "state", 100, 60)],
      [entry("stray", "/somewhere/else", 4)],
    );
    expect(breakdown.entries.map((e) => e.label)).toEqual(["stray"]);
  });

  it("never reports negative system bytes when attribution overshoots", () => {
    // Bounded walks count hard links and sparse files optimistically, so the
    // attributed sum can exceed statfs-used; the remainder must clamp to zero.
    const [breakdown] = diskMountBreakdowns(
      [mount("/data/state", "state", 100, 95)],
      [entry("sessions", "/data/state/agents", 40)],
    );
    expect(breakdown.systemBytes).toBe(0);
  });

  it("treats a missing breakdown as all system", () => {
    const [breakdown] = diskMountBreakdowns([mount("/data/state", "state", 100, 70)], undefined);
    expect(breakdown.entries).toEqual([]);
    expect(breakdown.systemBytes).toBe(30 * GIB);
  });
});
