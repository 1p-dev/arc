import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

/**
 * Temp path for an atomic write.
 *
 * The UUID is what makes it unique. pid + millisecond is NOT enough: two writers
 * inside ONE process routinely start in the same millisecond (several app children
 * exiting together, a boot sweep persisting in a loop). They then share a temp path,
 * both fill it, the first `rename` moves it away, and the second `rename` fails with
 * ENOENT -- reported as an unhandled rejection wherever the write was fired with `void`.
 */
export function uniqueTempPath(target: string): string {
  return `${target}.${process.pid}.${randomUUID()}.tmp`;
}

/**
 * Windows can refuse a rename onto a target another writer is touching (EPERM/EACCES);
 * POSIX just swaps the inode. Same bounded-retry answer the `write-file-atomic`
 * package settled on, without taking the dependency.
 */
const RENAME_RETRY_DELAYS_MS = [1, 5, 15, 40, 100];

async function renameWithContentionRetry(tmp: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tmp, target);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if ((code !== "EPERM" && code !== "EACCES") || delay === undefined) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/**
 * Write a file all-or-nothing: fill a unique temp file, then `rename` it over the
 * target. `rename(2)` is atomic on the same filesystem, so a reader always sees a
 * complete document -- the old one or the new one, never a partial or 0-byte file.
 * A failed write leaves the target untouched and takes its temp file with it.
 *
 * Concurrent atomic writes to the same target degrade to last-write-wins. Where a
 * lost update matters, serialise the callers (see `persistMounts` in host-site.ts).
 */
export async function writeFileAtomic(target: string, data: string): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = uniqueTempPath(target);
  try {
    await fs.writeFile(tmp, data, "utf-8");
    await renameWithContentionRetry(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}
