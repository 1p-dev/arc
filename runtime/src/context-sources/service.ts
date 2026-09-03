/**
 * Context sources -- runtime-owned registry plus per-project Fold connections.
 *
 * Built-in providers (FTS5, skills) are not stored here; they always run.
 * This module manages dynamic Fold sources. Standalone sources connect to a
 * project explicitly; Memory Space and Workspace sources derive from central
 * project resource membership.
 *
 * Supports multiple Fold endpoints. Each source stores its own url + key
 * so context_search can query remote/hosted Fold instances directly.
 */

import { isAgentSandboxed } from "../agents/sandbox/sandboxed-agents.js";
import { getOrchestrationDb as getDb, sqlParams } from "../easy-db/orchestration-store.js";
import { emitContextConnectionsUpdated } from "../infra/domain-events/publishers.js";
import {
  ContextProjectRelation,
  ContextSourceMemoryBinding,
  ContextSourceWorkspaceBinding,
} from "../knowledge/context-source-resolver.js";
import { FoldClient, getFoldBaseUrl, getFoldClient } from "../knowledge/fold-client.js";
import { resolveFoldEndpointCredential } from "../knowledge/fold-endpoint-credentials.js";
import { memorySystemScopePolicy, resolveMemorySystemScopePolicies } from "../knowledge/memory-system-access-store.js";
import { resolveMemorySystemAccess, type MemorySystemScopePolicy } from "../knowledge/memory-system-access.js";
import { foldIndexedRoot, listMemorySystems } from "../knowledge/memory-systems.js";
import { resolveProjectResourceAccess, type EffectiveProjectResourceConnection } from "../projects/resource-access.js";
import { DEFAULT_PROJECT_ID, listProjectsForEntity } from "../projects/store.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { listSharesForAgent } from "../workspaces/sandbox.js";
import {
  deleteFoldSource,
  getFoldSource,
  importLegacyFoldSourcesOnce,
  listFoldSources,
  listProjectFoldSources,
  repairLegacyOrphanFoldSourceImports,
  replaceProjectFoldSources,
  resolveProjectFoldSourceIds,
  type FoldSource,
  type FoldSourceConfig,
  type ProjectFoldSource,
  upsertFoldSource,
} from "./store.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type { FoldSourceConfig };

export type ContextSource = {
  id: string;
  type: "fold";
  name: string;
  description: string | null;
  config: FoldSourceConfig | Record<string, unknown>;
  endpointUrl?: string | null;
  foldProjectId?: string | null;
  isManual?: boolean;
  createdAt: string;
  updatedAt: string;
};

/** Resolve the durable Fold project identity from its first-class column.
 * Legacy config remains a read-only fallback for rows created before easy.db
 * gained the dedicated identity fields. */
export function sourceFoldProjectId(source: { config: unknown; foldProjectId?: unknown }): string | null {
  const firstClass = typeof source.foldProjectId === "string" ? source.foldProjectId.trim() : "";
  if (firstClass) {
    return firstClass;
  }
  const legacy =
    source.config && typeof source.config === "object"
      ? (source.config as Partial<FoldSourceConfig>).projectId
      : undefined;
  return typeof legacy === "string" && legacy.trim() ? legacy.trim() : null;
}

export type AgentContextDefault = {
  agentId: string;
  sourceId: string;
  included: boolean;
  maxResults: number | null;
  priority: number;
};

export type ContextSourceProjectResourceScope = {
  memoryRelations: ReadonlyMap<string, ContextProjectRelation>;
  memoryPolicies?: ReadonlyMap<string, MemorySystemScopePolicy>;
  workspaceRelations: ReadonlyMap<string, ContextProjectRelation>;
  workspaceConnections?: ReadonlyMap<string, EffectiveProjectResourceConnection>;
  ownedWorkspaceIds?: ReadonlySet<string>;
};

export type ContextSourceResourceBindings = {
  memories: ContextSourceMemoryBinding[];
  workspaces: ContextSourceWorkspaceBinding[];
};

export type ContextSourceResourceSnapshot = ContextSourceResourceBindings & {
  memoryProvenanceByFoldSlug: Map<string, MemoryProvenance>;
};

// ---------------------------------------------------------------------------
// Fold endpoint config
// ---------------------------------------------------------------------------

export type FoldEndpoint = {
  url: string;
  /** Name of env var holding the token (e.g. "FOLD_TOKEN") */
  tokenVar: string;
  label?: string;
};

