/**
 * HTTP client for the self-hosted Fold semantic search API.
 *
 * Fold provides codebase indexing, semantic search, and memory management.
 * This client wraps the REST API exposed by a Fold instance.
 */

import { abortReasonError, getGate, gateWidthFromEnv, type GateRunOptions } from "../infra/request-gate.js";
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
 * `reason` is left open: Fold owns the vocabulary and adds to it (#43 extends
 * the skip marker past the three reasons 0.5.5x writes), so an unknown string
 * is displayed rather than dropped.
 */
export type FoldUnindexedFile = {
  path: string;
  /** Bytes, when the server recorded them. Null for a reason that is not about size. */
  size: number | null;
  reason: FoldUnindexedReason;
  last_attempt: string | null;
  job_id: string | null;
};

export const FOLD_UNINDEXED_REASONS = [
  "file_too_large",
  "binary_file",
  "tiny_file",
  "no_chunks",
  "summary_failed",
  "embedding_failed",
  "excluded_by_pattern",
] as const;
export type FoldKnownUnindexedReason = (typeof FOLD_UNINDEXED_REASONS)[number];
export type FoldUnindexedReason = FoldKnownUnindexedReason | (string & {});

export function isKnownFoldUnindexedReason(value: string): value is FoldKnownUnindexedReason {
  return (FOLD_UNINDEXED_REASONS as readonly string[]).includes(value);
}

/** One of the two jobs the #44 report names (the last index, the last reindex). */
export type FoldIndexHealthJob = {
  id: string | null;
  at: string | null;
  processed: number | null;
  failed: number | null;
};

/**
 * The `GET /projects/:id/health` index-health report of 1p-dev/fold#44:
 * what Fold saw, what it indexed, and the files it did not, each with a reason.
 *
 * Read defensively and kept separate from `FoldProjectHealthResponse`, which is
 * the SAME route's long-standing body (status, activity, pause, queue, errors).
 * #44 extends that body rather than replacing it, so a server without #44
 * answers 200 with no report in it -- which is why absence is a shape question
 * here and not only a 404. `heal` is passed through as read: its shape is
 * fold#42's and this runtime only displays it.
 */
export type FoldIndexHealthReport = {
  files_seen: number | null;
  files_indexed: number | null;
  files_skipped: number | null;
  files_failed: number | null;
  /** This page of the unindexed list. Empty is a real answer: nothing is unindexed. */
  unindexed: FoldUnindexedFile[];
  page: { page: number; limit: number; total: number | null; has_more: boolean };
  last_jobs: { index: FoldIndexHealthJob | null; reindex: FoldIndexHealthJob | null };
  heal: unknown;
  /** Fold's own word: `degraded` while any file is failed or oversize. */
  verdict: string | null;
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

function readFoldIndexHealthJob(value: unknown): FoldIndexHealthJob | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const row = value as Record<string, unknown>;
  return {
    id: healthString(row.id ?? row.job_id),
    at: healthString(row.at ?? row.finished_at ?? row.completed_at ?? row.created_at),
    processed: healthNumber(row.processed ?? row.processed_items),
    failed: healthNumber(row.failed ?? row.failed_items),
  };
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
    last_attempt: healthString(row.last_attempt),
    job_id: healthString(row.job_id),
  };
}

/**
 * Read the #44 report out of a `/projects/:id/health` body, or null when this
 * server does not carry one.
 *
 * Exported because it is the whole of the version detection: the fleet runs
 * four Fold versions and the report has to be recognised without a version
 * number, which is a pure function over one body and is tested as one. The
 * marker is `unindexed` being an array or `files_seen` being a number --
 * neither exists on the pre-#44 body, whose keys are status, activity, pause,
 * queue, indexing, errors, token_usage and checked_at.
 *
 * If a later Fold nests the report under a key of its own rather than adding
 * these fields to the body, this is the one function to change: every consumer
 * reads `FoldIndexHealthReport`, not the wire shape.
 */
