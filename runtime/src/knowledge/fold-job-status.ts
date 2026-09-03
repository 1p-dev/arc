/**
 * One reading of a Fold indexing job, for every consumer in this runtime.
 *
 * Fold's issue #39 work (0.5.52) changed what a job status means, and the
 * consumers here predate it:
 *
 * - `paused` is Fold holding the work because something outside it is
 *   unavailable, usually an embedding provider's quota. Fold keeps the job's
 *   checkpoint, spends no retry budget, and resumes it itself when the
 *   provider recovers. It is WAITING. Reading it as a failure invents an
 *   incident, and requeuing it buys nothing at all: Fold dedupes active jobs,
 *   which is exactly the pointlessness #681 removed from the boot probe.
 * - `completed` with `failed_items > 0` is a finished pass that left files
 *   unindexed, permanently, until their bytes change. Before Fold 0.5.49 such
 *   a job reported "completed successfully" with no error, which is the
 *   silence this reading exists to replace.
 * - `failed` is retries exhausted. That one is a failure.
 *
 * `blocked_reason` is a column on Fold's jobs table (its migration 005) but
 * 0.5.54 does not put it on the wire: `crates/fold-core/src/api/status.rs`
 * `JobInfo` carries no such field, and its `metadata` is the job payload. So
 * the reason is read from the top level, then from the payload, and when
 * neither has it the reading says the server did not report one rather than
 * asserting `provider_unavailable` because it is the common case.
 *
 * Progress is clamped into 0..100. Fold capped it server-side in 0.5.54 (its
 * issue #32) but tenant sidecars still run 0.5.50 and 0.5.52, where a resumed
 * job that re-walks checkpointed items reports more processed items than it
 * has and a progress bar renders 137%.
 */

import type { FoldJobInfo } from "./fold-client.js";

export type FoldJobPhase = "waiting" | "running" | "done" | "failed" | "cancelled";

export interface FoldJobReading {
  id: string | null;
  /** Fold's own status string, kept so a state this runtime has not been
   *  taught about is still visible rather than flattened. */
  status: string;
  phase: FoldJobPhase;
  /** Fold is holding this work and will carry on by itself. Never a reason to
   *  queue anything (#681). */
  waiting: boolean;
  /** The job itself failed. Per-file failures on a completed pass are
   *  `failedItems`, not this. */
  failed: boolean;
  /** Why Fold paused, when the server says. Null on 0.5.54, which does not
   *  expose it. */
  blockedReason: string | null;
  processedItems: number | null;
  totalItems: number | null;
  /** Files this pass could not index. Permanent until the files change. */
  failedItems: number;
  /** 0 to 100 inclusive, or null when the job says nothing about progress. */
  progressPercent: number | null;
  error: string | null;
  /** One sentence, safe to show an operator or an agent. */
  description: string;
}

/** Clamp a server-supplied percentage into 0..100. Anything that is not a
 *  finite number is null: a missing percentage is not zero per cent. */
export function clampFoldProgress(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return Math.min(100, Math.max(0, value));
}

/** Derive a percentage from item counts when the server sends none. A job
 *  with nothing to do is complete, not divided by zero. */
export function foldProgressFromItems(processed: unknown, total: unknown): number | null {
  if (typeof processed !== "number" || !Number.isFinite(processed)) {
    return null;
  }
  if (typeof total !== "number" || !Number.isFinite(total)) {
    return null;
  }
  if (total <= 0) {
    return 100;
  }
  return clampFoldProgress(Math.round((processed / total) * 100));
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readBlockedReason(job: FoldJobInfo): string | null {
  const direct = typeof job.blocked_reason === "string" ? job.blocked_reason.trim() : "";
  if (direct) {
    return direct;
  }
  const fromPayload = job.metadata?.blocked_reason;
  return typeof fromPayload === "string" && fromPayload.trim() ? fromPayload.trim() : null;
}

function describe(reading: Omit<FoldJobReading, "description">): string {
  if (reading.phase === "waiting") {
    if (reading.status === "paused") {
      if (reading.blockedReason === "provider_unavailable") {
        return "Fold paused this indexing job because its embedding provider is unavailable, and resumes it itself when the provider recovers. Nothing to do.";
      }
      if (reading.blockedReason) {
        return `Fold paused this indexing job (${reading.blockedReason}) and resumes it itself. Nothing to do.`;
      }
      return "Fold paused this indexing job and resumes it itself; this Fold does not report why. Nothing to do.";
    }
    if (reading.status === "retry") {
      return "Fold is waiting to retry this indexing job.";
    }
    return "Fold has queued this indexing job and has not started it yet.";
  }
  if (reading.phase === "running") {
    if (reading.processedItems !== null && reading.totalItems !== null) {
      const percent = reading.progressPercent !== null ? ` (${reading.progressPercent}%)` : "";
      return `Fold is indexing: ${reading.processedItems} of ${reading.totalItems} item(s)${percent}.`;
    }
    return reading.progressPercent !== null
      ? `Fold is indexing: ${reading.progressPercent}% done.`
      : "Fold is indexing.";
  }
  if (reading.phase === "failed") {
    return reading.error
      ? `Fold gave up on this indexing job after exhausting its retries: ${reading.error}.`
      : "Fold gave up on this indexing job after exhausting its retries.";
  }
  if (reading.phase === "cancelled") {
    return "This indexing job was cancelled.";
  }
  if (reading.failedItems > 0) {
    return `Fold finished this pass, but ${reading.failedItems} file(s) could not be indexed; those failures stay until the files change. Job logs carry the per-file detail.`;
  }
  return "Fold finished this pass.";
}

/** Read one job the way every surface in this runtime should read it. */
export function readFoldJob(job: FoldJobInfo): FoldJobReading {
  const status = typeof job.status === "string" ? job.status : "";
  const waiting = status === "paused" || status === "pending" || status === "retry";
  const failed = status === "failed";
  const phase: FoldJobPhase = waiting
    ? "waiting"
    : failed
      ? "failed"
      : status === "cancelled"
        ? "cancelled"
        : status === "completed"
          ? "done"
          : "running";

  const processedItems = numberOrNull(job.processed_items);
  const totalItems = numberOrNull(job.total_items);
  const reported = clampFoldProgress(job.progress);
  const partial: Omit<FoldJobReading, "description"> = {
    id: typeof job.id === "string" ? job.id : null,
    status,
    phase,
    waiting,
    failed,
    blockedReason: readBlockedReason(job),
    processedItems,
    totalItems,
    failedItems: numberOrNull(job.failed_items) ?? 0,
    progressPercent:
      phase === "done" ? (reported ?? 100) : (reported ?? foldProgressFromItems(processedItems, totalItems)),
    error: typeof job.error === "string" && job.error.trim() ? job.error.trim() : null,
  };
  return { ...partial, description: describe(partial) };
}

/**
 * Which of a project's jobs describes its index right now.
 *
 * Fold lists jobs newest first, so with no job running the head row is the
 * last pass and the only one whose `failed_items` still says anything about
 * what is indexed. When project health names a current job, that one wins.
 */
export function pickFoldIndexingJob(
  jobs: readonly FoldJobInfo[] | null | undefined,
  currentJobId: string | null | undefined,
): FoldJobInfo | null {
  if (!jobs || jobs.length === 0) {
    return null;
  }
  if (currentJobId) {
    const current = jobs.find((job) => job.id === currentJobId);
    if (current) {
      return current;
    }
  }
  return jobs[0] ?? null;
}