/**
 * Resolve all configured Fold endpoints.
 * 1. Default endpoint from FOLD_URL + FOLD_TOKEN env vars
 * 2. Additional endpoints from FOLD_ENDPOINTS env var (JSON array)
 *    Format: [{ "url": "https://fold.example.com", "tokenVar": "FOLD_G1_TOKEN", "label": "g1" }]
 */
export async function resolveFoldEndpoints(): Promise<FoldEndpoint[]> {
  const descriptors: FoldEndpoint[] = [];

  const url = getFoldBaseUrl();
  if (url) {
    descriptors.push({ url, tokenVar: "FOLD_TOKEN", label: "local" });
  }

  // Additional from FOLD_ENDPOINTS
  const extra = process.env.FOLD_ENDPOINTS?.trim();
  if (extra) {
    try {
      const parsed = JSON.parse(extra);
      if (Array.isArray(parsed)) {
        for (const ep of parsed) {
          if (ep.url && ep.tokenVar) {
            descriptors.push({
              url: ep.url,
              tokenVar: ep.tokenVar,
              label: ep.label ?? new URL(ep.url).hostname,
            });
          }
        }
      }
    } catch {
      // Malformed JSON -- skip
    }
  }

  const endpoints: FoldEndpoint[] = [];
  for (const descriptor of descriptors) {
    if (await resolveFoldEndpointCredential(descriptor)) {
      endpoints.push(descriptor);
    }
  }
  return endpoints;
}

// ---------------------------------------------------------------------------
// Per-source Fold client cache
// ---------------------------------------------------------------------------

/**
 * One per-source Fold client cache for the process, not one per module scope.
 *
 * Plugin code reaches this module through `easy/plugin-sdk/easy-context-sources`,
 * which the plugin loader evaluates in its own graph, while the runtime's own
 * callers import it directly. The cache is invalidated by
 * `clearFoldSourceClientCache` when a source's credential or endpoint changes;
 * with two caches that invalidation clears one of them and the other keeps
 * issuing requests with the OLD token until the process restarts. Nothing
 * raises: the stale client simply gets 401s that read as "the credential is
 * wrong", which is the opposite of what happened.
 */
const _clientCache = resolveGlobalSingleton(
  Symbol.for("easy.context-sources.fold-client-cache"),
  () => new Map<string, FoldClient>(),
);

/**
 * Get a FoldClient for a specific source.
 * Resolves endpoint tokens from the encrypted vault.
 * Falls back to the global client if no url/tokenVar stored.
 */
export async function getClientForSource(source: ContextSource): Promise<FoldClient | null> {
  const cfg = source.config as Partial<FoldSourceConfig>;
  const url = source.endpointUrl || cfg.url;
  const tokenVar = cfg.tokenVar;

  if (source.isManual) {
    if (!url) {
      return null;
    }
    const normUrl = url.replace(/\/+$/, "");
    const cacheKey = `manual:${source.id}`;
    let client = _clientCache.get(cacheKey);
    if (!client) {
      const { withFoldSourceCredential } = await import("../knowledge/fold-source-credentials.js");
      // Native refs resolve only while constructing the trusted Fold client.
      // A missing ref and legacy item deliberately produces an unauthenticated
      // client. Existing pre-cutover items remain a read fallback.
      client = await withFoldSourceCredential(
        source.id,
        (cfg as Record<string, unknown>).credentialRef,
        undefined,
        (credential) => new FoldClient(normUrl, credential),
      );
      _clientCache.set(cacheKey, client);
    }
    return client;
  }

  if (!url || !tokenVar) {
    // Legacy source without endpoint info -- use global client
    return getFoldClient();
  }

  const normUrl = url.replace(/\/+$/, "");
  const credential = await resolveFoldEndpointCredential({ url: normUrl, tokenVar });
  return credential ? new FoldClient(normUrl, credential.token) : null;
}

export function clearFoldSourceClientCache(sourceId: string): void {
  _clientCache.delete(`manual:${sourceId}`);
}

// ---------------------------------------------------------------------------
// Source CRUD
// ---------------------------------------------------------------------------

/**
 * The legacy-import guard: the one-shot copy of a pre-easy.db `context_sources`
 * table. Held on the process for the same reason -- two graphs would each run
 * the import once, and the second pass would re-insert rows the first already
 * moved.
 */
const legacyImportState = resolveGlobalSingleton<{ db: ReturnType<typeof getDb> | null }>(
  Symbol.for("easy.context-sources.legacy-import-guard"),
  () => ({ db: null }),
);

function legacyTableExists(db: ReturnType<typeof getDb>, table: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
}

