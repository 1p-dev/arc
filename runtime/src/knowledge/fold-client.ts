/**
 * HTTP client for the self-hosted Fold semantic search API.
 *
 * Fold provides codebase indexing, semantic search, and memory management.
 * This client wraps the REST API exposed by a Fold instance.
 */

import { createHash } from "node:crypto";
import { abortReasonError, getGate, gateWidthFromEnv, type GateRunOptions } from "../infra/request-gate.js";
import { readResponseWithLimit } from "../media/read-response-with-limit.js";
import { SEARCH_FILE_MAX_BYTES } from "../search/read-limits.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { FOLD_EMBEDDING_UNAVAILABLE_CODE, FoldEmbeddingUnavailableError } from "./fold-embedding-outage.js";
import { resolveDefaultFoldEndpointCredential } from "./fold-endpoint-credentials.js";
import { getFoldBaseUrl, isFoldConfigured, resetFoldEndpointUrlCacheForTests } from "./fold-endpoint-url.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type FoldProject = {
  id: string;
  slug: string;
  name: string;
  description?: string;
  provider: "local" | "github" | "gitlab";
  root_path: string;
  /** A GitHub or GitLab project's origin (Fold's ProjectResponse). Fold's
   *  `root_path` for one is its own clone inside its container, never a path
   *  on this host. */
  remote_owner?: string;
  remote_repo?: string;
  remote_branch?: string;
  memory_count: number;
  include: string[];
  exclude: string[];
  created_at: string;
  updated_at: string;
};

export type FoldProjectStats = {
  project_id: string;
  project_slug: string;
  total_memories: number;
  memories_by_type: Record<string, number>;
  memories_by_source: Record<string, number>;
  total_links: number;
  total_vectors: number;
  /** Files fold saw but deliberately did not index, with per-reason counts
   *  (tiny_file, no_chunks, binary_file). Fold >= 0.5.50; absent on older
   *  servers.
   *
   *  This route carries NO index completeness. `indexed_files`, `total_files`
   *  and `failed_items` were added here in good faith for #681 and exist on no
   *  version of Fold: the completeness numbers live on
   *  `GET /projects/:id/status` (`FoldProjectStatus` below) and the per-file
   *  failures on `GET /status/jobs`. Confirmed by fold's maintainer on
   *  1p-dev/fold#41 and by the 0.5.54 source. Do not add them back. */
  files_skipped?: number;
  skipped_by_reason?: Record<string, number>;
};

/**
 * GET /projects/:id/status -- where a project's index completeness actually
 * lives. Read defensively: the body is much larger than this, `filesystem` is
 * null for a remote (github/gitlab) project, and servers before the route
 * existed answer 404, which callers report as "not available on this Fold"
 * rather than filling in from a memory count.
 *
 * Two of that larger body's fields are GONE from 0.5.58 and are deliberately
 * absent here: `recent_jobs[].error` and `heal.error`. Fold's issue #47 took
 * raw failure text off this route, the project detail and the health report,
 * because a provider error can carry the operator's account identifiers,
 * billing state and occasionally a key fragment, and every project member can
 * read them. Tenants pull `fold:latest` on their next restart, so anything
 * built on that text breaks on a roll rather than on a release. Read failure
 * from a job's status and counts, the files behind it from the index health
 * report, and the cause -- when one is genuinely needed -- from the job
 * endpoints, which keep the full text under their own access rules.
 */
export type FoldProjectStatus = {
  project?: {
    id?: string;
    slug?: string;
    name?: string;
    provider?: string;
    root_path?: string | null;
  };
  health?: {
    status?: string;
    accessible?: boolean;
    issues?: string[];
  };
  filesystem?: {
    /** False when the root is missing, or simply not mounted into the Fold
     *  container -- the reference install's `coordinator` projects are the
     *  live example. No amount of indexing fixes it. */
    root_exists?: boolean;
    fold_dir_exists?: boolean;
    /** The denominator: files fold's own include/ignore globs match. */
    indexable_files_estimate?: number;
    /** The numerator: distinct files with a file-sourced memory. Accurate
     *  from 0.5.54; earlier servers counted agent and git rows in too, so the
     *  number was inflated. */
    indexed_files_count?: number;
    fold_dir_size_bytes?: number;
  } | null;
  indexing?: {
    in_progress?: boolean;
    current_job_id?: string | null;
    /** Percent. Capped server-side from 0.5.54 only -- clamp it. */
    progress?: number | null;
    last_indexed_at?: string | null;
  };
};

/**
 * ONE file Fold saw and did not put in the index, from the #44 health report.
 *
 * `reason` is left open: Fold owns the vocabulary and adds to it (fold#43
 * extends the marker set, and 0.5.57 already writes `index_failed`), so an
 * unknown string is displayed rather than dropped. `transient` and `origin` are
 * the two fields that decide how a surface must WORD this file, which is why
 * they are read here rather than inferred from the reason downstream.
 */
export type FoldUnindexedFile = {
  path: string;
  /** Bytes, when the server recorded them. Null for a reason that is not about size. */
  size: number | null;
  reason: FoldUnindexedReason;
  /** Which stage failed, for a failed file. Null for a deliberate skip. */
  failure_stage: FoldFailureStage | null;
  /** Stored error text (capped at 500 chars) for `index_failed` and `unreadable` rows; null for other skips. */
  error?: string | null;
  /**
   * Fold retries this file on its own next pass.
   *
   * True only for an indexer-origin `index_failed` marker, which stores no
   * content hash: the next pass picks the file up again without anyone asking.
   * Such a file is NOT actionable -- showing it beside an oversize export
   * teaches an operator to act on something that is already being handled.
   * Settled skips and every client-reported row read false.
   */
  transient: boolean;
  /**
   * `indexer` when Fold saw the file and left it out; `client` when THIS
   * runtime reported a file it chose not to send (the upload model).
   *
   * The distinction is the difference between "Fold skipped it" and "we never
   * sent it", and only one of those is Fold's to fix.
   */
  origin: FoldUnindexedOrigin;
  last_attempt: string | null;
  job_id: string | null;
};

/**
 * The reason vocabulary, as of Fold 0.5.57 plus fold#43's final contract.
 *
 * Marker reasons (what the indexer writes): tiny_file, binary_file, no_chunks,
 * file_too_large, unreadable, index_failed. Client-reported reasons add
 * summary_failed, embedding_failed and excluded_by_pattern. Both sets land in
 * the same report, so both live in one list here; `FOLD_REPORTABLE_SKIP_REASONS`
 * below is the narrower set `POST /projects/:id/files/skipped` accepts.
 */
