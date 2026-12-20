import { createHash } from "crypto";
import {
  getClientForSource,
  listSources,
  resolveFoldEndpoints,
  sourceFoldProjectId,
  syncSources,
  type ContextSource,
} from "../../context-sources/service.js";
import { sourceBackendKind } from "../../context-sources/source-backend.js";
import { getOrchestrationDb as getDb } from "../../player-one-db/orchestration-store.js";
import {
  listProjects as listPlayerOneProjects,
  listProjectsForEntity,
  type Project as PlayerOneProject,
} from "../../projects/store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  FoldApiError,
  getFoldBaseUrl,
  type FoldClient,
  type FoldJobInfo,
  type FoldProject,
  type FoldProjectHealthResponse,
  type FoldProjectPauseDetails,
  type FoldProjectStats,
  type FoldProjectTokenUsageDay,
  type FoldProjectTokenUsageRange,
  type FoldProjectTokenUsageTotals,
} from "../fold-client.js";
import { clampFoldProgress, pickFoldIndexingJob, readFoldJob, type FoldJobReading } from "../fold-job-status.js";
import { foldRetryPathsForSource, markFoldUnindexedRetryQueued } from "../fold-unindexed.js";
import { listMemorySystems, type MemorySystemRow } from "../memory-systems.js";
import { reindexFoldProject, type FoldReindexActionResult } from "./reindex.js";
import { resolveCandidateProject, type FoldRuntimeReason } from "./resolve-candidate.js";
import { retryFoldUnindexed, type FoldRetryUnindexedResult } from "./retry-unindexed.js";

const INVENTORY_CACHE_MS = 5_000;
const FAN_OUT_CONCURRENCY = 4;

export type FoldRuntimeAssociation = {
  id: string;
  name: string;
};

export type FoldRuntimeMemoryAssociation = {
  slug: string;
  name: string;
};

export type FoldRuntimeAssociations = {
  projects: FoldRuntimeAssociation[];
  memories: FoldRuntimeMemoryAssociation[];
  workspaces: FoldRuntimeAssociation[];
  sources: FoldRuntimeAssociation[];
};

export type FoldRuntimeItem = {
  runtime_id: string;
  project: {
    id: string;
    slug: string | null;
    name: string;
  };
  available: boolean;
  /** Why this row is in the state it is. `stale_binding` accompanies an
   *  available row whose stored identifier no longer resolves; the rest explain
   *  an unavailable one. Null when the binding resolved cleanly. */
  reason: FoldRuntimeReason | null;
  /** The stored identifier that stopped resolving, when reason is stale_binding. */
  stale_ref: string | null;
  mutation_allowed: boolean;
  memory_count: number | null;
  associations: FoldRuntimeAssociations;
};

export type FoldRuntimeErrorCode = "connection_problem" | "read_only" | "unavailable" | "invalid_request" | "failed";

export type FoldRuntimeItemError = {
  code: FoldRuntimeErrorCode;
  message: string;
};

export type FoldRuntimeHealthItem = {
  runtime_id: string;
  ok: boolean;
  project: FoldRuntimeItem["project"];
  health?: FoldProjectHealthResponse;
  stats?: {
    total_memories: number;
    total_links: number;
    memories_by_type: Record<string, number>;
    memories_by_source: Record<string, number>;
    files_skipped?: number;
    skipped_by_reason?: Record<string, number>;
  };
  /** The job that describes this index right now, read the way fold#41 says
   *  to read it: a paused job is WAITING, a completed job's `failed_items`
   *  are permanent per-file failures, and progress never exceeds 100. Null
   *  when the server would not list jobs for this project. */
  last_job?: FoldJobReading | null;
  error?: FoldRuntimeItemError;
};

export type FoldRuntimeUsageItem = {
  runtime_id: string;
  ok: boolean;
  project: FoldRuntimeItem["project"];
  usage?: FoldProjectTokenUsageRange;
  error?: FoldRuntimeItemError;
};

export type FoldRuntimeUsageAggregate = {
  from: string | null;
  until: string | null;
  totals: FoldProjectTokenUsageTotals;
  daily: FoldProjectTokenUsageDay[];
  included: number;
  unavailable: number;
};

export type FoldRuntimeMutationItem = {
  runtime_id: string;
  ok: boolean;
  project: FoldRuntimeItem["project"];
  pause?: FoldProjectPauseDetails;
  phase?: string;
  resumed_jobs?: number;
  queued_jobs?: number;
  description?: string;
  error?: FoldRuntimeItemError;
};

export type FoldRuntimeMutationTotals = {
  requested: number;
  succeeded: number;
  read_only: number;
  unavailable: number;
  failed: number;
};

export type FoldRuntimeMutationResult = {
  items: FoldRuntimeMutationItem[];
  totals: FoldRuntimeMutationTotals;
};

type FoldRuntimeInternal = FoldRuntimeItem & {
  endpointKey: string;
  /** The digest of the credential the winning client carries. Never the token. */
  credentialKey: string;
  client: FoldClient | null;
};