function readLegacySources(db: ReturnType<typeof getDb>): ContextSource[] {
  if (!legacyTableExists(db, "context_sources")) {
    return [];
  }
  const rows = db.prepare("SELECT * FROM context_sources ORDER BY type, name").all() as Record<string, unknown>[];
  return rows.map(rowToSource);
}

function readLegacyDefaults(db: ReturnType<typeof getDb>): AgentContextDefault[] {
  if (!legacyTableExists(db, "agent_context_defaults")) {
    return [];
  }
  const rows = db
    .prepare("SELECT * FROM agent_context_defaults WHERE included = 1 ORDER BY agentId, priority DESC, sourceId")
    .all() as Record<string, unknown>[];
  return rows.map(rowToDefault);
}

function legacyResourceSourceIds(db: ReturnType<typeof getDb>, sources: readonly ContextSource[]): Set<string> {
  const ids = new Set<string>();
  const byFoldProjectId = new Map<string, string>();
  const sourceIds = new Set(sources.map((source) => source.id));
  for (const source of sources) {
    const foldProjectId = sourceFoldProjectId(source);
    if (foldProjectId) {
      byFoldProjectId.set(foldProjectId, source.id);
    }
  }

  try {
    for (const system of listMemorySystems()) {
      const sourceId =
        (system.fold_project_id ? byFoldProjectId.get(system.fold_project_id) : undefined) ??
        (system.fold_project && sourceIds.has(`fold:${system.fold_project}`)
          ? `fold:${system.fold_project}`
          : undefined);
      if (sourceId) {
        ids.add(sourceId);
      }
    }
  } catch {
    // A missing legacy resource table simply contributes no derived edges.
  }

  try {
    const workspaces = db
      .prepare("SELECT foldProjectId FROM workspaces WHERE foldProjectId IS NOT NULL AND foldProjectId != ''")
      .all() as Array<{ foldProjectId: string }>;
    for (const workspace of workspaces) {
      const sourceId = byFoldProjectId.get(workspace.foldProjectId);
      if (sourceId) {
        ids.add(sourceId);
      }
    }
  } catch {
    // Best-effort legacy classification; new plugin DBs may not have workspaces yet.
  }
  return ids;
}

/**
 * One-time cutover from the plugin database to runtime-owned easy.db.
 *
 * Legacy defaults were agent-wide. Preserve their useful intent without
 * retaining that unsafe runtime shape by copying each selected source to every
 * project the central Projects store currently resolves for that agent. The
 * runtime import owns the destination transaction and marker; normal CRUD below
 * never writes the legacy tables.
 */
export function ensureContextSourceStoreReady(): void {
  const legacyDb = getDb();
  if (legacyImportState.db === legacyDb) {
    return;
  }

  const sources = readLegacySources(legacyDb).filter((source) => source.type === "fold");
  const defaults = readLegacyDefaults(legacyDb);
  const resourceSourceIds = legacyResourceSourceIds(legacyDb, sources);
  const sourceCreatedAt = new Map(sources.map((source) => [source.id, source.createdAt]));
  const projectSources = new Map<string, ProjectFoldSource>();
  for (const entry of defaults) {
    // Memory Space and Workspace sources are derived from project resource
    // links at runtime. Never turn an old agent default into a redundant direct
    // project source edge that could outlive the resource membership.
    if (resourceSourceIds.has(entry.sourceId)) {
      continue;
    }
    const projects = listProjectsForEntity("agent", entry.agentId);
    // An agent with no central project membership is deleted or otherwise no
    // longer active. Do not turn its stale automatic Fold default into a
    // standalone source on Default Project.
    if (projects.length === 0) {
      continue;
    }
    const projectIds = projects.map((project) => project.id);
    for (const projectId of projectIds) {
      const key = `${projectId}\u0000${entry.sourceId}`;
      const previous = projectSources.get(key);
      if (previous && previous.priority >= entry.priority) {
        continue;
      }
      projectSources.set(key, {
        projectId,
        sourceId: entry.sourceId,
        priority: entry.priority,
        createdAt: sourceCreatedAt.get(entry.sourceId) ?? new Date(0).toISOString(),
      });
    }
  }

  importLegacyFoldSourcesOnce({
    sources: sources.map(({ type: _type, ...source }) => ({
      ...source,
      endpointUrl: source.endpointUrl ?? null,
      foldProjectId: source.foldProjectId ?? null,
      isManual: source.isManual === true,
    })),
    projectSources: [...projectSources.values()],
  });
  legacyImportState.db = legacyDb;
}

export type LegacyOrphanContextSourceRepair = ReturnType<typeof repairLegacyOrphanFoldSourceImports> & {
  candidateSourceCount: number;
};

