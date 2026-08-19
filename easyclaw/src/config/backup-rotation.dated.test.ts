import { describe, expect, it } from "vitest";
import {
  CONFIG_GOOD_BACKUP_COUNT,
  retainDatedConfigBackup,
  type BackupMaintenanceFs,
} from "./backup-rotation.js";

/**
 * The `.bak` ring rotates per write, so its depth is measured in writes. On
 * 2026-08-19 a corrupted config was written, the gateway restarted through the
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

  it("keeps four days and drops the oldest", async () => {
    const { ioFs, copied, unlinked } = fakeFs([
      "openclaw.json",
      "openclaw.json.good.2026-08-15",
      "openclaw.json.good.2026-08-16",
      "openclaw.json.good.2026-08-17",
      "openclaw.json.good.2026-08-18",
    ]);
    await retainDatedConfigBackup({ configPath: CONFIG, ioFs, now: at("2026-08-19") });
    expect(copied).toEqual(["/state/openclaw.json.good.2026-08-19"]);
    expect(unlinked).toEqual(["/state/openclaw.json.good.2026-08-15"]);
    expect(CONFIG_GOOD_BACKUP_COUNT).toBe(4);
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
