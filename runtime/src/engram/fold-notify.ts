import * as nodePath from "node:path";
import { relativeWithin } from "../canon/paths.js";
import { foldNotifyChangesForMemorySystem } from "../knowledge/fold-manager.js";
import { foldIndexedRoot } from "../knowledge/memory-systems.js";

/**
 * Direct Fold change notification for Engram Sleep mutations.
 *
 * Historically Engram Sleep relied solely on the filesystem watcher to forward
 * inbox moves, writes, and deletes to Fold (`T-5a19c7e3d2f8`). If the watcher
 * was degraded, restarting, or overflowing, Fold kept stale index entries for
 * deleted inbox notes until a manual reindex. Recording each committed Sleep
 * mutation here and flushing directly on `memory_system_sleep_complete` (plus a
 * short debounce for mid-run timeouts) closes that gap without adding per-file
 * HTTP chatter.
 *
 * Like `fold-change-notifier.ts`, handles Fold's `"already in progress"`
 * dedup reply by re-queueing the batch with a bounded retry delay so changes
 * are not silently dropped when Fold is busy running an index job.
 */

export type EngramFoldNotifyResult = { job_id?: string; message?: string } | null | undefined;

export type EngramFoldNotifyFn = (
  slug: string,
  files: { changed: string[]; removed: string[] },
) => Promise<EngramFoldNotifyResult | unknown>;

type PendingSpaceBatch = {
  changed: Set<string>;
  removed: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  notifyFn: EngramFoldNotifyFn;
  retryCount: number;
  retryDelayMs: number;
};

const DEBOUNCE_MS = 2_000;
const RETRY_DELAY_MS = 60_000;
const MAX_RETRIES = 5;
const pendingBySlug = new Map<string, PendingSpaceBatch>();
const retryTimers = new Set<ReturnType<typeof setTimeout>>();

/**
 * Translate a Memory Space `system_root`-relative mutation path (e.g.
 * `"memory/inbox/note.md"` or `"inbox/note.md"`) into the path relative to
 * Fold's indexed root (`indexedRootRelative` when known from the snapshot, else
 * `foldIndexedRoot(systemRoot)`). Returns `null` for files outside Fold's
 * indexed root (e.g. top-level contract docs).
 */
export function toEngramFoldRelativePath(
  systemRoot: string,
  relativePath: string,
  indexedRootRelative?: string,
): string | null {
  const cleanRel = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleanRel || cleanRel === ".") {
    return null;
  }
  const resolvedRoot = nodePath.resolve(systemRoot);
  const indexedRoot = indexedRootRelative
    ? nodePath.resolve(resolvedRoot, indexedRootRelative)
    : nodePath.resolve(foldIndexedRoot(resolvedRoot));
  const absoluteFile = nodePath.resolve(resolvedRoot, cleanRel);
  const foldRel = relativeWithin(indexedRoot, absoluteFile, { realpath: false });
  if (!foldRel || foldRel === ".") {
    return null;
  }
  return foldRel.replace(/\\/g, "/");
}

function getOrCreateBatch(
  slug: string,
  notifyFn: EngramFoldNotifyFn,
  retryCount = 0,
  retryDelayMs = RETRY_DELAY_MS,
): PendingSpaceBatch {
  let batch = pendingBySlug.get(slug);
  if (!batch) {
    batch = { changed: new Set(), removed: new Set(), timer: null, notifyFn, retryCount, retryDelayMs };
    pendingBySlug.set(slug, batch);
  } else {
    batch.notifyFn = notifyFn;
    batch.retryCount = Math.max(batch.retryCount, retryCount);
    batch.retryDelayMs = retryDelayMs;
  }
  if (batch.timer) {
    clearTimeout(batch.timer);
  }
  batch.timer = setTimeout(() => {
    void flushEngramFoldNotifications(slug, batch.notifyFn);
  }, DEBOUNCE_MS);
  batch.timer.unref?.();
  return batch;
}

