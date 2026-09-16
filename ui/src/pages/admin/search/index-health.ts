/**
 * Reading the search index's state, as the page presents it.
 *
 * Pure functions, no React: what the page has to decide (is it working, is it
 * stuck, how often should we ask again) is worth testing directly.
 */
import type { SearchIndexerStatus } from "@/gateway/jobsApi";

export type IndexRun = NonNullable<NonNullable<SearchIndexerStatus["runs"]>["latest"]>;

/**
 * A run reports progress about every two seconds while it is working, so we
 * poll at roughly that rate to watch one and back off hard when nothing is
 * happening. The page is the only caller and unmounts when the operator
 * leaves, so the fast rate exists only while somebody is actually looking.
 */
export const INDEX_POLL_ACTIVE_MS = 3_000;
export const INDEX_POLL_IDLE_MS = 30_000;

/**
 * How quiet a working run has to go before we stop calling it healthy.
 *
 * Keyed off the last progress report, never off how long the run has been
 * going: a full reindex here legitimately runs for seven minutes, and judging
 * that by elapsed time is what produced a false stall report (issue #402).
 */
export const PROGRESS_STALE_MS = 90_000;

export function isRunActive(run: IndexRun | null | undefined): boolean {
  return run?.status === "running";
}

export function runCounts(run: IndexRun | null | undefined) {
  return {
    processed: run?.processedCount ?? 0,
    upserted: run?.upsertedCount ?? 0,
    deleted: run?.deletedCount ?? 0,
    errors: run?.errorCount ?? 0,
  };
}

export type ProgressHealth =
  | { kind: "unreported" }
  | { kind: "beating"; agoMs: number }
  | { kind: "quiet"; agoMs: number };

/**
 * How alive a running run looks, from its last progress stamp.
 *
 * `unreported` is its own answer rather than a failure: runs that began before
 * the indexer could report progress carry no stamp at all, and an absent
 * instrument must not read as a stalled one.
 */
export function progressHealth(run: IndexRun | null | undefined, nowMs: number): ProgressHealth {
  const stamp = run?.progressAt ? Date.parse(run.progressAt) : Number.NaN;
  if (!Number.isFinite(stamp)) return { kind: "unreported" };
  const agoMs = Math.max(0, nowMs - stamp);
  return agoMs > PROGRESS_STALE_MS ? { kind: "quiet", agoMs } : { kind: "beating", agoMs };
}

export type IndexHealth = {
  tone: "ok" | "warn" | "bad" | "unknown";
  label: string;
  /** One line under the label; null when the label says enough. */
  detail: string | null;
};

/** The single answer the top of the page leads with. */
export function indexHealth(
  status: SearchIndexerStatus | null,
  nowMs: number,
  loading: boolean,
): IndexHealth {
  if (!status) {
    return loading
      ? { tone: "unknown", label: "Checking…", detail: null }
      : { tone: "unknown", label: "Unknown", detail: "The runtime has not answered yet." };
  }
  if (!status.configured) {
    return {
      tone: "warn",
      label: "Not set up",
      detail: "No search service is configured, so chats and files are not searchable.",
    };
  }
  if (!status.ok) {
    return {
      tone: "bad",
      label: "Unreachable",
      detail: status.error ?? "The search service did not answer.",
    };
  }
  // A check that did not come back is not an outage. The runtime hands us the
  // last reading the indexer gave and how old it is, and the honest line is
  // that we do not know right now -- reporting it as a dead index is the false
  // outage of the 0.3.244 shakedown (abnormality 16), on a service that was
  // answering in a few hundred milliseconds throughout.
  if (status.stale) {
    return {
      tone: "warn",
      label: "Status unavailable",
      detail: `The last check did not come back. Showing the reading from ${formatAgo(status.ageMs ?? 0)} ago.`,
    };
  }

  const run = status.runs?.latest ?? null;
  if (isRunActive(run)) {
    const health = progressHealth(run, nowMs);
    if (health.kind === "quiet") {
      return {
        tone: "warn",
        label: "Working, but quiet",
        detail: `No progress reported for ${formatAgo(health.agoMs)}.`,
      };
    }
    return { tone: "ok", label: "Indexing now", detail: null };
  }

  if (run?.status === "failed") {
    return {
      tone: "bad",
      label: "Last run failed",
      detail: run.errorText ?? "The last indexing run did not finish.",
    };
  }
  return { tone: "ok", label: "Healthy", detail: null };
}

/** Ask often while a run is moving, rarely when nothing is happening. */
export function pollIntervalFor(status: SearchIndexerStatus | null): number {
  return isRunActive(status?.runs?.latest) ? INDEX_POLL_ACTIVE_MS : INDEX_POLL_IDLE_MS;
}

export function formatAgo(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

/** Elapsed time of a run, live while it is going. */
export function runElapsedMs(run: IndexRun | null | undefined, nowMs: number): number | null {
  const started = run?.startedAt ? Date.parse(run.startedAt) : Number.NaN;
  if (!Number.isFinite(started)) return null;
  const finished = run?.finishedAt ? Date.parse(run.finishedAt) : Number.NaN;
  const end = Number.isFinite(finished) ? finished : nowMs;
  return Math.max(0, end - started);
}

export type DocumentGroup = { type: string; label: string; count: number; share: number };

const TYPE_LABELS: Record<string, string> = {
  session: "Chats",
  sessions: "Chats",
  message: "Messages",
  messages: "Messages",
  workspace_file: "Workspace files",
  workspaceFile: "Workspace files",
  file: "Files",
  document: "Documents",
  job: "Jobs",
  memory: "Memories",
};

export function documentTypeLabel(type: string): string {
  const known = TYPE_LABELS[type];
  if (known) return known;
  const clean = type.replace(/[_-]+/g, " ").trim();
  return clean ? clean[0].toUpperCase() + clean.slice(1) : type;
}

/** Largest first, with each type's share of the total for the bar widths. */
export function documentGroups(status: SearchIndexerStatus | null): DocumentGroup[] {
  const byType = status?.documents?.byType ?? {};
  const entries = Object.entries(byType).filter(([, count]) => count > 0);
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  return entries
    .sort((a, b) => b[1] - a[1])
    .map(([type, count]) => ({
      type,
      label: documentTypeLabel(type),
      count,
      share: total > 0 ? count / total : 0,
    }));
}
