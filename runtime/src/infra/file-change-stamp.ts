import fs from "node:fs";

/**
 * How recently a file may have changed for its stamp to be trusted. File times come from a coarse clock (a few
 * milliseconds on Linux), so two writes in place of the same size inside one tick can leave the same stamp. A file
 * changed within this window is read again every time, the "racy clean" rule git uses for its index.
 */
export const FILE_CHANGE_STAMP_SETTLE_MS = 1_000;

/**
 * A file's identity for a cache that answers "has this file changed since I read it": inode, size, modification and
 * change times. A save that renames a new file in changes the inode; a write in place changes the times; a permission
 * change changes the change time. `"absent"` when there is no file.
 *
 * Undefined when the stamp cannot be trusted, and the caller must read the file instead of its cache: the file could
 * not be checked, or it changed too recently (FILE_CHANGE_STAMP_SETTLE_MS). Take the stamp before reading the file, so
 * a write during the read leaves a stamp that no longer matches.
 */
export function fileChangeStamp(filePath: string, now: number = Date.now()): string | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? "absent" : undefined;
  }
  if (now - Math.max(stat.mtimeMs, stat.ctimeMs) < FILE_CHANGE_STAMP_SETTLE_MS) {
    return undefined;
  }
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}
