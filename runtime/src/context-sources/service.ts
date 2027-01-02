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

import { agentHasLocalResourcePrincipal, isAgentJailed } from "../agents/policy/local-resource-principal.js";
import { legacyFoldTag } from "../canon/memory-space-ref-legacy.js";
import { emitContextConnectionsUpdated } from "../infra/domain-events/publishers.js";
import {
  ContextProjectRelation,
  ContextSourceMemoryBinding,
  ContextSourceWorkspaceBinding,
  type MemoryAccessFacts,
  type ProjectContextSourceBinding,
} from "../knowledge/context-source-resolver.js";
import { FoldApiError, FoldClient, getFoldClient } from "../knowledge/fold-client.js";
import {
  resolveFoldEndpointCredential,
  resolveFoldEndpointCredentialForUrl,
} from "../knowledge/fold-endpoint-credentials.js";
import {
  foldEndpointKey,
  listInstanceFoldEndpoints,
  type FoldEndpointDescriptor,
} from "../knowledge/fold-instance-endpoints.js";
import { memorySystemScopePolicy } from "../knowledge/memory-system-access-store.js";
import { resolveMemorySystemAccess, type MemorySystemScopePolicy } from "../knowledge/memory-system-access.js";
import { foldIndexedRoot, listMemorySystems } from "../knowledge/memory-systems.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { listMemorySpaces, type MemorySpace } from "../memory-space-registry/registry.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { getOrchestrationDb as getDb, sqlParams } from "../player-one-db/orchestration-store.js";
import {
  listInheritedKnowledge,
  resolveInheritedAccess,
  type InheritedKnowledgeItem,
  type KnowledgeAccess,
} from "../projects/knowledge-inheritance.js";
import { deleteKnowledgeSettingsForItem } from "../projects/knowledge-settings.js";
import { resolveProjectResourceAccess, type EffectiveProjectResourceConnection } from "../projects/resource-access.js";
import { DEFAULT_PROJECT_ID, listProjectsForEntity } from "../projects/store.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { listSharesForAgent } from "../workspaces/sandbox.js";
import {
  describeFoldSourceAvailabilitySweep,
  recordFoldEndpointAvailabilityReadings,
  sweepFoldSourceAvailability,
  type FoldEndpointProjectReading,
  type FoldSourceAvailabilitySweep,
} from "./availability.js";
import { sourceBackendKind } from "./source-backend.js";
import {
  deleteFoldSource,
  FOLD_ENDPOINT_ERROR_CODE_RE,
  getFoldSource,
  importLegacyFoldSourcesOnce,
  listFoldSources,
  listProjectFoldSources,
  repairLegacyOrphanFoldSourceImports,
  replaceProjectFoldSources,
  resolveProjectFoldSourceIds,
  type FoldSource,
  type FoldSourceAvailability,
  type FoldSourceConfig,
  type ProjectFoldSource,
  upsertFoldSource,
} from "./store.js";

const log = createSubsystemLogger("context-sources");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type { FoldSourceAvailability, FoldSourceConfig };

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
  /** Whether the row's Fold project still exists on its endpoint (#700).
   *  Absent on a source built by hand rather than read from the store, which
   *  reads as `ok` everywhere it is consulted. */
  availability?: FoldSourceAvailability;
  availabilityCheckedAt?: string | null;
  availabilityReason?: string | null;
};

/** Resolve the durable Fold project identity from its first-class column.
 * Legacy config remains a read-only fallback for rows created before 1p.db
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
  /** Memory Spaces the project reaches only from above, with the distance (1 = parent). */
  memoryInheritedDepths?: ReadonlyMap<string, number>;
  /** Workspaces the project reaches only from above, with the distance (1 = parent). */
  workspaceInheritedDepths?: ReadonlyMap<string, number>;
};

export type ContextSourceResourceBindings = {
  memories: ContextSourceMemoryBinding[];
  workspaces: ContextSourceWorkspaceBinding[];
};