export const FOLD_UNINDEXED_REASONS = [
  "file_too_large",
  "binary_file",
  "tiny_file",
  "no_chunks",
  "unreadable",
  "index_failed",
  "summary_failed",
  "embedding_failed",
  "excluded_by_pattern",
] as const;
export type FoldKnownUnindexedReason = (typeof FOLD_UNINDEXED_REASONS)[number];
export type FoldUnindexedReason = FoldKnownUnindexedReason | (string & {});

export function isKnownFoldUnindexedReason(value: string): value is FoldKnownUnindexedReason {
  return (FOLD_UNINDEXED_REASONS as readonly string[]).includes(value);
}

/** Where a failure happened, from an `index_failed` marker's `failure_stage`. */
export const FOLD_FAILURE_STAGES = ["summary", "embedding", "vector_store", "storage", "other"] as const;
export type FoldKnownFailureStage = (typeof FOLD_FAILURE_STAGES)[number];
export type FoldFailureStage = FoldKnownFailureStage | (string & {});

/** `indexer` for a skip marker, `client` for a reported skip. Open: Fold owns the word. */
export type FoldUnindexedOrigin = "indexer" | "client" | (string & {});

/**
 * The reasons `POST /projects/:id/files/skipped` accepts.
 *
 * Fold's `REPORTABLE_SKIP_REASONS`: the marker set plus the three a client can
 * report and the indexer never writes. Sending anything else is a 400, so the
 * client checks before it posts rather than after.
 */
export const FOLD_REPORTABLE_SKIP_REASONS = [
  "tiny_file",
  "binary_file",
  "no_chunks",
  "file_too_large",
  "unreadable",
  "index_failed",
  "summary_failed",
  "embedding_failed",
  "excluded_by_pattern",
] as const;
export type FoldReportableSkipReason = (typeof FOLD_REPORTABLE_SKIP_REASONS)[number];

export function isFoldReportableSkipReason(value: string): value is FoldReportableSkipReason {
  return (FOLD_REPORTABLE_SKIP_REASONS as readonly string[]).includes(value);
}

/** One file this runtime saw and chose not to send, for the skip report. */
export type FoldReportedSkip = {
  /** Relative to the project root. Backslashes are normalised before sending. */
  path: string;
  size?: number | null;
  reason: FoldReportableSkipReason;
};

/** Fold's own cap on one skip report. Larger lists are sent as several requests. */
export const FOLD_REPORTED_SKIPS_PER_REQUEST = 1000;

/**
 * One job in the #44 report: the last index, the last reindex, or one heal.
 *
 * There is NO error text here and there never will be. Fold's issue #47 took
 * raw job errors off the project status, detail and health responses (0.5.58)
 * because a provider error body can carry an operator's account identifiers,
 * billing state and occasionally a key fragment, and this route is readable by
 * every project member. Failure is read from `status` and `failed`; a cause,
 * when one is genuinely needed, comes from the job endpoints, which keep the
 * full text under their own access rules.
 */
export type FoldIndexHealthJob = {
  id: string | null;
  /** Fold's own word: pending, running, retry, paused, completed, failed, cancelled. */
  status: string | null;
  processed: number | null;
  failed: number | null;
  total: number | null;
  created_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  /** The most specific time the row carries, for a surface that wants one date. */
  at: string | null;
};

/**
 * The `GET /projects/:id/health` index-health report of 1p-dev/fold#44:
 * what Fold saw, what it indexed, and the files it did not, each with a reason.
 *
 * Shipped in Fold 0.5.57 NESTED under an `index` key of the same route's
 * long-standing body (status, activity, pause, queue, errors, indexing). It is
 * read defensively and kept separate from `FoldProjectHealthResponse`, which is
 * that older body: #44 extends it rather than replacing it, so a server without
 * #44 answers 200 with no report in it -- which is why absence is a shape
 * question here and not only a 404.
 *
 * `unindexed_by_reason` and `failed_by_stage` are OPEN string->count maps and
 * are never narrowed to an enum: fold#43 adds keys, 0.5.57 already added
 * `file_too_large` and `index_failed`, and a reader that drops what it does not
 * recognise reports a smaller problem than the one the operator has.
 */
export type FoldIndexHealthReport = {
  /** Fold's own word: `degraded` while any file failed, was oversize, or the last job failed. */
  verdict: string | null;
  files_seen: number | null;
  files_indexed: number | null;
  files_skipped: number | null;
  files_failed: number | null;
  /** Every unindexed file by reason, skips and failures together, across ALL pages. */
  unindexed_by_reason: Record<string, number>;
  /** Failed files by stage, `unknown` for a record with no stage. Sums to `files_failed`. */
  failed_by_stage: Record<string, number>;
  /** This page of the unindexed list. Empty is a real answer: nothing is unindexed. */
  unindexed: FoldUnindexedFile[];
  page: { offset: number; limit: number; total: number | null; has_more: boolean };
  last_index_job: FoldIndexHealthJob | null;
  last_reindex_job: FoldIndexHealthJob | null;
  /** The last ten heal jobs (fold#42), newest first. Empty when none ever ran. */
  heal_history: FoldIndexHealthJob[];
  /** Which layout the body used. Diagnostic only; every consumer reads the fields above. */
  shape: "nested" | "flat";
};

/**
 * What `getProjectIndexHealth` answers.
 *
 * `supported: false` is a normal answer, not an error: every Fold in the fleet
 * on 2026-09-12 (0.5.50 to 0.5.55) is in that state, and the caller falls back
 * to stats + status. `route_missing` is a 404 from a server without the health
 * route at all; `report_missing` is a server that serves the route without the
 * #44 report in it, which is today's.
 */
export type FoldIndexHealthReading =
  | { supported: true; report: FoldIndexHealthReport }
  | { supported: false; reason: "route_missing" | "report_missing" };

function healthNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function healthString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** An open string->count map, read as one. Anything that is not a number is dropped, not zeroed. */
function healthCountMap(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const map: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const count = healthNumber(raw);
    if (key.trim() && count !== null) {
      map[key.trim()] = count;
    }
  }
  return map;
}

function readFoldIndexHealthJob(value: unknown): FoldIndexHealthJob | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const row = value as Record<string, unknown>;
  const createdAt = healthString(row.created_at);
  const startedAt = healthString(row.started_at);
  const completedAt = healthString(row.completed_at ?? row.finished_at);
  return {
    id: healthString(row.id ?? row.job_id),
    status: healthString(row.status),
    processed: healthNumber(row.processed ?? row.processed_items),
    failed: healthNumber(row.failed ?? row.failed_items),
    total: healthNumber(row.total ?? row.total_items),
    created_at: createdAt,
    started_at: startedAt,
    completed_at: completedAt,
    // Newest fact first: a finished job is described by when it finished.
    at: completedAt ?? startedAt ?? createdAt ?? healthString(row.at),
  };
}

function readFoldIndexHealthJobs(value: unknown): FoldIndexHealthJob[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map(readFoldIndexHealthJob).filter((job): job is FoldIndexHealthJob => job !== null);
}

