import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MANAGED_EASY_TMP_MAX_AGE_MS, managedTempTesting } from "./managed-temp.js";

const { reapStaleManagedTempEntriesInRoot } = managedTempTesting;

const testRoots: string[] = [];

async function privateTempRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "easy-managed-temp-test-"));
  await fs.chmod(root, 0o700);
  testRoots.push(root);
  return root;
}

async function setEntryAge(entryPath: string, timestampMs: number): Promise<void> {
  const time = new Date(timestampMs);
  await fs.utimes(entryPath, time, time);
}

afterEach(async () => {
  await Promise.all(
    testRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("reapStaleManagedTempEntries", () => {
  it("removes only direct managed entries older than seven days", async () => {
    const root = await privateTempRoot();
    const oldFile = path.join(root, "old-file.txt");
    const oldDirectory = path.join(root, "old-directory");
    const freshFile = path.join(root, "fresh-file.txt");
    await fs.writeFile(oldFile, "old");
    await fs.mkdir(oldDirectory);
    await fs.writeFile(path.join(oldDirectory, "nested.txt"), "old");
    await fs.writeFile(freshFile, "fresh");

    const baseNow = Date.now();
    const sweepNow = baseNow + MANAGED_EASY_TMP_MAX_AGE_MS + 60_000;
    await setEntryAge(freshFile, sweepNow);

    const result = await reapStaleManagedTempEntriesInRoot(root, { nowMs: sweepNow });

    expect(result).toEqual({ removed: 2, skipped: 1, failed: 0 });
    await expect(fs.lstat(oldFile)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(oldDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(freshFile, "utf8")).resolves.toBe("fresh");
  });

  it("refuses to scan when the managed root itself is a symlink", async () => {
    const parent = await privateTempRoot();
    const realRoot = path.join(parent, "real");
    const linkedRoot = path.join(parent, "linked");
    await fs.mkdir(realRoot, { mode: 0o700 });
    await fs.symlink(realRoot, linkedRoot, process.platform === "win32" ? "junction" : "dir");

    await expect(reapStaleManagedTempEntriesInRoot(linkedRoot)).rejects.toThrow(
      /not a real directory|path alias/,
    );
  });

  it("unlinks a stale direct symlink without touching its target", async () => {
    const parent = await privateTempRoot();
    const root = path.join(parent, "managed");
    const outside = path.join(parent, "outside.txt");
    const link = path.join(root, "stale-link");
    await fs.mkdir(root, { mode: 0o700 });
    await fs.writeFile(outside, "keep");
    await fs.symlink(outside, link, "file");

    const sweepNow = Date.now() + MANAGED_EASY_TMP_MAX_AGE_MS + 60_000;
    const result = await reapStaleManagedTempEntriesInRoot(root, { nowMs: sweepNow });

    expect(result).toEqual({ removed: 1, skipped: 0, failed: 0 });
    await expect(fs.lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(outside, "utf8")).resolves.toBe("keep");
  });

  it("removes a stale directory without following a nested symlink", async () => {
    const parent = await privateTempRoot();
    const root = path.join(parent, "managed");
    const outside = path.join(parent, "outside");
    const candidate = path.join(root, "stale-job");
    await fs.mkdir(root, { mode: 0o700 });
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, "sentinel.txt"), "keep");
    await fs.mkdir(candidate);
    await fs.symlink(
      outside,
      path.join(candidate, "outside-link"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const sweepNow = Date.now() + MANAGED_EASY_TMP_MAX_AGE_MS + 60_000;
    const result = await reapStaleManagedTempEntriesInRoot(root, { nowMs: sweepNow });

    expect(result).toEqual({ removed: 1, skipped: 0, failed: 0 });
    await expect(fs.lstat(candidate)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(path.join(outside, "sentinel.txt"), "utf8")).resolves.toBe("keep");
  });

  it.skipIf(process.platform !== "linux")(
    "cannot redirect deletion by replacing the managed root with a symlink",
    async () => {
      const parent = await privateTempRoot();
      const root = path.join(parent, "managed");
      const displacedRoot = path.join(parent, "managed-displaced");
      const outside = path.join(parent, "outside");
      const staleFile = path.join(root, "stale.txt");
      const outsideFile = path.join(outside, "stale.txt");
      await fs.mkdir(root, { mode: 0o700 });
      await fs.mkdir(outside);
      await fs.writeFile(staleFile, "remove");
      await fs.writeFile(outsideFile, "keep");

      let swapped = false;
      const sweepNow = Date.now() + MANAGED_EASY_TMP_MAX_AGE_MS + 60_000;
      const result = await reapStaleManagedTempEntriesInRoot(root, {
        nowMs: sweepNow,
        beforeDeleteForTest: async () => {
          if (swapped) {
            return;
          }
          swapped = true;
          await fs.rename(root, displacedRoot);
          await fs.symlink(outside, root, "dir");
        },
      });

      expect(result).toEqual({ removed: 1, skipped: 0, failed: 0 });
      await expect(fs.lstat(path.join(displacedRoot, "stale.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(fs.readFile(outsideFile, "utf8")).resolves.toBe("keep");
    },
  );
});
