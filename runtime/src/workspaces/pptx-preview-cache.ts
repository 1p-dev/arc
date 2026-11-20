/**
 * The PowerPoint preview's cache on disk (`pptx-preview.ts`): where it lives,
 * what counts as a cached PDF, and the hourly sweep that removes old PDFs and
 * the work directories a crash left behind.
 *
 * Cached PDFs are named by the hash of the deck bytes they were converted from
 * (`pptx-preview-deck.ts`), and each conversion copies its deck into a
 * `.work-*` directory beside them.
 */
import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { playerOneStatePath } from "../canon/paths.js";
import { removePinnedTree, withPinnedFolder } from "./pinned-tree.js";

/**
 * Removes the work directory `name` under the cache root through the held root, as every recursive delete here is
 * (`pinned-tree.ts`, #151). The cache is a state-dir tree no agent can write, so a link swapped in mid-delete is not
 * expected; the walk costs no more than `fs.rm` and leaves the recursive-delete guard with no exception to keep.
 */
export async function removeCacheTree(cacheRoot: string, name: string): Promise<void> {
  await withPinnedFolder(cacheRoot, (pin) => removePinnedTree(pin, [name], { missingOk: true }));
}

/**
 * How far past the conversion deadline a work directory's age must be before
 * the sweep treats it as left behind by a crash or restart mid-copy or
 * mid-conversion. A live run's directory is never older than the copy plus
 * the deadline, and the copy of the largest deck takes seconds.
 */
const WORK_DIR_STALE_MARGIN_MS = 10 * 60 * 1000;

/**
 * Where the converted PDFs and the conversion work directories live: the state
 * dir's runtime cache, which a backup leaves behind (`backup/census.ts`,
 * `state/cache`). It is gateway-only: it is not one of the media roots that
 * outbound delivery reads (`media/local-roots.ts`), and it is registered as a
 * protected tree so an agent's file tools cannot write a PDF here for an
 * operator to preview or read one from here to attach
 * (`infra/agent-protected-path.ts`). Before 2026-10-20 the cache sat under the
 * managed temp root, which agents are told to write to and outbound media may
 * read, so an agent could plant a PDF under its deck's known key (adversarial
 * review, S3).
 */
export function resolvePptxPreviewCacheRoot(): string {
  return playerOneStatePath("cache", "pptx-preview");
}

/** Makes the cache root, private to the gateway's user. */
export async function ensureCacheRoot(cacheRoot: string): Promise<void> {
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
  await chmod(cacheRoot, 0o700);
}

/** Where the PDF for a content key is cached. */
export function cachePathForKey(cacheRoot: string, key: string): string {
  return join(cacheRoot, `${key}.pdf`);
}

/** A cached PDF is a regular file of its own, never a link. */
export async function isCachedPdf(filePath: string): Promise<boolean> {
  try {
    const entry = await lstat(filePath);
    return entry.isFile() && entry.size > 0;
  } catch {
    return false;
  }
}

/**
 * The cache's sweep, run at most hourly: cached PDFs older than the cache's
 * age, and work directories older than the conversion deadline plus a margin.
 * The cache is on the persistent state volume (`resolvePptxPreviewCacheRoot`),
 * out of the managed temp reaper's reach, so a `.work-*` directory a crash or
 * restart left mid-copy, holding a deck copy of up to the byte cap, would
 * otherwise stay for good (round-2 review, R2). Only real directories are
 * removed, never a link.
 */
export function createCacheSweeper(options: {
  cacheRoot: string;
  cacheMaxAgeMs: number;
  timeoutMs: number;
}): (at: number) => Promise<void> {
  const { cacheRoot, cacheMaxAgeMs, timeoutMs } = options;
  let lastCleanupAt = 0;
  return async function cleanupStaleCache(at: number): Promise<void> {
    if (at - lastCleanupAt < Math.min(cacheMaxAgeMs, 60 * 60 * 1000)) {
      return;
    }
    lastCleanupAt = at;
    let entries: string[];
    try {
      entries = await readdir(cacheRoot);
    } catch {
      return;
    }
    const workDirMaxAgeMs = timeoutMs + WORK_DIR_STALE_MARGIN_MS;
    await Promise.all(
      entries.map(async (entry) => {
        const isPdf = entry.endsWith(".pdf");
        const isWorkDir = entry.startsWith(".work-");
        if (!isPdf && !isWorkDir) {
          return;
        }
        const entryPath = join(cacheRoot, entry);
        try {
          const entryStat = await lstat(entryPath);
          if (isPdf && at - entryStat.mtimeMs > cacheMaxAgeMs) {
            await rm(entryPath, { force: true });
          } else if (isWorkDir && entryStat.isDirectory() && at - entryStat.mtimeMs > workDirMaxAgeMs) {
            await removeCacheTree(cacheRoot, entry);
          }
        } catch {
          // Another request or the operating system may have removed it.
        }
      }),
    );
  };
}
