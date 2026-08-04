import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { uniqueTempPath, writeFileAtomic } from "../../plugin/src/atomic-write.js";

async function freshDir(): Promise<string> {
  const dir = path.join(
    os.tmpdir(),
    `atomic-write-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

afterEach(() => vi.restoreAllMocks());

describe("atomic write temp naming", () => {
  it("stays unique when several writers start in the same millisecond", () => {
    // The original naming was pid + Date.now(), so writers inside one process
    // that started in the same millisecond shared a temp path: the first rename
    // moved it away and the second failed with ENOENT.
    vi.spyOn(Date, "now").mockReturnValue(1785849018673);
    const target = path.join(os.tmpdir(), "site-mounts.json");
    const names = new Set(Array.from({ length: 500 }, () => uniqueTempPath(target)));
    expect(names.size).toBe(500);
  });
});

describe("writeFileAtomic", () => {
  it("survives concurrent writes to one target with the clock frozen", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1785849018673);
    const dir = await freshDir();
    const target = path.join(dir, "site-mounts.json");
    const payloads = Array.from({ length: 20 }, (_, i) => `${JSON.stringify({ write: i })}\n`);

    // Every write must settle -- no ENOENT from a temp file another writer renamed.
    await Promise.all(payloads.map((body) => writeFileAtomic(target, body)));

    // Last-write-wins, but the survivor is always ONE complete payload.
    const written = await fs.readFile(target, "utf-8");
    expect(payloads).toContain(written);

    // No temp files left behind.
    const leftovers = (await fs.readdir(dir)).filter((f) => f.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });

  it("creates missing parent directories", async () => {
    const dir = await freshDir();
    const target = path.join(dir, "nested", "deeper", "state.json");
    await writeFileAtomic(target, "{}\n");
    expect(await fs.readFile(target, "utf-8")).toBe("{}\n");
  });

  it("leaves no temp file behind when the write fails", async () => {
    const dir = await freshDir();
    // A directory in the target's place makes the rename fail after the temp is written.
    const target = path.join(dir, "occupied");
    await fs.mkdir(target);

    await expect(writeFileAtomic(target, "{}\n")).rejects.toThrow();
    const leftovers = (await fs.readdir(dir)).filter((f) => f.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });
});
