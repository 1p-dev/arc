import { describe, expect, it } from "vitest";
import {
  CONFIG_GOOD_BACKUP_TIERS,
  selectDatedBackupsToKeep,
  retainDatedConfigBackup,
  type BackupMaintenanceFs,
} from "./backup-rotation.js";

/**
 * The `.bak` ring rotates per write, so its depth is measured in writes. On
 * 2026-08-19 a corrupted config was written, the runtime restarted through the
 * night, and every one of the six ring slots ended up holding a copy of the
 * damage. Dated copies are the fix: one per day, so churn cannot erode them.
 */
function fakeFs(files: string[]) {
  const present = new Set(files);
  const copied: string[] = [];
  const unlinked: string[] = [];
  const chmodded: string[] = [];
  const ioFs: BackupMaintenanceFs = {
    unlink: async (p) => {
      unlinked.push(p);
      present.delete(p.slice(p.lastIndexOf("/") + 1));
    },
    rename: async () => {},
    copyFile: async (_from, to) => {
      copied.push(to);
      // readdir yields basenames, as a real filesystem does.
      present.add(to.slice(to.lastIndexOf("/") + 1));
    },
    chmod: async (p) => {
      chmodded.push(p);
    },
    readdir: async () => Array.from(present),
  };
  return { ioFs, copied, unlinked, chmodded };
}

const CONFIG = "/state/openclaw.json";
const at = (iso: string) => new Date(`${iso}T04:00:00.000Z`);

describe("retainDatedConfigBackup", () => {
  it("takes today's copy when there is not one yet", async () => {
    const { ioFs, copied, chmodded } = fakeFs(["openclaw.json"]);
    await retainDatedConfigBackup({ configPath: CONFIG, ioFs, now: at("2026-08-19") });
    expect(copied).toEqual(["/state/openclaw.json.good.2026-08-19"]);
    // Config backups carry secret references; keep them owner-only.
    expect(chmodded).toEqual(["/state/openclaw.json.good.2026-08-19"]);
  });

  it("does not re-copy on later writes the same day", async () => {
    // The whole point: a busy day must not consume the history.
    const { ioFs, copied } = fakeFs(["openclaw.json", "openclaw.json.good.2026-08-19"]);
    await retainDatedConfigBackup({ configPath: CONFIG, ioFs, now: at("2026-08-19") });
    expect(copied).toEqual([]);
  });

  it("keeps a dense recent week without pruning it", async () => {
    const { ioFs, copied, unlinked } = fakeFs([
      "openclaw.json",
      "openclaw.json.good.2026-08-15",
      "openclaw.json.good.2026-08-16",
      "openclaw.json.good.2026-08-17",
      "openclaw.json.good.2026-08-18",
    ]);
    await retainDatedConfigBackup({ configPath: CONFIG, ioFs, now: at("2026-08-19") });
    expect(copied).toEqual(["/state/openclaw.json.good.2026-08-19"]);
    // All five are inside the daily tier, so nothing is dropped yet.
    expect(unlinked).toEqual([]);
    expect(CONFIG_GOOD_BACKUP_TIERS.days).toBe(5);
  });

  it("prunes down to the tiers once there is real history", async () => {
    const daily = ["2026-08-15", "2026-08-17", "2026-08-18"];
    const weekly = ["2026-08-05", "2026-07-28"];
    const monthly = ["2026-05-02", "2026-03-11"];
    const stale = ["2026-08-04", "2026-08-03", "2026-07-27"];
    const { ioFs, unlinked } = fakeFs([
      "openclaw.json",
      ...[...daily, ...weekly, ...monthly, ...stale].map((d) => `openclaw.json.good.${d}`),
    ]);
    await retainDatedConfigBackup({ configPath: CONFIG, ioFs, now: at("2026-08-19") });
    const dropped = unlinked.map((p) => p.slice(p.lastIndexOf(".") + 1));
    for (const kept of [...daily, ...weekly, ...monthly]) {
      expect(dropped).not.toContain(kept);
    }
    // Same week as a copy already kept, and outside the daily window.
    expect(dropped).toContain("2026-08-03");
  });

  it("survives the incident it was written for", async () => {
    // A night of restarts. Under the ring alone every slot would hold the
    // damage; the dated copy from the day before is untouched.
    const { ioFs, copied, unlinked } = fakeFs([
      "openclaw.json",
      "openclaw.json.good.2026-08-18",
    ]);
    for (let write = 0; write < 25; write += 1) {
      await retainDatedConfigBackup({ configPath: CONFIG, ioFs, now: at("2026-08-19") });
    }
    expect(copied).toEqual(["/state/openclaw.json.good.2026-08-19"]);
    expect(unlinked).toEqual([]);
    expect(await ioFs.readdir!("/state")).toContain("openclaw.json.good.2026-08-18");
  });

  it("never lets a retention failure block the config write", async () => {
    const ioFs: BackupMaintenanceFs = {
      unlink: async () => {},
      rename: async () => {},
      copyFile: async () => {
        throw new Error("disk full");
      },
      readdir: async () => ["openclaw.json"],
    };
    await expect(
      retainDatedConfigBackup({ configPath: CONFIG, ioFs, now: at("2026-08-19") }),
    ).resolves.toBeUndefined();
  });

  it("works when the filesystem cannot list a directory", async () => {
    const copied: string[] = [];
    const ioFs: BackupMaintenanceFs = {
      unlink: async () => {},
      rename: async () => {},
      copyFile: async (_f, to) => {
        copied.push(to);
      },
    };
    await retainDatedConfigBackup({ configPath: CONFIG, ioFs, now: at("2026-08-19") });
    expect(copied).toEqual(["/state/openclaw.json.good.2026-08-19"]);
  });
});

