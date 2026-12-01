import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendCronRunLog, clearCronRunLogCacheForTests, readCronRunLogEntriesPageAll } from "./run-log.js";

const tmpDirs: string[] = [];

async function makeStoreDir(): Promise<{ dir: string; storePath: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cron-run-log-cache-"));
  tmpDirs.push(dir);
  return { dir, storePath: path.join(dir, "jobs.json") };
}

afterEach(async () => {
  vi.restoreAllMocks();
  clearCronRunLogCacheForTests();
  for (const dir of tmpDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("cron run-log per-file cache and k-way merge", () => {
  it("avoids re-reading unchanged logs across many jobs and updates incrementally on append", async () => {
    const { dir, storePath } = await makeStoreDir();
    const runsDir = path.join(dir, "runs");
    await fs.mkdir(runsDir, { recursive: true });

    // Seed 60 jobs x 5 runs = 300 runs across 60 files.
    for (let j = 0; j < 60; j++) {
      const jobId = `job-${String(j).padStart(3, "0")}`;
      const lines: string[] = [];
      for (let r = 0; r < 5; r++) {
        lines.push(
          JSON.stringify({
            ts: 1_000_000 + j * 100 + r * 10,
            jobId,
            action: "finished",
            status: r % 2 === 0 ? "ok" : "error",
            deliveryStatus: r % 3 === 0 ? "delivered" : "not-requested",
            summary: `run ${j}-${r}`,
          }),
        );
      }
      await fs.writeFile(path.join(runsDir, `${jobId}.jsonl`), `${lines.join("\n")}\n`, "utf-8");
    }

    const first = await readCronRunLogEntriesPageAll({ storePath, limit: 10, offset: 0 });
    expect(first.total).toBe(300);
    expect(first.entries).toHaveLength(10);
    expect(first.entries[0]?.ts).toBe(1_000_000 + 59 * 100 + 4 * 10);
    expect(first.hasMore).toBe(true);
    expect(first.nextOffset).toBe(10);

    // Warm poll: 0 fs.readFile calls and 0 fs.readdir calls.
    const readFileSpy = vi.spyOn(fs, "readFile");
    const readdirSpy = vi.spyOn(fs, "readdir");

    const second = await readCronRunLogEntriesPageAll({
      storePath,
      limit: 10,
      offset: 0,
      jobNameById: { "job-059": "Latest Job" },
    });
    expect(second.total).toBe(300);
    expect(second.entries.map((e) => e.ts)).toEqual(first.entries.map((e) => e.ts));
    expect((second.entries[0] as { jobName?: string }).jobName).toBe("Latest Job");
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(readdirSpy).not.toHaveBeenCalled();

    // Ensure attaching jobName did not mutate the cached entry.
    const withoutNames = await readCronRunLogEntriesPageAll({ storePath, limit: 1, offset: 0 });
    expect((withoutNames.entries[0] as { jobName?: string }).jobName).toBeUndefined();

    // Filtered status + asc sort match exact counts without reading files.
    const filtered = await readCronRunLogEntriesPageAll({
      storePath,
      status: "error",
      sortDir: "asc",
      limit: 5,
      offset: 0,
    });
    expect(filtered.total).toBe(120);
    expect(filtered.entries[0]?.ts).toBe(1_000_000 + 10);
    expect(readFileSpy).not.toHaveBeenCalled();

    // Appending one entry to an existing file updates cache incrementally: 0 readFile calls on next poll.
    await appendCronRunLog(path.join(runsDir, "job-000.jsonl"), {
      ts: 2_000_000,
      jobId: "job-000",
      action: "finished",
      status: "ok",
      summary: "newest",
    });
    readFileSpy.mockClear();

    const afterAppend = await readCronRunLogEntriesPageAll({ storePath, limit: 5, offset: 0 });
    expect(afterAppend.total).toBe(301);
    expect(afterAppend.entries[0]?.jobId).toBe("job-000");
    expect(afterAppend.entries[0]?.ts).toBe(2_000_000);
    expect(readFileSpy).not.toHaveBeenCalled();
  });
});
