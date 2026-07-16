/**
 * Context sources -- gateway-owned registry plus per-project Fold connections.
 *
 * Built-in providers (FTS5, skills) are not stored here; they always run.
 * This module manages dynamic Fold sources. Standalone sources connect to a
 * project explicitly; Memory Space and Workspace sources derive from central
 * project resource membership.
 *
 * Supports multiple Fold endpoints. Each source stores its own url + key
 * so context_search can query remote/hosted Fold instances directly.
 */

import {
  deleteFoldSource,
  getFoldSource,
  importLegacyFoldSourcesOnce,
  listFoldSources,
  listProjectFoldSources,
  replaceProjectFoldSources,
  resolveProjectFoldSourceIds,
  upsertFoldSource,
  type FoldSource,
  type FoldSourceConfig,
  type ProjectFoldSource,
} from "openclaw/plugin-sdk/context-sources";

import { getDb, sqlParams } from "./db.js";
import { emitContextConnectionsUpdated } from "./events/publishers.js";
import { FoldClient, getFoldClient, isFoldConfigured, type FoldProject } from "./tools/fold-client.js";
import { listMemorySystems } from "./memory-systems.js";
import { DEFAULT_PROJECT_ID, listProjectsForEntity, projectMembershipSet } from "./projects.js";
import type {
  ContextProjectRelation,
  ContextSourceMemoryBinding,
  ContextSourceWorkspaceBinding,
} from "./tools/context-source-resolver.js";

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
  createdAt: string;
  updatedAt: string;
};

export type AgentContextDefault = {
  agentId: string;
  sourceId: string;
  included: boolean;
  maxResults: number | null;
  priority: number;
};