function legacyOrphanDefaultSourceIds(legacyDb: ReturnType<typeof getDb>): Set<string> {
  const legacySources = readLegacySources(legacyDb).filter((source) => source.type === "fold");
  const defaults = readLegacyDefaults(legacyDb);
  const resourceSourceIds = legacyResourceSourceIds(legacyDb, legacySources);
  const currentSourceIds = new Set(listFoldSources().map((source) => source.id));
  const activeDefaultSourceIds = new Set<string>();
  const orphanDefaultSourceIds = new Set<string>();

  for (const entry of defaults) {
    let projects: ReturnType<typeof listProjectsForEntity> = [];
    try {
      projects = listProjectsForEntity("agent", entry.agentId);
    } catch {
      // A read failure must preserve the source. Never reinterpret an unknown
      // owner as a deleted owner during a destructive repair.
      activeDefaultSourceIds.add(entry.sourceId);
      continue;
    }
    if (projects.length > 0) {
      activeDefaultSourceIds.add(entry.sourceId);
    } else {
      orphanDefaultSourceIds.add(entry.sourceId);
    }
  }

  return new Set(
    [...orphanDefaultSourceIds].filter(
      (sourceId) =>
        currentSourceIds.has(sourceId) && !activeDefaultSourceIds.has(sourceId) && !resourceSourceIds.has(sourceId),
    ),
  );
}

/**
 * Repair source rows produced by the short-lived legacy cutover behaviour
 * which treated a deleted agent's old automatic default as a standalone
 * source on Default Project.
 */
export function repairOrphanedLegacyContextSourceImports(): LegacyOrphanContextSourceRepair {
  ensureContextSourceStoreReady();
  const legacyDb = getDb();
  const candidates = [...legacyOrphanDefaultSourceIds(legacyDb)];
  return {
    candidateSourceCount: candidates.length,
    ...repairLegacyOrphanFoldSourceImports(candidates),
  };
}

export type DeletedAgentLegacyContextCleanup = ReturnType<typeof repairLegacyOrphanFoldSourceImports> & {
  legacyDefaultCount: number;
};

/**
 * Retire a deleted agent's legacy defaults after its central project
 * membership has been removed. Repairing Easy's imported Default edge comes
 * first; if that fails, the legacy rows remain as evidence for the boot retry.
 */
export function cleanupDeletedAgentLegacyContextDefaults(agentId: string): DeletedAgentLegacyContextCleanup {
  const legacyDb = getDb();
  if (!legacyTableExists(legacyDb, "agent_context_defaults")) {
    return { legacyDefaultCount: 0, ...repairLegacyOrphanFoldSourceImports([]) };
  }
  const agentSourceIds = new Set(
    readLegacyDefaults(legacyDb)
      .filter((entry) => entry.agentId === agentId)
      .map((entry) => entry.sourceId),
  );
  const candidates = [...legacyOrphanDefaultSourceIds(legacyDb)].filter((sourceId) => agentSourceIds.has(sourceId));
  const repair = repairLegacyOrphanFoldSourceImports(candidates);
  const legacyDefaultCount = Number(
    legacyDb.prepare("DELETE FROM agent_context_defaults WHERE agentId = ?").run(agentId).changes,
  );
  if (repair.repairedSourceCount > 0 || repair.removedProjectSourceCount > 0) {
    emitContextConnectionsUpdated([DEFAULT_PROJECT_ID], {
      reason: "agent_legacy_context_sources_deleted",
      entityType: "source",
      entityId: agentId,
    });
  }
  return { legacyDefaultCount, ...repair };
}

function fromFoldSource(source: FoldSource): ContextSource {
  return { ...source, type: "fold" };
}

export function listSources(): ContextSource[] {
  ensureContextSourceStoreReady();
  return listFoldSources().map(fromFoldSource);
}

export function getSource(id: string): ContextSource | null {
  ensureContextSourceStoreReady();
  const source = getFoldSource(id);
  return source ? fromFoldSource(source) : null;
}

export function upsertSource(source: {
  id: string;
  type: "fold";
  name: string;
  description?: string | null;
  config: Record<string, unknown>;
}): void {
  ensureContextSourceStoreReady();
  upsertFoldSource({
    id: source.id,
    name: source.name,
    description: source.description,
    config: source.config,
  });
}

export function deleteSource(id: string): void {
  ensureContextSourceStoreReady();
  deleteFoldSource(id);
}

// ---------------------------------------------------------------------------
// Project source connections
// ---------------------------------------------------------------------------

export function getProjectSources(projectId: string): ProjectFoldSource[] {
  ensureContextSourceStoreReady();
  return listProjectFoldSources(projectId);
}

