/**
 * What Fold saw and did not put in the index, per project, shaped once and
 * cached.
 *
 * The blind spot this closes (investigated 2026-09-11): Fold
 * skipped 18 JSON files of 2.5 to 40.8 MB under one project and reported
 * `files_skipped: 5`, and two files that failed summarisation stayed unindexed
 * while the project's health read "healthy". An operator searching that corpus
 * got nothing back and had no way to learn why. Fold owns the record
 * (1p-dev/fold#44); this runtime sweeps it, caches it, and shows it.
 *
 * Everything here is PURE or cache: no Fold call lives in this module, and no
 * consumer of the cache may make one (operator ruling 2026-09-12). The sweep in
 * `fold-unindexed-sweep.ts` is the only writer.
 *
 * Kept apart from `fold-client.ts` so that a reader of the cache -- an RPC
 * handler, the `fold_status` tool -- does not drag the HTTP client, the request
 * gate and the credential graph behind it into its module graph, for the reason
 * `fold-endpoint-url.ts` records.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type {
  FoldIndexHealthJob,
  FoldIndexHealthReport,
  FoldJobInfo,
  FoldProjectStats,
  FoldProjectStatus,
  FoldUnindexedFile,
} from "./fold-client.js";

/**
 * Reasons a file is out of the index on purpose and no one need act.
 *
 * The distinction earns its place: without it every instance carries a standing
 * warning about two files too small to chunk, which is how a warning surface
 * stops being read. These five stay visible in the breakdown and never raise
 * the strip or the notice by themselves.
 */
export const FOLD_BENIGN_UNINDEXED_REASONS = [
  "tiny_file",
  "no_chunks",
  "binary_file",
  "excluded_by_pattern",
  "unreadable",
] as const;

export function isBenignFoldUnindexedReason(reason: string): boolean {
  return (FOLD_BENIGN_UNINDEXED_REASONS as readonly string[]).includes(reason);
}

/**
 * Reasons a file did not reach the index BECAUSE something went wrong, rather
 * than because Fold decided not to index it.
 *
 * These are the rows the report's `files_failed` counts, and the only ones a
 * retry can do anything about. The sibling of the benign list above, and here
 * for the same reason: a reason can be neither, because `file_too_large` is a
 * deliberate skip that still needs a person. The vocabulary itself belongs to
 * the client (`FOLD_UNINDEXED_REASONS`); what a reason MEANS to this runtime
 * belongs here, which also keeps the value import out of this module's graph.
 */
export const FOLD_FAILURE_UNINDEXED_REASONS = ["index_failed", "summary_failed", "embedding_failed"] as const;

export function isFoldFailureUnindexedReason(reason: string): boolean {
  return (FOLD_FAILURE_UNINDEXED_REASONS as readonly string[]).includes(reason);
}

/**
 * Fold's verdict words that mean "nothing is wrong with this index".
 *
 * `/projects/:id/status` answers healthy, degraded or unhealthy, and the
 * project health route answers `ready` among the longer status vocabulary. Both
 * reach this module as a bare string, so both clean words live here.
 */
const HEALTHY_FOLD_VERDICTS = ["healthy", "ready"] as const;

export function isHealthyFoldVerdict(verdict: string): boolean {
  return (HEALTHY_FOLD_VERDICTS as readonly string[]).includes(verdict.trim().toLowerCase());
}

/** Where a block's numbers came from. Consumers say so rather than implying the file list exists. */
export type FoldUnindexedSource = "health_report" | "stats_status";