/**
 * A memory space this call's scope holds that no search can ask here: one of
 * the instance's own with no search index, or a connected one with no index
 * record. Its access facts are a binding's, so a search can say which of the
 * spaces it would have asked it could not (`memoryReachedAutomatically`).
 */
export type ContextSourceUnindexedMemory = MemoryAccessFacts & { space: MemorySpace };

export type ContextSourceResourceSnapshot = ContextSourceResourceBindings & {
  memoryProvenanceByFoldSlug: Map<string, MemoryProvenance>;
  /** Instance Memory Space provenance keyed by the authorised ContextSource.id,
   *  never by display slug alone (slugs can collide across endpoints or projects). */
  memoryProvenanceBySourceId?: Map<string, MemoryProvenance>;
  /** The memory spaces with no source to search them through; absent where nobody read them. */
  unindexedMemories?: ContextSourceUnindexedMemory[];
};

// ---------------------------------------------------------------------------
// Fold endpoint config
// ---------------------------------------------------------------------------

export type FoldEndpoint = FoldEndpointDescriptor;

/**
 * The configured Fold endpoints this instance can actually authenticate.
 *
 * The descriptor list itself moved to `fold-instance-endpoints.ts`, where the
 * source policy and the credential fallback read it too. This adds the one
 * thing the catalogue sync needs on top: an endpoint with no resolvable token
 * is dropped rather than listed and then failed against.
 *
 * A resolver that THROWS is not that case, and is not dropped. Knowing an
 * endpoint has no credential and failing to find out are different facts: the
 * throw used to propagate out of here and take the whole caller with it -- one
 * unavailable vault read ended the availability sweep before it marked
 * anything, and the catalogue sync with it. The endpoint stays in the list so
 * it is ASKED, and `readEndpointProjects` answers "did not answer" for it,
 * which is what marks its rows unreachable (never missing) and counts it as
 * unanswered in the sweep's summary.
 */
