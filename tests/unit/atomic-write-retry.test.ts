// The rename-contention retry, in its own file because it needs `node:fs/promises`
// mocked and the rest of the atomic-write suite must run against the real
// filesystem.
//
// The retry exists for Windows, which refuses a rename onto a target another
// writer has open (EPERM/EACCES) where POSIX just swaps the inode. That means
// the branch is unreachable on the machines this repository tests on, and a
// mocked rename is the only way to prove the ladder is walked, that it gives up,
// and -- the part that would bite -- that it does NOT retry any other error.

import { beforeEach, describe, expect, it, vi } from "vitest";

const rename = vi.fn();
const writeFile = vi.fn(async () => undefined);
const mkdir = vi.fn(async () => undefined);
const rm = vi.fn(async () => undefined);

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const mocked = { ...actual, rename, writeFile, mkdir, rm };
  return { ...mocked, default: mocked };
});

const { writeFileAtomic } = await import("../../plugin/src/atomic-write.js");

function errno(code: string): NodeJS.ErrnoException {
  const err = new Error(code) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

beforeEach(() => {
  rename.mockReset();
  writeFile.mockClear();
  mkdir.mockClear();
  rm.mockClear();
});

describe("rename contention retry", () => {
  it("retries EPERM and settles once the target frees up", async () => {
    rename
      .mockRejectedValueOnce(errno("EPERM"))
      .mockRejectedValueOnce(errno("EPERM"))
      .mockResolvedValueOnce(undefined);

    await expect(writeFileAtomic("/tmp/does-not-matter.json", "{}\n")).resolves.toBeUndefined();
    expect(rename).toHaveBeenCalledTimes(3);
    // The write succeeded, so nothing is cleaned up behind it.
    expect(rm).not.toHaveBeenCalled();
  });

  it("retries EACCES as well", async () => {
    rename.mockRejectedValueOnce(errno("EACCES")).mockResolvedValueOnce(undefined);
    await expect(writeFileAtomic("/tmp/does-not-matter.json", "{}\n")).resolves.toBeUndefined();
    expect(rename).toHaveBeenCalledTimes(2);
  });

  it("gives up after the ladder and rethrows the last error", async () => {
    // Five delays in the ladder, so six attempts and no seventh.
    rename.mockRejectedValue(errno("EPERM"));
    await expect(writeFileAtomic("/tmp/does-not-matter.json", "{}\n")).rejects.toMatchObject({
      code: "EPERM",
    });
    expect(rename).toHaveBeenCalledTimes(6);
    // The temp file is removed on the way out.
    expect(rm).toHaveBeenCalledTimes(1);
  });

  it("does not retry an error that contention cannot explain", async () => {
    // ENOENT here means the temp file went missing, ENOSPC means the disk is
    // full. Retrying either would turn a fast failure into five sleeps and hide
    // the cause behind a delay.
    for (const code of ["ENOENT", "ENOSPC", "EISDIR", "EXDEV"]) {
      rename.mockReset();
      rm.mockClear();
      rename.mockRejectedValue(errno(code));
      await expect(writeFileAtomic("/tmp/does-not-matter.json", "{}\n")).rejects.toMatchObject({
        code,
      });
      expect(rename).toHaveBeenCalledTimes(1);
      expect(rm).toHaveBeenCalledTimes(1);
    }
  });

  it("removes the temp file when the write itself fails, before any rename", async () => {
    writeFile.mockRejectedValueOnce(errno("ENOSPC"));
    await expect(writeFileAtomic("/tmp/does-not-matter.json", "{}\n")).rejects.toMatchObject({
      code: "ENOSPC",
    });
    expect(rename).not.toHaveBeenCalled();
    expect(rm).toHaveBeenCalledTimes(1);
  });

  it("swallows a failure to clean the temp file, and still reports the real error", async () => {
    rename.mockRejectedValue(errno("ENOSPC"));
    rm.mockRejectedValueOnce(errno("EACCES"));
    await expect(writeFileAtomic("/tmp/does-not-matter.json", "{}\n")).rejects.toMatchObject({
      code: "ENOSPC",
    });
  });
});