export function getProjectSourceIds(projectId: string): string[] {
  ensureContextSourceStoreReady();
  return resolveProjectFoldSourceIds(projectId);
}

export function setProjectSources(projectId: string, sourceIds: string[]): void {
  ensureContextSourceStoreReady();
  replaceProjectFoldSources(projectId, sourceIds);
}

export function addProjectSources(projectId: string, sourceIds: string[]): void {
  if (sourceIds.length === 0) {
    return;
  }
  // search-scope-allow: the write path's own read-back. It reads the current
  // connections in order to append to them; the result is persisted, never
  // searched.
  const existing = getProjectSourceIds(projectId);
  const seen = new Set(existing);
  const merged = [...existing];
  for (const id of sourceIds) {
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    merged.push(id);
  }
  if (merged.length !== existing.length) {
    setProjectSources(projectId, merged);
  }
}

export function removeProjectSources(projectId: string, sourceIds: string[]): void {
  if (sourceIds.length === 0) {
    return;
  }
  const drop = new Set(sourceIds);
  setProjectSources(
    projectId,
    // search-scope-allow: the same read-back, on the removal side.
    getProjectSourceIds(projectId).filter((id) => !drop.has(id)),
  );
}

/**
 * Fold source IDs for the Memory Spaces this agent auto-searches. Canonical
 * primary ownership, project/global connection policy and additive legacy
 * overlays all use the same resolver as context_search and save_memory. The
 * wildcard row never creates normal scope. Best-effort: never throws.
 */
export function getAgentMemorySystemSourceIds(agentId: string, projectId?: string): string[] {
  let systems: ReturnType<typeof listMemorySystems>;
  try {
    systems = listMemorySystems();
  } catch {
    return [];
  }
  if (systems.length === 0) {
    return [];
  }
  let policies: ReadonlyMap<string, MemorySystemScopePolicy> | undefined;
  try {
    policies = resolveMemorySystemScopePolicies(projectId);
  } catch {
    policies = undefined;
  }
  const sources = listSources();
  const out: string[] = [];
  for (const sys of systems) {
    const access = resolveMemorySystemAccess({
      agentId,
      spaceKind: sys.space_kind,
      ownerAgentId: sys.owner_agent_id,
      access: sys.access_json,
      policy: memorySystemScopePolicy(policies, sys.slug),
    });
    if (!access.search) {
      continue;
    }
    const sourceId = resolveMemorySystemFoldSourceId(sys, sources);
    if (sourceId) {
      out.push(sourceId);
    }
  }
  return out;
}

/**
 * Classify every registered Fold source backed by a Memory Space or Workspace.
 * Project membership is supplied by the caller's centrally-built effective
 * scope. A null relation deliberately remains in the facts so the resolver can
 * classify and reject stale/wrong-project source connections instead of
 * mistaking them for ordinary catalogue sources.
 */
export function getContextSourceResourceBindings(
  agentId: string,
  scope?: ContextSourceProjectResourceScope,
  sources: ContextSource[] = listSources(),
): ContextSourceResourceBindings {
  const snapshot = getContextSourceResourceSnapshot(agentId, scope, sources);
  return { memories: snapshot.memories, workspaces: snapshot.workspaces };
}

/** Classify source IDs owned by a Memory Space or Workspace once for custom-source management. */
export function getContextSourceResourceSourceIds(sources: ContextSource[] = listSources()): ReadonlySet<string> {
  const bindings = getContextSourceResourceBindings("main", undefined, sources);
  return new Set([
    ...bindings.memories.map((binding) => binding.sourceId),
    ...bindings.workspaces.map((binding) => binding.sourceId),
  ]);
}

/**
 * Build the resource classification and result provenance for one search call.
 * This intentionally reads every binding once: an off-project Memory Space or
 * Workspace must still classify an explicit or stale direct source before the
 * resolver considers ordinary project connections. Keep this per-call rather
 * than caching security-sensitive project and ACL facts.
 */
