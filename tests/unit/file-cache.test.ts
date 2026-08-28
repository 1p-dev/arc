// Tests for the stat-validated read cache the prompt builder sits on.
//
// The property that matters is not "it caches" -- it is that an edit to a
// force-loaded SKILL.md or a workspace bootstrap file takes effect on the NEXT
// turn with nothing to flush. So every case here is about when the cache must
// NOT be believed. node:fs/promises is wrapped rather than replaced: the reads
// and stats are real, and the wrappers only count them, which is the only way
// to tell a cache hit from a re-read that happened to return the same bytes.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as os from "node:os";
import * as path from "node:path";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";

// vi.hoisted, because vi.mock is lifted above every import and the factory runs
// the first time node:fs/promises is loaded -- earlier than a plain const.
const { readFileSpy, statSpy } = vi.hoisted(() => ({
  readFileSpy: vi.fn(),
  statSpy: vi.fn(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  readFileSpy.mockImplementation(actual.readFile);
  statSpy.mockImplementation(actual.stat);
  const mocked = { ...actual, readFile: readFileSpy, stat: statSpy };
  return { ...mocked, default: mocked };
});

const { readFileCached } = await import("../../plugin/src/file-cache.js");

let dir: string;
let fileSeq = 0;

beforeEach(async () => {
  dir = path.join(os.tmpdir(), `file-cache-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  readFileSpy.mockClear();
  statSpy.mockClear();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A path nothing else in the run has used, so the process-wide cache is empty for it. */
function freshPath(name = "SKILL.md"): string {
  fileSeq += 1;
  return path.join(dir, `${fileSeq}-${name}`);
}

// A fixed timestamp, stamped from the SAME Date on every write. Restoring an
// mtime read back from stat() does not round-trip: utimes takes a Date and the
// filesystem keeps nanoseconds, so the restored mtimeMs differs in the last
// digits and the validator (correctly) treats the file as changed. Stamping
// both writes from one Date is the only way to hold the mtime genuinely equal.
const FROZEN = new Date("2026-08-01T00:00:00.000Z");

/** Write a file and stamp it with the frozen mtime. */
async function writeStamped(file: string, content: string): Promise<void> {
  await writeFile(file, content, "utf-8");
  await utimes(file, FROZEN, FROZEN);
}

describe("readFileCached", () => {
  it("returns the file content", async () => {
    const file = freshPath();
    await writeFile(file, "# Skill\n", "utf-8");
    expect(await readFileCached(file)).toBe("# Skill\n");
  });

  it("serves a second read from the cache without reading the file again", async () => {
    const file = freshPath();
    await writeFile(file, "# Skill\n", "utf-8");
    await readFileCached(file);
    readFileSpy.mockClear();

    expect(await readFileCached(file)).toBe("# Skill\n");
    expect(readFileSpy).not.toHaveBeenCalled();
    // It still stats: that is the validation, and it is what makes an edit
    // visible on the next turn with no flush to coordinate.
    expect(statSpy).toHaveBeenCalled();
  });

  it("re-reads after an edit changes the mtime", async () => {
    const file = freshPath();
    await writeFile(file, "before\n", "utf-8");
    await readFileCached(file);

    await new Promise((r) => setTimeout(r, 10));
    await writeFile(file, "after\n", "utf-8");
    expect(await readFileCached(file)).toBe("after\n");
  });

  it("re-reads when the size changes even though the mtime is identical", async () => {
    // Two edits inside one mtime are ordinary on a coarse-grained filesystem,
    // so size is the second half of the validator, not decoration.
    const file = freshPath();
    await writeStamped(file, "1234\n");
    await readFileCached(file);

    await writeStamped(file, "123456\n");
    expect(await readFileCached(file)).toBe("123456\n");
  });

  it("keeps serving the cache when neither mtime nor size moved", async () => {
    // The documented limit of the design, pinned so nobody is surprised by it:
    // a same-size edit under an unchanged mtime is invisible to the validator.
    const file = freshPath();
    await writeStamped(file, "aaaa\n");
    await readFileCached(file);

    await writeStamped(file, "bbbb\n");
    expect(await readFileCached(file)).toBe("aaaa\n");
  });

  it("returns null for a file that does not exist", async () => {
    expect(await readFileCached(freshPath("missing.md"))).toBeNull();
  });

  it("returns null for a directory", async () => {
    const sub = freshPath("subdir");
    await mkdir(sub);
    expect(await readFileCached(sub)).toBeNull();
  });

  it("forgets a deleted file rather than serving its last content", async () => {
    const file = freshPath();
    await writeFile(file, "gone soon\n", "utf-8");
    await readFileCached(file);

    await rm(file);
    expect(await readFileCached(file)).toBeNull();

    // Recreated with the same size and mtime as the original: if the delete had
    // not evicted the entry, the stale content would be served here.
    await writeFile(file, "recreated\n", "utf-8");
    expect(await readFileCached(file)).toBe("recreated\n");
  });

  it("keeps entries separate per path", async () => {
    const a = freshPath("a.md");
    const b = freshPath("b.md");
    await writeFile(a, "A\n", "utf-8");
    await writeFile(b, "B\n", "utf-8");
    expect(await readFileCached(a)).toBe("A\n");
    expect(await readFileCached(b)).toBe("B\n");
    expect(await readFileCached(a)).toBe("A\n");
  });

  it("serves concurrent readers of one file the same content", async () => {
    const file = freshPath();
    await writeFile(file, "shared\n", "utf-8");
    const results = await Promise.all(Array.from({ length: 8 }, () => readFileCached(file)));
    expect(results).toEqual(Array.from({ length: 8 }, () => "shared\n"));
  });

  it("evicts the oldest entry once the cap is reached", async () => {
    // The cap is a leak guard, not a tuning knob, so this asserts only that it
    // bites: the first file read is gone after 256 later ones, proven by an
    // edit the validator cannot see.
    const first = freshPath("first.md");
    await writeFile(first, "aaaa\n", "utf-8");
    expect(await readFileCached(first)).toBe("aaaa\n");

    for (let i = 0; i < 256; i++) {
      const filler = freshPath(`filler-${i}.md`);
      await writeFile(filler, `${i}\n`, "utf-8");
      await readFileCached(filler);
    }

    readFileSpy.mockClear();
    expect(await readFileCached(first)).toBe("aaaa\n");
    expect(readFileSpy).toHaveBeenCalledWith(first, "utf-8");
  });
});
