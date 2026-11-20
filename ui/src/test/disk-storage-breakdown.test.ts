import { describe, expect, it } from "vitest";
import {
  diskCategoryColorIndex,
  diskCategoryName,
  diskMountBreakdowns,
  diskMountName,
  residualNameForMount,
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
  it("gives consumer names to the runtime's machine labels", () => {
    expect(diskCategoryName("sessions")).toBe("Sessions");
    expect(diskCategoryName("databases")).toBe("Databases");
    expect(diskCategoryName("resource-monitor")).toBe("Monitoring");
    expect(diskCategoryName("memory")).toBe("Agent memory");
  });

  it("names the growers the runtime discovers on a real installation", () => {
    // These were unnamed while the runtime never measured them; they are the
    // bulk of a busy tenant's disk, so an unlabelled slug is not good enough.
    // "Tool caches" was wrong and dangerous: the directory is mostly installed
    // SDKs and global packages, and the name invited an agent to reclaim them.
    expect(diskCategoryName("tools")).toBe("Installed tools");
    expect(diskCategoryName("runtime-principals")).toBe("Old agent homes");
    expect(diskCategoryName("browser")).toBe("Browser data");
    expect(diskCategoryName("other")).toBe("Other");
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
    expect(diskMountName("state")).toBe("Main disk");
    expect(diskMountName("workspace")).toBe("Workspace");
    expect(diskMountName("/mnt/extra")).toBe("/mnt/extra");
  });
});

describe("residual naming", () => {
  // The name follows what is actually under the mount, because the same
  // number means different things on different deployments. Getting this
  // wrong is not cosmetic: told the leftover was "System", an agent went and
  // measured /usr and /app -- a filesystem contributing nothing to it.
  it("calls it System only when the mount really is the root filesystem", () => {
    expect(residualNameForMount({ ...mount("/", "state", 100, 10), sharesRootFilesystem: true })).toBe(
      "System",
    );
  });

  it("calls a dedicated data volume Other storage", () => {
    expect(
      residualNameForMount({ ...mount("/data/state", "state", 20, 2), sharesRootFilesystem: false }),
    ).toBe("Other storage");
  });

  it("declines to claim it is the system when the runtime did not say", () => {
    // Older runtimes omit the flag. Unknown must fall back to the name that
    // cannot be wrong, never to the one that can.
    expect(residualNameForMount(mount("/data/state", "state", 20, 2))).toBe("Other storage");
  });
});

describe("diskMountBreakdowns", () => {
  it("computes used and unattributed bytes, with the residual covering what no category claims", () => {
    const [breakdown] = diskMountBreakdowns(
      [mount("/data/state", "state", 100, 60)],
      [entry("sessions", "/data/state/agents", 10), entry("media", "/data/state/media", 5)],
    );
    expect(breakdown.usedBytes).toBe(40 * GIB);
    expect(breakdown.entries).toHaveLength(2);
    // 40 used - 15 attributed = 25 unaccounted for.
    expect(breakdown.unattributedBytes).toBe(25 * GIB);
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

  it("never reports negative unattributed bytes when attribution overshoots", () => {
    // Bounded walks count hard links and sparse files optimistically, so the
    // attributed sum can exceed statfs-used; the remainder must clamp to zero.
    const [breakdown] = diskMountBreakdowns(
      [mount("/data/state", "state", 100, 95)],
      [entry("sessions", "/data/state/agents", 40)],
    );
    expect(breakdown.unattributedBytes).toBe(0);
  });

  it("treats a missing breakdown as entirely unattributed", () => {
    const [breakdown] = diskMountBreakdowns([mount("/data/state", "state", 100, 70)], undefined);
    expect(breakdown.entries).toEqual([]);
    expect(breakdown.unattributedBytes).toBe(30 * GIB);
  });

  it("flags a truncated scan so the residual can say part of it is really a category", () => {
    // The live failure this guards: workspace was starved of scan budget and
    // reported a fraction of its real size, so the difference silently became
    // "System" and read as untouchable OS files.
    const [breakdown] = diskMountBreakdowns(
      [mount("/data/state", "state", 100, 10)],
      [
        entry("workspace", "/data/state/workspace", 20, true),
        entry("sessions", "/data/state/agents", 5),
      ],
    );
    expect(breakdown.scanTruncated).toBe(true);
    expect(breakdown.unattributedBytes).toBe(65 * GIB);
  });

  it("leaves the truncation flag clear when every category completed", () => {
    const [breakdown] = diskMountBreakdowns(
      [mount("/data/state", "state", 100, 60)],
      [entry("sessions", "/data/state/agents", 10)],
    );
    expect(breakdown.scanTruncated).toBe(false);
  });
});