function readFoldUnindexedFile(value: unknown): FoldUnindexedFile | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const row = value as Record<string, unknown>;
  const path = healthString(row.path ?? row.file_path);
  if (!path) {
    return null;
  }
  return {
    path,
    size: healthNumber(row.size ?? row.size_bytes),
    reason: healthString(row.reason) ?? "unknown",
    failure_stage: healthString(row.failure_stage),
    ...(row.error !== undefined ? { error: healthString(row.error) } : {}),
    // Absent reads as false: a server that does not say whether it will retry
    // has not promised to, and calling a file "retrying" on that basis would
    // hide it from the operator forever.
    transient: row.transient === true,
    // Absent reads as the indexer's own: every row a pre-report server could
    // ever produce is one Fold wrote, and "we never sent it" is a claim this
    // runtime must not make on a server's behalf.
    origin: healthString(row.origin) ?? "indexer",
    last_attempt: healthString(row.last_attempt),
    job_id: healthString(row.job_id),
  };
}

/**
 * The two body layouts this reader accepts, and nothing else.
 *
 * SHIPPED (Fold 0.5.57, verified on mai): everything under `index`, the file
 * list paged inside `index.unindexed_files` as `{files, total, offset, limit}`.
 * FLAT: the same fields at the top level with the list as `unindexed` and its
 * across-pages count as `unindexed_total`. The flat layout is what this
 * runtime shipped against before 0.5.57 existed; it is kept because a server
 * that serves it that way must still be read, and it costs one branch.
 */
function pickFoldIndexHealthBlock(
  body: Record<string, unknown>,
): { block: Record<string, unknown>; shape: "nested" | "flat" } | null {
  const nested = body.index;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const block = nested as Record<string, unknown>;
    // The marker is a counter or the file page, not the key: `index` is a
    // plausible name for something else entirely on a server we have not met.
    if (healthNumber(block.files_seen) !== null || block.unindexed_files !== undefined) {
      return { block, shape: "nested" };
    }
  }
  if (healthNumber(body.files_seen) !== null || Array.isArray(body.unindexed)) {
    return { block: body, shape: "flat" };
  }
  return null;
}

/**
 * Read the #44 report out of a `/projects/:id/health` body, or null when this
 * server does not carry one.
 *
 * Exported because it is the whole of the version detection: the fleet runs
 * several Fold versions and the report has to be recognised without a version
 * number, which is a pure function over one body and is tested as one.
 * "Supported" means the index block with its counters is present -- never a
 * version string, never the 404 alone.
 *
 * The pre-#44 body's keys are project, status, activity, description, pause,
 * queue, indexing, errors and checked_at, so neither marker can fire on it.
 */
export function readFoldIndexHealthReport(
  body: Record<string, unknown> | null | undefined,
  request?: { offset?: number; limit?: number },
): FoldIndexHealthReport | null {
  if (!body || typeof body !== "object") {
    return null;
  }
  const picked = pickFoldIndexHealthBlock(body);
  if (!picked) {
    return null;
  }
  const { block, shape } = picked;
  const rawPage = block.unindexed_files;
  const pageObject =
    rawPage && typeof rawPage === "object" && !Array.isArray(rawPage) ? (rawPage as Record<string, unknown>) : null;
  const rawList = pageObject ? pageObject.files : (block.unindexed ?? rawPage);
  const unindexed = Array.isArray(rawList)
    ? rawList.map(readFoldUnindexedFile).filter((file): file is FoldUnindexedFile => file !== null)
    : [];
  const offset = healthNumber(pageObject?.offset ?? block.files_offset) ?? request?.offset ?? 0;
  const limit = healthNumber(pageObject?.limit ?? block.files_limit) ?? request?.limit ?? unindexed.length;
  // `total` is the count of unindexed files ACROSS pages. Absent, the page in
  // hand is all this reader can honestly claim to know, so it stays null and
  // `has_more` falls back to "this page was full".
  const total = healthNumber(pageObject?.total ?? block.unindexed_total ?? block.total);
  return {
    verdict: healthString(block.verdict),
    files_seen: healthNumber(block.files_seen),
    files_indexed: healthNumber(block.files_indexed),
    files_skipped: healthNumber(block.files_skipped),
    files_failed: healthNumber(block.files_failed),
    unindexed_by_reason: healthCountMap(block.unindexed_by_reason),
    failed_by_stage: healthCountMap(block.failed_by_stage),
    unindexed,
    page: {
      offset,
      limit,
      total,
      has_more:
        typeof block.has_more === "boolean"
          ? block.has_more
          : total !== null
            ? offset + unindexed.length < total
            : limit > 0 && unindexed.length >= limit,
    },
    last_index_job: readFoldIndexHealthJob(block.last_index_job ?? (block.last_jobs as Record<string, unknown>)?.index),
    last_reindex_job: readFoldIndexHealthJob(
      block.last_reindex_job ?? (block.last_jobs as Record<string, unknown>)?.reindex,
    ),
    heal_history: readFoldIndexHealthJobs(block.heal_history),
    shape,
  };
}

/** GET /status (authenticated) -- the server-wide picture. Read defensively:
 *  the shape grows, and older servers answer 404. `status` reads "degraded"
 *  while embeddings are failing, and `embeddings` is where a provider quota
 *  outage shows up. The failure field is `error`, not `reason`. */
export type FoldServerStatus = {
  status?: string;
  version?: string;
  embeddings?: {
    available?: boolean;
    /** Last all-provider failure message. */
    error?: string | null;
    /** Consecutive all-provider failures; resets on success. */
    error_count?: number;
  };
};

export type FoldMemory = {
  id: string;
  project_id: string;
  type: string;
  title?: string;
  content: string;
  source: "file" | "agent" | "git";
  author?: string;
  tags: string[];
  file_path?: string;
  metadata?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  line_start?: number;
  line_end?: number;
};

export type FoldSearchResult = {
  id: string;
  title?: string;
  /** Where the memory came from; the search answer carries it like a memory row. */
  source?: "file" | "agent" | "git";
  content: string;
  snippet: string;
  score: number;
  strength: number;
  combined_score: number;
  metadata: Record<string, unknown>;
  created_at: string;
  line_start?: number;
  line_end?: number;
  /**
   * Same-file sibling sections the server grouped under this (best) hit
   * (Fold >= 0.5.24). Same item shape, one level deep, up to five. Each entry
   * carries its own line_start/line_end for targeted reads. Omitted when empty
   * and absent entirely on older servers -- treat a missing key as "no extra
   * sections", not an error. Do NOT dedupe results by file_path yourself: that
   * discards the sections the server already grouped for you.
   */
  related_sections?: FoldSearchResult[];
};