describe("selectDatedBackupsToKeep", () => {
  const now = new Date("2026-08-19T04:00:00.000Z");

  it("keeps every copy inside the daily window", () => {
    const stamps = ["2026-08-19", "2026-08-18", "2026-08-17", "2026-08-16", "2026-08-15"];
    const keep = selectDatedBackupsToKeep(stamps, now);
    // 2026-08-15 is 4 days back, the oldest still inside days: 5.
    expect(Array.from(keep).toSorted()).toEqual(stamps.toSorted());
  });

  it("thins older copies to one a week", () => {
    // Three copies in one older week; only the newest survives.
    const keep = selectDatedBackupsToKeep(["2026-08-03", "2026-08-04", "2026-08-05"], now);
    expect(Array.from(keep)).toEqual(["2026-08-05"]);
  });

  it("still reaches back months, which a fixed ring never can", () => {
    // The case that matters: a fault that has been quietly wrong for weeks.
    const keep = selectDatedBackupsToKeep(
      ["2026-08-19", "2026-08-01", "2026-06-14", "2026-04-02"],
      now,
    );
    expect(keep.has("2026-06-14")).toBe(true);
    expect(keep.has("2026-04-02")).toBe(true);
  });

  it("bounds what it keeps once everything is old", () => {
    // Two years of month-starts. Nothing is inside the daily window, so the
    // weekly and monthly tiers are the only budgets in play.
    const stamps = Array.from({ length: 24 }, (_, i) => {
      const year = 2024 + Math.floor(i / 12);
      return `${year}-${String((i % 12) + 1).padStart(2, "0")}-01`;
    });
    const keep = selectDatedBackupsToKeep(stamps, now);
    expect(keep.size).toBeLessThanOrEqual(
      CONFIG_GOOD_BACKUP_TIERS.weeks + CONFIG_GOOD_BACKUP_TIERS.months,
    );
    // The newest are always among the survivors.
    expect(keep.has("2025-12-01")).toBe(true);
  });

  it("reaches a year back, one per month", () => {
    const stamps = Array.from({ length: 13 }, (_, i) => {
      const month = 8 - i;
      const year = month > 0 ? 2026 : 2025;
      const m = month > 0 ? month : month + 12;
      return `${year}-${String(m).padStart(2, "0")}-10`;
    });
    const keep = selectDatedBackupsToKeep(stamps, now);
    // A copy from roughly a year ago survives; that is the ancestor tier.
    expect(keep.has("2025-09-10")).toBe(true);
    expect(CONFIG_GOOD_BACKUP_TIERS.months).toBe(12);
  });

  it("ignores anything that is not a date stamp", () => {
    expect(selectDatedBackupsToKeep(["not-a-date", "", "2026-13-45"], now).size).toBe(0);
  });
});