type Candidate = {
  endpointKey: string;
  /**
   * Which credential this candidate was seen through -- a digest of the token,
   * never the token (`FoldClient.credentialFingerprint`).
   *
   * One endpoint reached with two credentials is two different views of it. On
   * mai (2026-09-12) three sources were carried on a second Fold token, and
   * under the gateway's default token every one of them 404s. Keyed by endpoint
   * and project alone, those two views collided and the FIRST client won, so
   * the source was probed with a credential that cannot see it: it fell back to
   * counts, lost its file list, and the sweep line read 84 of 87.
   */
  credentialKey: string;
  projectRef: string;
  project: FoldProject | null;
  client: FoldClient | null;
  available: boolean;
  /** The slug the same source declared, tried only when projectRef 404s. */
  fallbackSlug: string | null;
  reason: FoldRuntimeReason | null;
  staleRef: string | null;
  associations: {
    projects: Map<string, FoldRuntimeAssociation>;
    memories: Map<string, FoldRuntimeMemoryAssociation>;
    workspaces: Map<string, FoldRuntimeAssociation>;
    sources: Map<string, FoldRuntimeAssociation>;
  };
};

type WorkspaceFoldRow = {
  id: string;
  name?: string | null;
  slug?: string | null;
  foldProjectId: string;
};

export class FoldRuntimeServiceError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "FoldRuntimeServiceError";
    this.code = code;
    this.details = details;
  }
}

function emptyAssociations(): Candidate["associations"] {
  return {
    projects: new Map(),
    memories: new Map(),
    workspaces: new Map(),
    sources: new Map(),
  };
}

export function normaliseEndpoint(endpoint: string | null | undefined): string {
  const value = endpoint?.trim();
  if (!value) {
    return "default";
  }
  try {
    const parsed = new URL(value);
    parsed.hash = "";
    parsed.search = "";
    parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    if (
      (parsed.protocol === "https:" && parsed.port === "443") ||
      (parsed.protocol === "http:" && parsed.port === "80")
    ) {
      parsed.port = "";
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return value.replace(/\/+$/, "").toLowerCase();
  }
}

export function foldRuntimeId(endpoint: string, canonicalProjectId: string): string {
  const digest = createHash("sha256")
    .update(`${normaliseEndpoint(endpoint)}\u0000${canonicalProjectId}`)
    .digest("hex")
    .slice(0, 24);
  return `fold_${digest}`;
}

const USAGE_COUNTERS = [
  "input_tokens",
  "output_tokens",
  "total_tokens",
  "llm_tokens",
  "semantic_tokens",
  "indexing_tokens",
  "search_tokens",
  "other_tokens",
  "requests",
  "estimated_requests",
] as const;

export function emptyFoldUsageTotals(): FoldProjectTokenUsageTotals {
  return {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    llm_tokens: 0,
    semantic_tokens: 0,
    indexing_tokens: 0,
    search_tokens: 0,
    other_tokens: 0,
    requests: 0,
    estimated_requests: 0,
  };
}

function addUsageTotals(target: FoldProjectTokenUsageTotals, source: FoldProjectTokenUsageTotals): void {
  for (const field of USAGE_COUNTERS) {
    target[field] += source[field];
  }
}

export function aggregateFoldRuntimeUsage(items: readonly FoldRuntimeUsageItem[]): FoldRuntimeUsageAggregate {
  const totals = emptyFoldUsageTotals();
  const daily = new Map<string, FoldProjectTokenUsageDay>();
  let from: string | null = null;
  let until: string | null = null;
  let included = 0;
  let unavailable = 0;

  for (const item of items) {
    if (!item.ok || !item.usage) {
      unavailable += 1;
      continue;
    }
    included += 1;
    from ??= item.usage.from;
    until ??= item.usage.until;
    if (item.usage.from.localeCompare(from) < 0) {
      from = item.usage.from;
    }
    if (item.usage.until.localeCompare(until) > 0) {
      until = item.usage.until;
    }
    addUsageTotals(totals, item.usage.totals);
    for (const day of item.usage.daily) {
      const aggregate = daily.get(day.date) ?? { date: day.date, ...emptyFoldUsageTotals() };
      addUsageTotals(aggregate, day);
      daily.set(day.date, aggregate);
    }
  }

  return {
    from,
    until,
    totals,
    daily: [...daily.values()].toSorted((a, b) => a.date.localeCompare(b.date)),
    included,
    unavailable,
  };
}

/**
 * Everything the health route has to say about ONE project, shaped once.
 *
 * Two facts live here rather than in each consumer. Fold's reported progress
 * is clamped into 0..100: it capped the number server-side in 0.5.54 (its
 * issue #32) but tenant sidecars still run 0.5.50 and 0.5.52, where a resumed
 * job that re-walks checkpointed items reports more processed items than it
 * has and a bar renders 137%. And the project's current or last job is read
 * through `readFoldJob`, so a paused job reaches the UI as waiting rather than
 * as a failure and a completed pass carries its `failed_items` instead of
 * looking clean (fold#41).
 */
export function foldRuntimeHealthShape(input: {
  health: FoldProjectHealthResponse;
  stats: FoldProjectStats | null;
  jobs: readonly FoldJobInfo[] | null;
}): {
  health: FoldProjectHealthResponse;
  stats?: NonNullable<FoldRuntimeHealthItem["stats"]>;
  last_job: FoldJobReading | null;
} {
  const { health, stats, jobs } = input;
  const shapedHealth: FoldProjectHealthResponse = {
    ...health,
    indexing: { ...health.indexing, progress_percent: clampFoldProgress(health.indexing?.progress_percent) },
  };
  const job = pickFoldIndexingJob(jobs, health.indexing?.job_id ?? null);
  return {
    health: shapedHealth,
    ...(stats
      ? {
          stats: {
            total_memories: stats.total_memories,
            total_links: stats.total_links,
            memories_by_type: stats.memories_by_type,
            memories_by_source: stats.memories_by_source,
            ...(typeof stats.files_skipped === "number" ? { files_skipped: stats.files_skipped } : {}),
            ...(stats.skipped_by_reason ? { skipped_by_reason: stats.skipped_by_reason } : {}),
          },
        }
      : {}),
    last_job: job ? readFoldJob(job) : null,
  };
}

export function sanitiseFoldRuntimeError(error: unknown): FoldRuntimeItemError {
  if (error instanceof FoldApiError) {
    if (error.status === 401) {
      return {
        code: "connection_problem",
        message: "Fold could not authenticate this connection.",
      };
    }
    if (error.status === 403) {
      return {
        code: "read_only",
        message: "This search index is available with read-only access.",
      };
    }
    if (error.status === 404) {
      return {
        code: "unavailable",
        message: "This search index is unavailable.",
      };
    }
    if (error.status === 400) {
      return {
        code: "invalid_request",
        message: "The Fold request was not valid.",
      };
    }
  }
  return {
    code: "failed",
    message: "Fold could not complete this request.",
  };
}

export async function mapFoldRuntimeWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  fn: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const output: R[] = Array.from({ length: values.length });
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), Math.max(1, values.length)) }, async () => {
    while (true) {
      const index = next++;
      if (index >= values.length) {
        return;
      }
      output[index] = await fn(values[index], index);
    }
  });
  await Promise.all(workers);
  return output;
}