/**
 * Record one or more committed Engram Sleep file mutations for `slug`.
 * Best-effort: never throws into the tool path.
 */
export function recordEngramSleepFoldMutation(params: {
  slug: string;
  systemRoot: string;
  indexedRoot?: string;
  changed?: readonly string[];
  removed?: readonly string[];
  notifyFn?: EngramFoldNotifyFn;
  retryDelayMs?: number;
}): void {
  const slug = params.slug.trim();
  if (!slug || !params.systemRoot) {
    return;
  }
  const notifyFn = params.notifyFn ?? foldNotifyChangesForMemorySystem;
  const changedRels: string[] = [];
  const removedRels: string[] = [];
  for (const p of params.changed ?? []) {
    const rel = toEngramFoldRelativePath(params.systemRoot, p, params.indexedRoot);
    if (rel) {
      changedRels.push(rel);
    }
  }
  for (const p of params.removed ?? []) {
    const rel = toEngramFoldRelativePath(params.systemRoot, p, params.indexedRoot);
    if (rel) {
      removedRels.push(rel);
    }
  }
  if (changedRels.length === 0 && removedRels.length === 0) {
    return;
  }
  const batch = getOrCreateBatch(slug, notifyFn, 0, params.retryDelayMs ?? RETRY_DELAY_MS);
  for (const rel of changedRels) {
    batch.removed.delete(rel);
    batch.changed.add(rel);
  }
  for (const rel of removedRels) {
    batch.changed.delete(rel);
    batch.removed.add(rel);
  }
}

function isAlreadyInProgressReply(result: unknown): boolean {
  if (!result || typeof result !== "object") {
    return false;
  }
  const message = (result as { message?: unknown }).message;
  return typeof message === "string" && /already in progress/i.test(message);
}

/**
 * Flush any pending Sleep mutations for `slug` directly to Fold. Best-effort:
 * swallows transport errors so Fold downtime never blocks Sleep completion,
 * and re-queues with bounded retries when Fold reports an index job is
 * `"already in progress"`.
 */
export async function flushEngramFoldNotifications(slug: string, notifyFn?: EngramFoldNotifyFn): Promise<boolean> {
  const batch = pendingBySlug.get(slug);
  if (!batch) {
    return false;
  }
  if (batch.timer) {
    clearTimeout(batch.timer);
    batch.timer = null;
  }
  pendingBySlug.delete(slug);

  const changed = [...batch.changed];
  const removed = [...batch.removed];
  if (changed.length === 0 && removed.length === 0) {
    return false;
  }
  const deliver = notifyFn ?? batch.notifyFn;
  try {
    const result = await deliver(slug, { changed, removed });
    if (isAlreadyInProgressReply(result)) {
      if (batch.retryCount >= MAX_RETRIES) {
        return false;
      }
      const nextRetry = batch.retryCount + 1;
      const delayMs = batch.retryDelayMs;
      const timer = setTimeout(() => {
        retryTimers.delete(timer);
        const reBatch = getOrCreateBatch(slug, deliver, nextRetry, delayMs);
        for (const rel of changed) {
          if (!reBatch.removed.has(rel)) {
            reBatch.changed.add(rel);
          }
        }
        for (const rel of removed) {
          if (!reBatch.changed.has(rel)) {
            reBatch.removed.add(rel);
          }
        }
        // Flush immediately on retry wake instead of waiting another DEBOUNCE_MS.
        void flushEngramFoldNotifications(slug, deliver);
      }, delayMs);
      timer.unref?.();
      retryTimers.add(timer);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Reset pending Sleep notification batches and retry timers (tests). */
export function resetEngramFoldNotificationsForTests(): void {
  for (const batch of pendingBySlug.values()) {
    if (batch.timer) {
      clearTimeout(batch.timer);
    }
  }
  pendingBySlug.clear();
  for (const timer of retryTimers) {
    clearTimeout(timer);
  }
  retryTimers.clear();
}