export type FoldUnindexedBlock = {
  /** Files Fold's own include/ignore globs match. */
  seen: number | null;
  indexed: number | null;
  /** Files Fold deliberately did not index. */
  skipped: number | null;
  /** Files Fold tried and could not index, transient retries included. */
  failed: number | null;
  byReason: Record<string, number>;
  /** True when `byReason` covers every unindexed file rather than one page. */
  byReasonComplete: boolean;
  /** Failed files by stage (summary, embedding, vector_store, storage, other, unknown). */
  byStage: Record<string, number>;
  /**
   * Files Fold sees, has no memory row for, and did not record as a skip or a
   * failure -- the oversize files a Fold before 0.5.57 does not report at all.
   * Null when the server does not carry both sides of the subtraction.
   */
  unaccounted: number | null;
  /**
   * The number the strip, the tool and the notice lead with: settled skips and
   * settled failures somebody has to DO something about.
   *
   * Benign skips are out (too small, binary, no chunks, excluded by a pattern)
   * and so is anything Fold is retrying by itself -- see `retrying`. What is
   * left is an oversize export, a file that failed and stayed failed, a reason
   * this build has never heard of, and the gap a server cannot explain.
   */
  actionable: number;
  /**
   * Files Fold retries on its own next pass (`transient`), counted separately
   * and never added to `actionable`.
   *
   * Its own line, because it is the difference between "do something" and
   * "wait". Counted from the page in hand, so on a list too long for one page
   * it is a floor, which pushes `actionable` up rather than down: the operator
   * is shown more than they must act on, never less.
   */
  retrying: number;
  /** Unindexed rows this runtime reported as not-sent (`origin: "client"`), from the page in hand. */
  notSent: number;
  /** First page of the unindexed list. Empty on a server without fold#44. */
  files: FoldUnindexedFile[];
  /** Unindexed files across all pages, when the server says. */
  filesTotal: number | null;
  hasMore: boolean;
  /** Fold's own verdict where it has one; otherwise this runtime's reading. */
  verdict: string | null;
  /**
   * The first issue Fold named for this project, when its verdict is not
   * healthy: "Project root path does not exist: /data/...", "Vector collection
   * not found in Qdrant", "N failed jobs in last 24h". Fold's words, not ours.
   */
  healthIssue: string | null;
  source: FoldUnindexedSource;
  /** One sentence, owned here so the UI, the tool and the notice cannot drift. */
  summary: string;
  /** The retrying line, when anything is retrying. Null otherwise, and never folded into `summary`. */
  retryingSummary: string | null;
  /** The last index and reindex attempts, and the heal history, when the report carries them. */
  lastIndexJob: FoldIndexHealthJob | null;
  lastReindexJob: FoldIndexHealthJob | null;
  healHistory: FoldIndexHealthJob[];
  checkedAt: string;
  /**
   * A retry this instance queued since the last sweep.
   *
   * The runtime observes no Fold job-completion event, so the counts above do
   * not move the moment a retry is accepted. Saying what was queued is honest
   * where a silently unchanged count is not, and the next sweep clears it by
   * replacing the entry.
   */
  retryQueued?: { jobId: string | null; at: string; files: number } | null;
};

export type FoldUnindexedEntry = {
  runtimeId: string;
  project: { id: string; slug: string | null; name: string };
  block: FoldUnindexedBlock;
};

function nonNegative(value: number | null): number {
  return value !== null && value > 0 ? value : 0;
}

function sumReasons(byReason: Record<string, number>, keep: (reason: string) => boolean): number {
  let total = 0;
  for (const [reason, count] of Object.entries(byReason)) {
    if (count > 0 && keep(reason)) {
      total += count;
    }
  }
  return total;
}

/** Reason counts over a list of files. Used when the server pages the list but sends no breakdown. */
export function countFoldUnindexedReasons(files: readonly FoldUnindexedFile[]): Record<string, number> {
  const byReason: Record<string, number> = {};
  for (const file of files) {
    byReason[file.reason] = (byReason[file.reason] ?? 0) + 1;
  }
  return byReason;
}

const REASON_PHRASES: Record<string, string> = {
  file_too_large: "over the size limit",
  binary_file: "binary",
  tiny_file: "too small to index",
  no_chunks: "with no indexable sections",
  index_failed: "that failed to index",
  summary_failed: "that failed to summarise",
  embedding_failed: "that failed to embed",
  excluded_by_pattern: "excluded by a pattern",
  unreadable: "that couldn't be read (check file permissions)",
};

/**
 * Thousands separated, locale PINNED.
 *
 * A bare `toLocaleString()` reads the container's locale, so the same sentence
 * would come out "1,171" on one tenant and "1.171" on another, and this string
 * is delivered into a chat and asserted in tests. The repository writes British
 * English, so the sentence does too, wherever the pod happens to be.
 */
function count(value: number): string {
  return value.toLocaleString("en-GB");
}

function reasonPhrase(reason: string): string {
  return REASON_PHRASES[reason] ?? reason.replaceAll("_", " ");
}