function sourceEndpoint(source: ContextSource): string {
  const config = source.config as { url?: string };
  return normaliseEndpoint(source.endpointUrl ?? config.url ?? getFoldBaseUrl());
}

function syntheticSource(id: string, endpoint: string | null, tokenVar?: string | null): ContextSource {
  const now = new Date(0).toISOString();
  return {
    id,
    type: "fold",
    name: id,
    description: null,
    endpointUrl: endpoint,
    config: {
      ...(endpoint ? { url: endpoint } : {}),
      ...(tokenVar ? { tokenVar } : {}),
    },
    createdAt: now,
    updatedAt: now,
  };
}

/** The identity of the credential a client carries, or "none" when there is no client. */
function credentialKeyOf(client: FoldClient | null | undefined): string {
  return client ? client.credentialFingerprint() : "none";
}

/**
 * The collection key: one endpoint, one project, ONE CREDENTIAL.
 *
 * The credential belongs here because whether a project resolves is a property
 * of the token as much as of the endpoint. Two views of the same project under
 * two credentials are resolved separately and merged afterwards, in `canonical`
 * below, which keys on endpoint and project only -- so the inventory still has
 * exactly one row and one stable `runtime_id` per endpoint/project pair.
 */
function candidateKey(endpointKey: string, projectRef: string, credentialKey = "none"): string {
  return `${endpointKey}\u0000${projectRef}\u0000${credentialKey}`;
}

/** The canonical key: the identity of an inventory ROW, which no credential enters. */
function canonicalKey(endpointKey: string, projectId: string): string {
  return `${endpointKey}\u0000${projectId}`;
}

