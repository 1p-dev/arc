import { useEffect, useMemo, useState } from "react";

import type { GatewayClient } from "@/gateway/client";
import { useGateway } from "@/gateway/hooks";

export type FoldStatus = {
  configured: boolean;
  url?: string;
  healthy?: boolean;
  version?: string;
  /**
   * True only on a self-hosted Compose install (`PLAYER_ONE_DEPLOY=compose`).
   * Absent everywhere else, hosted included: hints that need a shell in the
   * install folder show only when this is true.
   */
  selfHosted?: boolean;
  /** The sweep's cached reading for every Fold source. `checkedAt` null means no pass has run yet. */
  unindexed?: {
    sources: FoldUnindexedBlock[];
    actionableTotal: number;
    checkedAt: string | null;
    sweepFailed: boolean;
  };
};

export type FoldProject = {
  id: string;
  slug: string;
  name: string;
  description?: string;
  provider: string;
  root_path: string;
  default_branch?: string;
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
  related_sections?: FoldSearchResult[];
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
  created_at: string;
  updated_at: string;
  line_start?: number;
  line_end?: number;
};

export type FoldReindexResponse = {
  runtime_id?: string;
  job_id: string;
  status: string;
  message: string;
  requested_force?: boolean;
  effective_force?: boolean | null;
  deduplicated?: boolean;
  before?: {
    memory_count?: number | null;
    source_files?: number | null;
    total_memories?: number | null;
  };
};

export type FoldRuntimeRange = "24h" | "7d";

export type FoldRuntimeProjectAssociation = {
  id: string;
  name: string;
};

export type FoldRuntimeMemoryAssociation = {
  slug: string;
  title?: string | null;
};

export type FoldRuntimeWorkspaceAssociation = {
  id: string;
  name: string;
};

export type FoldRuntimeSourceAssociation = {
  id: string;
  name: string;
};

export type FoldRuntimeAssociations = {
  projects: FoldRuntimeProjectAssociation[];
  memory_spaces: FoldRuntimeMemoryAssociation[];
  workspaces: FoldRuntimeWorkspaceAssociation[];
  sources: FoldRuntimeSourceAssociation[];
};

export type FoldRuntimeItem = {
  runtime_id: string;
  project_id: string | null;
  name: string;
  available?: boolean;
  mutation_allowed?: boolean;
  writable?: boolean;
  can_write?: boolean;
  memory_count?: number | null;
  source_files?: number | null;
  last_indexed?: string | null;
  associations: FoldRuntimeAssociations;
};

export type FoldRuntimeListResponse = {
  items: FoldRuntimeItem[];
  total: number;
  unavailable: number;
  configured: boolean;
};

export type FoldRuntimeIssue = {
  status?: string;
  code?: string;
  message?: string;
  description?: string;
};