/**
 * The one sentence. "18 files not indexed in train-the-brain: 18 over the size
 * limit, 2 that failed to summarise."
 *
 * Built here rather than in each surface because the UI cannot import this
 * module and would otherwise own a second copy of the wording; it renders this
 * string and keeps only its per-file reason labels, which
 * `fold-unindexed-reason-parity.test.ts` pins against the vocabulary.
 *
 * Files Fold is retrying by itself are NOT in this sentence. They have their
 * own, from `describeFoldRetrying`, because the two ask different things of
 * whoever reads them.
 */
export function describeFoldUnindexed(params: {
  projectName: string;
  actionable: number;
  byReason: Record<string, number>;
  source: FoldUnindexedSource;
  unaccounted: number | null;
  /** Reason counts already spoken for by `retrying`, so the breakdown does not double-count them. */
  retryingByReason?: Record<string, number>;
  /** Fold's own verdict word and first issue, when it has them. */
  health?: { verdict: string | null; issue: string | null };
}): string {
  if (params.actionable <= 0) {
    // A zero count on an index Fold calls unhealthy is not completeness: on mai
    // those sources are ones whose root is not mounted into the Fold container
    // or whose vector collection is missing, and no amount of indexing fixes
    // either. Saying "everything is indexed" beside a verdict of "unhealthy" is
    // the surface contradicting itself, so it says what Fold says instead.
    const verdict = params.health?.verdict?.trim();
    if (verdict && !isHealthyFoldVerdict(verdict)) {
      const issue = params.health?.issue?.trim();
      return `Fold reports this index ${verdict}${issue ? `: ${issue}` : ""}.`;
    }
    return `Everything Fold can index in ${params.projectName} is indexed.`;
  }
  const retrying = params.retryingByReason ?? {};
  const parts = Object.entries(params.byReason)
    .map(([reason, value]) => [reason, value - (retrying[reason] ?? 0)] as const)
    .filter(([reason, value]) => value > 0 && !isBenignFoldUnindexedReason(reason))
    .toSorted((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([reason, value]) => `${count(value)} ${reasonPhrase(reason)}`);
  const unaccounted = nonNegative(params.unaccounted);
  if (unaccounted > 0) {
    parts.push(
      params.source === "stats_status"
        ? `${count(unaccounted)} Fold saw but did not index or report`
        : `${count(unaccounted)} unaccounted for`,
    );
  }
  const noun = params.actionable === 1 ? "file" : "files";
  const detail = parts.length > 0 ? `: ${parts.join(", ")}` : "";
  return `${count(params.actionable)} ${noun} not indexed in ${params.projectName}${detail}.`;
}

/**
 * The retrying line. "Fold is retrying 3 files in train-the-brain; nothing to do."
 *
 * Separate from the sentence above and never merged into it. A transient file
 * is a file Fold picks up again on its own next pass, so the only honest thing
 * to tell an operator about it is that it is in hand -- and the moment that
 * appears in the same sentence as an oversize export, both stop being read.
 */
export function describeFoldRetrying(params: { projectName: string; retrying: number }): string | null {
  if (params.retrying <= 0) {
    return null;
  }
  const noun = params.retrying === 1 ? "file" : "files";
  return `Fold is retrying ${count(params.retrying)} ${noun} in ${params.projectName}; nothing to do.`;
}

/**
 * Build the block from Fold's #44 report (Fold 0.5.57 and later).
 *
 * Three things the report gives that a page of files cannot, and all three are
 * used here rather than recomputed:
 *
 * - `unindexed_by_reason` is the breakdown across ALL pages, so the reason
 *   counts are complete even when the file list is one page of many. Only when
 *   a server sends no map at all does this fall back to counting the page.
 * - `files_failed` is every failed file, transient retries included. The
 *   transient ones are counted off the page in hand and subtracted, so what is
 *   left is the failures that STAYED failed. On a list too long for one page
 *   that subtraction is short, which overstates `actionable` rather than
 *   understating it -- the safe direction for a warning surface.
 * - `verdict` is Fold's own word and wins outright. Our counts still drive the
 *   sentence; they never overrule the verdict.
 *
 * The report's list is the complete account of what is missing, so a failed
 * file is already in `unindexed_by_reason` under its failure reason and adding
 * `files_failed` on top would count it twice. `unaccounted` covers the other
 * direction: files the report itself cannot explain. On 0.5.57 it is always
 * zero, because `files_seen` is defined as indexed plus skipped plus failed;
 * it is kept for a server that counts differently.
 */
export function buildFoldUnindexedBlockFromReport(params: {
  projectName: string;
  report: FoldIndexHealthReport;
  checkedAt?: string;
}): FoldUnindexedBlock {
  const { report } = params;
  const filesTotal = report.page.total ?? (report.page.has_more ? null : report.unindexed.length);
  const serverByReason = Object.keys(report.unindexed_by_reason).length > 0;
  const byReason = serverByReason ? { ...report.unindexed_by_reason } : countFoldUnindexedReasons(report.unindexed);
  const byReasonComplete = serverByReason || !report.page.has_more;

  const transientFiles = report.unindexed.filter((file) => file.transient);
  const retrying = transientFiles.length;
  const retryingByReason = countFoldUnindexedReasons(transientFiles);
  const notSent = report.unindexed.filter((file) => file.origin === "client").length;

  // Failures come from the counter, not from the reason map, because the map
  // mixes skips and failures under one set of keys and only the counter knows
  // which rows Fold classed as failures.
  const settledFailed = Math.max(0, nonNegative(report.files_failed) - retrying);
  const actionableSkips = sumReasons(
    byReason,
    (reason) => !isBenignFoldUnindexedReason(reason) && !isFoldFailureUnindexedReason(reason),
  );
  const listed = filesTotal ?? nonNegative(report.files_skipped) + nonNegative(report.files_failed);
  const unaccounted =
    report.files_seen !== null && report.files_indexed !== null
      ? Math.max(0, report.files_seen - report.files_indexed - listed)
      : null;
  // With neither a reason map nor a list that fits in one page, the whole list
  // counts: a project with more unindexed files than fit in a page has earned
  // the strip whatever the reasons turn out to be. 0.5.57 always sends the map,
  // so this is the branch a partial server takes, and it errs upwards.
  const actionable = byReasonComplete
    ? actionableSkips + settledFailed + nonNegative(unaccounted)
    : Math.max(0, (filesTotal ?? listed) - retrying) + nonNegative(unaccounted);
  // Fold's own word wins when it has one. Only where it does not does this
  // runtime supply a verdict, and then only from what it counted.
  const verdict = report.verdict ?? (actionable > 0 ? "degraded" : "healthy");
  return {
    seen: report.files_seen,
    indexed: report.files_indexed,
    skipped: report.files_skipped,
    failed: report.files_failed,
    byReason,
    byReasonComplete,
    byStage: { ...report.failed_by_stage },
    unaccounted,
    actionable,
    retrying,
    notSent,
    files: report.unindexed,
    filesTotal,
    hasMore: report.page.has_more,
    verdict,
    healthIssue: null,
    source: "health_report",
    summary: describeFoldUnindexed({
      projectName: params.projectName,
      actionable,
      byReason,
      source: "health_report",
      unaccounted,
      retryingByReason,
      health: { verdict, issue: null },
    }),
    retryingSummary: describeFoldRetrying({ projectName: params.projectName, retrying }),
    lastIndexJob: report.last_index_job,
    lastReindexJob: report.last_reindex_job,
    healHistory: report.heal_history,
    checkedAt: params.checkedAt ?? new Date().toISOString(),
  };
}

/**
 * Build the block from what a Fold without #44 reports: `files_skipped` and
 * `skipped_by_reason` from stats, the filesystem counts and health from status,
 * and `failed_items` from the last job.
 *
 * `unaccounted` is what makes this useful rather than merely honest. Such a
 * Fold does not record an oversize skip at all, so the ONLY trace of those 18
 * files is that its own glob estimate counts them and its index does not.
 * Subtracting the skips and failures it did report leaves them. The known
 * inaccuracy runs the safe way: servers before 0.5.54 counted agent and git
 * rows into `indexed_files_count`, which inflates it and UNDERSTATES this
 * number, so a positive answer is real and a zero may be a silence.
 *
 * Nothing here is ever "retrying": a server with no report says nothing about
 * whether it will pick a file up again, and inventing that would hide files.
 */
export function buildFoldUnindexedBlockFromStats(params: {
  projectName: string;
  stats: FoldProjectStats | null;
  status: FoldProjectStatus | null;
  lastJob: Pick<FoldJobInfo, "failed_items"> | null;
  checkedAt?: string;
}): FoldUnindexedBlock {
  const seen = params.status?.filesystem?.indexable_files_estimate ?? null;
  const indexed = params.status?.filesystem?.indexed_files_count ?? null;
  const skipped = typeof params.stats?.files_skipped === "number" ? params.stats.files_skipped : null;
  const failed = typeof params.lastJob?.failed_items === "number" ? params.lastJob.failed_items : null;
  const byReason = params.stats?.skipped_by_reason ? { ...params.stats.skipped_by_reason } : {};
  const unaccounted =
    typeof seen === "number" && typeof indexed === "number"
      ? Math.max(0, seen - indexed - nonNegative(skipped) - nonNegative(failed))
      : null;
  const actionable =
    nonNegative(failed) +
    sumReasons(byReason, (reason) => !isBenignFoldUnindexedReason(reason)) +
    nonNegative(unaccounted);
  const health = params.status?.health?.status?.trim() || null;
  const healthIssue = params.status?.health?.issues?.find((issue) => issue?.trim())?.trim() ?? null;
  // An index Fold calls unhealthy stays unhealthy whatever this runtime counted:
  // a root that is not mounted or a missing vector collection is not a "degraded"
  // that more indexing would clear.
  const verdict = health && !isHealthyFoldVerdict(health) ? health : actionable > 0 ? "degraded" : health;
  return {
    seen,
    indexed,
    skipped,
    failed,
    byReason,
    // Complete for what it covers: these are Fold's own per-reason totals, not
    // a page. They simply do not yet include the reasons #43 adds.
    byReasonComplete: true,
    byStage: {},
    unaccounted,
    actionable,
    retrying: 0,
    notSent: 0,
    // No list on this server -- the counts and the warning, without the files.
    files: [],
    filesTotal: null,
    hasMore: false,
    verdict,
    healthIssue,
    source: "stats_status",
    summary: describeFoldUnindexed({
      projectName: params.projectName,
      actionable,
      byReason,
      source: "stats_status",
      unaccounted,
      health: { verdict: health, issue: healthIssue },
    }),
    retryingSummary: null,
    lastIndexJob: null,
    lastReindexJob: null,
    healHistory: [],
    checkedAt: params.checkedAt ?? new Date().toISOString(),
  };
}

/**
 * The paths a retry should send, and the order to send them in.
 *
 * Failures and the files Fold is retrying go FIRST, because they are the only
 * ones a retry can actually fix and the list is capped before it reaches Fold.
 * Benign skips are dropped outright: re-sending a three-byte file to be skipped
 * again spends a job slot on a guaranteed no-op. An oversize export stays in
 * the list behind the failures -- it will be skipped again, but the operator
 * pressing Retry after splitting one deserves to have it looked at.
 */
export function foldRetryCandidatePaths(files: readonly FoldUnindexedFile[]): string[] {
  const ranked = files
    .filter((file) => !isBenignFoldUnindexedReason(file.reason))
    .map((file, index) => ({
      path: file.path,
      // Stable within a rank: Fold lists by path and re-ordering inside a rank
      // would make two identical retries send two different job payloads.
      rank: file.transient || isFoldFailureUnindexedReason(file.reason) || file.failure_stage !== null ? 0 : 1,
      index,
    }))
    .toSorted((left, right) => left.rank - right.rank || left.index - right.index);
  return [...new Set(ranked.map((entry) => entry.path))];
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

/**
 * The sweep's output, held on the process rather than in module scope.
 *
 * Same reason as the Fold client's own state: plugin code reaches these modules
 * through `player-one/plugin-sdk/*`, which the loader evaluates in a second graph, and
 * two module scopes would give the sweep one cache and a reader the other --
 * the reader would then answer "never checked" forever.
 */
type FoldUnindexedCacheState = {
  entries: Map<string, FoldUnindexedEntry>;
  lastSweepAt: number | null;
  lastSweepFailedAt: number | null;
};

const state = resolveGlobalSingleton<FoldUnindexedCacheState>(
  Symbol.for("player-one.knowledge.fold-unindexed.cache"),
  () => ({
    entries: new Map(),
    lastSweepAt: null,
    lastSweepFailedAt: null,
  }),
);

/** Replace the whole cache. A source the sweep no longer sees drops out. */
export function writeFoldUnindexedEntries(entries: readonly FoldUnindexedEntry[], at = Date.now()): void {
  state.entries = new Map(entries.map((entry) => [entry.runtimeId, entry]));
  state.lastSweepAt = at;
  state.lastSweepFailedAt = null;
}

export function noteFoldUnindexedSweepFailed(at = Date.now()): void {
  state.lastSweepFailedAt = at;
}

export function readFoldUnindexedEntry(runtimeId: string): FoldUnindexedEntry | null {
  return state.entries.get(runtimeId) ?? null;
}

export function listFoldUnindexedEntries(): FoldUnindexedEntry[] {
  return [...state.entries.values()].toSorted((left, right) => right.block.actionable - left.block.actionable);
}

/**
 * The cached entry for one Fold PROJECT id, whatever binds it.
 *
 * The cache is keyed by runtime id (endpoint plus project), but most callers
 * arrive holding a project id: a workspace's `foldProjectId`, a memory system's
 * `fold_project_id`. A scan is right here -- an instance has tens of Fold
 * indexes, not thousands -- and it keeps the endpoint hash out of every caller.
 */
export function findFoldUnindexedEntryByProject(projectId: string | null | undefined): FoldUnindexedEntry | null {
  const wanted = projectId?.trim();
  if (!wanted) {
    return null;
  }
  for (const entry of state.entries.values()) {
    if (entry.project.id === wanted || entry.project.slug === wanted) {
      return entry;
    }
  }
  return null;
}

/**
 * The whole instance's unindexed picture, as an RPC payload.
 *
 * A pure read of the cache: no Fold call, page load or not. `checkedAt` is null
 * when the sweep has not completed a pass yet, which a consumer must render as
 * "not checked yet" rather than as "nothing is unindexed".
 */
export function foldUnindexedRpcPayload(): {
  sources: Array<{ runtime_id: string; project: FoldUnindexedEntry["project"] } & FoldUnindexedBlock>;
  actionableTotal: number;
  checkedAt: string | null;
  sweepFailed: boolean;
} {
  const entries = listFoldUnindexedEntries();
  const sweep = foldUnindexedSweepState();
  return {
    sources: entries.map((entry) => ({ runtime_id: entry.runtimeId, project: entry.project, ...entry.block })),
    actionableTotal: entries.reduce((total, entry) => total + entry.block.actionable, 0),
    checkedAt: sweep.lastSweepAt === null ? null : new Date(sweep.lastSweepAt).toISOString(),
    sweepFailed: sweep.lastSweepFailedAt !== null,
  };
}

export function foldUnindexedSweepState(): { lastSweepAt: number | null; lastSweepFailedAt: number | null } {
  return { lastSweepAt: state.lastSweepAt, lastSweepFailedAt: state.lastSweepFailedAt };
}

/**
 * Record that a retry was queued for one source.
 *
 * A cache WRITE that is not a sweep, and the only one: it adds what this
 * instance just did, never a number read from Fold. Silently does nothing when
 * the source is not in the cache, because a retry against a source no sweep has
 * seen has nothing to annotate.
 */
export function markFoldUnindexedRetryQueued(
  runtimeId: string,
  retry: { jobId: string | null; at?: string; files: number },
): void {
  const entry = state.entries.get(runtimeId);
  if (!entry) {
    return;
  }
  state.entries.set(runtimeId, {
    ...entry,
    block: {
      ...entry.block,
      retryQueued: { jobId: retry.jobId, at: retry.at ?? new Date().toISOString(), files: retry.files },
    },
  });
}

/**
 * The paths one retry should send for a source, given what the caller asked for.
 *
 * Named, because the decision is the whole point of having the list. A caller
 * that supplies paths is obeyed exactly -- the operator pressing Retry under an
 * expanded file list means those files. A caller that supplies none used to
 * fall straight through to a whole-project reindex, which walked a corpus to
 * rediscover files this runtime already had written down; now the cached list
 * answers, and only a source no pass has covered, or a server that cannot list,
 * still falls back.
 */
export function foldRetryPathsForSource(runtimeId: string, requested?: readonly string[]): string[] {
  if (requested) {
    return [...requested];
  }
  const entry = readFoldUnindexedEntry(runtimeId);
  return entry ? foldRetryCandidatePaths(entry.block.files) : [];
}

export function resetFoldUnindexedCacheForTests(): void {
  state.entries = new Map();
  state.lastSweepAt = null;
  state.lastSweepFailedAt = null;
}