export type ContextSourceProjectResourceScope = {
  memoryRelations: ReadonlyMap<string, ContextProjectRelation>;
  workspaceRelations: ReadonlyMap<string, ContextProjectRelation>;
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
export function resolveFoldEndpoints(): FoldEndpoint[] {
  const endpoints: FoldEndpoint[] = [];

  // Default from env
  const url = process.env.FOLD_URL?.trim();
  if (url && process.env.FOLD_TOKEN) {
    endpoints.push({ url, tokenVar: "FOLD_TOKEN", label: "local" });
  }

  // Additional from FOLD_ENDPOINTS
  const extra = process.env.FOLD_ENDPOINTS?.trim();
  if (extra) {
    try {
      const parsed = JSON.parse(extra);
      if (Array.isArray(parsed)) {
        for (const ep of parsed) {
          if (ep.url && ep.tokenVar && process.env[ep.tokenVar]) {
            endpoints.push({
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

  return endpoints;
}

// ---------------------------------------------------------------------------
// Per-source Fold client cache
// ---------------------------------------------------------------------------

const _clientCache = new Map<string, FoldClient>();

/**
 * Get a FoldClient for a specific source.
 * Reads the token from the env var named in config.tokenVar.
 * Falls back to the global client if no url/tokenVar stored.
 */
export function getClientForSource(source: ContextSource): FoldClient | null {
  const cfg = source.config as Partial<FoldSourceConfig>;
  const url = cfg.url;
  const tokenVar = cfg.tokenVar;

  if (!url || !tokenVar) {
    // Legacy source without endpoint info -- use global client
    return getFoldClient();
  }

  const token = process.env[tokenVar];
  if (!token) {
    // Env var not set -- can't authenticate
    return null;
  }

  const normUrl = url.replace(/\/+$/, "");
  const cacheKey = `${normUrl}|${tokenVar}`;
  let client = _clientCache.get(cacheKey);
  if (!client) {
    client = new FoldClient(normUrl, token);
    _clientCache.set(cacheKey, client);
  }
  return client;
}

// ---------------------------------------------------------------------------
// Source CRUD
// ---------------------------------------------------------------------------

let importedForLegacyDb: ReturnType<typeof getDb> | null = null;

function legacyTableExists(db: ReturnType<typeof getDb>, table: string): boolean {
  return !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
}

function readLegacySources(db: ReturnType<typeof getDb>): ContextSource[] {
  if (!legacyTableExists(db, "context_sources")) return [];
  const rows = db
    .prepare("SELECT * FROM context_sources ORDER BY type, name")
    .all() as Record<string, unknown>[];
  return rows.map(rowToSource);
}

function readLegacyDefaults(db: ReturnType<typeof getDb>): AgentContextDefault[] {
  if (!legacyTableExists(db, "agent_context_defaults")) return [];
  const rows = db
    .prepare(
      "SELECT * FROM agent_context_defaults WHERE included = 1 ORDER BY agentId, priority DESC, sourceId",
    )
    .all() as Record<string, unknown>[];
  return rows.map(rowToDefault);
}

function legacyResourceSourceIds(
  db: ReturnType<typeof getDb>,
  sources: readonly ContextSource[],
): Set<string> {
  const ids = new Set<string>();
  const byFoldProjectId = new Map<string, string>();
  const sourceIds = new Set(sources.map((source) => source.id));
  for (const source of sources) {
    const foldProjectId = (source.config as Partial<FoldSourceConfig>).projectId;
    if (foldProjectId) byFoldProjectId.set(foldProjectId, source.id);
  }

  try {
    for (const system of listMemorySystems()) {
      const sourceId =
        (system.fold_project_id ? byFoldProjectId.get(system.fold_project_id) : undefined) ??
        (system.fold_project && sourceIds.has(`fold:${system.fold_project}`)
          ? `fold:${system.fold_project}`
          : undefined);
      if (sourceId) ids.add(sourceId);
    }
  } catch {
    // A missing legacy resource table simply contributes no derived edges.
  }

  try {
    const workspaces = db
      .prepare(
        "SELECT foldProjectId FROM workspaces WHERE foldProjectId IS NOT NULL AND foldProjectId != ''",
      )
      .all() as Array<{ foldProjectId: string }>;
    for (const workspace of workspaces) {
      const sourceId = byFoldProjectId.get(workspace.foldProjectId);
      if (sourceId) ids.add(sourceId);
    }
  } catch {
    // Best-effort legacy classification; new plugin DBs may not have workspaces yet.
  }
  return ids;
}

/**
 * One-time cutover from the plugin database to gateway-owned easy.db.
 *
 * Legacy defaults were agent-wide. Preserve their useful intent without
 * retaining that unsafe runtime shape by copying each selected source to every
 * project the central Projects store currently resolves for that agent. The
 * gateway import owns the destination transaction and marker; normal CRUD below
 * never writes the legacy tables.
 */
export function ensureContextSourceStoreReady(): void {
  const legacyDb = getDb();
  if (importedForLegacyDb === legacyDb) return;

  const sources = readLegacySources(legacyDb).filter((source) => source.type === "fold");
  const defaults = readLegacyDefaults(legacyDb);
  const resourceSourceIds = legacyResourceSourceIds(legacyDb, sources);
  const sourceCreatedAt = new Map(sources.map((source) => [source.id, source.createdAt]));
  const projectSources = new Map<string, ProjectFoldSource>();
  for (const entry of defaults) {
    // Memory Space and Workspace sources are derived from project resource
    // links at runtime. Never turn an old agent default into a redundant direct
    // project source edge that could outlive the resource membership.
    if (resourceSourceIds.has(entry.sourceId)) continue;
    let projects: ReturnType<typeof listProjectsForEntity>;
    try {
      projects = listProjectsForEntity("agent", entry.agentId);
    } catch {
      projects = [];
    }
    const projectIds = projects.length > 0
      ? projects.map((project) => project.id)
      : [DEFAULT_PROJECT_ID];
    for (const projectId of projectIds) {
      const key = `${projectId}\u0000${entry.sourceId}`;
      const previous = projectSources.get(key);
      if (previous && previous.priority >= entry.priority) continue;
      projectSources.set(key, {
        projectId,
        sourceId: entry.sourceId,
        priority: entry.priority,
        createdAt: sourceCreatedAt.get(entry.sourceId) ?? new Date(0).toISOString(),
      });
    }
  }

  importLegacyFoldSourcesOnce({
    sources: sources.map(({ type: _type, ...source }) => source),
    projectSources: [...projectSources.values()],
  });
  importedForLegacyDb = legacyDb;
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
  if (sourceIds.length === 0) return;
  const existing = getProjectSourceIds(projectId);
  const seen = new Set(existing);
  const merged = [...existing];
  for (const id of sourceIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
  }
  if (merged.length !== existing.length) setProjectSources(projectId, merged);
}

export function removeProjectSources(projectId: string, sourceIds: string[]): void {
  if (sourceIds.length === 0) return;
  const drop = new Set(sourceIds);
  setProjectSources(
    projectId,
    getProjectSourceIds(projectId).filter((id) => !drop.has(id)),
  );
}

/**
 * Fold source IDs for the memory systems this agent auto-searches. An agent
 * auto-searches a system ONLY when it is an owner OR has an explicit named
 * `s: true` (the flag the Advanced → Memory toggle flips). The `*` fallback
 * row is deliberately ignored here — including the legacy `s = r` default it
 * can carry — so one agent's memory doesn't bleed into every other agent's
 * fan-out just because it is world-readable internally. access.json on disk
 * is the source of truth; this resolves each granted system's Fold project to
 * its Fold source id so context_search fans out across them without the
 * operator hand-adding sources. Best-effort: never throws.
 */
export function getAgentMemorySystemSourceIds(agentId: string, projectId?: string): string[] {
  let systems: ReturnType<typeof listMemorySystems>;
  try {
    systems = listMemorySystems();
  } catch {
    return [];
  }
  if (systems.length === 0) return [];
  let projectMemoryIds: Set<string> | undefined;
  if (projectId) {
    try {
      projectMemoryIds = projectMembershipSet(projectId, "memory");
    } catch {
      return [];
    }
  }
  const sources = listSources();
  const out: string[] = [];
  for (const sys of systems) {
    if (projectMemoryIds && !projectMemoryIds.has(sys.slug)) continue;
    const isOwner = sys.access_json.owners.includes(agentId);
    const named = sys.access_json.agents[agentId];
    const searchDefault = isOwner || named?.s === true;
    if (!searchDefault) continue;
    const sourceId = resolveMemorySystemFoldSourceId(sys, sources);
    if (sourceId) out.push(sourceId);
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
    if (!sourceId) continue;
    const named = system.access_json.agents[agentId];
    memories.push({
      sourceId,
      memoryId: system.slug,
      projectRelation: scope?.memoryRelations.get(system.slug) ?? null,
      isOwner: system.access_json.owners.includes(agentId),
      hasNamedAccess: named !== undefined,
      namedRead: named?.r === true,
      namedSearch: named?.s === true,
      wildcardRead: system.access_json.agents["*"]?.r === true,
    });
  }

  const sourceIdByProjectId = new Map<string, string>();
  for (const source of sources) {
    const projectId = (source.config as Partial<FoldSourceConfig>).projectId;
    if (projectId) sourceIdByProjectId.set(projectId, source.id);
  }
  const workspaces: ContextSourceWorkspaceBinding[] = [];
  try {
    const rows = getDb()
      .prepare(
        "SELECT id, foldProjectId FROM workspaces WHERE foldProjectId IS NOT NULL AND foldProjectId != '' ORDER BY id",
      )
      .all() as Array<{ id: string; foldProjectId: string }>;
    for (const row of rows) {
      const sourceId = sourceIdByProjectId.get(row.foldProjectId);
      if (!sourceId) continue;
      workspaces.push({
        sourceId,
        workspaceId: row.id,
        projectRelation: scope?.workspaceRelations.get(row.id) ?? null,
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
      if (src.type !== "fold") continue;
      const cfg = src.config as Partial<FoldSourceConfig>;
      if (cfg.projectId === sys.fold_project_id) return src.id;
    }
  }
  if (sys.fold_project) {
    const direct = getSource(`fold:${sys.fold_project}`);
    if (direct) return direct.id;
  }
  return null;
}

export interface MemorySystemSearchSubscription {
  agent: string;
  subscribed: boolean;
  /** Why the agent will NOT auto-search the system (absent when subscribed). */
  reason?: string;
}

/**
 * Explicitly verify that each of `agentIds` will ACTUALLY auto-search memory
 * system `slug`. Same rules as getAgentMemorySystemSourceIds — owner OR named
 * `s:true` (the `*` row is ignored), plus a Fold project that resolves to a
 * registered context source — so `subscribed: true` here means exactly "the
 * next context_search fans out over it". memory_system_create runs this after
 * registering so a create can never silently leave its intended searcher
 * without working recall. Best-effort: never throws.
 */
export function verifyMemorySystemSearchSubscriptions(
  slug: string,
  agentIds: string[],
): MemorySystemSearchSubscription[] {
  let sys: ReturnType<typeof listMemorySystems>[number] | undefined;
  try {
    sys = listMemorySystems().find((s) => s.slug === slug);
  } catch {
    sys = undefined;
  }
  if (!sys) {
    return agentIds.map((agent) => ({
      agent,
      subscribed: false,
      reason: `memory system '${slug}' is not registered`,
    }));
  }
  const sourceId = resolveMemorySystemFoldSourceId(sys);
  const out: MemorySystemSearchSubscription[] = [];
  for (const agent of agentIds) {
    const isOwner = sys.access_json.owners.includes(agent);
    const named = sys.access_json.agents[agent];
    if (!isOwner && named?.s !== true) {
      out.push({
        agent,
        subscribed: false,
        reason:
          "no search-default in access.json: not an owner and no named s:true row (the '*' row is ignored by fan-out) — grant via memory_system_search_access / memory_system_update_access or the agent page Memory toggle",
      });
      continue;
    }
    if (!sys.fold_project && !sys.fold_project_id) {
      out.push({
        agent,
        subscribed: false,
        reason:
          "no Fold project attached — the system is invisible to context_search; run memory_system_attach_fold",
      });
      continue;
    }
    if (!sourceId) {
      out.push({
        agent,
        subscribed: false,
        reason:
          "Fold project bound but not registered as a context source (source sync pending or Fold unreachable) — context_search cannot resolve it yet",
      });
      continue;
    }
    out.push({ agent, subscribed: true });
  }
  return out;
}

export interface MemoryProvenance {
  slug: string;
  title: string | null;
  summary: string | null;
  audience: string;
  owners: string[];
  foldProject: string;
}

function addMemorySystemProvenance(
  target: Map<string, MemoryProvenance>,
  system: ReturnType<typeof listMemorySystems>[number],
): void {
  if (!system.fold_project) return;
  target.set(system.fold_project, {
    slug: system.slug,
    title: system.title,
    summary: system.summary,
    audience: system.audience,
    owners: system.access_json.owners,
    foldProject: system.fold_project,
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
  if (!agentId) return { kind: "no_agent_workspace" };
  try {
    const db = getDb();
    const row = db
      .prepare(
        "SELECT id, name, slug, foldProjectId FROM workspaces WHERE agentId = ? AND kind = 'agent' LIMIT 1",
      )
      .get(...sqlParams(agentId)) as
      | { id?: string; name?: string; slug?: string; foldProjectId?: string }
      | undefined;
    if (!row?.id) return { kind: "no_agent_workspace" };

    const workspaceId = row.id;
    const workspaceName = row.name || row.slug || agentId;
    const projectId = row.foldProjectId;
    if (!projectId) {
      return { kind: "no_fold_attached", workspaceId, workspaceName };
    }

    const sources = listSources();
    for (const s of sources) {
      const cfg = s.config as Partial<FoldSourceConfig>;
      if (cfg.projectId === projectId) {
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
  if (rows.length === 0) return index;

  const sources = listSources();
  // Map projectId -> source id once
  const projectIdToSource = new Map<string, string>();
  for (const s of sources) {
    const cfg = s.config as Partial<FoldSourceConfig>;
    if (cfg.projectId) projectIdToSource.set(cfg.projectId, s.id);
  }

  for (const row of rows) {
    if (!row.foldProjectId || !row.agentId) continue;
    const sourceId = projectIdToSource.get(row.foldProjectId);
    if (!sourceId) continue;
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

async function syncFromEndpoint(
  endpoint: FoldEndpoint,
): Promise<number> {
  const token = process.env[endpoint.tokenVar];
  if (!token) return 0;

  const client = new FoldClient(endpoint.url, token);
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

function sourceCataloguesMatch(
  before: readonly ContextSource[],
  after: readonly ContextSource[],
): boolean {
  if (before.length !== after.length) return false;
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
  const endpoints = resolveFoldEndpoints();
  let synced = 0;

  // Sync from all endpoints in parallel
  const results = await Promise.allSettled(
    endpoints.map((ep) => syncFromEndpoint(ep)),
  );

  for (const r of results) {
    if (r.status === "fulfilled") synced += r.value;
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
  if (existing.length > 0) return false;
  await syncSources();
  return true;
}

// ---------------------------------------------------------------------------
// Row mappers
// ---------------------------------------------------------------------------

function rowToSource(row: Record<string, unknown>): ContextSource {
  return {
    id: row.id as string,
    type: row.type as "fold",
    name: row.name as string,
    description: (row.description as string) ?? null,
    config: JSON.parse((row.config as string) || "{}"),
    createdAt: row.createdAt as string,
    updatedAt: row.updatedAt as string,
  };
}

function rowToDefault(row: Record<string, unknown>): AgentContextDefault {
  return {
    agentId: row.agentId as string,
    sourceId: row.sourceId as string,
    included: (row.included as number) === 1,
    maxResults:
      row.maxResults != null ? (row.maxResults as number) : null,
    priority: (row.priority as number) ?? 0,
  };
}