export async function resolveFoldEndpoints(): Promise<FoldEndpoint[]> {
  const endpoints: FoldEndpoint[] = [];
  for (const descriptor of listInstanceFoldEndpoints()) {
    let credential: Awaited<ReturnType<typeof resolveFoldEndpointCredential>> = null;
    try {
      credential = await resolveFoldEndpointCredential(descriptor);
    } catch {
      endpoints.push(descriptor);
      continue;
    }
    if (credential) {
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
 * Plugin code reaches this module through `player-one/plugin-sdk/player-one-context-sources`,
 * which the plugin loader evaluates in its own graph, while the runtime's own
 * callers import it directly. The cache is invalidated by
 * `clearFoldSourceClientCache` when a source's credential or endpoint changes;
 * with two caches that invalidation clears one of them and the other keeps
 * issuing requests with the OLD token until the process restarts. Nothing
 * raises: the stale client simply gets 401s that read as "the credential is
 * wrong", which is the opposite of what happened.
 */
const _clientCache = resolveGlobalSingleton(
  Symbol.for("player-one.context-sources.fold-client-cache"),
  () => new Map<string, FoldClient>(),
);

/**
 * Get a FoldClient for a specific source.
 * Resolves endpoint tokens from the encrypted vault.
 * Falls back to the global client if no url/tokenVar stored.
 */
export async function getClientForSource(source: ContextSource): Promise<FoldClient | null> {
  // A Fold Space is not a Fold server: it is reached through its backend
  // (`providerFor(source).open`), and Fold Community's management has nothing to do there.
  if (sourceBackendKind(source) === "fold-spaces") {
    return null;
  }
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
      // Existing pre-cutover items remain a read fallback. With neither, the
      // endpoint registry answers for one of this instance's own Fold
      // endpoints; for anyone else's the client is unauthenticated, which is
      // the honest outcome when nothing has been captured.
      client = await withFoldSourceCredential(
        source.id,
        (cfg as Record<string, unknown>).credentialRef,
        undefined,
        async (credential) =>
          new FoldClient(normUrl, credential || ((await resolveFoldEndpointCredentialForUrl(normUrl))?.token ?? "")),
      );
      _clientCache.set(cacheKey, client);
    }
    return client;
  }

  if (!url || !tokenVar) {
    // Legacy source without endpoint info -- use global client
    return getFoldClient();
  }

  // A discovered row's token goes only to the endpoint this instance registers it for. The row's
  // address can be changed while it is a custom source and is not restored when it goes back to
  // discovered, so reading `tokenVar` for whatever address the row holds would send the
  // instance's own token to a host an agent named.
  const normUrl = url.replace(/\/+$/, "");
  const credential = await resolveFoldEndpointCredentialForUrl(normUrl);
  return credential ? new FoldClient(normUrl, credential.token) : null;
}

export function clearFoldSourceClientCache(sourceId: string): void {
  _clientCache.delete(`manual:${sourceId}`);
}

// ---------------------------------------------------------------------------
// Source CRUD
// ---------------------------------------------------------------------------

/**
 * The legacy-import guard: the one-shot copy of a pre-1p.db `context_sources`
 * table. Held on the process for the same reason -- two graphs would each run
 * the import once, and the second pass would re-insert rows the first already
 * moved.
 */
const legacyImportState = resolveGlobalSingleton<{ db: ReturnType<typeof getDb> | null }>(
  Symbol.for("player-one.context-sources.legacy-import-guard"),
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
        (system.fold_project && sourceIds.has(legacyFoldTag(system.fold_project))
          ? legacyFoldTag(system.fold_project)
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
 * One-time cutover from the plugin database to runtime-owned 1p.db.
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
 * membership has been removed. Repairing Player One's imported Default edge comes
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
  // A pass-on or inherited-access setting goes with the source it was for.
  deleteKnowledgeSettingsForItem("source", id);
}

// ---------------------------------------------------------------------------
// Project source connections
// ---------------------------------------------------------------------------

export function getProjectSources(projectId: string): ProjectFoldSource[] {
  ensureContextSourceStoreReady();
  return listProjectFoldSources(projectId);
}

/**
 * The project's OWN source connections: the write path's read-back, the
 * management list, the Fold runtime inventory and backups. Never the search
 * input, and never widened with a parent's sources, or a write would copy a
 * parent's edge into the child (private-repo/1p/plans/projects/sections/07-project-parents.md C5).
 */
export function getProjectDirectSourceIds(projectId: string): string[] {
  ensureContextSourceStoreReady();
  return resolveProjectFoldSourceIds(projectId);
}

/** A level's own source edges as the inheritance rule reads them: an edge counts as `use`. */
export function projectDirectSourceAccess(projectId: string): ReadonlyMap<string, KnowledgeAccess> {
  ensureContextSourceStoreReady();
  return new Map(listProjectFoldSources(projectId).map((edge) => [edge.sourceId, "use"] as const));
}

/** Every source that reaches the project from above, removed ones included. For the Knowledge page. */
export function listInheritedProjectSources(projectId: string): InheritedKnowledgeItem[] {
  return listInheritedKnowledge(projectId, "source", projectDirectSourceAccess);
}

/**
 * The search input: the project's own source edges first, in today's order,
 * then those it gets from its parent, then from its grandparent, each in its
 * origin's own order. A source that is both direct and inherited stays with
 * the direct group. A project with no parent gets exactly its direct edges.
 */
export function getProjectEffectiveSourceBindings(projectId: string): ProjectContextSourceBinding[] {
  // search-scope-allow: this IS the effective membership reader; the resolver
  // is its only consumer (through `buildProjectContextSearchScope`).
  const direct = getProjectDirectSourceIds(projectId);
  const directIds = new Set(direct);
  const bindings: ProjectContextSourceBinding[] = direct.map((sourceId) => ({ sourceId, relation: "direct" }));
  const inherited = [...resolveInheritedAccess(projectId, "source", projectDirectSourceAccess).values()].filter(
    (item) => !directIds.has(item.itemId),
  );
  if (inherited.length > 0) {
    bindings.push(...inheritedSourceBindings(inherited));
  }
  return bindings;
}

/** Inherited sources in search order: nearest level first, each in its origin's own order. */
function inheritedSourceBindings(inherited: readonly InheritedKnowledgeItem[]): ProjectContextSourceBinding[] {
  const bindings: ProjectContextSourceBinding[] = [];
  const originOrder = new Map<string, Map<string, number>>();
  const positionAtOrigin = (item: InheritedKnowledgeItem): number => {
    let order = originOrder.get(item.fromProjectId);
    if (!order) {
      // search-scope-allow: the ORIGIN level's own order, used only to sort.
      order = new Map(getProjectDirectSourceIds(item.fromProjectId).map((sourceId, index) => [sourceId, index]));
      originOrder.set(item.fromProjectId, order);
    }
    return order.get(item.itemId) ?? Number.MAX_SAFE_INTEGER;
  };
  const ordered = inherited.toSorted(
    (left, right) =>
      left.depth - right.depth ||
      positionAtOrigin(left) - positionAtOrigin(right) ||
      left.itemId.localeCompare(right.itemId),
  );
  for (const item of ordered) {
    bindings.push({
      sourceId: item.itemId,
      relation: "inherited",
      depth: item.depth,
      fromProjectId: item.fromProjectId,
    });
  }
  return bindings;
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
  // searched. Direct only, so a parent's edge is never written into the child.
  const existing = getProjectDirectSourceIds(projectId);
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
    getProjectDirectSourceIds(projectId).filter((id) => !drop.has(id)),
  );
}

/**
 * A connected space's access on the instance: shared, owned by no agent, no
 * legacy grants. It is reached through its project and every-project links
 * alone, so a jailed agent never inherits it (the sandbox clamp in
 * `resolveMemorySystemAccess`).
 */
const CONNECTED_SPACE_ACCESS = {
  spaceKind: "shared" as const,
  ownerAgentId: null,
  access: { audience: "internal" as const, owners: [], agents: {} },
};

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

/** One memory space's access facts for this caller and scope, as a binding carries them. */
function memoryAccessFacts(
  space: MemorySpace,
  agentId: string,
  scope: ContextSourceProjectResourceScope | undefined,
): MemoryAccessFacts {
  const policy = memorySystemScopePolicy(scope?.memoryPolicies, space.id);
  const system =
    space.kind === "instance"
      ? {
          spaceKind: space.system.space_kind,
          ownerAgentId: space.system.owner_agent_id,
          access: space.system.access_json,
        }
      : CONNECTED_SPACE_ACCESS;
  const access = resolveMemorySystemAccess({ agentId, ...system, policy });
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
  return {
    memoryId: space.id,
    name: space.kind === "instance" ? space.slug : space.title,
    title: space.title,
    projectRelation: scope?.memoryRelations.get(space.id) ?? null,
    // Only a Space reached through the project scope alone sorts by depth:
    // primary, Global and legacy access come first, as they always have.
    inheritedDepth: access.scope === "project" ? (scope?.memoryInheritedDepths?.get(space.id) ?? 0) : 0,
    global: policy.global,
    readAccess: access.read,
    writeAccess: access.write,
    searchAccess: access.search,
    primaryOwner: access.primaryOwner,
    legacyNamedOverlay: access.legacyNamedOverlay,
    legacyOwnerOverlay: access.legacyOwnerOverlay,
    ownerScoped: system.access.owners.length > 0,
    publicAudience: system.access.audience === "public",
    priority,
  };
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
  const unindexedMemories: ContextSourceUnindexedMemory[] = [];
  const memoryProvenanceByFoldSlug = new Map<string, MemoryProvenance>();
  const memoryProvenanceBySourceId = new Map<string, MemoryProvenance>();
  let spaces: MemorySpace[] = [];
  try {
    spaces = listMemorySpaces();
  } catch {
    spaces = [];
  }
  const registered = new Set(sources.map((source) => source.id));
  // Every memory space in the one registry, by its registry id: the instance's
  // own by their files' access, a connected one by its links alone.
  for (const space of spaces) {
    const provenance = space.kind === "instance" ? memorySystemProvenance(space.system) : null;
    if (provenance) {
      memoryProvenanceByFoldSlug.set(provenance.foldProject, provenance);
    }
    const sourceId =
      space.kind === "instance"
        ? resolveMemorySystemFoldSourceId(space.system, sources)
        : registered.has(space.indexSource)
          ? space.indexSource
          : null;
    if (sourceId) {
      if (provenance) {
        memoryProvenanceBySourceId.set(sourceId, provenance);
      }
      memories.push({ sourceId, ...memoryAccessFacts(space, agentId, scope) });
      continue;
    }
    // Never searched, and said so: a search names the ones it would have
    // asked. Best effort, never a reason the snapshot fails: a space whose
    // access cannot be read (a row with no `agents`) is not named, as it was
    // never searched before either.
    try {
      unindexedMemories.push({ ...memoryAccessFacts(space, agentId, scope), space });
    } catch {
      // Not named; the search goes on without it.
    }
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
    const jailed = isAgentJailed(agentId);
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
        inheritedDepth:
          !owner && connection && !connection.global ? (scope?.workspaceInheritedDepths?.get(row.id) ?? 0) : 0,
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

  return { memories, workspaces, memoryProvenanceByFoldSlug, memoryProvenanceBySourceId, unindexedMemories };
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
    const direct = getSource(legacyFoldTag(sys.fold_project));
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

function memorySystemProvenance(system: ReturnType<typeof listMemorySystems>[number]): MemoryProvenance | null {
  if (!system.fold_project) {
    return null;
  }
  return {
    slug: system.slug,
    title: system.title,
    summary: system.summary,
    audience: system.audience,
    owners: system.access_json.owners,
    foldProject: system.fold_project,
    indexedRoot: foldIndexedRoot(system.system_root),
  };
}

function addMemorySystemProvenance(
  target: Map<string, MemoryProvenance>,
  system: ReturnType<typeof listMemorySystems>[number],
): void {
  const provenance = memorySystemProvenance(system);
  if (provenance) {
    target.set(provenance.foldProject, provenance);
  }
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
  // An imported agent has no workspace here, so it has no indexed one either.
  // Answering anything else would name a local workspace in a remote agent's
  // status and invite a caller to attach a source to it.
  if (!agentHasLocalResourcePrincipal(agentId)) {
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

/**
 * Read one endpoint's project list, optionally upserting a source per project.
 *
 * The reading is returned whole -- what the endpoint listed, and whether it
 * answered at all -- because the availability sweep (#700) is reconciling
 * stored rows against exactly this list. Doing both from one call is what
 * keeps a second round of `GET /projects` off the box.
 *
 * `listProjects()` pages; the bare route returns 20, and a 20-row reading
 * would mark most of a real tenant's rows missing.
 */
function describeEndpointError(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    const code =
      typeof current === "object" && typeof (current as { code?: unknown }).code === "string"
        ? (current as { code: string }).code.trim()
        : "";
    if (current instanceof FoldApiError && current.status >= 100 && current.status <= 599) {
      return `HTTP ${current.status}`;
    }
    if (FOLD_ENDPOINT_ERROR_CODE_RE.test(code)) {
      return `fetch failed (${code})`;
    }
    if (
      current instanceof Error &&
      (current.name === "TimeoutError" || /^Fold API .+ timed out \(/.test(current.message))
    ) {
      return "request timed out";
    }
    const next = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
    if (next === current) {
      break;
    }
    current = next;
  }
  return "fetch failed";
}

async function readEndpointProjects(
  endpoint: FoldEndpoint,
  options: { upsert: boolean; signal?: AbortSignal },
): Promise<{ synced: number; reading: FoldEndpointProjectReading }> {
  options.signal?.throwIfAborted();
  const endpointKey = foldEndpointKey(endpoint.url);
  const unanswered = (detail: string): { synced: number; reading: FoldEndpointProjectReading } => ({
    synced: 0,
    reading: { endpointKey, answered: false, projectIds: new Set(), projectSlugs: new Set(), detail },
  });

  let credential: Awaited<ReturnType<typeof resolveFoldEndpointCredential>>;
  try {
    credential = await resolveFoldEndpointCredential(endpoint);
  } catch {
    // The same answer as no credential, by the same path, because it is the
    // same situation from the endpoint's side: we cannot ask it.
    return unanswered("credential resolution failed");
  }
  if (!credential) {
    // Unreachable in production, and deliberately so: `resolveFoldEndpoints`
    // drops an endpoint with no resolvable token upstream, and #700's design
    // leaves such rows unjudged rather than marking them (a Fold this instance
    // holds no credential for is never reconciled). Reached only when the
    // resolution above threw on the first pass and returned null on this one.
    return unanswered("no credential for this endpoint");
  }

  const client = new FoldClient(endpoint.url, credential.token);
  let synced = 0;

  try {
    const { projects } = await client.listProjects({ signal: options.signal });
    const projectIds = new Set<string>();
    const projectSlugs = new Set<string>();
    for (const p of projects) {
      projectIds.add(p.id);
      if (p.slug) {
        projectSlugs.add(p.slug);
      }
      if (!options.upsert) {
        continue;
      }
      try {
        upsertSource({
          // The id a project NEW to this instance is stored under. One already
          // stored keeps its row and its id through a rename: the store finds
          // it by endpoint and project id, and updates its slug and name.
          id: legacyFoldTag(p.slug),
          type: "fold",
          name: p.name,
          description: p.description ?? null,
          config: {
            slug: p.slug,
            projectId: p.id,
            provider: p.provider,
            rootPath: p.root_path,
            // Named fields only: nothing else Fold answers with is stored, so a
            // credential in its answer could never land here.
            ...(p.remote_owner ? { remoteOwner: p.remote_owner } : {}),
            ...(p.remote_repo ? { remoteRepo: p.remote_repo } : {}),
            ...(p.remote_branch ? { remoteBranch: p.remote_branch } : {}),
            url: endpoint.url,
            tokenVar: endpoint.tokenVar,
          },
        });
        synced++;
      } catch (error) {
        // One project that cannot be written (an unnamed one, or a row the
        // store refuses) is skipped. The endpoint did answer, and the project
        // stays in the reading, so the rest of the list is still written and
        // no row is judged on half a reading.
        log.warn(
          `sync skipped Fold project ${p.slug || p.id} on ${endpointKey}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return { synced, reading: { endpointKey, answered: true, projectIds, projectSlugs } };
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }
    // Endpoint unavailable -- skip, keep existing sources. The reading says so
    // rather than reporting an empty project list, which would read as every
    // project on this endpoint having been deleted.
    return unanswered(describeEndpointError(error));
  }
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

const availabilityMissState = resolveGlobalSingleton<{
  db: ReturnType<typeof getPlayerOneDb> | null;
  missesByEndpoint: Map<string, number>;
}>(Symbol.for("player-one.context-sources.availability-miss-state"), () => ({
  db: null,
  missesByEndpoint: new Map<string, number>(),
}));

function getAvailabilityMissCounts(): Map<string, number> {
  const db = getPlayerOneDb();
  if (availabilityMissState.db !== db) {
    availabilityMissState.db = db;
    availabilityMissState.missesByEndpoint.clear();
  }
  return availabilityMissState.missesByEndpoint;
}

/** Clear in-memory consecutive unanswered-sweep counters (for tests). */
export function resetFoldSourceAvailabilityMisses(): void {
  availabilityMissState.missesByEndpoint.clear();
}

export async function syncSources(): Promise<{
  synced: number;
  sources: ContextSource[];
}> {
  const before = listSources();
  // Credential-resolvable endpoints, plus any whose resolver threw. An
  // endpoint this instance knows it cannot authenticate produces no reading at
  // all, so its rows keep the state they had: some of them are manual sources
  // carrying their own captured credential, and they search perfectly well
  // without the endpoint's. One we could not ASK about is a different fact and
  // reads as unanswered rather than as absent.
  const endpoints = await resolveFoldEndpoints();
  let synced = 0;

  // Sync from all endpoints in parallel
  const results = await Promise.allSettled(endpoints.map((ep) => readEndpointProjects(ep, { upsert: true })));

  const readings: FoldEndpointProjectReading[] = [];
  for (const r of results) {
    if (r.status === "fulfilled") {
      synced += r.value.synced;
      readings.push(r.value.reading);
    }
  }
  // Free: the same project lists the sync just read, reconciled against the
  // stored rows (#700). This is the only place a catalogue sync writes them.
  const catalogue = listFoldSources();
  const deferUnreachableEndpoints = recordFoldEndpointAvailabilityReadings(getAvailabilityMissCounts(), readings);
  sweepFoldSourceAvailability(catalogue, readings, {
    defaultEndpointKey: foldEndpointKey(endpoints[0]?.url),
    protectedSourceIds: () => getContextSourceResourceSourceIds(catalogue.map(fromFoldSource)),
    deferUnreachableEndpoints,
  });

  const sources = listSources();
  if (!sourceCataloguesMatch(before, sources)) {
    emitContextConnectionsUpdated([], { reason: "fold_sources_synced" });
  }
  return { synced, sources };
}

/**
 * Reconcile every stored source against its endpoint's live project list, and
 * remove the rows that have been missing past the window (#700).
 *
 * The catalogue sweep without the catalogue write: one paged `GET /projects`
 * per endpoint, no upserts, so it can run at boot without also discovering
 * every project on the instance's Fold as a new source. Called from the fold
 * heal block that already runs on every boot -- nothing on a hot path, and a
 * failure here degrades this surface alone.
 */
export async function reconcileFoldSourceAvailability(
  options: { now?: Date; staleWindowMs?: number; signal?: AbortSignal } = {},
): Promise<FoldSourceAvailabilitySweep & { line: string }> {
  options.signal?.throwIfAborted();
  const endpoints = await resolveFoldEndpoints();
  options.signal?.throwIfAborted();
  const results = await Promise.allSettled(
    endpoints.map((ep) => readEndpointProjects(ep, { upsert: false, signal: options.signal })),
  );
  options.signal?.throwIfAborted();
  const readings: FoldEndpointProjectReading[] = [];
  for (const result of results) {
    if (result.status === "fulfilled") {
      readings.push(result.value.reading);
    }
  }
  const catalogue = listFoldSources();
  const deferUnreachableEndpoints = recordFoldEndpointAvailabilityReadings(getAvailabilityMissCounts(), readings);
  const sweep = sweepFoldSourceAvailability(catalogue, readings, {
    ...options,
    defaultEndpointKey: foldEndpointKey(endpoints[0]?.url),
    protectedSourceIds: () => getContextSourceResourceSourceIds(catalogue.map(fromFoldSource)),
    // Every endpoint the pass set out to read, not just the ones that produced
    // a reading: a rejected settle drops an endpoint entirely, and the summary
    // says so (`endpoints 1/2 answered`) rather than reading as a full pass.
    endpointCount: endpoints.length,
    deferUnreachableEndpoints,
  });
  return { ...sweep, line: describeFoldSourceAvailabilitySweep(sweep) };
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
