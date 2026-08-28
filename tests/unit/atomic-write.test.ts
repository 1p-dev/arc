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

  it("keeps the temp file beside its target, so the rename never crosses a filesystem", () => {
    // rename(2) is only atomic within one filesystem. Deriving the temp name
    // from the target rather than from a temp directory is what guarantees that.
    const target = path.join(os.tmpdir(), "nested", "site-mounts.json");
    const tmp = uniqueTempPath(target);
    expect(path.dirname(tmp)).toBe(path.dirname(target));
    expect(path.basename(tmp).startsWith(`${path.basename(target)}.`)).toBe(true);
    expect(tmp.endsWith(".tmp")).toBe(true);
  });

  it("carries the pid, so a stray temp file names the process that left it", () => {
    const tmp = uniqueTempPath(path.join(os.tmpdir(), "state.json"));
    expect(tmp).toContain(`.${process.pid}.`);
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

  // Root ignores the directory permission this case relies on, so it would pass
  // for the wrong reason inside a container that runs as uid 0.
  it.skipIf(process.getuid?.() === 0)("leaves the previous content in place when the write fails", async () => {
    // The whole point of the pattern: a failed write is a no-op for the reader,
    // never a truncated or half-written file.
    const dir = await freshDir();
    const target = path.join(dir, "state.json");
    await fs.writeFile(target, '{"good":true}\n', "utf-8");

    // Make the rename fail without touching the target: a read-only directory
    // refuses the rename after the temp file has already been filled.
    await fs.chmod(dir, 0o500);
    try {
      await expect(writeFileAtomic(target, '{"bad":true}\n')).rejects.toThrow();
    } finally {
      await fs.chmod(dir, 0o700);
    }
    expect(await fs.readFile(target, "utf-8")).toBe('{"good":true}\n');
  });

  it("replaces existing content rather than appending to it", async () => {
    const dir = await freshDir();
    const target = path.join(dir, "state.json");
    await writeFileAtomic(target, "first\n");
    await writeFileAtomic(target, "second\n");
    expect(await fs.readFile(target, "utf-8")).toBe("second\n");
  });

  it("round-trips UTF-8 rather than truncating at a byte boundary", async () => {
    const dir = await freshDir();
    const target = path.join(dir, "notes.md");
    const body = "café — 日本語 — 🌍\n";
    await writeFileAtomic(target, body);
    expect(await fs.readFile(target, "utf-8")).toBe(body);
  });

  it("writes an empty file when asked for one", async () => {
    const dir = await freshDir();
    const target = path.join(dir, "empty");
    await writeFileAtomic(target, "");
    expect(await fs.readFile(target, "utf-8")).toBe("");
  });

  it("keeps concurrent writes to different targets independent", async () => {
    const dir = await freshDir();
    const targets = Array.from({ length: 10 }, (_, i) => path.join(dir, `f${i}.json`));
    await Promise.all(targets.map((t, i) => writeFileAtomic(t, `${i}\n`)));
    const read = await Promise.all(targets.map((t) => fs.readFile(t, "utf-8")));
    expect(read).toEqual(targets.map((_, i) => `${i}\n`));
    expect((await fs.readdir(dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