export function getContextSourceResourceSnapshot(
  agentId: string,
  scope?: ContextSourceProjectResourceScope,
  sources: ContextSource[] = listSources(),
): ContextSourceResourceSnapshot {
  const memories: ContextSourceMemoryBinding[] = [];
  const memoryProvenanceByFoldSlug = new Map<string, MemoryProvenance>();
  let systems: ReturnType<typeof listMemorySystems> = [];
  try {
    systems = listMemorySystems();
  } catch {
    systems = [];
  }
  for (const system of systems) {
    addMemorySystemProvenance(memoryProvenanceByFoldSlug, system);
    const sourceId = resolveMemorySystemFoldSourceId(system, sources);
    if (!sourceId) {
      continue;
    }
    const policy = memorySystemScopePolicy(scope?.memoryPolicies, system.slug);
    const access = resolveMemorySystemAccess({
      agentId,
      spaceKind: system.space_kind,
      ownerAgentId: system.owner_agent_id,
      access: system.access_json,
      policy,
    });
    const priority =
      access.scope === "primary"
        ? 0
        : access.scope === "global"
          ? 1
          : access.scope === "project"
            ? 2
            : access.scope === "legacy"
              ? 3
              : 4;
    memories.push({
      sourceId,
      memoryId: system.slug,
      projectRelation: scope?.memoryRelations.get(system.slug) ?? null,
      global: policy.global,
      readAccess: access.read,
      writeAccess: access.write,
      searchAccess: access.search,
      primaryOwner: access.primaryOwner,
      legacyNamedOverlay: access.legacyNamedOverlay,
      legacyOwnerOverlay: access.legacyOwnerOverlay,
      ownerScoped: system.access_json.owners.length > 0,
      publicAudience: system.access_json.audience === "public",
      priority,
    });
  }

  const sourceIdByProjectId = new Map<string, string>();
  for (const source of sources) {
    const projectId = sourceFoldProjectId(source);
    if (projectId) {
      sourceIdByProjectId.set(projectId, source.id);
    }
  }
  const workspaces: ContextSourceWorkspaceBinding[] = [];
  try {
    // SANDBOX CLAMP (workspace half; the memory half lives inside
    // resolveMemorySystemAccess). A jailed agent's only route to a shared
    // workspace is an explicit sandbox_workspace_shares row -- project and
    // global connections never apply, and shares are read-only.
    const jailed = isAgentSandboxed(agentId);
    const jailShareIds = jailed ? new Set(listSharesForAgent(agentId).map((share) => share.workspaceId)) : undefined;
    const rows = getDb()
      .prepare(
        "SELECT id, foldProjectId FROM workspaces WHERE foldProjectId IS NOT NULL AND foldProjectId != '' ORDER BY id",
      )
      .all() as Array<{ id: string; foldProjectId: string }>;
    for (const row of rows) {
      const sourceId = sourceIdByProjectId.get(row.foldProjectId);
      if (!sourceId) {
        continue;
      }
      const connection = scope?.workspaceConnections?.get(row.id);
      const owner = scope?.ownedWorkspaceIds?.has(row.id) ?? false;
      const access = resolveProjectResourceAccess({ owner, connection });
      const shared = jailShareIds?.has(row.id) ?? false;
      workspaces.push({
        sourceId,
        workspaceId: row.id,
        projectRelation: scope?.workspaceRelations.get(row.id) ?? null,
        global: connection?.global ?? false,
        readAccess: jailed && !owner ? shared : access.use,
        writeAccess: jailed && !owner ? false : access.manage,
        owner,
        priority: owner ? 0 : connection?.global ? 1 : connection ? 2 : 3,
      });
    }
  } catch {
    // Best-effort classification. Missing plugin state yields no bindings; the
    // resolver still fails closed for sources it can classify from Memory Space rows.
  }

  return { memories, workspaces, memoryProvenanceByFoldSlug };
}

/** Resolve a memory system's Fold project to a Fold source id: prefer the
 *  immutable UUID, fall back to the `fold:<slug>` source. Null means the
 *  system is INVISIBLE to context_search fan-out, whatever access.json says. */
export function resolveMemorySystemFoldSourceId(
  sys: { fold_project: string | null; fold_project_id: string | null },
  sources: ContextSource[] = listSources(),
): string | null {
  if (sys.fold_project_id) {
    for (const src of sources) {
      if (src.type !== "fold") {
        continue;
      }
      if (sourceFoldProjectId(src) === sys.fold_project_id) {
        return src.id;
      }
    }
  }
  if (sys.fold_project) {
    const direct = getSource(`fold:${sys.fold_project}`);
    if (direct) {
      return direct.id;
    }
  }
  return null;
}

export interface MemoryProvenance {
  slug: string;
  title: string | null;
  summary: string | null;
  audience: string;
  owners: string[];
  foldProject: string;
  indexedRoot: string;
}

function addMemorySystemProvenance(
  target: Map<string, MemoryProvenance>,
  system: ReturnType<typeof listMemorySystems>[number],
): void {
  if (!system.fold_project) {
    return;
  }
  target.set(system.fold_project, {
    slug: system.slug,
    title: system.title,
    summary: system.summary,
    audience: system.audience,
    owners: system.access_json.owners,
    foldProject: system.fold_project,
    indexedRoot: foldIndexedRoot(system.system_root),
  });
}