export type FoldContextItemMetadata = {
  file_path?: string;
  author?: string;
  tags?: string[];
  /** Line range of the chunk within file_path (Fold servers with the context
   *  line-metadata fix; older servers omit them -- treat absence as "whole
   *  file", not an error). */
  line_start?: number;
  line_end?: number;
};

export type FoldContextItem = {
  id: string;
  source?: "file" | "agent" | "git";
  title?: string;
  content: string;
  relevance: number;
  metadata: FoldContextItemMetadata;
};

/** POST /projects/:id/context -- Fold's task-driven, LLM-summarised context bundle. */
export type FoldContextResponse = {
  task: string;
  context: FoldContextItem[];
  summary?: string;
  suggestions: string[];
};

export type FoldReindexResponse = {
  job_id: string;
  status: string;
  message: string;
  /** Mode requested by this client call. */
  requested_force: boolean;
  /** Mode recorded on the effective job. Null means the server would not let
   *  us verify it, which callers must not treat as a confirmed full rebuild. */
  effective_force: boolean | null;
  /** True when Fold returned an already-active job instead of creating one. */
  deduplicated: boolean;
};

/**
 * A row from GET /status/jobs and GET /status/jobs/:id.
 *
 * `status` is pending | running | completed | failed | retry | cancelled |
 * paused, and what each one MEANS is `fold-job-status.ts`'s job, not a
 * caller's. `blocked_reason` is a column on fold's jobs table that 0.5.54 does
 * not serialise; it is declared here so a later server's value is read rather
 * than dropped, and `metadata` (fold's job payload) is the other place it
 * could appear.
 */
export type FoldJobInfo = {
  id: string;
  job_type: string;
  status: string;
  project_id?: string | null;
  project_name?: string | null;
  /** Percent, server-computed. Capped from 0.5.54 only -- clamp it. */
  progress?: number | null;
  processed_items?: number | null;
  total_items?: number | null;
  /** Files this pass could not index. Permanent until the files change. */
  failed_items?: number | null;
  /**
   * Raw failure text, and NOT read by this runtime.
   *
   * Declared so the field is not mistaken for one nobody knows about, and left
   * unread on purpose: Fold's issue #47 (0.5.58) strips it from the project
   * status, detail and health bodies because a provider error can carry the
   * operator's account identifiers, billing state and occasionally a key
   * fragment. The job endpoints keep it under their own access rules, so a
   * caller that genuinely needs a cause reads it HERE, explicitly, rather than
   * having it folded into a sentence some other surface renders. Do not wire it
   * back into `readFoldJob`.
   */
  error?: string | null;
  blocked_reason?: string | null;
  metadata?: Record<string, unknown>;
};

export type FoldRelocateResponse = {
  project: FoldProject;
  /** Present only when `reindex: true` queued an incremental reconcile. */
  job_id?: string | null;
  message?: string;
};

export type FoldNotifyChangesResponse = {
  job_id: string;
  message: string;
};

export type FoldHealthResponse = {
  status: string;
  version: string;
  timestamp: string;
};

export const FOLD_PROJECT_HEALTH_STATUSES = [
  "ready",
  "indexing",
  "waiting",
  "indexing_pausing",
  "indexing_paused",
  "llm_not_available",
  "semantic_not_available",
  "indexing_error",
] as const;
export type FoldKnownProjectHealthStatus = (typeof FOLD_PROJECT_HEALTH_STATUSES)[number];
export type FoldProjectHealthStatus = FoldKnownProjectHealthStatus | (string & {});

export const FOLD_PROJECT_ACTIVITIES = ["indexing", "waiting", "pausing", "paused", "idle", "error"] as const;
export type FoldKnownProjectActivity = (typeof FOLD_PROJECT_ACTIVITIES)[number];
export type FoldProjectActivity = FoldKnownProjectActivity | (string & {});

export const FOLD_PROJECT_PAUSE_PHASES = ["active", "pausing", "paused"] as const;
export type FoldKnownProjectPausePhase = (typeof FOLD_PROJECT_PAUSE_PHASES)[number];
export type FoldProjectPausePhase = FoldKnownProjectPausePhase | (string & {});

export function isKnownFoldProjectHealthStatus(value: string): value is FoldKnownProjectHealthStatus {
  return (FOLD_PROJECT_HEALTH_STATUSES as readonly string[]).includes(value);
}

export function isKnownFoldProjectActivity(value: string): value is FoldKnownProjectActivity {
  return (FOLD_PROJECT_ACTIVITIES as readonly string[]).includes(value);
}

export function isKnownFoldProjectPausePhase(value: string): value is FoldKnownProjectPausePhase {
  return (FOLD_PROJECT_PAUSE_PHASES as readonly string[]).includes(value);
}

export type FoldProjectDeferredWork = {
  files: boolean;
  commits: boolean;
  full_reindex: boolean;
  full_commit_sync: boolean;
};

export type FoldProjectPauseDetails = {
  paused: boolean;
  phase: FoldProjectPausePhase;
  paused_at: string | null;
  until: string | null;
  automatic_resume: boolean;
  deferred_work: FoldProjectDeferredWork;
};

export type FoldProjectTokenUsageTotals = {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  llm_tokens: number;
  semantic_tokens: number;
  indexing_tokens: number;
  search_tokens: number;
  other_tokens: number;
  requests: number;
  estimated_requests: number;
};

export type FoldJobTokenUsage = FoldProjectTokenUsageTotals & {
  job_id: string;
  project_id: string;
  operation: "indexing" | "search" | "other" | (string & {});
  accuracy: "measured" | "estimated" | "mixed" | (string & {});
  updated_at: string;
};

export type FoldProjectTokenUsageDay = FoldProjectTokenUsageTotals & {
  date: string;
};

export type FoldProjectTokenUsageRange = {
  from: string;
  until: string;
  totals: FoldProjectTokenUsageTotals;
  daily: FoldProjectTokenUsageDay[];
};

export type FoldProjectHealthResponse = {
  project: { id: string; slug: string; name: string };
  status: FoldProjectHealthStatus;
  activity: FoldProjectActivity;
  description: string;
  pause: FoldProjectPauseDetails;
  queue: {
    pending: number;
    running: number;
    retrying: number;
    paused: number;
    waiting: number;
    failed_last_24_hours: number;
  };
  indexing: {
    in_progress: boolean;
    job_id: string | null;
    processed_items: number | null;
    total_items: number | null;
    progress_percent: number | null;
    last_indexed_at: string | null;
    token_usage: FoldJobTokenUsage | null;
  };
  errors: {
    count_last_24_hours: number;
    last_error_at: string | null;
    issues: Array<{
      status: FoldProjectHealthStatus;
      description: string;
    }>;
  };
  token_usage?: FoldProjectTokenUsageRange;
  checked_at: string;
};

export type FoldPauseProjectResponse = {
  project_id: string;
  pause: FoldProjectPauseDetails;
  description: string;
};

