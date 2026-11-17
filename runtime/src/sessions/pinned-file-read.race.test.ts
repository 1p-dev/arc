import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openFileWithinRoot, SafeOpenError } from "../infra/fs-safe.js";
import { readPinnedFile } from "./pinned-file-read.js";

// Roll 103 (2026-11-17): a file replaced by rename while a pin read it was
// refused three times with the words for a link or a protected file, and pinned
// once the writes stopped. A file that changes under the guarded open is read
// again, and one that will not settle is said to be changing; a link, a hard
// link and a protected file stay the answer on the first look.

let root: string;

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "pinned-file-race-")));
  await fs.writeFile(join(root, "ARC.md"), "The arc.\n");
  await fs.writeFile(join(root, "TARGET.md"), "A target.\n");
  await fs.symlink(join(root, "TARGET.md"), join(root, "LINK.md"));
  await fs.link(join(root, "TARGET.md"), join(root, "HARD.md"));
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** What the guarded open throws for a path another file was moved onto between its checks. */
const changedUnder = () =>
  new SafeOpenError("invalid-path", "path is not a regular file under root", {
    cause: new SafeOpenError("path-mismatch", "path changed during read"),
  });

describe("a file that changes under the guarded open", () => {
  it("is read again, and read once the writer has finished", async () => {
    const open = vi.fn(openFileWithinRoot).mockRejectedValueOnce(changedUnder()).mockRejectedValueOnce(changedUnder());
    const pause = vi.fn(async (_ms: number) => {});

    const read = await readPinnedFile({ root, pin: "ARC.md" }, { openFileWithinRoot: open, pause });

    expect(read).toEqual({ pin: "ARC.md", ok: true, text: "The arc.\n", bytes: 9 });
    expect(open).toHaveBeenCalledTimes(3);
    expect(pause.mock.calls.map(([ms]) => ms)).toEqual([40, 80]);
  });

  it("is said to be changing when it will not settle, after three looks, and never as a link or a protected file", async () => {
    const open = vi.fn(async () => {
      throw changedUnder();
    });
    const pause = vi.fn(async (_ms: number) => {});

    expect(await readPinnedFile({ root, pin: "ARC.md" }, { openFileWithinRoot: open, pause })).toEqual({
      pin: "ARC.md",
      ok: false,
      failure: "changing",
    });
    expect(open).toHaveBeenCalledTimes(3);
  });

  it("a file an editor moved away and wrote again, not there when opened and there now, is the same change", async () => {
    const open = vi.fn(openFileWithinRoot).mockRejectedValueOnce(new SafeOpenError("not-found", "file not found"));

    expect(await readPinnedFile({ root, pin: "ARC.md" }, { openFileWithinRoot: open, pause: async () => {} })).toEqual({
      pin: "ARC.md",
      ok: true,
      text: "The arc.\n",
      bytes: 9,
    });
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("a path-mismatch the open reports itself is the same change", async () => {
    const open = vi.fn(async () => {
      throw new SafeOpenError("path-mismatch", "path mismatch");
    });
    expect(
      await readPinnedFile({ root, pin: "ARC.md" }, { openFileWithinRoot: open, pause: async () => {} }),
    ).toMatchObject({
      failure: "changing",
    });
  });
});

describe("what stays the answer on the first look", () => {
  const counted = () => vi.fn(openFileWithinRoot);

  it.each([
    ["a link", "LINK.md"],
    ["a hard link", "HARD.md"],
  ])("%s is refused at once, never read again", async (_case, pin) => {
    const open = counted();
    const pause = vi.fn(async (_ms: number) => {});

    expect(await readPinnedFile({ root, pin }, { openFileWithinRoot: open, pause })).toEqual({
      pin,
      ok: false,
      failure: "refused",
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();
  });

  it("a protected file is refused at once, never read again", async () => {
    const open = counted();
    const protectedPathPolicy = () =>
      ({
        assertPath: async () => {
          throw new Error("protected");
        },
      }) as never;

    expect(
      await readPinnedFile({ root, pin: "ARC.md" }, { openFileWithinRoot: open, protectedPathPolicy }),
    ).toMatchObject({
      failure: "refused",
    });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("a missing file is missing at once", async () => {
    const open = counted();
    expect(await readPinnedFile({ root, pin: "GONE.md" }, { openFileWithinRoot: open })).toEqual({
      pin: "GONE.md",
      ok: false,
      failure: "missing",
    });
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe("a file replaced by rename in a loop while it is pinned", () => {
  it("is read, or said to be changing, and is never refused as a link", async () => {
    const stage = join(root, "stage.md");
    const target = join(root, "RACE.md");
    await fs.writeFile(target, "first\n");
    let writing = true;
    const writer = (async () => {
      let n = 0;
      while (writing) {
        await fs.writeFile(stage, `version ${n++}\n`);
        await fs.rename(stage, target);
      }
    })();
    try {
      const reads = await Promise.all(Array.from({ length: 25 }, () => readPinnedFile({ root, pin: "RACE.md" })));
      for (const read of reads) {
        expect(read.ok || read.failure === "changing").toBe(true);
      }
    } finally {
      writing = false;
      await writer;
    }
  });
});