/** Map each memory system's Fold project slug → its provenance (title,
 *  audience, summary), so context_search can label which memory system a
 *  Fold hit came from. Keyed by the bare Fold slug (the `<slug>` in a
 *  `fold:<slug>` provider tag). Best-effort: never throws. */
export function getMemorySystemProvenanceByFoldSlug(): Map<string, MemoryProvenance> {
  const out = new Map<string, MemoryProvenance>();
  let systems: ReturnType<typeof listMemorySystems>;
  try {
    systems = listMemorySystems();
  } catch {
    return out;
  }
  for (const sys of systems) {
    addMemorySystemProvenance(out, sys);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Agent <-> source mapping (via workspace.foldProjectId)
// ---------------------------------------------------------------------------

type WorkspaceFoldRow = { agentId?: string; slug?: string; name?: string; foldProjectId?: string };

function listAgentWorkspaceFoldRows(): WorkspaceFoldRow[] {
  try {
    const db = getDb();
    return db
      .prepare(
        "SELECT agentId, slug, name, foldProjectId FROM workspaces WHERE kind = 'agent' AND foldProjectId IS NOT NULL AND foldProjectId != ''",
      )
      .all() as WorkspaceFoldRow[];
  } catch {
    return [];
  }
}

/**
 * Discriminated status describing whether an agent has its own Fold memory.
 *
 * - `no_agent_workspace`: agent has no row in `workspaces` with `kind='agent'`
 *   (built-ins like main, sandboxed agents). They can't own a Fold project;
 *   they pick from existing sources only.
 * - `no_fold_attached`: agent-workspace exists but `foldProjectId` is null --
 *   nobody has attached a Fold memory yet. The agent should ask the operator
 *   if they want one.
 * - `fold_attached_unsynced`: workspace has a Fold project, but no matching
 *   Fold source row exists yet. Usually a sync gap or a stale id.
 * - `fold_attached_synced`: workspace has a Fold project AND it is synced as
 *   a source. Project membership decides where it contributes context.
 */
export type AgentFoldStatus =
  | { kind: "no_agent_workspace" }
  | { kind: "no_fold_attached"; workspaceId: string; workspaceName: string }
  | {
      kind: "fold_attached_unsynced";
      workspaceId: string;
      workspaceName: string;
      foldProjectId: string;
    }
  | {
      kind: "fold_attached_synced";
      workspaceId: string;
      workspaceName: string;
      sourceId: string;
    };

export function getAgentFoldStatus(agentId: string): AgentFoldStatus {
  if (!agentId) {
    return { kind: "no_agent_workspace" };
  }
  try {
    const db = getDb();
    const row = db
      .prepare("SELECT id, name, slug, foldProjectId FROM workspaces WHERE agentId = ? AND kind = 'agent' LIMIT 1")
      .get(...sqlParams(agentId)) as { id?: string; name?: string; slug?: string; foldProjectId?: string } | undefined;
    if (!row?.id) {
      return { kind: "no_agent_workspace" };
    }

    const workspaceId = row.id;
    const workspaceName = row.name || row.slug || agentId;
    const projectId = row.foldProjectId;
    if (!projectId) {
      return { kind: "no_fold_attached", workspaceId, workspaceName };
    }

    const sources = listSources();
    for (const s of sources) {
      if (sourceFoldProjectId(s) === projectId) {
        return {
          kind: "fold_attached_synced",
          workspaceId,
          workspaceName,
          sourceId: s.id,
        };
      }
    }
    return {
      kind: "fold_attached_unsynced",
      workspaceId,
      workspaceName,
      foldProjectId: projectId,
    };
  } catch {
    return { kind: "no_agent_workspace" };
  }
}

/**
 * Look up the context_search source ID for an agent's own agent-workspace
 * Fold project. Returns null when no synced source exists for it -- callers
 * that want to know *why* should use `getAgentFoldStatus` instead.
 */
export function getAgentOwnFoldSourceId(agentId: string): string | null {
  const status = getAgentFoldStatus(agentId);
  return status.kind === "fold_attached_synced" ? status.sourceId : null;
}

/**
 * Build a reverse index: source ID -> { agentId, workspaceName } for every
 * Fold source whose projectId matches an agent-workspace's foldProjectId.
 * Used by the sources listing so agents can see which Fold project belongs
 * to which teammate.
 */
export function buildSourceAgentIndex(): Map<string, { agentId: string; workspaceName: string }> {
  const index = new Map<string, { agentId: string; workspaceName: string }>();
  const rows = listAgentWorkspaceFoldRows();
  if (rows.length === 0) {
    return index;
  }

  const sources = listSources();
  // Map projectId -> source id once
  const projectIdToSource = new Map<string, string>();
  for (const s of sources) {
    const projectId = sourceFoldProjectId(s);
    if (projectId) {
      projectIdToSource.set(projectId, s.id);
    }
  }

  for (const row of rows) {
    if (!row.foldProjectId || !row.agentId) {
      continue;
    }
    const sourceId = projectIdToSource.get(row.foldProjectId);
    if (!sourceId) {
      continue;
    }
    index.set(sourceId, {
      agentId: row.agentId,
      workspaceName: row.name || row.slug || row.agentId,
    });
  }
  return index;
}

// ---------------------------------------------------------------------------
// Sync -- discover sources from all Fold endpoints
// ---------------------------------------------------------------------------

async function syncFromEndpoint(endpoint: FoldEndpoint): Promise<number> {
  const credential = await resolveFoldEndpointCredential(endpoint);
  if (!credential) {
    return 0;
  }

  const client = new FoldClient(endpoint.url, credential.token);
  let synced = 0;

  try {
    const { projects } = await client.listProjects();
    for (const p of projects) {
      upsertSource({
        id: `fold:${p.slug}`,
        type: "fold",
        name: p.name,
        description: p.description ?? null,
        config: {
          slug: p.slug,
          projectId: p.id,
          provider: p.provider,
          rootPath: p.root_path,
          url: endpoint.url,
          tokenVar: endpoint.tokenVar,
        },
      });
      synced++;
    }
  } catch {
    // Endpoint unavailable -- skip, keep existing sources
  }

  return synced;
}

function sourceCataloguesMatch(before: readonly ContextSource[], after: readonly ContextSource[]): boolean {
  if (before.length !== after.length) {
    return false;
  }
  const beforeById = new Map(before.map((source) => [source.id, source]));
  for (const source of after) {
    const previous = beforeById.get(source.id);
    if (
      !previous ||
      previous.name !== source.name ||
      previous.description !== source.description ||
      JSON.stringify(previous.config) !== JSON.stringify(source.config)
    ) {
      return false;
    }
  }
  return true;
}

export async function syncSources(): Promise<{
  synced: number;
  sources: ContextSource[];
}> {
  const before = listSources();
  const endpoints = await resolveFoldEndpoints();
  let synced = 0;

  // Sync from all endpoints in parallel
  const results = await Promise.allSettled(endpoints.map((ep) => syncFromEndpoint(ep)));

  for (const r of results) {
    if (r.status === "fulfilled") {
      synced += r.value;
    }
  }

  const sources = listSources();
  if (!sourceCataloguesMatch(before, sources)) {
    emitContextConnectionsUpdated([], { reason: "fold_sources_synced" });
  }
  return { synced, sources };
}

/**
 * Ensure sources are populated. Called on first search.
 * Returns true if a sync was performed.
 */
export async function ensureSourcesSynced(): Promise<boolean> {
  const existing = listSources();
  if (existing.length > 0) {
    return false;
  }
  await syncSources();
  return true;
}

// ---------------------------------------------------------------------------
// Row mappers
// ---------------------------------------------------------------------------

function rowToSource(row: Record<string, unknown>): ContextSource {
  const endpointUrl =
    typeof row.endpointUrl === "string"
      ? row.endpointUrl
      : typeof row.endpoint_url === "string"
        ? row.endpoint_url
        : undefined;
  const foldProjectId =
    typeof row.foldProjectId === "string"
      ? row.foldProjectId
      : typeof row.fold_project_id === "string"
        ? row.fold_project_id
        : undefined;
  return {
    id: row.id as string,
    type: row.type as "fold",
    name: row.name as string,
    description: (row.description as string) ?? null,
    config: JSON.parse((row.config as string) || "{}"),
    ...(endpointUrl ? { endpointUrl } : {}),
    ...(foldProjectId ? { foldProjectId } : {}),
    ...(row.isManual === 1 || row.is_manual === 1 ? { isManual: true } : {}),
    createdAt: row.createdAt as string,
    updatedAt: row.updatedAt as string,
  };
}

function rowToDefault(row: Record<string, unknown>): AgentContextDefault {
  return {
    agentId: row.agentId as string,
    sourceId: row.sourceId as string,
    included: (row.included as number) === 1,
    maxResults: row.maxResults != null ? (row.maxResults as number) : null,
    priority: (row.priority as number) ?? 0,
  };
}