export type FoldResumeProjectResponse = {
  project_id: string;
  resumed_jobs: number;
  queued_jobs: number;
  description: string;
};

export type FoldLlmProvider = {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  auth_type: string;
  has_api_key: boolean;
  has_oauth_token: boolean;
  config: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

export type FoldEmbeddingProvider = {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  search_priority: number;
  auth_type: string;
  has_api_key: boolean;
  config: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/**
 * Hard ceiling on any single Fold API request. Fold requests used to be
 * signal-less fetches: a caller that gave up (tool timeout) left the request
 * running, burning the Fold container's small CPU quota behind its back --
 * the 2026-07-03 context_search pile-up. Every request now carries an abort
 * signal with this backstop even when the caller passes none.
 */
const FOLD_REQUEST_BACKSTOP_MS = 30_000;

/**
 * A file read's deadline, over the headers and the body: the read action and
 * a hydrated search's span read wait on it inside a turn, and a stalled
 * server must not hold either open.
 */
export const FOLD_FILE_READ_TIMEOUT_MS = 10_000;

/**
 * Max concurrent Fold /search requests per endpoint, process-wide (all
 * FoldClient instances pointing at the same baseUrl share one gate). Tenant
 * fold containers run with ~0.2 CPU; a handful of concurrent semantic
 * searches is all they can serve inside a per-source deadline.
 * PLAYER_ONE_FOLD_SEARCH_CONCURRENCY overrides; 0 = unbounded.
 */
const FOLD_SEARCH_CONCURRENCY_DEFAULT = 3;

/** Gate options for search(): timeoutMs (post-admission deadline) + admitWithinMs (queue-wait bound). */
export type FoldSearchGateOptions = GateRunOptions;

export class FoldApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly method: string;
  readonly path: string;

  constructor(params: { status: number; code?: string | null; method: string; path: string; message?: string }) {
    const detail = params.message?.trim();
    super(`Fold API ${params.method} ${params.path} failed (${params.status})` + (detail ? `: ${detail}` : ""));
    this.name = "FoldApiError";
    this.status = params.status;
    this.code = params.code ?? null;
    this.method = params.method;
    this.path = params.path;
  }
}

export class FoldClient {
  private baseUrl: string;
  private token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
  }

  /**
   * Which credential this client carries, as a digest -- never the token.
   *
   * One endpoint can be reached with more than one credential, and they see
   * different projects: on mai (2026-09-12) three sources were carried on a
   * second Fold token and every one of them answered 404 to the gateway's
   * default one. Whoever deduplicates clients has to be able to say "these two
   * are the same credential" without ever holding the secret, which is what
   * this is for. An empty token is its own identity: an unauthenticated client
   * is not the same client as an authenticated one.
   */
  credentialFingerprint(): string {
    if (!this.token) {
      return "anonymous";
    }
    return createHash("sha256").update(this.token).digest("hex").slice(0, 16);
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string | number | boolean | undefined>,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    // Combine the caller's signal (gate deadline) with the local backstop so
    // no Fold request can outlive an abandoned caller. fetch rejects with the
    // abort reason, so gate errors surface with their own name/message. The
    // wiring must span the BODY reads too -- a stalled body would otherwise
    // hang uncancellably past the header phase, pinning a gate slot.
    const controller = new AbortController();
    const backstop = setTimeout(
      () =>
        controller.abort(new Error(`Fold API ${method} ${path} timed out (${FOLD_REQUEST_BACKSTOP_MS}ms backstop)`)),
      FOLD_REQUEST_BACKSTOP_MS,
    );
    backstop.unref?.();
    let onAbort: (() => void) | undefined;
    if (signal) {
      if (signal.aborted) {
        clearTimeout(backstop);
        throw abortReasonError(signal);
      }
      onAbort = () => controller.abort(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const res = await fetch(url.toString(), {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (!res.ok) {
        let detail = "";
        let code: string | null = null;
        try {
          const errBody = (await res.json()) as {
            error?: { code?: string; message?: string };
            message?: string;
          };
          detail = errBody?.error?.message || errBody?.message || "";
          code = errBody?.error?.code ?? null;
        } catch {
          detail = await res.text().catch(() => "");
        }
        throw new FoldApiError({
          status: res.status,
          code,
          method,
          path,
          message: detail,
        });
      }

      if (res.status === 204 || res.headers.get("content-length") === "0") {
        return {} as T;
      }
      return (await res.json()) as T;
    } finally {
      clearTimeout(backstop);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  }

  // -- Health ---------------------------------------------------------------

  async health(options?: { signal?: AbortSignal }): Promise<FoldHealthResponse> {
    return this.request("GET", "/health", undefined, undefined, options?.signal);
  }

  /** Server-wide status, including whether embeddings can be made at all.
   *  Reporting only: nothing in this runtime reacts to it by queueing work. */
  async serverStatus(): Promise<FoldServerStatus> {
    return this.request("GET", "/status");
  }

  // -- Projects -------------------------------------------------------------

  /**
   * List ALL projects. Fold paginates GET /projects (default page = 20), so
   * a bare call silently returns page 1 only — live-verified on a 39-project
   * tenant, where the orphan sweep, the UI's project picker and the
   * context-source sync all saw just the first 20. Pages through until
   * `total` is reached (bounded).
   */
  async listProjects(options?: { signal?: AbortSignal }): Promise<{ projects: FoldProject[]; total: number }> {
    const pageSize = 100;
    const projects: FoldProject[] = [];
    let total = 0;
    for (let page = 0; page < 50; page++) {
      options?.signal?.throwIfAborted();
      const res = await this.request<{ projects: FoldProject[]; total: number }>(
        "GET",
        "/projects",
        undefined,
        {
          limit: pageSize,
          offset: page * pageSize,
        },
        options?.signal,
      );
      projects.push(...res.projects);
      total = res.total ?? projects.length;
      if (projects.length >= total || res.projects.length === 0) {
        break;
      }
    }
    return { projects, total };
  }

  async getProject(idOrSlug: string): Promise<FoldProject> {
    return this.request("GET", `/projects/${encodeURIComponent(idOrSlug)}`);
  }

  async createProject(params: {
    slug: string;
    name: string;
    description?: string;
    provider?: "local" | "github" | "gitlab";
    root_path: string;
    include?: string[];
    exclude?: string[];
  }): Promise<FoldProject> {
    return this.request("POST", "/projects", {
      slug: params.slug,
      name: params.name,
      description: params.description,
      provider: params.provider ?? "local",
      root_path: params.root_path,
      include: params.include ?? ["**/*"],
      exclude: params.exclude,
    });
  }

  /**
   * Fold routes the project update as `PUT /projects/:id` (fold-core
   * `api/projects.rs`, `.route("/:id", put(update_project))`), and every field
   * of its request is optional, so a PUT carrying one field is a partial
   * update. This client sent PATCH, which the route table answers with 405;
   * nothing called it until the capture-exclude sweep (#730), whose first run
   * on mai failed on all ten projects.
   */
  async updateProject(
    idOrSlug: string,
    params: Partial<Pick<FoldProject, "name" | "description" | "include" | "exclude">> & {
      /** Largest file to index, in bytes; overrides the server default for this project. 0 clears it. */
      max_file_bytes?: number;
    },
  ): Promise<FoldProject> {
    return this.request("PUT", `/projects/${encodeURIComponent(idOrSlug)}`, params);
  }

  async deleteProject(idOrSlug: string): Promise<void> {
    await this.request("DELETE", `/projects/${encodeURIComponent(idOrSlug)}`);
  }

  async getProjectStats(idOrSlug: string): Promise<FoldProjectStats> {
    return this.request("GET", `/projects/${encodeURIComponent(idOrSlug)}/stats`);
  }

  /**
   * The project's own status, and the only place index completeness lives:
   * `filesystem.root_exists`, `filesystem.indexable_files_estimate`,
   * `filesystem.indexed_files_count` and `indexing.*`. Servers older than the
   * route answer 404 -- callers report that as "not available on this Fold"
   * and never substitute a memory count for it (1p-dev/fold#41).
   */
  async getProjectStatus(idOrSlug: string): Promise<FoldProjectStatus> {
    return this.request("GET", `/projects/${encodeURIComponent(idOrSlug)}/status`);
  }

  async getProjectHealth(
    idOrSlug: string,
    usage?: {
      include_usage?: boolean;
      range?: "24h" | "7d";
      from?: string;
      until?: string;
    },
  ): Promise<FoldProjectHealthResponse> {
    return this.request("GET", `/projects/${encodeURIComponent(idOrSlug)}/health`, undefined, usage);
  }

  /**
   * The project's index-health report (1p-dev/fold#44): the files Fold
   * saw, the files it indexed, and the ones it did not, each with a reason.
   *
   * Served on the SAME route as `getProjectHealth` above, because #44 extends
   * that body rather than adding a route -- 0.5.57 ships it nested under an
   * `index` key. Which is why "does this server have it" is answered from the
   * SHAPE and not only from a 404: a Fold before 0.5.57 answers this route 200
   * with no report in it, and reading a missing report as an empty one would
   * say "nothing is unindexed" about a server that was never asked. Both cases
   * come back as `supported: false` so the caller falls back to stats + status.
   *
   * `offset` and `limit` page the FILE LIST only, through `files_offset` and
   * `files_limit` (default 50, max 200 server-side). Older servers ignore both
   * and answer the same body they always did.
   *
   * Anything else -- auth, a 500, an outage -- throws, as everywhere else in
   * this client: "this Fold cannot answer right now" is not "this Fold has
   * nothing to report".
   */
  async getProjectIndexHealth(
    idOrSlug: string,
    opts?: { offset?: number; limit?: number; signal?: AbortSignal },
  ): Promise<FoldIndexHealthReading> {
    let body: Record<string, unknown>;
    try {
      body = await this.request<Record<string, unknown>>(
        "GET",
        `/projects/${encodeURIComponent(idOrSlug)}/health`,
        undefined,
        { files_offset: opts?.offset, files_limit: opts?.limit },
        opts?.signal,
      );
    } catch (error) {
      if (error instanceof FoldApiError && error.status === 404) {
        return { supported: false, reason: "route_missing" };
      }
      throw error;
    }
    const report = readFoldIndexHealthReport(body, opts);
    return report ? { supported: true, report } : { supported: false, reason: "report_missing" };
  }

  /**
   * Tell Fold about files this runtime saw and did NOT send (fold#44).
   *
   * The other half of the report: where Player One uploads content instead of
   * pointing Fold at a directory, only Player One knows what it left out, and an
   * unreported skip is invisible on both sides. Reported rows join the
   * indexer's own markers in the health report with `origin: "client"`, and are
   * idempotent per path, so the honest use is to resend the WHOLE skip list
   * every sweep rather than track deltas.
   *
   * Sent in batches because Fold caps one request at a thousand entries; the
   * answer is the total recorded across them. An unknown reason is rejected
   * here rather than by a 400 halfway through a batch, and a path is
   * normalised to the forward-slash spelling the server stores.
   */
  async reportSkippedFiles(idOrSlug: string, files: readonly FoldReportedSkip[]): Promise<{ recorded: number }> {
    const entries = files.map((file) => {
      const path = file.path?.replaceAll("\\", "/").trim();
      if (!path) {
        throw new Error("reportSkippedFiles: every entry needs a path");
      }
      const reason: string = file.reason;
      if (!isFoldReportableSkipReason(reason)) {
        throw new Error(
          `reportSkippedFiles: unknown skip reason "${reason}". Known reasons: ${FOLD_REPORTABLE_SKIP_REASONS.join(", ")}`,
        );
      }
      return {
        path,
        ...(typeof file.size === "number" && Number.isFinite(file.size) && file.size >= 0 ? { size: file.size } : {}),
        reason,
      };
    });
    // Nothing to report is not an error and must not become a 400: a sweep that
    // found no skips calls this with an empty list and expects zero.
    if (entries.length === 0) {
      return { recorded: 0 };
    }
    let recorded = 0;
    for (let index = 0; index < entries.length; index += FOLD_REPORTED_SKIPS_PER_REQUEST) {
      const batch = entries.slice(index, index + FOLD_REPORTED_SKIPS_PER_REQUEST);
      const response = await this.request<{ recorded?: number }>(
        "POST",
        `/projects/${encodeURIComponent(idOrSlug)}/files/skipped`,
        { files: batch },
      );
      recorded += healthNumber(response?.recorded) ?? 0;
    }
    return { recorded };
  }

  async getProjectTokenUsage(
    idOrSlug: string,
    range?: { range?: "24h" | "7d"; from?: string; until?: string },
  ): Promise<FoldProjectTokenUsageRange> {
    return this.request("GET", `/projects/${encodeURIComponent(idOrSlug)}/token-usage`, undefined, range);
  }

  async getProjectJobTokenUsage(idOrSlug: string, jobId: string): Promise<FoldJobTokenUsage> {
    return this.request(
      "GET",
      `/projects/${encodeURIComponent(idOrSlug)}/jobs/${encodeURIComponent(jobId)}/token-usage`,
    );
  }

  async pauseProject(idOrSlug: string, opts?: { until?: string | null }): Promise<FoldPauseProjectResponse> {
    const body =
      opts && Object.prototype.hasOwnProperty.call(opts, "until") ? { until: opts.until ?? null } : undefined;
    return this.request("PUT", `/projects/${encodeURIComponent(idOrSlug)}/pause`, body);
  }

  async resumeProject(idOrSlug: string): Promise<FoldResumeProjectResponse> {
    return this.request("DELETE", `/projects/${encodeURIComponent(idOrSlug)}/pause`);
  }

  async getJob(jobId: string, signal?: AbortSignal): Promise<FoldJobInfo> {
    return this.request("GET", `/status/jobs/${encodeURIComponent(jobId)}`, undefined, undefined, signal);
  }

  /**
   * A project's recent jobs, newest first. This is where per-file indexing
   * failures are reported (`failed_items`, with the detail in
   * `GET /status/jobs/:id/logs`); no project-level route carries them.
   */
  async listJobs(
    params: { project?: string; status?: string; limit?: number; offset?: number } = {},
  ): Promise<{ jobs: FoldJobInfo[]; total: number }> {
    return this.request("GET", "/status/jobs", undefined, {
      project: params.project,
      status: params.status,
      limit: params.limit,
      offset: params.offset,
    });
  }

  /**
   * Queue a reindex. By default this is incremental -- the server skips
   * unchanged files (content hash + index-format version), so it's cheap.
   * Pass `force: true` to bypass change detection and re-summarise EVERY
   * file: a full rebuild whose LLM token cost scales with the index size
   * (servers >= 0.5.12). Reserve force for "the index is wrong / re-summarise
   * everything"; never fire it in a loop.
   */
  async reindexProject(
    idOrSlug: string,
    opts?: { force?: boolean; signal?: AbortSignal },
  ): Promise<FoldReindexResponse> {
    const requestedForce = opts?.force === true;
    const response = await this.request<{
      job_id: string;
      status: string;
      message: string;
      requested_force?: boolean;
      effective_force?: boolean;
      deduplicated?: boolean;
    }>(
      "POST",
      `/projects/${encodeURIComponent(idOrSlug)}/reindex`,
      requestedForce ? { force: true } : undefined,
      undefined,
      opts?.signal,
    );

    const deduplicated = response.deduplicated ?? /already (?:queued|in progress)/iu.test(response.message);
    let effectiveForce = typeof response.effective_force === "boolean" ? response.effective_force : null;

    // Current Fold servers expose the effective mode on the job metadata but
    // older reindex responses omit it. Force requests are always verified from
    // the effective job. Deduplicated normal requests are also inspected since
    // they may have joined an active force pass.
    if (effectiveForce === null && response.job_id && (requestedForce || deduplicated)) {
      try {
        const job = await this.getJob(response.job_id, opts?.signal);
        const jobForce = job.metadata?.force;
        effectiveForce = typeof jobForce === "boolean" ? jobForce : null;
      } catch {
        effectiveForce = null;
      }
    } else if (effectiveForce === null) {
      effectiveForce = false;
    }

    return {
      ...response,
      requested_force: requestedForce,
      effective_force: effectiveForce,
      deduplicated,
    };
  }

  /**
   * Move a LOCAL project's `root_path` to a new location. By default this is a
   * pure metadata swap: memories are keyed by `slug + relative path`, so the
   * same files at the same relative paths under the new root leave every
   * memory/vector/Qdrant point valid — nothing is re-embedded and Qdrant is not
   * touched. The server also re-points its own file watcher and quiesces any
   * in-flight index jobs. Pass `reindex: true` to additionally queue an
   * incremental (non-force) reconcile that hash-skips unchanged files and prunes
   * anything that didn't make the move. Move the files FIRST — the new dir must
   * exist and be readable or the server rejects with 400. Local provider only.
   */
  async relocateProject(
    idOrSlug: string,
    params: { new_root_path: string; reindex?: boolean },
  ): Promise<FoldRelocateResponse> {
    return this.request(
      "POST",
      `/projects/${encodeURIComponent(idOrSlug)}/relocate`,
      params.reindex ? { new_root_path: params.new_root_path, reindex: true } : { new_root_path: params.new_root_path },
    );
  }

  // -- Memories -------------------------------------------------------------

  async listMemories(
    projectIdOrSlug: string,
    params?: { limit?: number; offset?: number },
  ): Promise<{ memories: FoldMemory[]; total: number }> {
    return this.request("GET", `/projects/${encodeURIComponent(projectIdOrSlug)}/memories`, undefined, {
      limit: params?.limit,
      offset: params?.offset,
    });
  }

  async addMemory(
    projectIdOrSlug: string,
    params: { content: string; title?: string; tags?: string[] },
  ): Promise<FoldMemory> {
    return this.request("POST", `/projects/${encodeURIComponent(projectIdOrSlug)}/memories`, params);
  }

  async deleteMemory(projectIdOrSlug: string, memoryId: string): Promise<void> {
    await this.request(
      "DELETE",
      `/projects/${encodeURIComponent(projectIdOrSlug)}/memories/${encodeURIComponent(memoryId)}`,
    );
  }

  // -- Search ---------------------------------------------------------------

  /**
   * Semantic search, admitted through the per-endpoint concurrency gate.
   * All searches against this baseUrl -- from any FoldClient instance, any
   * session, any tool call -- queue FIFO behind the gate width, so a fan-out
   * burst degrades to queueing instead of flooring the Fold container.
   * `opts.timeoutMs` is an execution deadline measured after admission;
   * `opts.admitWithinMs` sheds the search (GateSkippedError) if the backend
   * is saturated. Omit both for plain gated behaviour (non-search Fold API
   * calls stay ungated).
   */
  async search(
    projectIdOrSlug: string,
    params: {
      query: string;
      limit?: number;
      min_score?: number;
      source?: "agent" | "file" | "git";
      after?: string;
      before?: string;
    },
    opts?: FoldSearchGateOptions,
  ): Promise<{ query: string; results: FoldSearchResult[] }> {
    const gate = getGate(
      `fold-search:${this.baseUrl}`,
      gateWidthFromEnv("PLAYER_ONE_FOLD_SEARCH_CONCURRENCY", FOLD_SEARCH_CONCURRENCY_DEFAULT),
    );
    return this.asEmbeddingOutage(
      gate.run(opts ?? {}, (signal) =>
        this.request("POST", `/projects/${encodeURIComponent(projectIdOrSlug)}/search`, params, undefined, signal),
      ),
    );
  }

  /**
   * Turn fold's typed embedding-outage answer into the named error every
   * search surface prints. Done once, here, so no caller has to recognise a
   * status code and an error string to say the honest thing (fold#41; fold's
   * own issue #39 introduced the 503 for exactly this purpose). `instanceof`
   * is safe in this file: the error was raised by this module.
   */
  private async asEmbeddingOutage<T>(pending: Promise<T>): Promise<T> {
    try {
      return await pending;
    } catch (error) {
      if (error instanceof FoldApiError && error.status === 503 && error.code === FOLD_EMBEDDING_UNAVAILABLE_CODE) {
        throw new FoldEmbeddingUnavailableError(error.message);
      }
      throw error;
    }
  }

  /**
   * Task-driven context bundle (POST /projects/:id/context): the most relevant
   * memories for a task plus an LLM summary. Heavier than search() (the server
   * runs a vector search AND an LLM call), so it shares the same per-endpoint
   * search gate. Context items carry metadata.line_start/line_end on servers
   * with the context line-metadata fix; older servers omit them.
   */
  async contextBundle(
    projectIdOrSlug: string,
    params: { task: string; sources?: Array<"agent" | "file" | "git">; limit?: number; include_similar?: boolean },
    opts?: FoldSearchGateOptions,
  ): Promise<FoldContextResponse> {
    const gate = getGate(
      `fold-search:${this.baseUrl}`,
      gateWidthFromEnv("PLAYER_ONE_FOLD_SEARCH_CONCURRENCY", FOLD_SEARCH_CONCURRENCY_DEFAULT),
    );
    return this.asEmbeddingOutage(
      gate.run(opts ?? {}, (signal) =>
        this.request("POST", `/projects/${encodeURIComponent(projectIdOrSlug)}/context`, params, undefined, signal),
      ),
    );
  }

  // -- LLM Providers --------------------------------------------------------

  async listLlmProviders(): Promise<FoldLlmProvider[]> {
    return this.request("GET", "/providers/llm");
  }

  async createLlmProvider(params: {
    name: string;
    enabled?: boolean;
    priority?: number;
    auth_type?: string;
    api_key?: string;
    config?: Record<string, unknown>;
  }): Promise<FoldLlmProvider> {
    return this.request("POST", "/providers/llm", params);
  }

  async updateLlmProvider(
    id: string,
    params: { enabled?: boolean; priority?: number; api_key?: string; config?: Record<string, unknown> },
  ): Promise<FoldLlmProvider> {
    return this.request("PUT", `/providers/llm/${encodeURIComponent(id)}`, params);
  }

  async deleteLlmProvider(id: string): Promise<void> {
    await this.request("DELETE", `/providers/llm/${encodeURIComponent(id)}`);
  }

  // -- Embedding Providers --------------------------------------------------

  async listEmbeddingProviders(): Promise<FoldEmbeddingProvider[]> {
    return this.request("GET", "/providers/embedding");
  }

  async createEmbeddingProvider(params: {
    name: string;
    enabled?: boolean;
    priority?: number;
    search_priority?: number;
    auth_type?: string;
    api_key?: string;
    config?: Record<string, unknown>;
  }): Promise<FoldEmbeddingProvider> {
    return this.request("POST", "/providers/embedding", params);
  }

  async updateEmbeddingProvider(
    id: string,
    params: {
      enabled?: boolean;
      priority?: number;
      search_priority?: number;
      api_key?: string;
      config?: Record<string, unknown>;
    },
  ): Promise<FoldEmbeddingProvider> {
    return this.request("PUT", `/providers/embedding/${encodeURIComponent(id)}`, params);
  }

  async deleteEmbeddingProvider(id: string): Promise<void> {
    await this.request("DELETE", `/providers/embedding/${encodeURIComponent(id)}`);
  }

  // -- Notify Changes -------------------------------------------------------

  async notifyChanges(
    projectIdOrSlug: string,
    params: { changed?: string[]; removed?: string[] },
  ): Promise<FoldNotifyChangesResponse> {
    return this.request("POST", `/projects/${encodeURIComponent(projectIdOrSlug)}/notify-changes`, params);
  }

  // -- Files ----------------------------------------------------------------

  async readFile(projectIdOrSlug: string, filePath: string): Promise<string> {
    // Each segment is encoded on its own: a raw path in `new URL` reads
    // `%2e%2e` as `..` and `?` or `#` as the end of the path, which let a path
    // that passed the caller's check reach another project's files.
    const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
    const url = new URL(`${this.baseUrl}/projects/${encodeURIComponent(projectIdOrSlug)}/files/${encodedPath}`);
    // A file past the search's ceiling is refused before it is held: by its
    // declared length when the server sends one, and by counting the bytes
    // as they arrive when it does not (or when it understates).
    const tooLarge = () =>
      new Error(`Fold file read failed: ${filePath} is larger than the ${SEARCH_FILE_MAX_BYTES}-byte read limit`);
    try {
      const res = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(FOLD_FILE_READ_TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`Fold file read failed (${res.status}): ${filePath}`);
      }
      if (Number(res.headers.get("content-length") ?? "") > SEARCH_FILE_MAX_BYTES) {
        await res.body?.cancel().catch(() => {});
        throw tooLarge();
      }
      // As `res.text()` decodes: UTF-8, a leading byte-order mark dropped.
      return new TextDecoder().decode(
        await readResponseWithLimit(res, SEARCH_FILE_MAX_BYTES, { onOverflow: tooLarge }),
      );
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new Error(`Fold file read timed out after ${FOLD_FILE_READ_TIMEOUT_MS / 1000} s: ${filePath}`, {
          cause: error,
        });
      }
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

/**
 * The cached client, held on the process rather than in module scope.
 *
 * Plugin code reaches this module through `player-one/plugin-sdk/player-one-fold`, which
 * the plugin loader evaluates in its own graph. The per-endpoint search gate is
 * already process-wide (`getGate` keeps its registry on the global), so a split
 * would not double the concurrency bound -- that was checked rather than
 * assumed. The endpoint config it used to hold beside the client now lives in
 * `fold-endpoint-url.ts`, on a singleton of its own, for the same reason.
 */
type FoldClientState = {
  client: { credentialId: string; client: FoldClient } | null;
};

const state = resolveGlobalSingleton<FoldClientState>(Symbol.for("player-one.knowledge.fold-client.state"), () => ({
  client: null,
}));

export async function getFoldClient(): Promise<FoldClient | null> {
  const resolved = await resolveDefaultFoldEndpointCredential();
  if (!resolved) {
    return null;
  }
  if (state.client?.credentialId === resolved.credentialId) {
    return state.client.client;
  }
  const client = new FoldClient(resolved.url, resolved.token);
  state.client = { credentialId: resolved.credentialId, client };
  return client;
}

/**
 * Drop the cached client and the once-read config.
 *
 * Needed because the state is on the process: `vi.resetModules()` re-evaluates
 * the module but hands it back the SAME record, which is exactly the property
 * the two-graph proof relies on. Off the seam: nothing outside the runtime may
 * clear a running instance's endpoint.
 */
export function resetFoldClientStateForTests(): void {
  state.client = null;
  resetFoldEndpointUrlCacheForTests();
}

// The endpoint URL and the "is Fold configured at all" question live in
// `fold-endpoint-url.ts` so that modules needing only the URL do not pull this
// client, its request gate and the credential graph behind it. Re-exported
// here because that is where every caller already looks for them.
export { getFoldBaseUrl, isFoldConfigured };