export function readFoldIndexHealthReport(
  body: Record<string, unknown> | null | undefined,
  request?: { page?: number; limit?: number },
): FoldIndexHealthReport | null {
  if (!body || typeof body !== "object") {
    return null;
  }
  const rawList = body.unindexed;
  const hasList = Array.isArray(rawList);
  const filesSeen = healthNumber(body.files_seen);
  if (!hasList && filesSeen === null) {
    return null;
  }
  const unindexed = hasList
    ? (rawList as unknown[]).map(readFoldUnindexedFile).filter((file): file is FoldUnindexedFile => file !== null)
    : [];
  const jobs = (body.last_jobs ?? {}) as Record<string, unknown>;
  const page = healthNumber(body.page) ?? request?.page ?? 0;
  const limit = healthNumber(body.limit) ?? request?.limit ?? unindexed.length;
  // `total` is the count of unindexed files ACROSS pages. Absent, the page in
  // hand is all this reader can honestly claim to know, so it stays null and
  // `has_more` falls back to "this page was full".
  const total = healthNumber(body.unindexed_total ?? body.total);
  return {
    files_seen: filesSeen,
    files_indexed: healthNumber(body.files_indexed),
    files_skipped: healthNumber(body.files_skipped),
    files_failed: healthNumber(body.files_failed),
    unindexed,
    page: {
      page,
      limit,
      total,
      has_more:
        typeof body.has_more === "boolean"
          ? body.has_more
          : total !== null
            ? page * limit + unindexed.length < total
            : limit > 0 && unindexed.length >= limit,
    },
    last_jobs: {
      index: readFoldIndexHealthJob(jobs.index),
      reindex: readFoldIndexHealthJob(jobs.reindex),
    },
    heal: body.heal ?? null,
    verdict: healthString(body.verdict),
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
 * Max concurrent Fold /search requests per endpoint, process-wide (all
 * FoldClient instances pointing at the same baseUrl share one gate). Tenant
 * fold containers run with ~0.2 CPU; a handful of concurrent semantic
 * searches is all they can serve inside a per-source deadline.
 * EASY_FOLD_SEARCH_CONCURRENCY overrides; 0 = unbounded.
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

  async health(): Promise<FoldHealthResponse> {
    return this.request("GET", "/health");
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
  async listProjects(): Promise<{ projects: FoldProject[]; total: number }> {
    const pageSize = 100;
    const projects: FoldProject[] = [];
    let total = 0;
    for (let page = 0; page < 50; page++) {
      const res = await this.request<{ projects: FoldProject[]; total: number }>("GET", "/projects", undefined, {
        limit: pageSize,
        offset: page * pageSize,
      });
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

  async updateProject(
    idOrSlug: string,
    params: Partial<Pick<FoldProject, "name" | "description" | "include" | "exclude">>,
  ): Promise<FoldProject> {
    return this.request("PATCH", `/projects/${encodeURIComponent(idOrSlug)}`, params);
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
   * that body rather than adding a route. Which is why "does this server have
   * it" is answered from the SHAPE and not only from a 404: every Fold in the
   * fleet today answers this route 200 with no report in it, and reading a
   * missing report as an empty one would say "nothing is unindexed" about a
   * server that was never asked. Both cases come back as `supported: false` so
   * the caller falls back to stats + status.
   *
   * Anything else -- auth, a 500, an outage -- throws, as everywhere else in
   * this client: "this Fold cannot answer right now" is not "this Fold has
   * nothing to report".
   */
  async getProjectIndexHealth(
    idOrSlug: string,
    opts?: { page?: number; limit?: number; signal?: AbortSignal },
  ): Promise<FoldIndexHealthReading> {
    let body: Record<string, unknown>;
    try {
      body = await this.request<Record<string, unknown>>(
        "GET",
        `/projects/${encodeURIComponent(idOrSlug)}/health`,
        undefined,
        { page: opts?.page, limit: opts?.limit },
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

  async getJob(jobId: string): Promise<FoldJobInfo> {
    return this.request("GET", `/status/jobs/${encodeURIComponent(jobId)}`);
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
  async reindexProject(idOrSlug: string, opts?: { force?: boolean }): Promise<FoldReindexResponse> {
    const requestedForce = opts?.force === true;
    const response = await this.request<{
      job_id: string;
      status: string;
      message: string;
      requested_force?: boolean;
      effective_force?: boolean;
      deduplicated?: boolean;
    }>("POST", `/projects/${encodeURIComponent(idOrSlug)}/reindex`, requestedForce ? { force: true } : undefined);

    const deduplicated = response.deduplicated ?? /already (?:queued|in progress)/iu.test(response.message);
    let effectiveForce = typeof response.effective_force === "boolean" ? response.effective_force : null;

    // Current Fold servers expose the effective mode on the job metadata but
    // older reindex responses omit it. Force requests are always verified from
    // the effective job. Deduplicated normal requests are also inspected since
    // they may have joined an active force pass.
    if (effectiveForce === null && response.job_id && (requestedForce || deduplicated)) {
      try {
        const job = await this.getJob(response.job_id);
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
      gateWidthFromEnv("EASY_FOLD_SEARCH_CONCURRENCY", FOLD_SEARCH_CONCURRENCY_DEFAULT),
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
      gateWidthFromEnv("EASY_FOLD_SEARCH_CONCURRENCY", FOLD_SEARCH_CONCURRENCY_DEFAULT),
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
    const url = new URL(`${this.baseUrl}/projects/${encodeURIComponent(projectIdOrSlug)}/files/${filePath}`);
    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) {
      throw new Error(`Fold file read failed (${res.status}): ${filePath}`);
    }
    return res.text();
  }
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

/**
 * The cached client, held on the process rather than in module scope.
 *
 * Plugin code reaches this module through `easy/plugin-sdk/easy-fold`, which
 * the plugin loader evaluates in its own graph. The per-endpoint search gate is
 * already process-wide (`getGate` keeps its registry on the global), so a split
 * would not double the concurrency bound -- that was checked rather than
 * assumed. The endpoint config it used to hold beside the client now lives in
 * `fold-endpoint-url.ts`, on a singleton of its own, for the same reason.
 */
type FoldClientState = {
  client: { credentialId: string; client: FoldClient } | null;
};

const state = resolveGlobalSingleton<FoldClientState>(Symbol.for("easy.knowledge.fold-client.state"), () => ({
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