function publicAssociations(associations: Candidate["associations"]): FoldRuntimeAssociations {
  const sortByName = <T extends { name: string }>(values: Iterable<T>) =>
    [...values].toSorted((a, b) => a.name.localeCompare(b.name) || JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {
    projects: sortByName(associations.projects.values()),
    memories: sortByName(associations.memories.values()),
    workspaces: sortByName(associations.workspaces.values()),
    sources: sortByName(associations.sources.values()),
  };
}

function mergeAssociations(target: Candidate["associations"], source: Candidate["associations"]): void {
  for (const [key, value] of source.projects) {
    target.projects.set(key, value);
  }
  for (const [key, value] of source.memories) {
    target.memories.set(key, value);
  }
  for (const [key, value] of source.workspaces) {
    target.workspaces.set(key, value);
  }
  for (const [key, value] of source.sources) {
    target.sources.set(key, value);
  }
}

function memoryDisplayName(memory: MemorySystemRow): string {
  return memory.title?.trim() || memory.slug;
}

function safePlayerOneProjectsFor(entityType: "memory" | "workspace", entityId: string): PlayerOneProject[] {
  try {
    return listProjectsForEntity(entityType, entityId);
  } catch {
    return [];
  }
}

function listWorkspaceFoldRows(): WorkspaceFoldRow[] {
  try {
    return getDb()
      .prepare(
        "SELECT id, name, slug, foldProjectId FROM workspaces WHERE foldProjectId IS NOT NULL AND foldProjectId != '' ORDER BY name, id",
      )
      .all() as WorkspaceFoldRow[];
  } catch {
    return [];
  }
}

export class FoldRuntimeService {
  private inventoryCache: { expiresAt: number; items: FoldRuntimeInternal[] } | null = null;
  private readonly readOnlyRuntimeIds = new Set<string>();

  invalidate(): void {
    this.inventoryCache = null;
  }

  private async buildInventory(refresh: boolean): Promise<FoldRuntimeInternal[]> {
    if (!refresh && this.inventoryCache && this.inventoryCache.expiresAt > Date.now()) {
      return this.inventoryCache.items;
    }

    if (refresh) {
      await syncSources().catch(() => undefined);
    }
    const candidates = new Map<string, Candidate>();
    const sources = listSources();
    const sourcesByProject = new Map<string, ContextSource[]>();
    // Which credential each saved source resolved to, so the Player One-project pass
    // below can find that source's candidate without resolving its client a
    // second time (a vault read per source on a large install).
    const credentialKeyBySource = new Map<string, string>();

    const addCandidate = (input: {
      endpointKey: string;
      projectRef: string;
      project?: FoldProject | null;
      client?: FoldClient | null;
      available?: boolean;
      fallbackSlug?: string | null;
    }): Candidate => {
      const credential = credentialKeyOf(input.client);
      const key = candidateKey(input.endpointKey, input.projectRef, credential);
      const existing = candidates.get(key);
      if (existing) {
        if (!existing.project && input.project) {
          existing.project = input.project;
        }
        if (!existing.client && input.client) {
          existing.client = input.client;
        }
        if (!existing.fallbackSlug && input.fallbackSlug) {
          existing.fallbackSlug = input.fallbackSlug;
        }
        existing.available ||= input.available === true;
        if (existing.available) {
          existing.reason = null;
        }
        return existing;
      }
      const value: Candidate = {
        endpointKey: input.endpointKey,
        credentialKey: credential,
        projectRef: input.projectRef,
        project: input.project ?? null,
        client: input.client ?? null,
        available: input.available === true,
        fallbackSlug: input.fallbackSlug ?? null,
        reason: null,
        staleRef: null,
        associations: emptyAssociations(),
      };
      candidates.set(key, value);
      return value;
    };

    for (const source of sources) {
      if (sourceBackendKind(source) === "fold-spaces") {
        // Fold Spaces runs its own indexing; this inventory is Fold Opensource's.
        continue;
      }
      const sourceSlug = (source.config as { slug?: string }).slug?.trim() || null;
      const projectRef = sourceFoldProjectId(source) || sourceSlug;
      if (!projectRef) {
        continue;
      }
      const endpointKey = sourceEndpoint(source);
      const client = await getClientForSource(source).catch(() => null);
      credentialKeyBySource.set(source.id, credentialKeyOf(client));
      const candidate = addCandidate({
        endpointKey,
        projectRef,
        client,
        fallbackSlug: sourceSlug,
      });
      candidate.associations.sources.set(source.id, { id: source.id, name: source.name });
      const byProject = sourcesByProject.get(projectRef) ?? [];
      byProject.push(source);
      sourcesByProject.set(projectRef, byProject);
    }

    const endpoints = await resolveFoldEndpoints().catch(() => []);
    await mapFoldRuntimeWithConcurrency(endpoints, FAN_OUT_CONCURRENCY, async (endpoint, index) => {
      const source = syntheticSource(`fold-runtime-catalogue-${index}`, endpoint.url, endpoint.tokenVar);
      const client = await getClientForSource(source).catch(() => null);
      if (!client) {
        return;
      }
      try {
        const catalogue = await client.listProjects();
        for (const project of catalogue.projects) {
          addCandidate({
            endpointKey: normaliseEndpoint(endpoint.url),
            projectRef: project.id,
            project,
            client,
            available: true,
          });
        }
      } catch {
        // Saved sources and bindings below preserve unavailable inventory rows.
      }
    });

    let memories: MemorySystemRow[] = [];
    try {
      memories = listMemorySystems();
    } catch {
      memories = [];
    }
    for (const memory of memories) {
      if (!memory.fold_project_id) {
        continue;
      }
      const matchingSource = (sourcesByProject.get(memory.fold_project_id) ?? []).find((source) => {
        if (!memory.fold_endpoint_url) {
          return true;
        }
        return sourceEndpoint(source) === normaliseEndpoint(memory.fold_endpoint_url);
      });
      const endpointKey = normaliseEndpoint(
        memory.fold_endpoint_url ??
          (matchingSource
            ? (matchingSource.endpointUrl ?? (matchingSource.config as { url?: string }).url)
            : getFoldBaseUrl()),
      );
      const source =
        matchingSource ??
        syntheticSource(`fold-runtime-memory-${memory.memory_id}`, memory.fold_endpoint_url, memory.fold_token_var);
      const client = await getClientForSource(source).catch(() => null);
      const candidate = addCandidate({
        endpointKey,
        projectRef: memory.fold_project_id,
        client,
        fallbackSlug: memory.fold_project,
      });
      candidate.associations.memories.set(memory.slug, {
        slug: memory.slug,
        name: memoryDisplayName(memory),
      });
      // Links name a space by its registry id, its `memory_id`.
      for (const project of safePlayerOneProjectsFor("memory", memory.memory_id)) {
        candidate.associations.projects.set(project.id, {
          id: project.id,
          name: project.name,
        });
      }
    }

    const workspaces = listWorkspaceFoldRows();
    for (const workspace of workspaces) {
      const matchingSource = (sourcesByProject.get(workspace.foldProjectId) ?? [])[0];
      const endpointKey = matchingSource ? sourceEndpoint(matchingSource) : normaliseEndpoint(getFoldBaseUrl());
      const source = matchingSource ?? syntheticSource(`fold-runtime-workspace-${workspace.id}`, getFoldBaseUrl());
      const client = await getClientForSource(source).catch(() => null);
      const candidate = addCandidate({
        endpointKey,
        projectRef: workspace.foldProjectId,
        client,
      });
      candidate.associations.workspaces.set(workspace.id, {
        id: workspace.id,
        name: workspace.name?.trim() || workspace.slug?.trim() || workspace.id,
      });
      for (const project of safePlayerOneProjectsFor("workspace", workspace.id)) {
        candidate.associations.projects.set(project.id, {
          id: project.id,
          name: project.name,
        });
      }
    }

    let playerOneProjects: PlayerOneProject[] = [];
    try {
      playerOneProjects = listPlayerOneProjects();
    } catch {
      playerOneProjects = [];
    }
    for (const playerOneProject of playerOneProjects) {
      let sourceIds: string[] = [];
      try {
        const { getProjectDirectSourceIds } = await import("../../context-sources/service.js");
        // search-scope-allow: the Fold RUNTIME inventory, labelling each Fold
        // endpoint/project pair with the Player One projects that reference it. It is
        // an operator-facing display of what exists, not a set anything
        // searches, and it is built once for the whole install rather than per
        // caller -- there is no caller here to own anything.
        sourceIds = getProjectDirectSourceIds(playerOneProject.id);
      } catch {
        sourceIds = [];
      }
      for (const sourceId of sourceIds) {
        const source = sources.find((value) => value.id === sourceId);
        if (!source) {
          continue;
        }
        const projectRef = sourceFoldProjectId(source) || (source.config as { slug?: string }).slug?.trim();
        if (!projectRef) {
          continue;
        }
        // The source's own credential is the one its candidate was filed under.
        const candidate = candidates.get(
          candidateKey(sourceEndpoint(source), projectRef, credentialKeyBySource.get(source.id) ?? "none"),
        );
        candidate?.associations.projects.set(playerOneProject.id, {
          id: playerOneProject.id,
          name: playerOneProject.name,
        });
      }
    }

    const unresolved = [...candidates.values()].filter((candidate) => !candidate.project);
    await mapFoldRuntimeWithConcurrency(unresolved, FAN_OUT_CONCURRENCY, async (candidate) => {
      const resolved = await resolveCandidateProject({
        client: candidate.client,
        projectRef: candidate.projectRef,
        fallbackSlug: candidate.fallbackSlug,
      });
      candidate.project = resolved.project;
      candidate.available = resolved.available;
      candidate.reason = resolved.reason;
      candidate.staleRef = resolved.staleRef;
    });

    // One row per endpoint and project, whatever credentials reached it -- the
    // runtime_id is derived from that pair, so a second row here would be a
    // duplicate of the same index under the same id.
    //
    // Which copy's CLIENT survives is the whole point of the merge. It used to
    // be the first one filed, which on mai meant three sources were carried
    // into the sweep with a credential that answers 404 for them. It is now the
    // copy that actually resolved the project: an available candidate's client
    // always displaces an unavailable one's.
    const canonical = new Map<string, Candidate>();
    for (const candidate of candidates.values()) {
      const projectId = candidate.project?.id ?? candidate.projectRef;
      const key = canonicalKey(candidate.endpointKey, projectId);
      const existing = canonical.get(key);
      if (!existing) {
        canonical.set(key, {
          ...candidate,
          projectRef: projectId,
        });
        continue;
      }
      if (!existing.project && candidate.project) {
        existing.project = candidate.project;
      }
      if (!existing.fallbackSlug && candidate.fallbackSlug) {
        existing.fallbackSlug = candidate.fallbackSlug;
      }
      const wasAvailable = existing.available;
      const takeCandidateClient = (!wasAvailable && candidate.available) || (!existing.client && candidate.client);
      if (takeCandidateClient && candidate.client) {
        existing.client = candidate.client;
        existing.credentialKey = candidate.credentialKey;
      }
      existing.available ||= candidate.available;
      // A row that resolves through any of its copies is available; keep the
      // reason only from the copy that actually explains its state.
      if (!wasAvailable && candidate.available) {
        existing.reason = candidate.reason;
        existing.staleRef = candidate.staleRef;
      } else if (!existing.available && !existing.reason && candidate.reason) {
        existing.reason = candidate.reason;
        existing.staleRef = candidate.staleRef;
      }
      mergeAssociations(existing.associations, candidate.associations);
    }

    const items = [...canonical.values()]
      .map<FoldRuntimeInternal>((candidate) => {
        const id = candidate.project?.id ?? candidate.projectRef;
        const runtimeId = foldRuntimeId(candidate.endpointKey, id);
        return {
          runtime_id: runtimeId,
          endpointKey: candidate.endpointKey,
          credentialKey: candidate.credentialKey,
          client: candidate.client,
          project: {
            id,
            slug: candidate.project?.slug ?? null,
            name:
              candidate.project?.name ??
              [...candidate.associations.sources.values()][0]?.name ??
              [...candidate.associations.memories.values()][0]?.name ??
              [...candidate.associations.workspaces.values()][0]?.name ??
              "Search index",
          },
          available: candidate.available && candidate.client !== null,
          reason: candidate.client === null && !candidate.available ? "endpoint_unavailable" : candidate.reason,
          stale_ref: candidate.staleRef,
          mutation_allowed: !this.readOnlyRuntimeIds.has(runtimeId),
          memory_count: candidate.project?.memory_count ?? null,
          associations: publicAssociations(candidate.associations),
        };
      })
      .toSorted((a, b) => a.project.name.localeCompare(b.project.name) || a.runtime_id.localeCompare(b.runtime_id));

    this.inventoryCache = {
      expiresAt: Date.now() + INVENTORY_CACHE_MS,
      items,
    };
    return items;
  }

  async list(options: { refresh?: boolean } = {}): Promise<{
    items: FoldRuntimeItem[];
    total: number;
    configured: boolean;
  }> {
    const items = await this.buildInventory(options.refresh === true);
    return {
      items: items.map(
        ({ endpointKey: _endpointKey, credentialKey: _credentialKey, client: _client, ...item }) => item,
      ),
      total: items.length,
      configured: items.length > 0 || getFoldBaseUrl() !== null,
    };
  }

  /**
   * The reachable rows with the client and endpoint behind each, for the
   * background unindexed sweep.
   *
   * Deliberately NOT part of `FoldRuntimeItem`: a client is a credential-bearing
   * object and an RPC payload must never carry one, which is why `list()` strips
   * it. The sweep needs the endpoint key as well as the client because whether a
   * server carries fold#44's report is a property of the ENDPOINT, so it is
   * probed once per endpoint per pass rather than once per project.
   *
   * It needs the CREDENTIAL key for the other half of that: Fold answers 404
   * both for a route it does not serve and for a project this token cannot see,
   * so a probe made with the wrong credential reads as "this server has no
   * report" and condemns every project behind that endpoint to the fallback.
   * Grouping the probe by endpoint AND credential keeps one probe per view.
   */
  async sweepTargets(): Promise<
    Array<{
      runtime_id: string;
      project: FoldRuntimeItem["project"];
      client: FoldClient;
      endpointKey: string;
      credentialKey: string;
    }>
  > {
    const items = await this.buildInventory(false);
    return items
      .filter((item): item is FoldRuntimeInternal & { client: FoldClient } => item.available && item.client !== null)
      .map((item) => ({
        runtime_id: item.runtime_id,
        project: item.project,
        client: item.client,
        endpointKey: item.endpointKey,
        credentialKey: item.credentialKey,
      }));
  }

  private async select(runtimeIds?: readonly string[], all = runtimeIds === undefined): Promise<FoldRuntimeInternal[]> {
    const items = await this.buildInventory(false);
    if (all) {
      return items;
    }
    const requested = [...new Set((runtimeIds ?? []).map((id) => id.trim()).filter(Boolean))];
    if (requested.length === 0) {
      throw new FoldRuntimeServiceError("runtime_id_required", "Choose at least one Fold search index.");
    }
    const byId = new Map(items.map((item) => [item.runtime_id, item]));
    const missing = requested.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      throw new FoldRuntimeServiceError("runtime_not_found", "One or more Fold search indexes are unavailable.", {
        runtime_ids: missing,
      });
    }
    return requested.map((id) => byId.get(id)!);
  }

  async health(runtimeIds?: readonly string[]): Promise<{
    items: FoldRuntimeHealthItem[];
    totals: { requested: number; succeeded: number; unavailable: number };
  }> {
    const targets = await this.select(runtimeIds);
    const items = await mapFoldRuntimeWithConcurrency(targets, FAN_OUT_CONCURRENCY, async (target) => {
      if (!target.available || !target.client) {
        return {
          runtime_id: target.runtime_id,
          ok: false,
          project: target.project,
          error: { code: "unavailable", message: "This search index is unavailable." },
        } satisfies FoldRuntimeHealthItem;
      }
      try {
        // The jobs read is best-effort colour: per-file indexing failures are
        // reported per JOB and nowhere else, so without it the UI cannot tell
        // a clean pass from one that left files unindexed.
        const [health, statsResult, jobsResult] = await Promise.all([
          target.client.getProjectHealth(target.project.id),
          target.client.getProjectStats(target.project.id).catch(() => null),
          target.client
            .listJobs({ project: target.project.id, limit: 5 })
            .then((page) => page.jobs)
            .catch(() => null),
        ]);
        return {
          runtime_id: target.runtime_id,
          ok: true,
          project: {
            id: health.project.id,
            slug: health.project.slug,
            name: health.project.name,
          },
          ...foldRuntimeHealthShape({ health, stats: statsResult, jobs: jobsResult }),
        } satisfies FoldRuntimeHealthItem;
      } catch (error) {
        return {
          runtime_id: target.runtime_id,
          ok: false,
          project: target.project,
          error: sanitiseFoldRuntimeError(error),
        } satisfies FoldRuntimeHealthItem;
      }
    });
    return {
      items,
      totals: {
        requested: items.length,
        succeeded: items.filter((item) => item.ok).length,
        unavailable: items.filter((item) => !item.ok).length,
      },
    };
  }

  async usage(
    options: {
      runtime_ids?: readonly string[];
      range?: "24h" | "7d";
      from?: string;
      until?: string;
    } = {},
  ): Promise<{ items: FoldRuntimeUsageItem[]; aggregate: FoldRuntimeUsageAggregate }> {
    const targets = await this.select(options.runtime_ids);
    const query = {
      ...(options.range ? { range: options.range } : {}),
      ...(options.from ? { from: options.from } : {}),
      ...(options.until ? { until: options.until } : {}),
    };
    const items = await mapFoldRuntimeWithConcurrency(targets, FAN_OUT_CONCURRENCY, async (target) => {
      if (!target.available || !target.client) {
        return {
          runtime_id: target.runtime_id,
          ok: false,
          project: target.project,
          error: { code: "unavailable", message: "This search index is unavailable." },
        } satisfies FoldRuntimeUsageItem;
      }
      try {
        return {
          runtime_id: target.runtime_id,
          ok: true,
          project: target.project,
          usage: await target.client.getProjectTokenUsage(target.project.id, query),
        } satisfies FoldRuntimeUsageItem;
      } catch (error) {
        return {
          runtime_id: target.runtime_id,
          ok: false,
          project: target.project,
          error: sanitiseFoldRuntimeError(error),
        } satisfies FoldRuntimeUsageItem;
      }
    });
    return { items, aggregate: aggregateFoldRuntimeUsage(items) };
  }

  private mutationTotals(items: readonly FoldRuntimeMutationItem[]): FoldRuntimeMutationTotals {
    return {
      requested: items.length,
      succeeded: items.filter((item) => item.ok).length,
      read_only: items.filter((item) => item.error?.code === "read_only").length,
      unavailable: items.filter(
        (item) => item.error?.code === "unavailable" || item.error?.code === "connection_problem",
      ).length,
      failed: items.filter(
        (item) =>
          !item.ok &&
          item.error?.code !== "read_only" &&
          item.error?.code !== "unavailable" &&
          item.error?.code !== "connection_problem",
      ).length,
    };
  }

  private async mutate(
    action: "pause" | "resume",
    options: {
      runtime_ids?: readonly string[];
      all?: boolean;
      until?: string | null;
      progress?: (event: { completed: number; total: number; item: FoldRuntimeMutationItem }) => void;
    },
  ): Promise<FoldRuntimeMutationResult> {
    const targets = await this.select(options.runtime_ids, options.all === true);
    let completed = 0;
    const items = await mapFoldRuntimeWithConcurrency(targets, FAN_OUT_CONCURRENCY, async (target) => {
      let item: FoldRuntimeMutationItem;
      if (!target.available || !target.client) {
        item = {
          runtime_id: target.runtime_id,
          ok: false,
          project: target.project,
          error: { code: "unavailable", message: "This search index is unavailable." },
        };
      } else if (!target.mutation_allowed || this.readOnlyRuntimeIds.has(target.runtime_id)) {
        item = {
          runtime_id: target.runtime_id,
          ok: false,
          project: target.project,
          error: { code: "read_only", message: "This search index is available with read-only access." },
        };
      } else {
        try {
          if (action === "pause") {
            const response = await target.client.pauseProject(
              target.project.id,
              Object.prototype.hasOwnProperty.call(options, "until") ? { until: options.until ?? null } : undefined,
            );
            item = {
              runtime_id: target.runtime_id,
              ok: true,
              project: target.project,
              pause: response.pause,
              phase: response.pause.phase,
              description: response.description,
            };
          } else {
            const response = await target.client.resumeProject(target.project.id);
            item = {
              runtime_id: target.runtime_id,
              ok: true,
              project: target.project,
              resumed_jobs: response.resumed_jobs,
              queued_jobs: response.queued_jobs,
              description: response.description,
            };
          }
        } catch (error) {
          const safeError = sanitiseFoldRuntimeError(error);
          if (safeError.code === "read_only") {
            this.readOnlyRuntimeIds.add(target.runtime_id);
          }
          item = {
            runtime_id: target.runtime_id,
            ok: false,
            project: target.project,
            error: safeError,
          };
        }
      }
      completed += 1;
      options.progress?.({ completed, total: targets.length, item });
      return item;
    });
    this.invalidate();
    return { items, totals: this.mutationTotals(items) };
  }

  async pause(options: {
    runtime_ids?: readonly string[];
    all?: boolean;
    until?: string | null;
    progress?: (event: { completed: number; total: number; item: FoldRuntimeMutationItem }) => void;
  }): Promise<FoldRuntimeMutationResult> {
    return this.mutate("pause", options);
  }

  async resume(options: {
    runtime_ids?: readonly string[];
    all?: boolean;
    progress?: (event: { completed: number; total: number; item: FoldRuntimeMutationItem }) => void;
  }): Promise<FoldRuntimeMutationResult> {
    return this.mutate("resume", options);
  }

  async reindex(options: {
    runtime_id: string;
    force?: boolean;
    confirm_full_reindex?: boolean;
  }): Promise<FoldReindexActionResult & { runtime_id: string }> {
    const [target] = await this.select([options.runtime_id], false);
    if (!target.available || !target.client) {
      throw new FoldRuntimeServiceError("runtime_unavailable", "This search index is unavailable.");
    }
    if (!target.mutation_allowed || this.readOnlyRuntimeIds.has(target.runtime_id)) {
      throw new FoldRuntimeServiceError("read_only", "This search index is available with read-only access.");
    }
    try {
      const result = await reindexFoldProject(target.client, target.project.id, {
        force: options.force === true,
        confirmFullReindex: options.confirm_full_reindex === true,
      });
      this.invalidate();
      return { runtime_id: target.runtime_id, ...result };
    } catch (error) {
      if (error instanceof FoldApiError && error.status === 403) {
        this.readOnlyRuntimeIds.add(target.runtime_id);
      }
      throw error;
    }
  }

  /**
   * Retry the files Fold could not index on one search index.
   *
   * Owner-scoped like `reindex` above, and read-only endpoints are refused the
   * same way. The project is fetched here because the retry needs its root path
   * and provider to decide whether a file list can be sent at all -- one extra
   * read on an operator-pressed action, never on a sweep.
   *
   * With no `paths`, the sweep's cached list is used rather than falling
   * straight through to a whole-project reindex. That is the point of having
   * the list: Fold indexes exactly the files that are missing instead of
   * walking a corpus to rediscover them, and the caller that knows least about
   * which files those are -- an agent calling the RPC by runtime id -- gets the
   * same targeted job the strip's Retry button sends. A source no pass has
   * covered, or a server with no list, still falls back to the project.
   */
  async retryUnindexed(options: {
    runtime_id: string;
    paths?: readonly string[];
  }): Promise<FoldRetryUnindexedResult & { runtime_id: string }> {
    const [target] = await this.select([options.runtime_id], false);
    if (!target.available || !target.client) {
      throw new FoldRuntimeServiceError("runtime_unavailable", "This search index is unavailable.");
    }
    if (!target.mutation_allowed || this.readOnlyRuntimeIds.has(target.runtime_id)) {
      throw new FoldRuntimeServiceError("read_only", "This search index is available with read-only access.");
    }
    const paths = foldRetryPathsForSource(target.runtime_id, options.paths);
    try {
      const project = await target.client.getProject(target.project.id);
      const result = await retryFoldUnindexed(target.client, project, { paths });
      markFoldUnindexedRetryQueued(target.runtime_id, { jobId: result.job_id, files: result.paths.length });
      return { runtime_id: target.runtime_id, ...result };
    } catch (error) {
      if (error instanceof FoldApiError && error.status === 403) {
        this.readOnlyRuntimeIds.add(target.runtime_id);
      }
      throw error;
    }
  }

  async runtimeForMemory(slug: string): Promise<FoldRuntimeItem> {
    const memory = listMemorySystems().find((item) => item.slug === slug);
    if (!memory) {
      throw new FoldRuntimeServiceError("memory_not_found", `Memory Space not found: ${slug}`);
    }
    if (!memory.fold_project_id) {
      throw new FoldRuntimeServiceError(
        "fold_project_id_missing",
        "This Memory Space is not connected to a Fold search index.",
      );
    }
    const endpointKey = normaliseEndpoint(memory.fold_endpoint_url ?? getFoldBaseUrl());
    const inventory = await this.buildInventory(false);
    const target =
      inventory.find((item) => item.project.id === memory.fold_project_id && item.endpointKey === endpointKey) ??
      inventory.find(
        (item) =>
          item.project.id === memory.fold_project_id &&
          item.associations.memories.some((association) => association.slug === slug),
      );
    if (!target) {
      throw new FoldRuntimeServiceError("runtime_unavailable", "This Memory Space's Fold search index is unavailable.");
    }
    const { endpointKey: _endpointKey, client: _client, ...item } = target;
    return item;
  }
}

/**
 * One runtime service per process, not one per module scope.
 *
 * Plugin code reaches this module through `player-one/plugin-sdk/player-one-fold`,
 * which the plugin loader evaluates in its own graph, while the runtime's own
 * callers import it directly. The service holds the per-endpoint Fold clients
 * it has built and the candidate resolution behind them, so two of it would
 * mean two sets of clients against the same containers and two answers to
 * "which project is this binding on" -- and the fan-out bound that protects a
 * container with a fifth of a CPU would apply to each set separately.
 */
const state = resolveGlobalSingleton<{ service: FoldRuntimeService | null }>(
  Symbol.for("player-one.knowledge.fold-runtime.service"),
  () => ({ service: null }),
);

export function getFoldRuntimeService(): FoldRuntimeService {
  state.service ??= new FoldRuntimeService();
  return state.service;
}
