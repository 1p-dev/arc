/**
 * The cron store's directory holds the scheduler's only durable state, and it
 * had been collecting litter.
 *
 * `saveCronStore` writes `<store>.<pid>.<hex>.tmp` and renames it over the
 * store; a process killed between the two leaves the temp file behind, and
 * nothing ever removed one. The 0.3.206 integration-4 probe counted 82 of them
 * in mai's cron directory, all 0 bytes, all from a single dead pid on one
 * morning in June (abnormality 7).
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { __testingCronStoreSweep, loadCronStore, sweepOrphanedCronStoreTempFiles } from "./store.js";

const dirs: string[] = [];

async function makeStoreDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-cron-sweep-"));
  dirs.push(dir);
  const storePath = path.join(dir, "jobs.json");
  await fs.writeFile(storePath, JSON.stringify({ version: 1, jobs: [] }, null, 2), "utf-8");
  return { dir, storePath };
}

/** A pid nothing owns, found rather than assumed. */
function findDeadPid(): number {
  for (let candidate = 4_000_000; candidate > 1; candidate -= 7) {
    try {
      process.kill(candidate, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") {
        return candidate;
      }
    }
  }
  throw new Error("every candidate pid is alive");
}

afterEach(async () => {
  __testingCronStoreSweep.reset();
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("orphaned cron store temp files", () => {
  it("removes a dead writer's temporary and leaves the store, its backup and a live writer's alone", async () => {
    const { dir, storePath } = await makeStoreDir();
    const orphan = `${storePath}.${findDeadPid()}.b4a1c0de1234abcd.tmp`;
    const live = `${storePath}.${process.pid}.0123456789abcdef.tmp`;
    // The probe's exact shape: zero bytes, from a pid that is gone.
    await fs.writeFile(orphan, "", "utf-8");
    await fs.writeFile(live, "half a document", "utf-8");
    await fs.writeFile(`${storePath}.bak`, "{}", "utf-8");

    expect(await sweepOrphanedCronStoreTempFiles(storePath)).toBe(1);

    const remaining = (await fs.readdir(dir)).toSorted();
    expect(remaining).toEqual([path.basename(live), "jobs.json", "jobs.json.bak"].toSorted());
  });

  it("removes a temporary older than a day even when its pid number is in use again", async () => {
    const { storePath } = await makeStoreDir();
    const recycled = `${storePath}.${process.pid}.aaaabbbbccccdddd.tmp`;
    await fs.writeFile(recycled, "", "utf-8");

    // The pid is alive, so age is the only thing that can condemn it.
    expect(await sweepOrphanedCronStoreTempFiles(storePath, { nowMs: Date.now() + 60_000 })).toBe(0);
    expect(await sweepOrphanedCronStoreTempFiles(storePath, { nowMs: Date.now() + 25 * 60 * 60 * 1000 })).toBe(1);
  });

  it("sweeps on load, once, and never touches the live store", async () => {
    const { dir, storePath } = await makeStoreDir();
    const orphan = `${storePath}.${findDeadPid()}.deadbeefdeadbeef.tmp`;
    await fs.writeFile(orphan, "", "utf-8");

    const store = await loadCronStore(storePath);
    expect(store).toEqual({ version: 1, jobs: [] });
    expect(await fs.readdir(dir)).toEqual(["jobs.json"]);

    // A second load does not re-scan the directory: a new orphan written after
    // the first sweep survives until the next process starts.
    const late = `${storePath}.${findDeadPid()}.cafecafecafecafe.tmp`;
    await fs.writeFile(late, "", "utf-8");
    await loadCronStore(storePath);
    expect((await fs.readdir(dir)).toSorted()).toEqual([path.basename(late), "jobs.json"].toSorted());
  });
});