export type FoldRuntimeTokenTotals = {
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

export type FoldRuntimeDailyUsage = FoldRuntimeTokenTotals & {
  date: string;
};

export type FoldRuntimeUsage = FoldRuntimeTokenTotals & {
  runtime_id?: string;
  project_id?: string;
  range?: FoldRuntimeRange;
  from?: string;
  until?: string;
  daily?: FoldRuntimeDailyUsage[];
};

export type FoldRuntimeJobUsage = FoldRuntimeTokenTotals & {
  job_id: string;
  project_id?: string;
  operation?: string;
  accuracy?: string;
  updated_at?: string;
};

export type FoldRuntimePause = {
  paused?: boolean;
  phase?: string;
  paused_at?: string | null;
  until?: string | null;
  automatic_resume?: boolean;
  deferred_work?: {
    files?: boolean | number;
    commits?: boolean | number;
    full_reindex?: boolean;
    full_commit_sync?: boolean;
  };
};

export type FoldRuntimeProgress = {
  completed?: number;
  total?: number;
  current?: string | null;
  percent?: number;
};

export type FoldRuntimeJobSummary = {
  id?: string | null;
  status: string;
  phase?: string;
  waiting?: boolean;
  failed?: boolean;
  blockedReason?: string | null;
};

export type FoldRuntimeHealth = {
  runtime_id: string;
  project_id?: string | null;
  status: string;
  description?: string;
  activity?: string;
  available?: boolean;
  writable?: boolean;
  memory_count?: number | null;
  source_files?: number | null;
  files_skipped?: number | null;
  skipped_by_reason?: Record<string, number> | null;
  last_indexed?: string | null;
  progress?: FoldRuntimeProgress | null;
  pause?: FoldRuntimePause | null;
  indexing?: {
    job_id?: string | null;
    status?: string;
    progress?: FoldRuntimeProgress | null;
    token_usage?: FoldRuntimeJobUsage | null;
  } | null;
  last_job?: FoldRuntimeJobSummary | null;
  issues?: FoldRuntimeIssue[];
};

export type FoldRuntimeHealthResponse = {
  items: FoldRuntimeHealth[];
  unavailable: number;
};

export type FoldRuntimeUsageItem = {
  runtime_id: string;
  usage: FoldRuntimeUsage;
};

export type FoldRuntimeUsageResponse = {
  items: FoldRuntimeUsageItem[];
  aggregate: FoldRuntimeUsage;
  unavailable: number;
};

export type FoldRuntimeActionItem = {
  runtime_id: string;
  status?: string;
  phase?: string;
  outcome?: "succeeded" | "read_only" | "unavailable" | "failed" | string;
  message?: string;
};

export type FoldRuntimeActionTotals = {
  requested: number;
  succeeded: number;
  read_only: number;
  unavailable: number;
  failed: number;
};

export type FoldRuntimeActionResponse = {
  items: FoldRuntimeActionItem[];
  totals: FoldRuntimeActionTotals;
};

export type FoldRuntimeBulkProgress = {
  operation_id: string;
  completed: number;
  total: number;
  current_runtime_id?: string | null;
  item?: FoldRuntimeActionItem;
};

export type MemorySystemFoldHealth =
  | "live"
  | "half_binding"
  | "stale_root"
  | "dead_binding"
  | "unbound"
  | "endpoint_mismatch"
  | "unknown";

/** One file Fold saw and did not index. Only present on a Fold that carries the health report. */
export type FoldUnindexedFile = {
  path: string;
  size: number | null;
  reason: string;
  /** Which stage failed, for a failed file. Null for a deliberate skip. */
  failure_stage: string | null;
  /** Stored error text for `index_failed` and `unreadable` rows; null for other skips. */
  error?: string | null;
  /** Fold picks this file up again by itself on the next pass. Not something to act on. */
  transient: boolean;
  /** `client` means this instance never sent the file; `indexer` means Fold saw it and left it out. */
  origin: string;
  last_attempt: string | null;
  job_id: string | null;
};

/**
 * What the runtime's periodic sweep last learned about one search index.
 *
 * Always read from the runtime's cache: opening a page never makes the runtime
 * call Fold for this. `checked_at` says when the numbers are from; an absent
 * block means no pass has covered this source yet, which is not the same as
 * "nothing is unindexed".
 */
export type FoldUnindexedBlock = {
  runtime_id?: string;
  project?: { id: string; slug: string | null; name: string };
  seen: number | null;
  indexed: number | null;
  skipped: number | null;
  failed: number | null;
  byReason: Record<string, number>;
  byReasonComplete: boolean;
  /** Failed files by stage: summary, embedding, vector_store, storage, other, unknown. */
  byStage?: Record<string, number>;
  unaccounted: number | null;
  /**
   * Files someone can act on. Benign skips (too small, binary, excluded) are
   * not counted, and neither is anything Fold is retrying by itself.
   */
  actionable: number;
  /** Files Fold retries on its own next pass. Shown, never counted as actionable. */
  retrying?: number;
  /** Rows this instance reported as not sent (`origin: "client"`). */
  notSent?: number;
  files: FoldUnindexedFile[];
  filesTotal: number | null;
  hasMore: boolean;
  verdict: string | null;
  /** The first issue Fold named, when its verdict is not healthy. Fold's words. */
  healthIssue?: string | null;
  /** `stats_status` means this Fold cannot list the files yet, only count them. */
  source: "health_report" | "stats_status";
  summary: string;
  /** The retrying line, owned by the runtime. Null or absent when nothing is retrying. */
  retryingSummary?: string | null;
  checkedAt: string;
  retryQueued?: { jobId: string | null; at: string; files: number } | null;
};

export type FoldRetryUnindexedResult = {
  runtime_id: string;
  mode: "files" | "project";
  job_id: string | null;
  message: string;
  paths: string[];
  rejected: string[];
};

export type MemorySystemFoldStatus = {
  slug: string;
  configured: boolean;
  health: MemorySystemFoldHealth;
  fold_project: string | null;
  fold_project_id: string | null;
  runtime_id?: string | null;
  runtime?: FoldRuntimeHealth | null;
  runtime_health?: FoldRuntimeHealth | null;
  shared_with_workspace: boolean;
  project_slug: string | null;
  root_path: string | null;
  memory_count: number | null;
  expected_root: string;
  source_files: number;
  last_indexed: string | null;
  /** Fold >= 0.5.50; absent or null on older gateways/servers. */
  files_skipped?: number | null;
  skipped_by_reason?: Record<string, number> | null;
  /** The sweep's cached reading for this Space's index. Null until a pass covers it. */
  unindexed?: FoldUnindexedBlock | null;
  /**
   * True when Fold paused indexing with `provider_unavailable` and the runtime
   * confirms no chat-capable AI model is connected yet.
   */
  waiting_for_ai_account?: boolean;
  error?: string;
};

export type MemorySystemIndexOutcome = {
  status:
    | "unbound"
    | "empty_source"
    | "indexed"
    | "reindex_queued"
    | "verified"
    | "waiting"
    | "indexing"
    | "verify_failed"
    | "error";
  memory_count: number | null;
  source_files: number;
  job_id?: string | null;
  error?: string;
};

export class FoldRequestError extends Error {
  readonly code?: string;

  constructor(
    message: string,
    readonly status?: number,
    code?: string,
  ) {
    super(message);
    this.name = "FoldRequestError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function tokenTotals(value: unknown): FoldRuntimeTokenTotals {
  const row = isRecord(value) ? value : {};
  return {
    input_tokens: numberOrZero(row.input_tokens), // secret-scan-ok: usage metric
    output_tokens: numberOrZero(row.output_tokens), // secret-scan-ok: usage metric
    total_tokens: numberOrZero(row.total_tokens), // secret-scan-ok: usage metric
    llm_tokens: numberOrZero(row.llm_tokens), // secret-scan-ok: usage metric
    semantic_tokens: numberOrZero(row.semantic_tokens), // secret-scan-ok: usage metric
    indexing_tokens: numberOrZero(row.indexing_tokens), // secret-scan-ok: usage metric
    search_tokens: numberOrZero(row.search_tokens), // secret-scan-ok: usage metric
    other_tokens: numberOrZero(row.other_tokens), // secret-scan-ok: usage metric
    requests: numberOrZero(row.requests),
    estimated_requests: numberOrZero(row.estimated_requests),
  };
}

function normaliseUsage(value: unknown): FoldRuntimeUsage {
  const row = isRecord(value) ? value : {};
  const totals = isRecord(row.totals) ? row.totals : row;
  return {
    ...tokenTotals(totals),
    ...(typeof row.runtime_id === "string" ? { runtime_id: row.runtime_id } : {}),
    ...(typeof row.project_id === "string" ? { project_id: row.project_id } : {}),
    ...(row.range === "24h" || row.range === "7d" ? { range: row.range } : {}),
    ...(typeof row.from === "string" ? { from: row.from } : {}),
    ...(typeof row.until === "string" ? { until: row.until } : {}),
    daily: Array.isArray(row.daily)
      ? row.daily
          .filter(isRecord)
          .map((day) => ({
            date: typeof day.date === "string" ? day.date : "",
            ...tokenTotals(day),
          }))
      : [],
  };
}

function emptyUsage(): FoldRuntimeUsage {
  return normaliseUsage({});
}

function arrayOfRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function normaliseAssociations(value: unknown): FoldRuntimeAssociations {
  const row = isRecord(value) ? value : {};
  const projects = arrayOfRecords(row.projects ?? row.player_one_projects).flatMap((project) =>
    typeof project.id === "string"
      ? [{ id: project.id, name: typeof project.name === "string" ? project.name : "Project" }]
      : [],
  );
  const memorySpaces = arrayOfRecords(row.memory_spaces ?? row.memories).flatMap((memory) =>
    typeof memory.slug === "string"
      ? [{
          slug: memory.slug,
          title:
            typeof memory.title === "string"
              ? memory.title
              : typeof memory.name === "string"
                ? memory.name
                : null,
        }]
      : [],
  );
  const workspaces = arrayOfRecords(row.workspaces).flatMap((workspace) =>
    typeof workspace.id === "string"
      ? [{ id: workspace.id, name: typeof workspace.name === "string" ? workspace.name : "Workspace" }]
      : [],
  );
  const sources = arrayOfRecords(row.sources).flatMap((source) =>
    typeof source.id === "string"
      ? [{ id: source.id, name: typeof source.name === "string" ? source.name : "Connected source" }]
      : [],
  );
  return { projects, memory_spaces: memorySpaces, workspaces, sources };
}

function normaliseRuntimeItem(value: Record<string, unknown>): FoldRuntimeItem | null {
  const runtimeId =
    typeof value.runtime_id === "string"
      ? value.runtime_id
      : typeof value.id === "string"
        ? value.id
        : null;
  if (!runtimeId) return null;
  const stats = isRecord(value.stats) ? value.stats : {};
  const project = isRecord(value.project) ? value.project : {};
  return {
    runtime_id: runtimeId,
    project_id:
      typeof value.project_id === "string"
        ? value.project_id
        : typeof project.id === "string"
          ? project.id
          : null,
    name:
      typeof value.name === "string"
        ? value.name
        : typeof value.project_name === "string"
          ? value.project_name
          : typeof project.name === "string"
            ? project.name
          : "Search index",
    ...(typeof value.available === "boolean" ? { available: value.available } : {}),
    ...(typeof value.mutation_allowed === "boolean"
      ? { mutation_allowed: value.mutation_allowed }
      : {}),
    ...(typeof value.writable === "boolean" ? { writable: value.writable } : {}),
    ...(typeof value.can_write === "boolean" ? { can_write: value.can_write } : {}),
    memory_count:
      typeof value.memory_count === "number"
        ? value.memory_count
        : typeof stats.memory_count === "number"
          ? stats.memory_count
          : null,
    source_files:
      typeof value.source_files === "number"
        ? value.source_files
        : typeof stats.source_files === "number"
          ? stats.source_files
          : null,
    last_indexed:
      typeof value.last_indexed === "string"
        ? value.last_indexed
        : typeof stats.last_indexed === "string"
          ? stats.last_indexed
          : null,
    associations: normaliseAssociations(value.associations ?? value.relationships),
  };
}

/**
 * Why a file is not in the index, in words.
 *
 * The vocabulary itself belongs to Fold and is mirrored in the runtime at
 * `runtime/src/knowledge/fold-client.ts` (`FOLD_UNINDEXED_REASONS`). This copy
 * exists because the UI cannot import runtime source, and
 * `platform-tests/unit/fold-unindexed-reason-parity.test.ts` fails if the two
 * drift. An unknown reason still renders -- Fold adds to this list and a label
 * we do not have is not a reason to hide a file.
 */
export const FOLD_SKIP_REASON_LABELS: Record<string, string> = {
  tiny_file: "too small to index",
  no_chunks: "no indexable sections",
  file_too_large: "over the size limit",
  binary_file: "binary",
  index_failed: "failed to index",
  summary_failed: "failed to summarise",
  embedding_failed: "failed to embed",
  excluded_by_pattern: "excluded by a pattern",
  unreadable: "couldn't be read (check file permissions)",
};

export function foldSkipReasonLabel(reason: string): string {
  return FOLD_SKIP_REASON_LABELS[reason] ?? reason.replaceAll("_", " ");
}

/**
 * How one unindexed file reads.
 *
 * A file this instance never sent is not a file Fold skipped, and saying
 * otherwise sends an operator to look at Fold for something only Player One can fix.
 */
export function foldUnindexedFileLabel(file: Pick<FoldUnindexedFile, "reason" | "origin">): string {
  const reason = foldSkipReasonLabel(file.reason);
  return file.origin === "client" ? `not sent (${reason})` : reason;
}

/** Human-readable summary of fold's skipped_by_reason counts, for tooltips. */
export function describeFoldSkipReasons(
  reasons?: Record<string, number> | null,
): string | undefined {
  if (!reasons) return undefined;
  const parts = Object.entries(reasons)
    .filter(([, count]) => typeof count === "number" && count > 0)
    .map(([reason, count]) => `${count} ${foldSkipReasonLabel(reason)}`);
  return parts.length ? parts.join(", ") : undefined;
}

async function requestPayload<T>(
  gateway: GatewayClient,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  const response = await gateway.request(method, params);
  if (response.ok && response.payload !== undefined) {
    return response.payload as T;
  }

  const payload = isRecord(response.payload) ? response.payload : {};
  const nestedError = isRecord(payload.error) ? payload.error : {};
  const status =
    typeof payload.status === "number"
      ? payload.status
      : typeof nestedError.status === "number"
        ? nestedError.status
        : undefined;
  const code =
    typeof payload.code === "string"
      ? payload.code
      : typeof nestedError.code === "string"
        ? nestedError.code
        : typeof response.error?.code === "string"
          ? response.error.code
          : undefined;
  const message =
    (typeof payload.message === "string" ? payload.message : undefined) ??
    (typeof nestedError.message === "string" ? nestedError.message : undefined) ??
    response.error?.message ??
    `Request ${method} failed`;
  throw new FoldRequestError(message, status, code);
}

function normaliseRuntimeList(payload: unknown): FoldRuntimeListResponse {
  const row = isRecord(payload) ? payload : {};
  const rawItems = row.items ?? row.inventory ?? row.projects;
  const items = arrayOfRecords(rawItems)
    .map(normaliseRuntimeItem)
    .filter((item): item is FoldRuntimeItem => item !== null);
  return {
    items,
    total: typeof row.total === "number" ? row.total : items.length,
    unavailable: numberOrZero(row.unavailable ?? row.unavailable_count),
    configured: row.configured !== false,
  };
}

function normaliseHealthResponse(payload: unknown): FoldRuntimeHealthResponse {
  const row = isRecord(payload) ? payload : {};
  const items = arrayOfRecords(row.items ?? row.health ?? row.results).flatMap((item) => {
    const nested = isRecord(item.health) ? item.health : item;
    const project = isRecord(item.project) ? item.project : {};
    const runtimeId =
      typeof item.runtime_id === "string"
        ? item.runtime_id
        : typeof nested.runtime_id === "string"
          ? nested.runtime_id
          : null;
    if (!runtimeId) return [];
    const stats = isRecord(item.stats) ? item.stats : {};
    const indexing = isRecord(nested.indexing) ? nested.indexing : {};
    const errors = isRecord(nested.errors) ? nested.errors : {};
    const rawLastJob = isRecord(item.last_job)
      ? item.last_job
      : isRecord(nested.last_job)
        ? nested.last_job
        : null;
    const lastJob: FoldRuntimeJobSummary | null =
      rawLastJob && typeof rawLastJob.status === "string"
        ? {
            id: typeof rawLastJob.id === "string" ? rawLastJob.id : null,
            status: rawLastJob.status,
            ...(typeof rawLastJob.phase === "string" ? { phase: rawLastJob.phase } : {}),
            ...(typeof rawLastJob.waiting === "boolean" ? { waiting: rawLastJob.waiting } : {}),
            ...(typeof rawLastJob.failed === "boolean" ? { failed: rawLastJob.failed } : {}),
            blockedReason:
              typeof rawLastJob.blockedReason === "string"
                ? rawLastJob.blockedReason
                : typeof rawLastJob.blocked_reason === "string"
                  ? rawLastJob.blocked_reason
                  : null,
          }
        : null;
    const progress =
      typeof indexing.progress_percent === "number" ||
      typeof indexing.processed_items === "number" ||
      typeof indexing.total_items === "number"
        ? {
            ...(typeof indexing.processed_items === "number"
              ? { completed: indexing.processed_items }
              : {}),
            ...(typeof indexing.total_items === "number" ? { total: indexing.total_items } : {}),
            ...(typeof indexing.progress_percent === "number"
              ? { percent: indexing.progress_percent }
              : {}),
          }
        : null;
    return [{
      ...nested,
      runtime_id: runtimeId,
      project_id:
        typeof project.id === "string"
          ? project.id
          : typeof nested.project_id === "string"
            ? nested.project_id
            : null,
      available: item.ok !== false,
      memory_count:
        typeof stats.total_memories === "number"
          ? stats.total_memories
          : typeof nested.memory_count === "number"
            ? nested.memory_count
            : null,
      files_skipped:
        typeof stats.files_skipped === "number" ? stats.files_skipped : null,
      skipped_by_reason: isRecord(stats.skipped_by_reason)
        ? (stats.skipped_by_reason as Record<string, number>)
        : null,
      last_indexed:
        typeof indexing.last_indexed_at === "string"
          ? indexing.last_indexed_at
          : typeof nested.last_indexed === "string"
            ? nested.last_indexed
            : null,
      progress,
      indexing: {
        ...indexing,
        progress,
      },
      last_job: lastJob,
      issues: arrayOfRecords(errors.issues) as FoldRuntimeIssue[],
    } as FoldRuntimeHealth];
  });
  const totals = isRecord(row.totals) ? row.totals : {};
  return {
    items,
    unavailable: numberOrZero(totals.unavailable ?? row.unavailable ?? row.unavailable_count),
  };
}

function normaliseUsageResponse(payload: unknown): FoldRuntimeUsageResponse {
  const row = isRecord(payload) ? payload : {};
  const items = arrayOfRecords(row.items ?? row.usage ?? row.results).flatMap((item) => {
    const runtimeId = typeof item.runtime_id === "string" ? item.runtime_id : null;
    if (!runtimeId) return [];
    if (item.ok === false || !item.usage) return [];
    return [{
      runtime_id: runtimeId,
      usage: normaliseUsage(item.usage ?? item),
    }];
  });
  const aggregate = isRecord(row.aggregate) ? row.aggregate : {};
  return {
    items,
    aggregate: normaliseUsage(
      Object.keys(aggregate).length > 0 ? aggregate : row.total ?? {},
    ),
    unavailable: numberOrZero(
      aggregate.unavailable ?? row.unavailable ?? row.unavailable_count,
    ),
  };
}

function normaliseActionResponse(payload: unknown): FoldRuntimeActionResponse {
  const row = isRecord(payload) ? payload : {};
  const items = arrayOfRecords(row.items ?? row.results).flatMap((item) =>
    typeof item.runtime_id === "string" ? [item as FoldRuntimeActionItem] : [],
  );
  const totals = isRecord(row.totals) ? row.totals : {};
  return {
    items,
    totals: {
      requested: numberOrZero(totals.requested ?? row.requested ?? items.length),
      succeeded: numberOrZero(totals.succeeded ?? row.succeeded),
      read_only: numberOrZero(totals.read_only ?? row.read_only),
      unavailable: numberOrZero(totals.unavailable ?? row.unavailable),
      failed: numberOrZero(totals.failed ?? row.failed),
    },
  };
}

export function createFoldApi(gateway: GatewayClient) {
  return {
    getStatus: () => requestPayload<FoldStatus>(gateway, "fold.status"),

    /**
     * What the runtime's sweep last learned about every Fold source on this
     * instance, keyed by Fold project id.
     *
     * The block itself is read from the runtime's cache: this call adds no Fold
     * request beyond the one `fold.status` already made. Do not poll it -- the
     * sweep runs every fifteen minutes, so a faster read returns the same
     * numbers.
     */
    getUnindexed: async (): Promise<{
      byProjectId: Map<string, FoldUnindexedBlock>;
      checkedAt: string | null;
    }> => {
      const payload = await requestPayload<FoldStatus>(gateway, "fold.status");
      const byProjectId = new Map<string, FoldUnindexedBlock>();
      for (const source of payload.unindexed?.sources ?? []) {
        if (source.project?.id) byProjectId.set(source.project.id, source);
        if (source.project?.slug) byProjectId.set(source.project.slug, source);
      }
      return { byProjectId, checkedAt: payload.unindexed?.checkedAt ?? null };
    },

    listProjects: () =>
      requestPayload<{ projects: FoldProject[]; total: number }>(gateway, "fold.projects"),

    attachWorkspace: (params: {
      workspaceId: string;
      slug?: string;
      name?: string;
      description?: string;
      include?: string[];
      exclude?: string[];
      /** Queue the first index when the attach makes a new Fold project. */
      initialIndex?: boolean;
    }) => requestPayload<FoldProject>(gateway, "fold.attach", params),

    detachWorkspace: (workspaceId: string) =>
      requestPayload<{ detached: true }>(gateway, "fold.detach", { workspaceId }),

    getWorkspaceProject: (workspaceId: string) =>
      requestPayload<FoldProject | null>(gateway, "fold.project", { workspaceId }).catch(
        (error) => {
          if (error instanceof FoldRequestError && error.status === 404) return null;
          throw error;
        },
      ),

    getWorkspaceStats: (workspaceId: string) =>
      requestPayload<FoldProjectStats>(gateway, "fold.stats", { workspaceId }),

    reindexWorkspace: (
      workspaceId: string,
      force = false,
      confirmFullReindex = false,
    ) =>
      requestPayload<FoldReindexResponse>(gateway, "fold.reindex", {
        workspaceId,
        force,
        ...(force ? { confirm_full_reindex: confirmFullReindex } : {}),
      }),

    searchWorkspace: (workspaceId: string, query: string, limit = 10, min_score = 0.4) =>
      requestPayload<{ query: string; results: FoldSearchResult[] }>(gateway, "fold.search", {
        workspaceId,
        query,
        limit,
        min_score,
      }),

    listWorkspaceMemories: (workspaceId: string, limit = 20, offset = 0) =>
      requestPayload<{ memories: FoldMemory[]; total: number }>(gateway, "fold.memories", {
        workspaceId,
        limit,
        offset,
      }),

    listRuntime: async (refresh = false) =>
      normaliseRuntimeList(
        await requestPayload<unknown>(gateway, "fold.runtime.list", { refresh }),
      ),

    getRuntimeHealth: async (runtimeIds?: string[]) =>
      normaliseHealthResponse(
        await requestPayload<unknown>(gateway, "fold.runtime.health", {
          ...(runtimeIds ? { runtime_ids: runtimeIds } : {}),
        }),
      ),

    getRuntimeUsage: async (
      range: FoldRuntimeRange,
      runtimeIds?: string[],
      explicit?: { from: string; until: string },
    ) =>
      normaliseUsageResponse(
        await requestPayload<unknown>(gateway, "fold.runtime.usage", {
          ...(runtimeIds ? { runtime_ids: runtimeIds } : {}),
          ...(explicit ? explicit : { range }),
        }),
      ),

    pauseRuntime: async (params: {
      runtime_ids?: string[];
      all?: boolean;
      until?: string | null;
      operation_id?: string;
    }) =>
      normaliseActionResponse(
        await requestPayload<unknown>(gateway, "fold.runtime.pause", params),
      ),

    resumeRuntime: async (params: {
      runtime_ids?: string[];
      all?: boolean;
      operation_id?: string;
    }) =>
      normaliseActionResponse(
        await requestPayload<unknown>(gateway, "fold.runtime.resume", params),
      ),

    reindexRuntime: (params: {
      runtime_id: string;
      force?: boolean;
      confirm_full_reindex?: boolean;
    }) => requestPayload<FoldReindexResponse>(gateway, "fold.runtime.reindex", params),

    /** Ask Fold to have another go at the files it could not index. Omit `paths` to reindex the project. */
    retryUnindexed: (params: { runtime_id: string; paths?: string[] }) =>
      requestPayload<FoldRetryUnindexedResult>(gateway, "fold.runtime.retry_unindexed", params),

    getMemoryStatus: async (slug: string) => {
      const payload = await requestPayload<{
        status: MemorySystemFoldStatus;
        runtime_id?: string | null;
        runtime_health?: FoldRuntimeHealth | null;
        waiting_for_ai_account?: boolean;
        unindexed?: FoldUnindexedBlock | null;
      }>(
        gateway,
        "memory_systems.fold_status",
        { slug },
      );
      const runtimeId = payload.runtime_id ?? payload.status.runtime_id ?? null;
      const rawRuntimeHealth = payload.runtime_health ?? payload.status.runtime_health ?? null;
      const runtimeHealth =
        runtimeId && rawRuntimeHealth
          ? normaliseHealthResponse({
              items: [
                isRecord(rawRuntimeHealth) &&
                typeof rawRuntimeHealth.runtime_id === "string"
                  ? rawRuntimeHealth
                  : { runtime_id: runtimeId, ok: true, health: rawRuntimeHealth },
              ],
            }).items[0] ?? null
          : null;
      const waitingForAiAccount =
        payload.waiting_for_ai_account === true || payload.status.waiting_for_ai_account === true;
      return {
        ...payload.status,
        runtime_id: runtimeId,
        runtime_health: runtimeHealth,
        ...(waitingForAiAccount ? { waiting_for_ai_account: true } : {}),
        unindexed: payload.unindexed ?? payload.status.unindexed ?? null,
      };
    },

    getMemoryUsage: async (slug: string, range: FoldRuntimeRange) => {
      const payload = await requestPayload<unknown>(
        gateway,
        "memory_systems.fold_usage",
        { slug, range },
      );
      const row = isRecord(payload) && "usage" in payload ? payload.usage : payload;
      return normaliseUsage(row);
    },

    pauseMemory: (slug: string, until?: string | null) =>
      requestPayload<unknown>(gateway, "memory_systems.fold_pause", {
        slug,
        ...(until !== undefined ? { until } : {}),
      }),

    resumeMemory: (slug: string) =>
      requestPayload<unknown>(gateway, "memory_systems.fold_resume", { slug }),

    reindexMemory: (slug: string, force = false, confirmFullReindex = false) =>
      requestPayload<FoldReindexResponse>(gateway, "memory_systems.fold_reindex", {
        slug,
        force,
        ...(force ? { confirm_full_reindex: confirmFullReindex } : {}),
      }),

    repairMemoryBinding: async (slug: string) => {
      const payload = await requestPayload<{
        status: MemorySystemFoldStatus | null;
        indexing: MemorySystemIndexOutcome;
      }>(gateway, "memory_systems.attach_fold", { slug });
      return {
        status: payload.status ?? null,
        indexing: payload.indexing,
      };
    },
  };
}

export type FoldApi = ReturnType<typeof createFoldApi>;

export function useFoldApi(): FoldApi {
  const gateway = useGateway();
  return useMemo(() => createFoldApi(gateway), [gateway]);
}

/**
 * The sweep's cached unindexed picture for every Fold source, read once.
 *
 * A page-level read, not a poll: the sweep refreshes every fifteen minutes and
 * a faster reader would get the same numbers back at the cost of a round trip.
 */
export function useFoldUnindexed(enabled = true): {
  byProjectId: Map<string, FoldUnindexedBlock>;
  checkedAt: string | null;
  refresh: () => void;
} {
  const api = useFoldApi();
  const [state, setState] = useState<{ byProjectId: Map<string, FoldUnindexedBlock>; checkedAt: string | null }>({
    byProjectId: new Map(),
    checkedAt: null,
  });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void api
      .getUnindexed()
      .then((next) => {
        if (!cancelled) setState(next);
      })
      .catch(() => {
        // A Fold that will not answer leaves the strips absent, which is the
        // same as "nothing reported yet". It is not an error worth a toast.
      });
    return () => {
      cancelled = true;
    };
  }, [api, enabled, nonce]);
  return { ...state, refresh: () => setNonce((value) => value + 1) };
}

export function emptyFoldUsage(): FoldRuntimeUsage {
  return emptyUsage();
}
