/**
 * context_search -- unified context search tool.
 *
 * Fans out queries to all configured sources in parallel and returns
 * compact, plain-text results the LLM can scan in one pass.
 *
 * Built-in providers (FTS5, skills) always run.
 * Dynamic sources (Fold projects) run from the current project's context and
 * may be narrowed by explicit selection.
 */

import {
  buildSourceAgentIndex,
  ensureSourcesSynced,
  getAgentOwnFoldSourceId,
  getClientForSource,
  getContextSourceResourceBindings,
  getContextSourceResourceSourceIds,
  getContextSourceResourceSnapshot,
  getProjectSourceIds,
  type ContextSourceProjectResourceScope,
  type ContextSourceResourceSnapshot,
  type MemoryProvenance,
  getSource,
  listSources,
  setProjectSources,
  syncSources,
  type ContextSource,
} from "easy/plugin-sdk/easy-context-sources";
import {
  querySearchIndex,
  type SearchQueryResult,
} from "../events/search-indexer.js";
import { searchSkills, type SearchableSkill } from "../skills-sync.js";
import { formatSearchableSkillLocation } from "../skill-output.js";
import { toChatReference } from "easy/plugin-sdk/easy-session-index";
import {
  type AgentProfile,
  getAllAgentProfiles,
  resolveAgentSkillRole,
} from "easy/plugin-sdk/easy-agents";
import { arePromptCataloguesHidden, resolveEffectiveHintedSkills } from "easy/plugin-sdk/easy-prompt-config";
import { searchTools } from "easy/plugin-sdk/easy-tool-registry";
import { searchToolsets } from "easy/plugin-sdk/easy-tool-registry";
import { searchFlows, type SearchableFlow } from "../flowSearch.js";
import {
  searchFlowRuntime,
  type FlowRuntimeHit,
} from "../flowRuntimeSearch.js";
import {
  searchForgeTemplates,
  listForgeTemplatesByCategory,
  renderTemplateSection,
} from "easy/plugin-sdk/easy-forge-templates";
import { getAgentWorkspaceIdSync, workspaceGetDefault } from "easy/plugin-sdk/easy-workspaces";
import {
  type FoldSearchResult,
} from "easy/plugin-sdk/easy-fold";
import { gateWidthFromEnv, type GateRunOptions } from "easy/plugin-sdk/easy-infra";
import {
  flowProjectEntityId,
  getProject,
  getSessionProjectId,
  listGlobalLinks,
  listProjectSkills,
  listProjectsForEntity,
  projectMembershipSet,
  readProjectSkillsConfig,
  resolveEntityLinks,
  resolveMemoryConnections,
  type ResolvedEntityLink,
} from "easy/plugin-sdk/projects";
import {
  memorySystemScopePoliciesFromConnections,
  resolveMemorySystemScopePolicies,
} from "easy/plugin-sdk/easy-knowledge";
import { sessionIndexProjectMembershipSet } from "easy/plugin-sdk/easy-session-index";
import {
  filterSearchHitsForProject,
  type ProjectSearchMembership,
} from "../rpc/search-events.js";
import { projectWorkspaceOwnershipById } from "easy/plugin-sdk/easy-projects-scope";
import {
  resolveEffectiveContextSources,
  type ContextProjectRelation,
  type ContextSourceSelection,
  type EffectiveContextProjectScope,
  type EffectiveContextSources,
} from "easy/plugin-sdk/easy-knowledge";
import {
  getFoldSource,
  listFoldSourceProjectLinks,
} from "easy/plugin-sdk/context-sources";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_FTS5_TIMEOUT_MS = 5000;
const DEFAULT_SESSION_RESULTS_PER_CHAT = 2;
const MAX_SESSION_RESULTS_PER_CHAT = 4;
/**
 * Fold per-source execution deadline, measured AFTER admission by the
 * per-endpoint gate (see fold-client / request-gate). Post-admission, a
 * gated search competes with at most gate-width-1 others, so 3500ms covers
 * the realistic worst case; the old 2000ms was measured across queue wait
 * and manufactured spurious timeouts under fan-out.
 */
const DEFAULT_FOLD_TIMEOUT_MS = 3500;
/**
 * Max dynamic (Fold) sources one search fans out to, and the ceiling on a
 * project's standalone connections through this tool. Every Fold source is one remote request per query
 * per call against a ~0.2-CPU container; 8 sources x 2 queries = 16 remote
 * sub-searches is already generous against the skill's own 3-5 guidance.
 * Pinned `sources:[...]` beyond this fail fast; project-resolved lists are
 * trimmed by priority with a warning (resource links union in at search time,
 * outside the agent's control -- erroring mid-task would teach
 * retry-thrash, not source hygiene).
 */
export const MAX_SEARCH_SOURCES = 8;
const DEFAULT_FTS5_LIMIT = 5;
const DEFAULT_SKILLS_LIMIT = 3;
const DEFAULT_FLOWS_LIMIT = 2;
const DEFAULT_TRIGGERS_LIMIT = 2;
const DEFAULT_FOLD_LIMIT = 5;
const DEFAULT_TOOLS_LIMIT = 2;
// Keep template hits a light garnish on regular searches -- the Forge
// matching flow explicitly asks for more (providers.forge_templates 10-20,
// verbose + relaxed).
const DEFAULT_FORGE_TEMPLATES_LIMIT = 3;
// Existing-team-agent hits: capped and overridable like every other provider
// so a regular search can dial them down or off (providers.agents:0). Both
// this and forge_templates default to <=5 to keep regular results low-noise --
// only genuinely-scored matches surface (the primary-field gate stays on).
const DEFAULT_AGENTS_LIMIT = 5;

/** How many results to fetch from Fold before banding trims them */
const FOLD_RAW_FETCH = 10;
/** Score gap that starts a new band (e.g. 0.05 = 5% cosine distance) */
const FOLD_BAND_WIDTH = 0.05;
/** Hard ceiling per source even if banding wants more */
const FOLD_HARD_CEILING = 10;
/** Weak semantic-only rows are fallback recall, not an unlimited result class. */
const FOLD_RESULT_TARGET = 10;
const FOLD_WEAK_RESULT_LIMIT = 5;
const FOLD_STRONG_SCORE = 0.70;
const FOLD_SNIPPET_LENGTH = 440;
/**
 * How many grouped same-file sections to list under a hit. Each is just a
 * pointer (line range + score), not a full snippet, so it's cheap -- show all
 * the server gives us (it caps related_sections at 5).
 */
const FOLD_SECTIONS_SHOWN = 5;

/**
 * Per-call admission budget for the remote (gated) providers: a sub-search
 * not admitted to its backend gate within this window is shed and reported
 * as "skipped (search backend at capacity)" -- distinct from a timeout --
 * so a pile-up degrades to partial results instead of a wall of blind
 * timeout errors. CONTEXT_SEARCH_BUDGET_MS overrides; 0 disables shedding.
 */
function searchCallBudgetMs(): number | undefined {
  // gateWidthFromEnv's "<= 0 -> unbounded" sentinel maps to "no deadline" here.
  const v = gateWidthFromEnv("CONTEXT_SEARCH_BUDGET_MS", 12_000);
  return Number.isFinite(v) ? v : undefined;
}

const ALL_FTS5_TYPES = [
  "job",
  "task",
  "session",
  "session_message",
  "compaction_report",
  "workspace_file",
  "agent",
  "skill",
];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ContextSearchParams = {
  query?: string;
  query2?: string;
  keywords?: string;
  sources?: string[];
  limit?: number;
  timeout?: number;
  types?: string[];
  after?: string;
  before?: string;
  providers?: {
    fold?: number;
    fts5?: number;
    skills?: number;
    flows?: number;
    triggers?: number;
    tools?: number;
    forge_templates?: number;
    agents?: number;
  };
  /** Expand forge_templates hits to their full catalogue section (description,
   *  strengths, capabilities, will-nots, skills) instead of a one-line snippet.
   *  The Forge matching flow sets this; regular searches stay compact. */
  verbose?: boolean;
  /** Include low-level diagnostic metadata in text output. Structured hits
   *  retain the same fields regardless. */
  detail?: boolean;
  /** Loosen forge_templates matching (waive the primary-field gate) so weaker
   *  matches surface. The Forge matching flow sets this; regular searches
   *  stay strict -- no match means no result. */
  relaxed?: boolean;
  action?: "sources" | "sync" | "set_defaults" | "add_defaults" | "remove_defaults";
  sourceIds?: string[];
};

type UnifiedResult = {
  provider: string;
  type?: string;
  score?: number;
  path: string;
  snippet: string;
  /** Raw file path + line span for structured consumers (fold hits only).
   *  `path` embeds the range as a `:start-end` suffix for the text output;
   *  these fields carry the same facts without string parsing -- a numeric
   *  tail on an FTS5 path (`job:1234`) must never be misread as a line. */
  filePath?: string;
  lineStart?: number;
  lineEnd?: number;
  /**
   * Extra sections of the SAME file that also matched, grouped by Fold under
   * this (best) hit (server >= 0.5.24). Carried through so the agent sees a
   * file matched in several places and can read each span directly, rather
   * than us collapsing them to one line. Each entry is a line range + score,
   * plus a short snippet so the agent can pick the right span before reading.
   */
  sections?: Array<{ range: string; score?: number; snippet?: string }>;
  /** Zero-based query buckets which produced this canonical result. Scores
   * stay per query because one merged row may rank differently by angle. */
  queryMatches?: Array<{ angle: number; score?: number }>;
  /** Structured coordinates for FTS session-family hits. Text output groups
   * these by the canonical session key instead of making agents parse the
   * human citation form. */
  session?: SessionSearchLocator;
};

type SessionSearchLocator = {
  sessionKey: string;
  sessionTitle?: string;
  agentId?: string;
  role?: string;
  entryId?: string;
  entryTs?: number;
  seq?: number;
  lineage?: string;
  turnNo?: number;
};

export type ProjectContextSearchScope = ProjectSearchMembership & {
  projectId: string;
  flows: Set<string>;
  memories: Set<string>;
  foldSourceIds: string[];
  memoryRelations: Map<string, ContextProjectRelation>;
  memoryPolicies: ReturnType<typeof memorySystemScopePoliciesFromConnections>;
  workspaceRelations: Map<string, ContextProjectRelation>;
  workspaceConnections: NonNullable<ContextSourceProjectResourceScope["workspaceConnections"]>;
  ownedWorkspaceIds: Set<string>;
};

/** Resource scope is always available, even when a session has no project.
 * Project-only edges then fail closed, whilst global resources and the
 * caller's canonical primary Memory/Workspace remain resolvable. */
export function buildContextSearchResourceScope(
  projectId?: string,
  agentId?: string,
  inheritedProjectIds: readonly string[] = [],
): ContextSourceProjectResourceScope {
  const inheritedIds = [...new Set(
    inheritedProjectIds
      .map((candidate) => candidate.trim())
      .filter((candidate) => candidate && candidate !== projectId),
  )];
  const inheritedSet = new Set(inheritedIds);
  const relationFor = (connectionProjectIds: readonly string[]): ContextProjectRelation | null => {
    if (projectId && connectionProjectIds.includes(projectId)) return "direct";
    return connectionProjectIds.some((candidate) => inheritedSet.has(candidate))
      ? "inherited"
      : null;
  };
  const memoryRelations = new Map<string, ContextProjectRelation>();
  let memoryPolicies: ReturnType<typeof resolveMemorySystemScopePolicies>;
  try {
    if (projectId) {
      const connections = resolveMemoryConnections({
        projectId,
        inheritedProjectIds: inheritedIds,
      });
      memoryPolicies = memorySystemScopePoliciesFromConnections(connections);
      for (const connection of connections) {
        const relation = relationFor(connection.projectIds);
        if (relation) memoryRelations.set(connection.memoryId, relation);
      }
    } else {
      memoryPolicies = resolveMemorySystemScopePolicies();
    }
  } catch {
    memoryPolicies = new Map();
  }

  const workspaceRelations = new Map<string, ContextProjectRelation>();
  let workspaceConnectionList: ResolvedEntityLink[] = [];
  try {
    if (projectId) {
      workspaceConnectionList = resolveEntityLinks({
        projectId,
        inheritedProjectIds: inheritedIds,
        entityType: "workspace",
      });
    } else {
      workspaceConnectionList = listGlobalLinks("workspace").map((link) => ({
        entityType: "workspace",
        entityId: link.entityId,
        access: link.access,
        projectAccess: null,
        globalAccess: link.access,
        projectIds: [],
        global: true,
      }));
    }
    if (workspaceConnectionList.length > 0) {
      const ownershipById = projectWorkspaceOwnershipById();
      workspaceConnectionList = workspaceConnectionList.filter(
        (connection) => ownershipById.get(connection.entityId)?.standalone === true,
      );
    }
    for (const connection of workspaceConnectionList) {
      const relation = relationFor(connection.projectIds);
      if (relation) workspaceRelations.set(connection.entityId, relation);
    }
  } catch {
    workspaceConnectionList = [];
  }

  const ownedWorkspaceIds = new Set<string>();
  if (agentId) {
    try {
      const ownWorkspaceId = getAgentWorkspaceIdSync(agentId);
      if (ownWorkspaceId) ownedWorkspaceIds.add(ownWorkspaceId);
    } catch {
      // Missing workspace state does not widen access to any other Workspace.
    }
  }

  return {
    memoryRelations,
    memoryPolicies,
    workspaceRelations,
    workspaceConnections: new Map(
      workspaceConnectionList.map((connection) => [connection.entityId, connection]),
    ),
    ownedWorkspaceIds,
  };
}

/** Resolve the current chat's project once, then reuse the same membership
 * snapshot across every entity-backed provider in a context_search call. */
export function buildProjectContextSearchScope(
  projectId: string,
  agentId?: string,
  inheritedProjectIds: readonly string[] = [],
): ProjectContextSearchScope {
  const agents = projectMembershipSet(projectId, "agent");
  const resourceScope = buildContextSearchResourceScope(projectId, agentId, inheritedProjectIds);
  const memories = new Set(resourceScope.memoryPolicies?.keys() ?? []);
  const workspaces = new Set(resourceScope.workspaceConnections?.keys() ?? []);
  for (const workspaceId of resourceScope.ownedWorkspaceIds ?? []) workspaces.add(workspaceId);

  return {
    projectId,
    agents,
    workspaces,
    jobs: projectMembershipSet(projectId, "job"),
    sessions: sessionIndexProjectMembershipSet(projectId),
    flows: projectMembershipSet(projectId, "flow"),
    memories,
    foldSourceIds: getProjectSourceIds(projectId),
    memoryRelations: new Map(resourceScope.memoryRelations),
    memoryPolicies: new Map(resourceScope.memoryPolicies ?? []),
    workspaceRelations: new Map(resourceScope.workspaceRelations),
    workspaceConnections: new Map(resourceScope.workspaceConnections ?? []),
    ownedWorkspaceIds: new Set(resourceScope.ownedWorkspaceIds ?? []),
  };
}

function contextSourceResourceScope(
  projectScope: ProjectContextSearchScope,
): ContextSourceProjectResourceScope {
  return {
    memoryRelations: projectScope.memoryRelations,
    memoryPolicies: projectScope.memoryPolicies,
    workspaceRelations: projectScope.workspaceRelations,
    workspaceConnections: projectScope.workspaceConnections,
    ownedWorkspaceIds: projectScope.ownedWorkspaceIds,
  };
}

/**
 * Build one source-policy snapshot from central project APIs, then resolve it
 * with the pure policy. Callers which already know effective ancestor project
 * IDs can pass them to buildProjectContextSearchScope; no inherited edge is
 * persisted.
 */
export function resolveContextSearchSources(
  agentId: string,
  sources: readonly ContextSource[],
  projectScope: ProjectContextSearchScope | undefined,
  selection: ContextSourceSelection,
  resourceSnapshot?: ContextSourceResourceSnapshot,
): EffectiveContextSources {
  const resourceBindings = resourceSnapshot ?? getContextSourceResourceBindings(
    agentId,
    projectScope
      ? contextSourceResourceScope(projectScope)
      : buildContextSearchResourceScope(undefined, agentId),
    [...sources],
  );
  const effectiveProjectScope: EffectiveContextProjectScope | undefined = projectScope
    ? {
        projectId: projectScope.projectId,
        projectSources: projectScope.foldSourceIds.map((sourceId) => ({
          sourceId,
          relation: "direct",
        })),
      }
    : undefined;
  return resolveEffectiveContextSources({
    sources,
    projectScope: effectiveProjectScope,
    memoryBindings: resourceBindings.memories,
    workspaceBindings: resourceBindings.workspaces,
    selection,
  });
}

export function projectScopeIncludesFlow(
  scope: ProjectContextSearchScope,
  workspaceId: string | undefined,
  flowName: string,
): boolean {
  return typeof workspaceId === "string" &&
    scope.flows.has(flowProjectEntityId(workspaceId, flowName));
}

export function projectScopeIncludesRuntimeHit(
  scope: ProjectContextSearchScope,
  hit: FlowRuntimeHit,
): boolean {
  if (hit.kind === "provider") return scope.workspaces.has(hit.workspaceId);
  return projectScopeIncludesFlow(scope, hit.workspaceId, hit.flowName);
}

/** Remove lower-scope indexed skills shadowed by the active project's catalogue. */
export function filterProjectSkillShadows(
  hits: Array<Record<string, unknown>>,
  projectSkillNames?: ReadonlySet<string>,
): Array<Record<string, unknown>> {
  if (!projectSkillNames?.size) return hits;
  return hits.filter((hit) =>
    hit.type !== "skill" || !projectSkillNames.has(String(hit.skill_key ?? "")));
}

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

export function createContextSearchTool(
  agentId: string,
  workspaceDir?: string,
  sessionKey?: string,
) {
  return {
    name: "context_search",
    label: "Context Search",
    description:
      "Default discovery search across Fold, project-scoped indexed content, skills, tools, Flowdown and Forge templates. Results are grouped by provider and carry the path or identifier for the next read or call; skill rows include their full descriptions and are load candidates only when relevant. Dynamic semantic sources follow the current project, explicit global connections, legacy direct Memory grants, the caller's primary Memory, and Fold-bound Workspaces.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Natural language query for semantic/vector search (Fold). If keywords is omitted, also used for keyword backends.",
        },
        query2: {
          type: "string",
          description:
            "Optional second query from a GENUINELY DIFFERENT angle. Highest-value use: concrete task + meta/catalogue (\"upload telegram voice note and transcribe\" + \"skill for channel file handling\") -- hits live skill/tool/flow catalogues directly. Also: literal-vs-symptom, implementation-vs-concept, your-phrasing-vs-operator-phrasing. Skip when the first query is the only obvious framing -- do NOT add a paraphrase.",
        },
        keywords: {
          type: "string",
          description:
            "Keywords for text search (FTS5, skills, flows). If omitted, falls back to query. If provided without query, semantic sources are skipped.",
        },
        sources: {
          type: "array",
          items: { type: "string" },
          description:
            "Dynamic source IDs to search (e.g. [\"fold:agency-agent\"]). Narrows this call to available sources within project, Memory and Workspace access; it never widens access. Max 8 -- more fails fast.",
        },
        limit: {
          type: "number",
          description:
            "Top-level result cap across all providers. A matching chat counts as one result and starts " +
            "with its best two message matches; unused capacity can expand chat groups to four matches.",
        },
        timeout: {
          type: "number",
          description:
            "Override all provider timeouts in ms. Defaults: 2000 (in-process providers), 3500 (Fold sources), 5000 (fts5). Fold/fts5 deadlines are measured after backend admission, not queue wait.",
        },
        types: {
          type: "array",
          items: { type: "string" },
          description:
            'FTS5 document types to search. Default: all. Options: "job", "task", "session", "session_message", "compaction_report", "workspace_file", "agent", "skill".',
        },
        after: {
          type: "string",
          description:
            "ISO date, e.g. \"2026-04-01\" (a full RFC 3339 datetime also works). Only return timestamped FTS5 and Fold results on or after this date; a bare date is read as 00:00 UTC, so the named day is included. Catalogue providers without timestamps are skipped.",
        },
        before: {
          type: "string",
          description:
            "ISO date, e.g. \"2026-04-01\" (a full RFC 3339 datetime also works). Only return timestamped FTS5 and Fold results before this date; a bare date is read as 00:00 UTC, so the named day onward is excluded. Catalogue providers without timestamps are skipped.",
        },
        providers: {
          type: "object",
          properties: {
            fold: {
              type: "number",
              description: "Max results per Fold source (0 = skip). Default: 3.",
            },
            fts5: {
              type: "number",
              description:
                "Max top-level FTS5 results (0 = skip). A session chat group counts as one. Default: 5.",
            },
            skills: {
              type: "number",
              description: "Max skill results (0 = skip). Default: 3.",
            },
            flows: {
              type: "number",
              description: "Max Flowdown flow results (0 = skip). Default: 2. Workspace-local only.",
            },
            triggers: {
              type: "number",
              description:
                "Max Flowdown runtime hits (registered event providers + trigger subscriptions) (0 = skip). Default: 2.",
            },
            tools: {
              type: "number",
              description: "Max agent-tool matches (0 = skip). Default: 2.",
            },
            forge_templates: {
              type: "number",
              description:
                "Max Forge gallery template results (0 = skip). Default: 3. " +
                "The Forge matching flow asks for 10-20 together with verbose + relaxed.",
            },
            agents: {
              type: "number",
              description:
                "Max existing-team-agent matches (0 = skip). Default: 5. " +
                "Dial down or set 0 to cut agent-suggestion noise from a regular search.",
            },
          },
          description: "Per-provider result limit overrides.",
        },
        verbose: {
          type: "boolean",
          description:
            "Expand each forge_templates hit to its full catalogue section (description, strengths, " +
            "capabilities, will-nots, skills) instead of a one-line snippet. Use when matching an operator's " +
            "intent to agent templates (the Forge flow); leave off for regular searches.",
        },
        detail: {
          type: "boolean",
          description:
            "Include low-level diagnostic metadata such as session transcript lineage. " +
            "Leave off for normal discovery and transcript inspection.",
        },
        relaxed: {
          type: "boolean",
          description:
            "Loosen forge_templates matching so weaker (secondary-field / synonym-only) matches surface. " +
            "Use with `verbose` in the Forge matching flow; regular searches stay strict.",
        },
        action: {
          type: "string",
          enum: ["sources", "sync", "set_defaults", "add_defaults", "remove_defaults"],
          description:
            "Current-project custom standalone Fold-source management. sources lists only explicitly added custom sources; Memory Space, Workspace and discovered catalogue sources are excluded. sync re-discovers Fold sources. Legacy aliases set_defaults/add_defaults/remove_defaults replace/add/remove custom standalone connections for the current project.",
        },
        sourceIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Explicitly added custom standalone Fold-source IDs for current-project set_defaults / add_defaults / remove_defaults. Resource-derived and discovered non-custom IDs are rejected.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const p = params as ContextSearchParams;
      try {
        // context_search is not reachable by sandboxed agents -- they are
        // restricted to a `sandbox_`-prefixed toolset (which excludes this
        // tool) and use the dedicated sandbox_search / sandbox_skills_* tools
        // instead. No in-tool sandbox clamp is needed here.

        const projectId = sessionKey ? getSessionProjectId(sessionKey) : undefined;

        // Management actions
        if (p.action === "sources") return handleSources(agentId, projectId);
        if (p.action === "sync") return handleSync(agentId, projectId);
        if (p.action === "set_defaults")
          return handleSetDefaults(agentId, projectId, p.sourceIds ?? []);
        if (p.action === "add_defaults")
          return handleAddDefaults(agentId, projectId, p.sourceIds ?? []);
        if (p.action === "remove_defaults")
          return handleRemoveDefaults(agentId, projectId, p.sourceIds ?? []);

        // Search mode -- need at least query or keywords
        if (!p.query && !p.keywords) {
          return handleSources(agentId, projectId);
        }

        return handleSearch(
          agentId,
          p,
          workspaceDir,
          projectId,
          { kind: "agent" },
        );
      } catch (error) {
        return formatError((error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Management actions
// ---------------------------------------------------------------------------

// Cross-reference appended to the sources / sync output. Agents reach for
// `context_search` source management when asked to change "their searches", but
// memory SYSTEMS are a separate registry with their own ACLs. Without this
// pointer an agent that can't find a memory space here wrongly concludes it
// "doesn't exist" (observed with rhea hunting for an operator KB she couldn't read).
const MEMORY_SYSTEMS_HINT =
  "\nMemory systems are SEPARATE from these Fold sources. Looking for a memory space / " +
  "knowledge base? `memory_system_list` lists every registered Memory Space. Shared Memory Spaces " +
  "follow project or explicit global scope, while an agent's primary Memory Space follows its owner. " +
  "Use `context_connections` to inspect or change project knowledge; do not create per-agent search subscriptions.";

function buildProjectSourceManagementSnapshot(agentId: string, projectId: string) {
  const sources = listSources();
  const resourceSourceIds = getContextSourceResourceSourceIds(sources);
  const customSources = sources.filter(
    (source) => source.isManual === true && !resourceSourceIds.has(source.id),
  );
  const customSourceIds = new Set(customSources.map((source) => source.id));
  const projectScope = buildProjectContextSearchScope(projectId, agentId);
  const visible = resolveContextSearchSources(agentId, customSources, projectScope, {
    kind: "management-visible",
  });
  const visibleIds = new Set(visible.allowedSourceIds);
  return {
    sources,
    resourceSourceIds,
    customSourceIds,
    projectScope,
    visible,
    visibleIds,
    selectedSourceIds: projectScope.foldSourceIds.filter((id) => visibleIds.has(id)),
  };
}

async function handleSources(agentId: string, projectId?: string): Promise<string> {
  if (!projectId) return formatError("current project is required for source management");
  await ensureSourcesSynced();
  const { sources, visible, visibleIds, selectedSourceIds } =
    buildProjectSourceManagementSnapshot(agentId, projectId);
  const selected = new Set(selectedSourceIds);
  const ownership = buildSourceAgentIndex();
  const ownSourceId = getAgentOwnFoldSourceId(agentId);

  const lines: string[] = [];
  lines.push(
    `context_search: project sources | ${visible.allowedSourceIds.length} visible | ${selected.size}/${MAX_SEARCH_SOURCES} connected`,
  );
  lines.push("");
  lines.push("Built-in (always active):");
  lines.push(
    "  fts5      | Full-text keyword search: jobs, tasks, sessions, messages, compaction histories, files, agents, skills",
  );
  lines.push(
    "              Types: job, task, session, session_message, compaction_report, workspace_file, agent, skill",
  );
  lines.push(
    "  skills    | Stemmed skill matching by capability description",
  );
  lines.push(
    "  flows     | Stemmed Flowdown flow matching (workspace-local FLOW.md source files)",
  );
  lines.push(
    "  triggers  | Stemmed Flowdown runtime matching: registered event providers + trigger subscriptions",
  );
  lines.push(
    "  forge_templates | Token-match over the Forge gallery catalogue (bundled agent packs)",
  );
  lines.push(
    "  agents    | Live agent profile matching (existing team agents)",
  );
  lines.push("");
  lines.push("Custom standalone Fold sources (semantic/vector):");

  const visibleSources = sources.filter((source) => visibleIds.has(source.id));
  if (visibleSources.length === 0) {
    lines.push("  (none added -- use fold_sources to add a custom standalone source)");
  } else {
    for (const s of visibleSources) {
      const marker = selected.has(s.id) ? "* " : "  ";
      const desc = s.description ? ` -- ${s.description}` : "";
      const tags = describeSourceTags(s.id, ownSourceId, ownership);
      lines.push(`  ${marker}${s.id}  | ${s.name}${desc}${tags}`);
    }
    lines.push("");
    lines.push("Markers: * = connected to this project, (yours) = your agent-workspace's Fold project");
  }

  lines.push("");
  lines.push("Configure custom standalone Fold connections for this project (legacy action names):");
  lines.push('  set_defaults    -- replace connections -> { action: "set_defaults", sourceIds: ["fold:..."] }');
  lines.push('  add_defaults    -- append connections  -> { action: "add_defaults", sourceIds: ["fold:..."] }');
  lines.push('  remove_defaults -- drop connections    -> { action: "remove_defaults", sourceIds: ["fold:..."] }');
  lines.push(MEMORY_SYSTEMS_HINT);

  return lines.join("\n");
}

function describeSourceTags(
  sourceId: string,
  ownSourceId: string | null,
  ownership: Map<string, { agentId: string; workspaceName: string }>,
): string {
  if (sourceId === ownSourceId) return "  (yours)";
  const owner = ownership.get(sourceId);
  if (owner) return `  (agent: ${owner.agentId})`;
  return "";
}

async function handleSync(agentId: string, projectId?: string): Promise<string> {
  if (!projectId) return formatError("current project is required for source management");
  const { synced } = await syncSources();
  const listing = await handleSources(agentId, projectId);
  return `context_search: sync complete | ${synced} sources synced\n\n${listing}`;
}

async function handleSetDefaults(
  agentId: string,
  projectId: string | undefined,
  sourceIds: string[],
): Promise<string> {
  if (!projectId) return formatError("current project is required for source management");
  if (sourceIds.length === 0) {
    return "context_search: error | sourceIds must be a non-empty array";
  }
  if (sourceIds.length > MAX_SEARCH_SOURCES) {
    return formatError(
      `too many sources: ${sourceIds.length} requested, max ${MAX_SEARCH_SOURCES} project connections. ` +
        `Every fold source is one remote request per query per call -- pick the ones that matter, ` +
        `and pin sources:[...] per call for one-off wide searches.`,
    );
  }

  const validation = await validateProjectSourceIds(agentId, projectId, sourceIds);
  if (validation) return validation;

  setProjectSources(projectId, sourceIds);
  return formatProjectSourcesSummary(agentId, projectId, "project connections saved", sourceIds);
}

async function handleAddDefaults(
  agentId: string,
  projectId: string | undefined,
  sourceIds: string[],
): Promise<string> {
  if (!projectId) return formatError("current project is required for source management");
  if (sourceIds.length === 0) {
    return "context_search: error | sourceIds must be a non-empty array";
  }

  const validation = await validateProjectSourceIds(agentId, projectId, sourceIds);
  if (validation) return validation;

  const before = new Set(
    buildProjectSourceManagementSnapshot(agentId, projectId).selectedSourceIds,
  );
  const union = new Set([...before, ...sourceIds]);
  if (union.size > MAX_SEARCH_SOURCES) {
    return formatError(
      `too many sources: adding these would make ${union.size} project connections (max ${MAX_SEARCH_SOURCES}). ` +
        `Current: ${[...before].join(", ") || "(none)"}. ` +
        `remove_defaults first, or pin sources:[...] per call for one-off searches.`,
    );
  }
  const after = [...union];
  // Replacing from the filtered management snapshot also clears any stale
  // resource-derived direct edges left by an older build.
  setProjectSources(projectId, after);
  const added = sourceIds.filter((id) => !before.has(id));
  const skipped = sourceIds.filter((id) => before.has(id));

  const heading =
    added.length === 0
      ? `project connections unchanged | ${after.length} selected (all requested already connected)`
      : `project connections updated | added ${added.length} | ${after.length} selected`;
  const note = skipped.length > 0 ? ` (already present: ${skipped.join(", ")})` : "";
  return formatProjectSourcesSummary(agentId, projectId, `${heading}${note}`, after);
}

async function handleRemoveDefaults(
  agentId: string,
  projectId: string | undefined,
  sourceIds: string[],
): Promise<string> {
  if (!projectId) return formatError("current project is required for source management");
  if (sourceIds.length === 0) {
    return "context_search: error | sourceIds must be a non-empty array";
  }

  const validation = await validateProjectSourceIds(agentId, projectId, sourceIds);
  if (validation) return validation;

  const before = new Set(
    buildProjectSourceManagementSnapshot(agentId, projectId).selectedSourceIds,
  );
  const removed = sourceIds.filter((id) => before.has(id));
  const after = [...before].filter((id) => !sourceIds.includes(id));
  setProjectSources(projectId, after);

  const heading =
    removed.length === 0
      ? `project connections unchanged | ${after.length} selected (none were connected)`
      : `project connections updated | removed ${removed.length} | ${after.length} selected`;
  return formatProjectSourcesSummary(agentId, projectId, heading, after);
}

async function validateProjectSourceIds(
  agentId: string,
  projectId: string,
  sourceIds: string[],
): Promise<string | null> {
  await ensureSourcesSynced();
  const snapshot = buildProjectSourceManagementSnapshot(agentId, projectId);
  const sourceById = new Map(snapshot.sources.map((source) => [source.id, source]));
  const rejected = sourceIds.flatMap((sourceId) => {
    const source = sourceById.get(sourceId);
    if (!source) return [`${sourceId} (unknown source)`];
    if (snapshot.resourceSourceIds.has(sourceId)) {
      return [
        `${sourceId} (resource-derived sources are managed through project Memory Space/Workspace links)`,
      ];
    }
    if (!snapshot.customSourceIds.has(sourceId)) {
      return [`${sourceId} (not an explicitly added custom standalone Fold source)`];
    }
    return [];
  });
  return rejected.length > 0
    ? formatError(`sources are unavailable for this project: ${rejected.join(", ")}`)
    : null;
}

/**
 * Name the two Projects a cross-project rejection is actually about. The flat
 * "outside the current project" text sent the 2026-08-16 shakedown
 * investigation chasing a broken recall path: a Memory Space created with an
 * explicit project_id from a chat sitting in another Project recalled nothing,
 * and the refusal named neither Project nor a route. Mirrors
 * describeInaccessibleWorkspace (workspace-access.ts); the access decision is
 * unchanged, only the wording. Naming the owning Project confirms the
 * resource's existence to a caller who cannot search it, the same deliberate
 * trade as the Workspace refusal on a single-operator platform.
 */
function describeOutOfProjectRejection(
  entry: EffectiveContextSources["rejected"][number],
  context: { projectId?: string; snapshot?: ContextSourceResourceSnapshot },
): string | null {
  const memory = entry.reason === "memory_not_in_project";
  const entityId = memory
    ? context.snapshot?.memories.find((binding) => binding.sourceId === entry.sourceId)?.memoryId
    : context.snapshot?.workspaces.find((binding) => binding.sourceId === entry.sourceId)?.workspaceId;
  if (!entityId) return null;
  try {
    const kind = memory ? "Memory Space" : "Workspace";
    const owners = listProjectsForEntity(memory ? "memory" : "workspace", entityId);
    const currentProject = context.projectId ? getProject(context.projectId) : null;
    const here = currentProject
      ? `this chat is in project "${currentProject.name}"`
      : "this chat has no project";
    const owns = owners.length === 0
      ? `backing ${kind} '${entityId}' is linked to no project`
      : `backing ${kind} '${entityId}' belongs to project ${owners.map((project) => `"${project.name}"`).join(", ")}`;
    return `${owns}; ${here}. Switch with project_current, or search from a chat in that project.`;
  } catch {
    return null;
  }
}

/**
 * Name the Projects an ordinary Fold source IS connected to when a chat in a
 * different Project selects it. This is the 2026-08-23 sibling of the Memory
 * Space finding above: the flat "not connected to the current project" told
 * the operator's agent nothing, because the source WAS connected -- to three
 * Projects the agent belongs to (Home, Easy, Mai development testing) -- while
 * the chat had fallen open to Default Project with no session_projects row. The
 * agent could not see the mismatch and wrote a false "platform bug" memory.
 *
 * Same deliberate trade as describeOutOfProjectRejection: the access decision
 * is unchanged, only the wording. Confirming an ordinary source's existence to
 * a caller who cannot search it is acceptable on a single-operator platform,
 * and naming the owning Projects plus a route is what turns an unactionable
 * refusal into a fixable one.
 */
function describeUnconnectedSourceRejection(
  entry: EffectiveContextSources["rejected"][number],
  context: { projectId?: string },
): string | null {
  try {
    const source = getFoldSource(entry.sourceId);
    if (!source) return null;
    const currentProject = context.projectId ? getProject(context.projectId) : null;
    const here = currentProject
      ? `this chat is in project "${currentProject.name}"`
      : "this chat has no project";
    const owners = listFoldSourceProjectLinks(entry.sourceId)
      .map((link) => getProject(link.projectId)?.name)
      .filter((name): name is string => Boolean(name));
    if (owners.length === 0) {
      return `source "${source.name}" is registered but connected to no project; ${here}. `
        + "Connect it to this project to search it here";
    }
    const ownerText = owners.map((name) => `"${name}"`).join(", ");
    return `source "${source.name}" is connected to project ${ownerText}; ${here}. `
      + "Switch with project_current, or connect the source to this project";
  } catch {
    return null;
  }
}

function formatSourceRejections(
  heading: string,
  resolution: Pick<EffectiveContextSources, "rejected">,
  context?: { projectId?: string; snapshot?: ContextSourceResourceSnapshot },
): string {
  const reasonText: Record<EffectiveContextSources["rejected"][number]["reason"], string> = {
    unknown_source: "unknown source",
    unsupported_source_type: "unsupported source type",
    memory_not_in_project: "backing Memory Space is outside the current project",
    memory_auto_access_denied: "Memory Space is not enabled for automatic search",
    memory_read_access_denied: "no read access to the backing Memory Space",
    workspace_not_in_project: "backing Workspace is outside the current project",
    resource_source_derived: "resource-derived sources are managed through project Memory Space/Workspace links",
    source_not_connected_to_project: "ordinary source is not connected to the current project",
  };
  const details = resolution.rejected
    .map((entry) => {
      const crossProject =
        entry.reason === "memory_not_in_project" || entry.reason === "workspace_not_in_project";
      const described = crossProject && context
        ? describeOutOfProjectRejection(entry, context)
        : entry.reason === "source_not_connected_to_project" && context
          ? describeUnconnectedSourceRejection(entry, context)
          : null;
      const text = described ?? reasonText[entry.reason];
      return `${entry.sourceId} (${text})`;
    })
    .join(", ");
  return formatError(`${heading}: ${details}`);
}

function formatProjectSourcesSummary(
  agentId: string,
  projectId: string,
  heading: string,
  sourceIds: string[],
): string {
  const ownership = buildSourceAgentIndex();
  const ownSourceId = getAgentOwnFoldSourceId(agentId);
  const { sources, visibleIds } = buildProjectSourceManagementSnapshot(agentId, projectId);

  const lines: string[] = [];
  lines.push(`context_search: ${heading}`);
  lines.push("");
  const visibleSourceIds = sourceIds.filter((id) => visibleIds.has(id));
  if (visibleSourceIds.length === 0) {
    lines.push("  (no custom standalone Fold sources connected to this project)");
    return lines.join("\n");
  }
  for (const id of visibleSourceIds) {
    const s = sources.find((source) => source.id === id);
    if (!s) continue;
    const desc = s.description ? ` -- ${s.description}` : "";
    const tags = describeSourceTags(s.id, ownSourceId, ownership);
    lines.push(`  * ${s.id}  | ${s.name}${desc}${tags}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export type ContextSearchCallerPolicy =
  | { kind: "agent" }
  | { kind: "operator_memory"; sourceId: string };

/** One structured hit from a search -- the same facts the text output carries,
 *  without consumers having to parse `path:12-40` strings back apart. Used by
 *  RPC callers (UI deep links); the agent tool keeps returning text only. */
export type ContextSearchHit = {
  provider: string;
  type?: string;
  path: string;
  file_path?: string;
  line_start?: number;
  line_end?: number;
  score?: number;
  snippet: string;
  sections?: Array<{ range: string; score?: number; snippet?: string }>;
  /** Sole bucket index in two-query mode, retained for compatibility. */
  angle?: number;
  /** Every bucket which produced this canonical hit. */
  angles?: number[];
  /** Scores supplied by scored providers, kept separate for each query. */
  query_scores?: Array<{ angle: number; score: number }>;
  session_key?: string;
  session_title?: string;
  agent_id?: string;
  message_role?: string;
  entry_id?: string;
  entry_ts?: number;
  seq?: number;
  lineage?: string;
  turn_no?: number;
};

function collectHits(results: UnifiedResult[], multi: boolean): ContextSearchHit[] {
  return results.map((r) => {
    const matches = r.queryMatches ?? [];
    const queryScores = matches.flatMap((match) =>
      match.score == null ? [] : [{ angle: match.angle, score: match.score }],
    );
    return {
      provider: r.provider,
      ...(r.type ? { type: r.type } : {}),
      path: r.path,
      ...(r.filePath ? { file_path: r.filePath } : {}),
      ...(r.lineStart != null ? { line_start: r.lineStart } : {}),
      ...(r.lineEnd != null ? { line_end: r.lineEnd } : {}),
      ...(r.score != null ? { score: r.score } : {}),
      snippet: r.snippet,
      ...(r.sections && r.sections.length > 0 ? { sections: r.sections } : {}),
      ...(multi && matches.length === 1 ? { angle: matches[0].angle } : {}),
      ...(multi && matches.length > 0 ? { angles: matches.map((match) => match.angle) } : {}),
      ...(multi && queryScores.length > 0 ? { query_scores: queryScores } : {}),
      ...(r.session
        ? {
            session_key: r.session.sessionKey,
            ...(r.session.sessionTitle ? { session_title: r.session.sessionTitle } : {}),
            ...(r.session.agentId ? { agent_id: r.session.agentId } : {}),
            ...(r.session.role ? { message_role: r.session.role } : {}),
            ...(r.session.entryId ? { entry_id: r.session.entryId } : {}),
            ...(r.session.entryTs !== undefined ? { entry_ts: r.session.entryTs } : {}),
            ...(r.session.seq !== undefined ? { seq: r.session.seq } : {}),
            ...(r.session.lineage ? { lineage: r.session.lineage } : {}),
            ...(r.session.turnNo !== undefined ? { turn_no: r.session.turnNo } : {}),
          }
        : {}),
    };
  });
}

export async function handleSearch(
  agentId: string,
  params: ContextSearchParams,
  workspaceDir?: string,
  projectId?: string,
  callerPolicy: ContextSearchCallerPolicy = { kind: "agent" },
): Promise<string> {
  return (await handleSearchWithHits(agentId, params, workspaceDir, projectId, callerPolicy)).text;
}

/** handleSearch plus the structured hits behind the text -- for RPC consumers
 *  that build links (Memories SearchTab). Same policy, same output text. */
export async function handleSearchWithHits(
  agentId: string,
  params: ContextSearchParams,
  workspaceDir?: string,
  projectId?: string,
  callerPolicy: ContextSearchCallerPolicy = { kind: "agent" },
): Promise<{ text: string; hits: ContextSearchHit[] }> {
  const startTime = performance.now();
  if (params.sources && params.sources.length > MAX_SEARCH_SOURCES) {
    return {
      text: formatError(
        `too many sources: ${params.sources.length} pinned, max ${MAX_SEARCH_SOURCES} -- split into two searches or trim the list`,
      ),
      hits: [],
    };
  }
  const registeredSources = listSources();
  const projectScope = projectId ? buildProjectContextSearchScope(projectId, agentId) : undefined;
  const resourceScope = projectScope
    ? contextSourceResourceScope(projectScope)
    : buildContextSearchResourceScope(undefined, agentId);
  const resourceSnapshot = getContextSourceResourceSnapshot(
    agentId,
    resourceScope,
    registeredSources,
  );

  // Two-query mode: when query2 is set, per-provider defaults halve so total
  // output stays roughly comparable to single-query mode. User-supplied
  // provider caps always win.
  const hasQuery2 = !!params.query2;
  const providerDefaults = hasQuery2
    ? { fts5: 3, skills: 2, tools: 1, flows: 1, triggers: 1, fold: 3, forge_templates: 2, agents: 2 }
    : {
        fts5: DEFAULT_FTS5_LIMIT,
        skills: DEFAULT_SKILLS_LIMIT,
        tools: DEFAULT_TOOLS_LIMIT,
        flows: DEFAULT_FLOWS_LIMIT,
        triggers: DEFAULT_TRIGGERS_LIMIT,
        fold: DEFAULT_FOLD_LIMIT,
        forge_templates: DEFAULT_FORGE_TEMPLATES_LIMIT,
        agents: DEFAULT_AGENTS_LIMIT,
      };

  const timeoutMs = params.timeout ?? DEFAULT_TIMEOUT_MS;
  const limits = {
    fts5: params.providers?.fts5 ?? providerDefaults.fts5,
    skills: params.providers?.skills ?? providerDefaults.skills,
    tools: params.providers?.tools ?? providerDefaults.tools,
    flows: params.providers?.flows ?? providerDefaults.flows,
    triggers: params.providers?.triggers ?? providerDefaults.triggers,
    fold: params.providers?.fold ?? providerDefaults.fold,
    forge_templates:
      params.providers?.forge_templates ?? providerDefaults.forge_templates,
    agents: params.providers?.agents ?? providerDefaults.agents,
  };

  // Time filters
  const after = params.after;
  const before = params.before;
  const hasTimeFilter = !!after || !!before;

  // Resolve FTS5 types
  const types = params.types ?? ALL_FTS5_TYPES;

  // Explicit `sources` only narrows the structurally available set. It never
  // bypasses project/global policy, primary ownership or legacy direct grants.
  let dynamicSourceIds: string[];
  if (callerPolicy.kind === "operator_memory") {
    const pinned = params.sources ?? [];
    if (pinned.length !== 1 || pinned[0] !== callerPolicy.sourceId) {
      return { text: formatError("operator memory search must pin its resolved Memory Space source"), hits: [] };
    }
    if (!getSource(callerPolicy.sourceId)) {
      return { text: formatError(`unknown source: ${callerPolicy.sourceId}`), hits: [] };
    }
    dynamicSourceIds = [callerPolicy.sourceId];
  } else {
    const resolution = resolveContextSearchSources(
      agentId,
      registeredSources,
      projectScope,
      params.sources
        ? { kind: "explicit", sourceIds: params.sources }
        : { kind: "automatic" },
      resourceSnapshot,
    );
    if (params.sources && resolution.rejected.length > 0) {
      // Return before any provider promise is constructed. A deliberate mixed
      // request must never degrade into a misleading partial search.
      return {
        text: formatSourceRejections("explicit sources are unavailable", resolution, {
          projectId,
          snapshot: resourceSnapshot,
        }),
        hits: [],
      };
    }
    dynamicSourceIds = resolution.allowedSourceIds;
  }
  const foldSources: ContextSource[] = [];
  for (const id of dynamicSourceIds) {
    const s = registeredSources.find((source) => source.id === id);
    if (s && s.type === "fold") foldSources.push(s);
  }

  // Source-count ceiling. An explicitly pinned oversized list is the caller's
  // specific request -- fail fast before any promise is created. A
  // automatic project/resource list is trimmed instead: refusing a mid-task
  // search over state the agent may not control teaches retry-thrash, not hygiene.
  let trimmedSources: string[] = [];
  if (foldSources.length > MAX_SEARCH_SOURCES) {
    trimmedSources = foldSources.splice(MAX_SEARCH_SOURCES).map((s) => s.id);
  }
  const foldRootPathBySlug = new Map<string, string>();
  for (const source of foldSources) {
    const config = source.config as { rootPath?: string };
    const slug = foldSourceSlug(source);
    const rootPath = config.rootPath?.trim();
    if (slug && rootPath) foldRootPathBySlug.set(slug, rootPath);
  }

  const agentRole = resolveAgentSkillRole(agentId) ?? undefined;
  const projectSkillNames = projectId
    ? new Set(
        (await listProjectSkills(projectId).catch(() => []))
          .filter((skill) => skill.library === "skills")
          .map((skill) => skill.name),
      )
    : undefined;

  // Resolve the agent's effective hint list once per call -- searchSkills
  // applies a small nudge to hinted skills so near-tie matches surface the
  // agent's own toolkit first. Cheap: getPromptConfigCached is cached.
  const hintedSkills = await resolveEffectiveHintedSkills(agentId, workspaceDir);
  if (projectId) {
    const projectConfig = await readProjectSkillsConfig(projectId).catch(() => null);
    for (const skillName of projectConfig?.hinted ?? []) hintedSkills.add(skillName);
  }

  // Track skipped providers for time filtering (shared across both queries)
  const skipped: string[] = [];
  if (hasTimeFilter) {
    if (limits.skills > 0) skipped.push("skills (no timestamp support)");
    if (limits.tools > 0) skipped.push("tools (no timestamp support)");
    if (limits.flows > 0 && workspaceDir) skipped.push("flows (no timestamp support)");
    if (limits.triggers > 0) skipped.push("triggers (no timestamp support)");
    if (limits.forge_templates > 0) skipped.push("forge_templates (no timestamp support)");
    if (limits.agents > 0) skipped.push("agents (no timestamp support)");
  }

  // Two query buckets: q1 always runs, q2 runs only when params.query2 is set.
  // Each bucket gets its own result/error set so output can group them under
  // Each bucket keeps its own dedup, interleave and cap so both framings get a
  // fair chance to surface. The final display then aggregates the buckets;
  // queryMatches retains convergence and per-angle scores without duplicate
  // rows.
  const buckets: Array<{
    query?: string;
    keywords?: string;
    results: UnifiedResult[];
    errors: string[];
  }> = [];

  type TaggedSearch = {
    bucketIdx: number;
    label: string;
    timeoutMs: number;
    /**
     * Remote providers (fold, fts5) enforce their own deadline through the
     * backend gate (post-admission abort) -- they are NOT wrapped in the
     * wall-clock withTimeout race, which would count queue wait against the
     * deadline and leak the request it abandons.
     */
    gated?: boolean;
    promise: Promise<UnifiedResult[]>;
  };
  const searches: TaggedSearch[] = [];
  const admitWithinMs = searchCallBudgetMs();

  const queryInputs: Array<{ query?: string; keywords: string }> = [
    { query: params.query, keywords: params.keywords ?? params.query ?? "" },
  ];
  if (hasQuery2) {
    // query2 is a natural-language angle; reuse it for keyword backends too,
    // mirroring the query -> keywords fallback for query1.
    queryInputs.push({ query: params.query2, keywords: params.query2! });
  }

  for (let idx = 0; idx < queryInputs.length; idx++) {
    const { query, keywords } = queryInputs[idx];
    buckets.push({ query, keywords, results: [], errors: [] });

    if (!query && !keywords) continue;

    if (limits.fts5 > 0 && keywords) {
      const fts5TimeoutMs = params.timeout ?? DEFAULT_FTS5_TIMEOUT_MS;
      searches.push({
        bucketIdx: idx,
        label: "fts5",
        timeoutMs: fts5TimeoutMs,
        gated: true,
        promise: searchFts5(
          keywords,
          types,
          limits.fts5,
          after,
          before,
          { timeoutMs: fts5TimeoutMs, admitWithinMs },
          projectScope,
          projectSkillNames,
        ),
      });
    }

    if (limits.skills > 0 && keywords && !hasTimeFilter) {
      searches.push({
        bucketIdx: idx,
        label: "skills",
        timeoutMs,
        promise: searchSkillsProvider(
          keywords,
          limits.skills,
          workspaceDir,
          agentRole,
          hintedSkills,
          projectId,
          agentId,
        ),
      });
    }

    if (limits.tools > 0 && keywords && !hasTimeFilter) {
      searches.push({
        bucketIdx: idx,
        label: "tools",
        timeoutMs,
        promise: searchToolsProvider(keywords, limits.tools),
      });
    }

    if (limits.flows > 0 && keywords && workspaceDir && !hasTimeFilter) {
      searches.push({
        bucketIdx: idx,
        label: "flows",
        timeoutMs,
        promise: searchFlowsProvider(keywords, limits.flows, workspaceDir, agentId, projectScope),
      });
    }

    if (limits.triggers > 0 && keywords && !hasTimeFilter) {
      searches.push({
        bucketIdx: idx,
        label: "triggers",
        timeoutMs,
        promise: searchTriggersProvider(keywords, limits.triggers, projectScope),
      });
    }

    if (limits.forge_templates > 0 && keywords && !hasTimeFilter) {
      searches.push({
        bucketIdx: idx,
        label: "forge_templates",
        timeoutMs,
        promise: searchForgeTemplatesProvider(keywords, limits.forge_templates, {
          verbose: params.verbose === true,
          relaxed: params.relaxed === true,
        }),
      });
    }

    if (limits.agents > 0 && keywords && !hasTimeFilter) {
      searches.push({
        bucketIdx: idx,
        label: "agents",
        timeoutMs,
        promise: searchAgentsProvider(keywords, limits.agents, projectScope),
      });
    }

    if (query && limits.fold > 0) {
      const foldTimeoutMs = params.timeout ?? DEFAULT_FOLD_TIMEOUT_MS;
      for (const source of foldSources) {
        searches.push({
          bucketIdx: idx,
          label: source.id,
          timeoutMs: foldTimeoutMs,
          gated: true,
          promise: searchFoldSource(source, query, limits.fold, after, before, {
            timeoutMs: foldTimeoutMs,
            admitWithinMs,
          }),
        });
      }
    }
  }

  // Single fan-out across all buckets' searches. Gated (remote) providers
  // enforce their own post-admission deadline; only in-process providers get
  // the wall-clock race.
  const settled = await Promise.allSettled(
    searches.map(({ promise, timeoutMs: providerTimeoutMs, gated }) =>
      gated ? promise : withTimeout(promise, providerTimeoutMs),
    ),
  );

  let backpressureSkips = 0;
  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i];
    const { bucketIdx, label } = searches[i];
    if (outcome.status === "fulfilled") {
      buckets[bucketIdx].results.push(...outcome.value);
    } else {
      const reason = outcome.reason;
      // Classify by error name, not instanceof: gate errors may cross bundle
      // copies, and an abort can surface as a DOMException (not an Error).
      const name = (reason as { name?: unknown } | null | undefined)?.name;
      if (name === "GateSkippedError") {
        backpressureSkips++;
        buckets[bucketIdx].errors.push(`[${label}] skipped (search backend at capacity)`);
      } else if (name === "TimeoutError" || name === "GateTimeoutError") {
        buckets[bucketIdx].errors.push(`[${label}] timed out (${searches[i].timeoutMs}ms)`);
      } else {
        const msg = reason instanceof Error ? reason.message : String(reason);
        buckets[bucketIdx].errors.push(`[${label}] error: ${msg}`);
      }
    }
  }

  // Per-bucket dedup + interleave + cap. Default total limit scales with
  // fold source count. When the caller PINS explicit provider caps (the Forge
  // matching flow sends forge_templates:20 with the rest 0), honour their SUM
  // so the round-robin interleave can't evict requested results and "ask for
  // 20" silently returns ~17. `agents` runs at its default when not pinned, so
  // add its effective limit as headroom in that case (avoids double-counting
  // when it IS pinned, since then it's already in the sum). Regular searches
  // (no explicit caps) keep the fold-scaled default.
  const explicitProviderCaps = Object.values(params.providers ?? {}).filter(
    (n): n is number => typeof n === "number" && Number.isFinite(n),
  );
  const explicitSum = explicitProviderCaps.reduce((a, b) => a + b, 0);
  const agentsHeadroom =
    params.providers?.agents === undefined ? limits.agents : 0;
  const perBucketLimit =
    params.limit ??
    Math.max(
      7 + foldSources.length * providerDefaults.fold,
      explicitProviderCaps.length > 0 ? explicitSum + agentsHeadroom : 0,
    );
  for (const b of buckets) {
    const deduped = deduplicateResults(b.results);
    b.results = allocateGroupedSessionResults(interleaveResults(deduped), perBucketLimit);
  }
  const aggregatedResults = hasQuery2
    ? aggregateQueryBuckets(buckets.map((bucket) => bucket.results))
    : (buckets[0]?.results ?? []);
  const results = capSessionResultsPerChat(filterFoldFallbackResults(aggregatedResults));

  const elapsed = Math.round(performance.now() - startTime);

  const text = formatResults({
    buckets,
    results,
    skipped,
    elapsed,
    agentId,
    backpressureSkips,
    trimmedSources,
    foldRootPathBySlug,
    memoryProvenanceByFoldSlug: resourceSnapshot.memoryProvenanceByFoldSlug,
    detail: params.detail === true,
  });
  return { text, hits: collectHits(results, hasQuery2) };
}

// ---------------------------------------------------------------------------
// Provider implementations
// ---------------------------------------------------------------------------

async function searchFts5(
  keywords: string,
  types: string[],
  limit: number,
  after?: string,
  before?: string,
  gateOpts?: GateRunOptions,
  projectScope?: ProjectContextSearchScope,
  projectSkillNames?: ReadonlySet<string>,
): Promise<UnifiedResult[]> {
  // Build filters
  const filterParts: string[] = [];
  if (types.length > 0 && types.length < ALL_FTS5_TYPES.length) {
    const typeClause = types.map((t) => `type = "${t}"`).join(" OR ");
    filterParts.push(types.length > 1 ? `(${typeClause})` : typeClause);
  }
  if (after) filterParts.push(`updated_at >= "${after}"`);
  if (before) filterParts.push(`updated_at <= "${before}"`);

  const filter = filterParts.length > 0 ? filterParts.join(" AND ") : undefined;

  const result: SearchQueryResult = await querySearchIndex(
    {
      q: keywords,
      filter,
      // The multiplier feeds the per-chat grouping below, not the project filter --
      // membership is pushed into the query so the ranking already runs inside the
      // authorised set.
      limit: Math.min(Math.max(limit * MAX_SESSION_RESULTS_PER_CHAT, limit), 200),
      ...(projectScope
        ? {
          membership: {
            sessions: [...projectScope.sessions],
            workspaces: [...projectScope.workspaces],
            jobs: [...projectScope.jobs],
            agents: [...projectScope.agents],
          },
        }
        : {}),
    },
    gateOpts,
  );

  const projectHits = projectScope
    ? filterSearchHitsForProject(result.hits, projectScope)
    : result.hits;
  const unshadowedHits = filterProjectSkillShadows(projectHits, projectSkillNames);

  const mappedHits = unshadowedHits
    .map((hit) => {
      const docType = (hit.type as string) ?? "";
      const path = buildFts5Path(hit, docType);
      const snippet = buildFts5Snippet(hit, docType);
      const session = buildFts5SessionLocator(hit, docType);

      // Skip results with no useful content
      if (!snippet) return null;

      return {
        provider: "fts5",
        type: docType,
        path,
        snippet,
        ...(session ? { session } : {}),
      } as UnifiedResult;
    })
    .filter((r): r is UnifiedResult => r !== null);

  return allocateGroupedSessionResults(mappedHits, limit);
}

async function searchSkillsProvider(
  keywords: string,
  limit: number,
  workspaceDir?: string,
  agentRole?: ReturnType<typeof resolveAgentSkillRole>,
  hintedSkills?: Set<string>,
  projectId?: string,
  agentId?: string,
): Promise<UnifiedResult[]> {
  const results = await searchSkills(
    keywords,
    limit,
    workspaceDir,
    agentRole ?? undefined,
    hintedSkills,
    { projectId, workspaceDir, agentId },
  );
  return results.map((s: SearchableSkill) => ({
    provider: "skills",
    path: formatSearchableSkillLocation(s),
    // Skill descriptions are the agent's signal for whether to load the skill --
    // truncating them mid-sentence drops the trigger criteria ("Load when X")
    // and forces a wasteful skills_load round-trip just to read what would
    // have decided the call. Show the full text; whitespace still collapsed.
    snippet: (s.description ?? "").replace(/\s+/g, " ").trim(),
  }));
}

/**
 * Toolset rows appended to the tools provider, capped at three.
 *
 * Named groups used to be listed in full in every base prompt. Searching for
 * them instead means the group has to be findable from the same query that
 * finds its members, so `searchToolsets` matches member tool names too.
 *
 * Three, and last in the bucket, because a toolset attaches EVERY schema it
 * holds. The snippet says so: the common case is one tool, and an agent that
 * loads a 20-tool group to call one of them has made the prompt worse, not
 * better.
 */
function toolsetResults(keywords: string): UnifiedResult[] {
  // Only when the base-prompt tables are hidden. While the toolsets table is
  // in every prompt, repeating the same groups in every search result is pure
  // duplication -- the agent already has the full list in front of it. These
  // rows exist to replace that table, not to sit alongside it.
  if (!arePromptCataloguesHidden()) return [];
  return searchToolsets(keywords, 3).map((set, i) => ({
    provider: "tools",
    type: "toolset",
    path: `tools_load({ toolsets: ["${set.id}"] })`,
    // The caveat rides the first row only. Repeating it under every group
    // triples its cost and reads as boilerplate, which is how instructions
    // get skimmed past.
    snippet:
      `TOOLSET ${set.id}, ${set.tools.length} tools -- ${truncate(set.description, 180)}` +
      (i === 0
        ? " (A toolset attaches every schema it holds. Need one tool? Load that tool by name instead.)"
        : ""),
  }));
}

async function searchToolsProvider(
  keywords: string,
  limit: number,
): Promise<UnifiedResult[]> {
  const results = searchTools(keywords, limit);
  return [
    ...results.map((t) => ({
      provider: "tools",
      type: t.source, // "plugin" | "openclaw"
      path: t.name,
      snippet: truncate(t.description, 200),
    })),
    ...toolsetResults(keywords),
  ];
}

async function searchFlowsProvider(
  keywords: string,
  limit: number,
  workspaceDir: string,
  agentId: string,
  projectScope?: ProjectContextSearchScope,
): Promise<UnifiedResult[]> {
  // Also search the default workspace's flows as a shared/global library.
  // Agent-local hits get a boost inside searchFlows().
  let globalWorkspacePath: string | undefined;
  let globalWorkspaceId: string | undefined;
  try {
    const defaultWs = await workspaceGetDefault();
    if (defaultWs?.localPath) globalWorkspacePath = defaultWs.localPath;
    if (defaultWs?.id) globalWorkspaceId = defaultWs.id;
  } catch {
    // best effort -- a missing default workspace just means no global flows
  }

  const agentWorkspaceId = getAgentWorkspaceIdSync(agentId) ?? undefined;

  const results = searchFlows(
    keywords,
    {
      agentWorkspacePath: workspaceDir,
      globalWorkspacePath,
      agentWorkspaceId,
      globalWorkspaceId,
    },
    limit,
  );

  return results
    .filter((flow) => !projectScope || projectScopeIncludesFlow(
      projectScope,
      flow.workspaceId,
      flow.name,
    ))
    .map((f: SearchableFlow) => {
    const scope = f.isAgentLocal ? "agent" : "global";
    // Direct-callable flows: surface the call signature in the path
    // so a consuming agent reading the result sees both the flow name
    // AND how to invoke it (no separate flow_describe round-trip just
    // to learn whether it's callable). See plugin/skills/flowdown-invoke
    // for the discover-then-call pattern.
    const callTag = f.entryPointSummary ? ` ▶${f.entryPointSummary}` : "";
    const wsTag = f.workspaceId ? `|ws:${f.workspaceId}` : "";
    const fallbackSnippet = f.entryPointSummary
      ? `direct-callable; use flow_runs_start({flowName, input}) or see flow_describe + flowdown-invoke`
      : `(flow with ${f.stepNames.length} steps; run via Flowdown v2 compile/accept/run)`;
    return {
      provider: "flows",
      type: "flow",
      path: `${f.name}${callTag} [${scope}${wsTag}] -> ${f.path}`,
      snippet: truncate(f.description || fallbackSnippet, 220),
    };
    });
}

async function searchTriggersProvider(
  keywords: string,
  limit: number,
  projectScope?: ProjectContextSearchScope,
): Promise<UnifiedResult[]> {
  const rawHits = await searchFlowRuntime(
    keywords,
    {},
    projectScope ? Math.min(Math.max(limit * 4, limit), 200) : limit,
  );
  const hits = rawHits.filter((hit) => {
    if (!projectScope) return true;
    return projectScopeIncludesRuntimeHit(projectScope, hit);
  }).slice(0, limit);
  return hits.map((h: FlowRuntimeHit) => {
    // Full workspaceId rather than an 8-char prefix -- agents reading the
    // hit often need it verbatim for follow-up calls (flow_describe,
    // flow_runs_start, provider lifecycle RPCs). The `*` sentinel for
    // workspace-agnostic providers is preserved.
    const wsTag = h.workspaceId === "*" ? "ws:*" : `ws:${h.workspaceId}`;
    if (h.kind === "provider") {
      const errTag = h.lastError ? ` ⚠ ${truncate(h.lastError, 60)}` : "";
      const snippet = truncate(
        h.description || `(${h.providerKind} provider, ${h.state}, no description)`,
        220,
      );
      return {
        provider: "triggers",
        type: "provider",
        score: h.score,
        path: `provider:${h.name} [${h.providerKind}|${h.state}|${wsTag}]${errTag}`,
        snippet,
      };
    }
    // trigger subscription
    const errTag = h.lastError ? ` ⚠ ${truncate(h.lastError, 60)}` : "";
    const fireTag = h.fireCount > 0 ? ` fired:${h.fireCount}` : "";
    const snippet = `${h.triggerType} -> ${truncate(h.binding, 120)}`;
    return {
      provider: "triggers",
      type: "trigger",
      score: h.score,
      path: `trigger:${h.flowName} [${h.state}|${wsTag}]${fireTag}${errTag}`,
      snippet,
    };
  });
}

async function searchAgentsProvider(
  keywords: string,
  limit: number,
  projectScope?: ProjectContextSearchScope,
): Promise<UnifiedResult[]> {
  const { tokenise, SYNONYMS, scoreAgent } = await import("easy/plugin-sdk/easy-forge-templates");
  const { isAgentSandboxed } = await import("easy/plugin-sdk/easy-agents");
  const { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } = await import("easy/plugin-sdk/easy-agents");
  const profiles = getAllAgentProfiles();
  if (profiles.length === 0) return [];

  const tokens = tokenise(keywords);
  if (tokens.length === 0) return [];

  const scored: Array<{ profile: AgentProfile; score: number }> = [];
  for (const p of profiles) {
    if (projectScope && !projectScope.agents.has(p.agentId)) continue;
    // Don't surface coordinators/orchestrators as work targets.
    if (p.role === "coordinator" || p.role === "orchestrator") continue;
    // Nor the reserved system agents. The relay endpoint has no tools,
    // skills or memory and cannot claim a task, report completion or reply;
    // engram is reserved for memory maintenance. Both are listed by
    // agents_list with `dispatchable: false`, and a routing search that
    // still offered them would contradict that roster -- which is exactly
    // how a coordinator ends up escalating a dispatch it cannot make.
    if (p.agentId === PASSTHROUGH_AGENT_ID || p.agentId === ENGRAM_AGENT_ID) continue;
    // Don't surface sandboxed (public/customer-facing) agents as work
    // targets either. They run with a tight exclusive allowlist (no
    // shell, no workspace browse) -- assigning them produces an
    // immediate fail. Every agents_list entry still carries a `sandbox`
    // flag so the operator can find and configure them, but routing
    // searches treat them as "not an option".
    if (isAgentSandboxed(p.agentId)) continue;
    const score = scoreAgent(p, tokens, SYNONYMS);
    if (score > 0) scored.push({ profile: p, score });
  }
  scored.sort((a, b) => b.score - a.score || a.profile.agentId.localeCompare(b.profile.agentId));

  return scored.slice(0, Math.max(1, limit)).map(({ profile: p, score }) => {
    const label = p.name || p.agentId;
    const domain = p.domain ? `[${p.domain}]` : "";
    const desc = truncate(p.strengths || p.description || "", 220);
    return {
      provider: "agents",
      type: "agent",
      score,
      path: `${label} ${domain} (${p.agentId})`,
      snippet: desc,
    };
  });
}

async function searchForgeTemplatesProvider(
  keywords: string,
  limit: number,
  options: { verbose?: boolean; relaxed?: boolean } = {},
): Promise<UnifiedResult[]> {
  const results = await searchForgeTemplates(keywords, limit, { relaxed: options.relaxed });

  // Verbose zero-hit fallback: return the compact all-templates listing so
  // the Forge matching flow always has a next move (reason over the full id
  // list, re-search with different words, or offer build-from-scratch).
  // Regular (non-verbose) searches stay strict: no match, no result.
  if (results.length === 0 && options.verbose) {
    const byCategory = await listForgeTemplatesByCategory();
    if (byCategory.size === 0) return [];
    const lines: string[] = [
      "No template matched those keywords. Full catalogue below -- reason over it, re-search with different words, or offer build-from-scratch.",
    ];
    for (const cat of [...byCategory.keys()].sort()) {
      const entries = byCategory
        .get(cat)!
        .map((t) => `\`${t.id}\`${t.name ? ` (${t.name})` : ""}`)
        .join(", ");
      lines.push(`- **${cat}**: ${entries}`);
    }
    return [
      {
        provider: "forge_templates",
        type: "template",
        path: `Forge templates -- no match for "${truncate(keywords, 80)}"`,
        snippet: lines.join("\n"),
      },
    ];
  }

  return results.map(({ template: t, score }) => {
    const namePart = t.name && t.name !== t.title ? `${t.name}, ${t.title}` : (t.title || t.name);
    const path = t.category ? `${namePart} (${t.category.toLowerCase()})` : namePart;

    // Verbose: the full catalogue section (multi-line markdown) -- the Forge
    // matching flow reasons over these instead of a retired CATALOGUE.md read.
    if (options.verbose) {
      return {
        provider: "forge_templates",
        type: "template",
        score,
        path: truncate(path, 120),
        snippet: renderTemplateSection(t),
      };
    }

    const domainPrefix = t.domain ? `${t.domain} -- ` : "";
    const sentence = firstSentence(t.description || "");
    const body = truncate(`${domainPrefix}${sentence}`, 220);

    const topSkills = [
      ...(t.skills?.forceLoaded ?? []),
      ...(t.skills?.hinted ?? []),
    ].slice(0, 3);
    const payload = { id: t.id, category: t.category, topSkills };

    const snippet = `${body} | ${JSON.stringify(payload)}`;
    return {
      provider: "forge_templates",
      type: "template",
      score,
      path: truncate(path, 120),
      snippet: truncate(snippet, 380),
    };
  });
}

/**
 * Normalise a caller-supplied date filter to a full RFC 3339 datetime for Fold's search API,
 * which 422s on a bare date or a timezone-less datetime. The tool advertises bare ISO dates,
 * so we expand them here rather than push the friction onto callers.
 *
 * Boundary semantics: a bare date maps to start-of-day UTC (T00:00:00Z). So
 * `after: "2026-06-09"` includes that day onward, and `before: "2026-06-09"` excludes that
 * day and anything later (the literal "before midnight on the 9th" reading). A full RFC 3339
 * value is passed through unchanged; null/undefined is omitted by the caller.
 */
function toRfc3339(value?: string): string | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (!v) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return `${v}T00:00:00Z`;                    // date-only -> start of day UTC
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v)) return `${v}Z`; // datetime without tz -> assume UTC
  if (/^\d+$/.test(v)) {                                                          // unix epoch (seconds or ms)
    const n = Number(v);
    return new Date(v.length > 10 ? n : n * 1000).toISOString();
  }
  return v;                                                                       // already RFC 3339 (or unknown) -> pass through
}

function firstSentence(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const dot = clean.search(/[.!?](\s|$)/);
  if (dot === -1) return clean;
  return clean.slice(0, dot + 1);
}

/** Format a Fold hit's line span as a `:start-end` (or `:start`) suffix. */
function foldLineRange(r: { line_start?: number; line_end?: number }): string {
  if (r.line_start != null && r.line_end != null) return `:${r.line_start}-${r.line_end}`;
  if (r.line_start != null) return `:${r.line_start}`;
  return "";
}

function foldSourceSlug(source: ContextSource): string {
  const config = source.config as { slug?: string };
  return config.slug?.trim() || source.name.trim();
}

async function searchFoldSource(
  source: ContextSource,
  query: string,
  softCap: number,
  after?: string,
  before?: string,
  gateOpts?: GateRunOptions,
): Promise<UnifiedResult[]> {
  const client = await getClientForSource(source);
  if (!client) return [];
  const config = source.config as { slug?: string; projectId?: string };
  const slug = foldSourceSlug(source);
  // Durable UUID wins so a Fold-side rename cannot silently break recall.
  // Legacy discovered rows may still have only the slug.
  const foldProject = source.foldProjectId ?? config.projectId ?? config.slug ?? "";
  if (!foldProject) return [];

  // Fetch generously, then band-trim
  const fetchLimit = Math.max(FOLD_RAW_FETCH, softCap);
  const searchParams: { query: string; limit: number; after?: string; before?: string } = { query, limit: fetchLimit };
  // Fold's search API requires RFC 3339 datetimes; a bare date 422s. Normalise here (the
  // FTS5 path handles bare dates itself, so it is left untouched).
  const foldAfter = toRfc3339(after);
  const foldBefore = toRfc3339(before);
  if (foldAfter) searchParams.after = foldAfter;
  if (foldBefore) searchParams.before = foldBefore;

  const { results } = await client.search(foldProject, searchParams, gateOpts);
  const mapped = results.map((r: FoldSearchResult): UnifiedResult => {
    const filePath = (r.metadata?.file_path as string) ?? "";
    // Non-file memories fall back to the title but keep any line span Fold
    // returned, so a ranged hit is never silently flattened.
    const path = filePath
      ? `${filePath}${foldLineRange(r)}`
      : r.title
        ? `${r.title}${foldLineRange(r)}`
        : "";
    const snippet = truncate(
      r.content || r.snippet || r.title || "",
      FOLD_SNIPPET_LENGTH,
    );

    // Same-file sibling sections the server grouped under this best hit
    // (Fold >= 0.5.24). Don't dedupe them away -- surface each span so the
    // agent knows the file matched in several places and can read them
    // directly. Field is absent on older servers, so this is a safe no-op.
    const sections = (r.related_sections ?? [])
      .map((s) => {
        const sectionSnippet = truncate(s.snippet || s.content || "", 80);
        return {
          range: foldLineRange(s) || (s.title ? `(${truncate(s.title, 40)})` : ""),
          score: s.combined_score ?? s.score,
          ...(sectionSnippet ? { snippet: sectionSnippet } : {}),
        };
      })
      .filter((s) => s.range);

    return {
      provider: `fold:${slug}`,
      score: r.combined_score ?? r.score,
      path,
      snippet,
      ...(filePath ? { filePath } : {}),
      ...(r.line_start != null ? { lineStart: r.line_start } : {}),
      ...(r.line_end != null ? { lineEnd: r.line_end } : {}),
      ...(sections.length > 0 ? { sections } : {}),
    };
  });

  return bandTrim(mapped, softCap);
}

// ---------------------------------------------------------------------------
// FTS5 path + snippet builders
// ---------------------------------------------------------------------------

function stripHighlight(s: string): string {
  return s.replace(/<\/?mark>/g, "");
}

function nonEmptyHitString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function finiteHitNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function buildFts5SessionLocator(
  hit: Record<string, unknown>,
  docType: string,
): SessionSearchLocator | undefined {
  if (docType !== "session" && docType !== "session_message" && docType !== "compaction_report") {
    return undefined;
  }
  const sessionKey = nonEmptyHitString(hit.session_key);
  if (!sessionKey) return undefined;
  const sessionTitle = nonEmptyHitString(hit.session_title) ?? nonEmptyHitString(hit.title);
  const agentId = nonEmptyHitString(hit.agent_id);
  const role = nonEmptyHitString(hit.message_role);
  const entryId = nonEmptyHitString(hit.entry_id);
  const entryTs = finiteHitNumber(hit.entry_ts);
  const seq = finiteHitNumber(hit.seq);
  const lineage = nonEmptyHitString(hit.lineage);
  const turnNo = finiteHitNumber(hit.turn_no);
  return {
    sessionKey,
    ...(sessionTitle ? { sessionTitle } : {}),
    ...(agentId ? { agentId } : {}),
    ...(role ? { role } : {}),
    ...(entryId ? { entryId } : {}),
    ...(entryTs !== undefined ? { entryTs } : {}),
    ...(seq !== undefined ? { seq } : {}),
    ...(lineage ? { lineage } : {}),
    ...(turnNo !== undefined ? { turnNo } : {}),
  };
}

export function buildFts5Path(hit: Record<string, unknown>, docType: string): string {
  const title = (hit.title as string) ?? "";
  const wsId = (hit.workspace_id as string) ?? "";
  // Full UUIDs throughout -- the consumer often needs the id verbatim for
  // follow-up tool calls (job_get, task_get, workspace_file fetches, etc.).
  // Truncation saved a few visual chars but cost the consumer an extra
  // lookup round-trip per follow-up.
  const wsPrefix = wsId ? `ws:${wsId} ` : "";

  switch (docType) {
    case "job": {
      const id = (hit.source_id as string) ?? (hit.job_id as string) ?? "";
      return `job:${id}`;
    }
    case "task": {
      const id = (hit.source_id as string) ?? (hit.task_id as string) ?? "";
      const jobId = (hit.job_id as string) ?? "";
      return jobId ? `task:${id} (job:${jobId})` : `task:${id}`;
    }
    case "session": {
      const agentId = (hit.agent_id as string) ?? "";
      const sessionKey = (hit.session_key as string) ?? "";
      const sessionTitle = (hit.session_title as string) ?? title;
      const ref = sessionKey ? toChatReference(sessionKey) : "chat";
      const labels = [agentId, sessionTitle ? `"${sessionTitle.slice(0, 40)}"` : ""]
        .filter(Boolean)
        .join(", ");
      return labels ? `${ref} (${labels})` : ref;
    }
    case "session_message": {
      const agentId = (hit.agent_id as string) ?? "";
      const sessionKey = (hit.session_key as string) ?? "";
      const entryId = (hit.entry_id as string) ?? "";
      const role = (hit.message_role as string) ?? "";
      const hasLocator = Boolean(sessionKey && entryId);
      const ref = sessionKey
        ? toChatReference(sessionKey, hasLocator ? entryId : undefined)
        : "chat";
      const labels = [!hasLocator ? "no entry locator" : "", agentId, role]
        .filter(Boolean)
        .join("|");
      return labels ? `${ref} (${labels})` : ref;
    }
    case "compaction_report": {
      const sessionKey = (hit.session_key as string) ?? "";
      const entryId = (hit.entry_id as string) ?? "";
      const ref = sessionKey ? toChatReference(sessionKey, entryId) : "chat";
      return `${ref} (compaction_report)`;
    }
    case "workspace_file": {
      const wsPath = (hit.workspace_path as string) ?? "";
      return `${wsPrefix}${wsPath || title}`;
    }
    case "agent": {
      const id = (hit.source_id as string) ?? (hit.agent_id as string) ?? "";
      return `agent:${id}`;
    }
    case "skill": {
      const key = (hit.skill_key as string) ?? "";
      return `skill:${key}`;
    }
    default:
      return title || ((hit.source_id as string) ?? "");
  }
}

export function buildFts5Snippet(hit: Record<string, unknown>, docType: string): string {
  // The search-indexer returns the match-centred, highlighted snippet under `_formatted`
  // (e.g. `_formatted.body` from SQLite snippet()), NOT a top-level `hl_body`. Prefer that
  // snippet so the agent sees text AROUND the match (a couple of lines), not the first chars
  // of the raw body. Fall back to a legacy top-level `hl_body`, then the raw fields.
  const formatted = (hit._formatted as Record<string, unknown> | undefined) ?? {};
  const hlBody = stripHighlight((hit.hl_body as string) ?? (formatted.body as string) ?? "");
  const hlSessionTitle = stripHighlight((hit.hl_session_title as string) ?? (formatted.session_title as string) ?? "");
  const title = (hit.title as string) ?? "";
  const body = (hit.body as string) ?? "";
  const sessionTitle = (hit.session_title as string) ?? "";

  switch (docType) {
    case "job":
      return truncate(title || hlBody || body, 180);
    case "task": {
      const agentId = (hit.agent_id as string) ?? "";
      const desc = truncate(title || hlBody || body, 160);
      return agentId ? `${desc} (agent: ${agentId})` : desc;
    }
    case "session":
      return truncate(hlSessionTitle || sessionTitle || title || hlBody, 160);
    case "session_message": {
      // Skip tool result messages -- intermediate computation, not knowledge
      const role = (hit.message_role as string) ?? "";
      if (/^tool/i.test(role)) return "";

      const content = hlBody || body;
      if (!content || content.length < 10) return "";

      const trimmed = content.trim();
      // Skip tool result noise patterns
      if (/^toolResult\s#/i.test(trimmed)) return "";
      if (/^(assistant|user)\s#\d+\s\(agent:/i.test(trimmed)) return "";
      // Skip framing/injection prefixes (chat context, subagent context, timestamps)
      if (/^\[(Chat messages|Subagent Context|Current message|Sat|Sun|Mon|Tue|Wed|Thu|Fri)\b/i.test(trimmed)) return "";

      // A couple of lines of context around the match (not just one line).
      return truncate(trimmed, 240);
    }
    case "compaction_report":
      return truncate(hlBody || body || title, 240);
    case "workspace_file":
      return truncate(title || hlBody || body, 160);
    case "agent":
      return truncate(hlBody || body || title, 180);
    case "skill":
      return truncate(hlBody || body || title, 180);
    default:
      return truncate(title || hlBody || body, 180);
  }
}

// ---------------------------------------------------------------------------
// Output formatting
// ---------------------------------------------------------------------------

function foldProjectSlugFromProvider(provider: string): string | null {
  return /(?:^|\+)fold:([^+\s]+)/.exec(provider)?.[1] ?? null;
}

function formatResultProviderTag(
  result: UnifiedResult,
  memoryProvenanceByFoldSlug: ReadonlyMap<string, MemoryProvenance>,
): string {
  if (result.provider.split("+").includes("fts5") && result.session) {
    return "fts5:sessions";
  }
  const base =
    result.type && result.provider === "fts5"
      ? `${result.provider}:${result.type}`
      : result.provider;
  const foldSlug = foldProjectSlugFromProvider(result.provider);
  const memorySlug = foldSlug
    ? memoryProvenanceByFoldSlug.get(foldSlug)?.slug
    : undefined;
  return memorySlug ? `${base} memory-space:${memorySlug}` : base;
}

function formatFoldSourceTag(
  foldSlug: string,
  memoryProvenanceByFoldSlug: ReadonlyMap<string, MemoryProvenance>,
): string {
  const memorySlug = memoryProvenanceByFoldSlug.get(foldSlug)?.slug;
  return memorySlug
    ? `fold:${foldSlug} memory-space:${memorySlug}`
    : `fold:${foldSlug}`;
}

function appendSessionResultGroups(
  lines: string[],
  results: UnifiedResult[],
  multi: boolean,
  detail: boolean,
): void {
  const groups = new Map<string, UnifiedResult[]>();
  for (const result of results) {
    const sessionKey = result.session?.sessionKey;
    if (!sessionKey) continue;
    const group = groups.get(sessionKey);
    if (group) group.push(result);
    else groups.set(sessionKey, [result]);
  }

  for (const [sessionKey, matches] of groups) {
    const locator = matches.find((match) => match.session?.sessionTitle)?.session;
    const title = truncate(locator?.sessionTitle ?? "Untitled chat", 120);
    const agentLabel = locator?.agentId ? ` (${locator.agentId})` : "";
    const lineages = [
      ...new Set(
        matches.flatMap((match) =>
          match.session?.lineage ? [match.session.lineage] : [],
        ),
      ),
    ];
    const sharedLineage = lineages.length === 1 ? lineages[0] : undefined;
    lines.push(`- ${title}${agentLabel}`);
    lines.push(`  chat: ${toChatReference(sessionKey)}`);
    if (detail && sharedLineage) lines.push(`  lineage: ${sharedLineage}`);
    lines.push(`  matches (${matches.length}, maximum ${MAX_SESSION_RESULTS_PER_CHAT}):`);
    for (const match of matches) {
      const session = match.session!;
      const score = multi
        ? formatQueryMatches(match.queryMatches).trim()
        : match.score != null
          ? match.score.toFixed(2)
          : "";
      const kind = session.role ?? match.type ?? "session";
      const marker = session.entryId
        ? [
            `aroundEntry=${session.entryId}`,
            ...(session.seq === undefined ? [] : [`seq=${session.seq}`]),
            ...(session.entryTs === undefined ? [] : [`entryTs=${session.entryTs}`]),
            ...(session.turnNo === undefined ? [] : [`turnNo=${session.turnNo}`]),
            ...(detail && !sharedLineage && session.lineage
              ? [`lineage=${session.lineage}`]
              : []),
          ].join(" ")
        : "no entry marker (session-level result)";
      lines.push(`    - ${score ? `${score} | ` : ""}${kind} | ${marker}`);
      for (const snippetLine of match.snippet.split("\n")) {
        lines.push(snippetLine ? `      ${snippetLine}` : "");
      }
    }
    lines.push("");
  }
}

function formatResults(opts: {
  buckets: Array<{
    query?: string;
    keywords?: string;
    results: UnifiedResult[];
    errors: string[];
  }>;
  /** Canonical display rows after cross-query aggregation. */
  results: UnifiedResult[];
  skipped: string[];
  elapsed: number;
  agentId: string;
  /** Sub-searches shed by gate admission deadline (backend at capacity). */
  backpressureSkips?: number;
  /** Source ids dropped by the MAX_SEARCH_SOURCES priority trim. */
  trimmedSources?: string[];
  /** Registered Fold roots, keyed by the slug rendered in result tags. */
  foldRootPathBySlug: ReadonlyMap<string, string>;
  detail: boolean;
  /** Provenance captured with the same resource facts used by source policy. */
  memoryProvenanceByFoldSlug: ReadonlyMap<string, MemoryProvenance>;
}): string {
  const lines: string[] = [];
  const multi = opts.buckets.length > 1;

  // Header summarises all buckets
  const queryStr = opts.buckets
    .map((b) => {
      const parts: string[] = [];
      if (b.query) parts.push(`"${b.query}"`);
      if (b.keywords && b.keywords !== b.query) parts.push(`kw:"${b.keywords}"`);
      return parts.join(" + ");
    })
    .filter(Boolean)
    .join(" | ");

  const totalResults = opts.results.length;
  const sessionResults = opts.results.filter((result) => result.session?.sessionKey);
  const sessionChatCount = new Set(
    sessionResults.map((result) => result.session!.sessionKey),
  ).size;
  const topLevelResults = totalResults - sessionResults.length + sessionChatCount;
  const totalErrors = opts.buckets.reduce((n, b) => n + b.errors.length, 0);

  const flags: string[] = [];
  flags.push(`${opts.elapsed}ms`);
  if (multi) flags.push(`${opts.buckets.length} queries`);
  if (sessionResults.length === totalResults && sessionResults.length > 0) {
    flags.push(
      `${sessionChatCount} ${sessionChatCount === 1 ? "chat" : "chats"}, ` +
        `${sessionResults.length} matching ${sessionResults.length === 1 ? "message" : "messages"}`,
    );
  } else {
    flags.push(`${topLevelResults} results`);
    if (sessionResults.length > 0) {
      flags.push(
        `${sessionChatCount} session ${sessionChatCount === 1 ? "chat" : "chats"}, ` +
          `${sessionResults.length} matching ${sessionResults.length === 1 ? "message" : "messages"}`,
      );
    }
  }
  if (totalErrors > 0) flags.push(`${totalErrors} error(s)`);
  if (opts.backpressureSkips) flags.push(`${opts.backpressureSkips} skipped (backpressure)`);

  lines.push(`context_search: ${queryStr} | ${flags.join(" | ")}`);
  lines.push("");

  if (opts.trimmedSources && opts.trimmedSources.length > 0) {
    const searched = MAX_SEARCH_SOURCES;
    const total = searched + opts.trimmedSources.length;
    lines.push(
      `⚠️ SOURCES TRIMMED: searched ${searched}/${total} by priority; skipped ${opts.trimmedSources.join(", ")}. ` +
        `Trim this project's connections or pin a smaller available sources:[...] list.`,
    );
    lines.push("");
  }

  const allResults = opts.results;

  // Memory-system provenance — ONE light line, and only when it adds info:
  // a hit from another agent's memory, a shared system, or a PUBLIC one (trust
  // boundary). Skip the agent's own internal memory (obvious) so this stays
  // cheap on a heavily-used tool. Keyed to the `[fold:<slug>]` result tags.
  const provenance = opts.memoryProvenanceByFoldSlug;
  if (provenance.size > 0) {
    const seen = new Map<string, MemoryProvenance>();
    for (const r of allResults) {
      const foldSlug = foldProjectSlugFromProvider(r.provider);
      if (!foldSlug) continue;
      const info = provenance.get(foldSlug);
      if (!info) continue;
      const ownInternal = info.audience === "internal" && info.owners.includes(opts.agentId);
      if (!ownInternal) seen.set(info.slug, info);
    }
    if (seen.size > 0) {
      const labels = [...seen.values()].map(
        (info) => `[fold:${info.foldProject} memory-space:${info.slug}] ${info.title ?? info.slug} (${info.audience})${info.summary ? ` — ${info.summary}` : ""}`,
      );
      lines.push(`Memory sources: ${labels.join(" · ")}`);
      lines.push("");
    }
  }

  if (multi) {
    lines.push(`--- Aggregated results (${topLevelResults}) ---`);
    lines.push("");
  }

  if (opts.results.some((result) => result.provider.split("+").includes("skills"))) {
    lines.push("Skill matches are candidates. Load only those whose descriptions fit this task.");
    lines.push("");
  }

  const resultGroups = new Map<string, UnifiedResult[]>();
  for (const result of opts.results) {
    const providerTag = formatResultProviderTag(result, opts.memoryProvenanceByFoldSlug);
    const group = resultGroups.get(providerTag);
    if (group) group.push(result);
    else resultGroups.set(providerTag, [result]);
  }

  for (const [providerTag, results] of resultGroups) {
    lines.push(`[${providerTag}]`);
    if (providerTag === "fts5:sessions") {
      appendSessionResultGroups(lines, results, multi, opts.detail);
      continue;
    }
    for (const r of results) {
      const score = multi
        ? formatQueryMatches(r.queryMatches).trim()
        : r.score != null
          ? r.score.toFixed(2)
          : "";
      lines.push(`- ${score ? `${score} | ` : ""}${r.path}`);
      if (r.snippet.includes("\n")) {
        // Multi-line snippet (verbose template sections, catalogue listings):
        // render as an indented block so the markdown structure survives.
        for (const snippetLine of r.snippet.split("\n")) {
          lines.push(snippetLine ? `  ${snippetLine}` : "");
        }
      } else {
        lines.push(`  ${r.snippet}`);
      }
      // Same-file sections Fold grouped under this hit: list the extra spans so
      // the agent can read each directly instead of re-searching the file.
      // Most relevant first, trimmed to a few; note the overflow so the agent
      // knows more exist without us flooding the result line. When sections
      // carry snippets, one span per line so the agent can pick the right one
      // before reading; otherwise the compact single-line span list.
      if (r.sections && r.sections.length > 0) {
        const ordered = [...r.sections].sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
        const shown = ordered.slice(0, FOLD_SECTIONS_SHOWN);
        const overflow =
          ordered.length > shown.length ? ` (+${ordered.length - shown.length} more)` : "";
        if (shown.some((s) => s.snippet)) {
          lines.push(`  ↳ also in this file${overflow}:`);
          for (const s of shown) {
            const sectionScore = s.score != null ? ` ${s.score.toFixed(2)}` : "";
            lines.push(`    ${s.range}${sectionScore}${s.snippet ? ` — ${s.snippet}` : ""}`);
          }
        } else {
          const spans = shown
            .map((s) => `${s.range}${s.score != null ? ` ${s.score.toFixed(2)}` : ""}`)
            .join(", ");
          lines.push(`  ↳ also in this file: ${spans}${overflow}`);
        }
      }
      lines.push("");
    }
  }

  for (let i = 0; i < opts.buckets.length; i++) {
    for (const error of opts.buckets[i].errors) {
      lines.push(multi ? `[query ${i + 1}] ${error}` : error);
      lines.push("");
    }
  }

  // Skipped providers (shared across buckets)
  if (opts.skipped.length > 0) {
    lines.push(`Skipped: ${opts.skipped.join(", ")}`);
    lines.push("");
  }

  const roots = new Map<string, string | null>();
  for (const result of opts.results) {
    if (!result.filePath) continue;
    const foldSlug = foldProjectSlugFromProvider(result.provider);
    if (!foldSlug) continue;
    const label = formatFoldSourceTag(foldSlug, opts.memoryProvenanceByFoldSlug);
    const rootPath =
      opts.memoryProvenanceByFoldSlug.get(foldSlug)?.indexedRoot ??
      opts.foldRootPathBySlug.get(foldSlug) ??
      null;
    if (!roots.has(label) || (roots.get(label) === null && rootPath !== null)) {
      roots.set(label, rootPath);
    }
  }
  if (roots.size > 0) {
    lines.push("Roots (Fold file paths above are relative):");
    for (const [label, rootPath] of roots) {
      lines.push(`  [${label}] ${rootPath ?? "(unavailable; do not guess)"}`);
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

function formatError(message: string): string {
  return `context_search: error | ${message}`;
}

/** Compact query provenance for an aggregated row. Unscored single-query
 * matches stay unlabelled; convergence and provider scores remain visible. */
function formatQueryMatches(matches: UnifiedResult["queryMatches"]): string {
  if (!matches || matches.length === 0) return "";
  const hasScore = matches.some((match) => match.score != null);
  if (matches.length === 1 && !hasScore) return "";
  return ` ${matches
    .map((match) =>
      match.score == null
        ? `q${match.angle + 1}`
        : `q${match.angle + 1}:${match.score.toFixed(2)}`,
    )
    .join(" ")}`;
}

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

/** Line-range suffix of a result path (`:12-40` / `:12`), or "" when absent. */
function pathLineRange(path: string): string {
  const m = /(:\d+(-\d+)?)$/.exec(path);
  return m ? m[1] : "";
}

/** Whether a result carries any line information worth preserving through dedup. */
function hasLineInfo(r: UnifiedResult): boolean {
  return pathLineRange(r.path) !== "" || (r.sections?.length ?? 0) > 0;
}

/** Union two section lists by range, keeping the best score and any snippet. */
function mergeSections(
  a: UnifiedResult["sections"],
  b: UnifiedResult["sections"],
): NonNullable<UnifiedResult["sections"]> {
  const byRange = new Map<string, { range: string; score?: number; snippet?: string }>();
  for (const s of [...(a ?? []), ...(b ?? [])]) {
    const existing = byRange.get(s.range);
    if (!existing) {
      byRange.set(s.range, { ...s });
    } else {
      if ((s.score ?? -1) > (existing.score ?? -1)) existing.score = s.score;
      if (!existing.snippet && s.snippet) existing.snippet = s.snippet;
    }
  }
  return [...byRange.values()];
}

/** Union query provenance by angle, keeping the best score for each query. */
function mergeQueryMatches(
  a: UnifiedResult["queryMatches"],
  b: UnifiedResult["queryMatches"],
): UnifiedResult["queryMatches"] {
  const byAngle = new Map<number, { angle: number; score?: number }>();
  for (const match of [...(a ?? []), ...(b ?? [])]) {
    const existing = byAngle.get(match.angle);
    if (!existing) {
      byAngle.set(match.angle, { ...match });
    } else if ((match.score ?? -1) > (existing.score ?? -1)) {
      existing.score = match.score;
    }
  }
  return byAngle.size > 0
    ? [...byAngle.values()].sort((left, right) => left.angle - right.angle)
    : undefined;
}

/**
 * Merge two results that normalise to the same file. The winner's identity
 * (score, provider order) stands, but no line information is discarded:
 * sections are unioned, a rangeless winner adopts the loser's ranged path,
 * and the loser's own distinct top-level span survives as a section -- two
 * different chunks of one file must never collapse to a single span.
 */
function mergeSameFileResults(winner: UnifiedResult, loser: UnifiedResult): UnifiedResult {
  const winnerRange = pathLineRange(winner.path);
  const loserRange = pathLineRange(loser.path);
  const adoptLoserSpan = !winnerRange && !!loserRange;
  const sections = mergeSections(winner.sections, loser.sections);
  const queryMatches = mergeQueryMatches(winner.queryMatches, loser.queryMatches);
  if (
    winnerRange &&
    loserRange &&
    loserRange !== winnerRange &&
    !sections.some((s) => s.range === loserRange)
  ) {
    sections.push({ range: loserRange, score: loser.score });
  }
  return {
    ...winner,
    provider:
      winner.provider !== loser.provider
        ? `${winner.provider}+${loser.provider}`
        : winner.provider,
    // A rangeless winner adopts the loser's ranged path (and its structured
    // line facts) so the span isn't lost.
    ...(adoptLoserSpan
      ? {
          path: loser.path,
          ...(loser.filePath ? { filePath: loser.filePath } : {}),
          ...(loser.lineStart != null ? { lineStart: loser.lineStart } : {}),
          ...(loser.lineEnd != null ? { lineEnd: loser.lineEnd } : {}),
        }
      : { path: winner.path }),
    snippet:
      winner.snippet.length >= loser.snippet.length ? winner.snippet : loser.snippet,
    ...(sections.length > 0 ? { sections } : {}),
    ...(queryMatches ? { queryMatches } : {}),
  };
}

function deduplicateResults(results: UnifiedResult[]): UnifiedResult[] {
  const seen = new Map<string, UnifiedResult>();
  const seenKeyByResult = new Map<UnifiedResult, string>();
  const snippetSeen = new Map<string, UnifiedResult>();
  let nopathCounter = 0;

  const store = (key: string, r: UnifiedResult) => {
    seen.set(key, r);
    seenKeyByResult.set(r, key);
  };

  for (let r of results) {
    // Normalise path for dedup (strip line ranges)
    const normPath = r.path.replace(/:\d+(-\d+)?$/, "").trim();
    // Normalise snippet for content-based dedup (first 60 chars, lowercase, no whitespace variance).
    // Compaction histories are distinct operation records addressed by their
    // compaction-entry paths; repeated history prose must not collapse them.
    const snippetKey =
      r.type === "compaction_report"
        ? ""
        : r.snippet
          ? r.snippet.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 60)
          : "";

    // Snippet-based dedup: catches the "same content embedded in N different
    // docs" case. Same-file pairs fall through to the path merge below (which
    // preserves line ranges and sections); across different paths the copy
    // carrying line info always survives -- providers push FTS5 hits before
    // Fold hits, so dropping the later one blindly used to deterministically
    // discard the Fold line ranges.
    if (snippetKey && snippetKey.length >= 30) {
      const dup = snippetSeen.get(snippetKey);
      if (!dup) {
        snippetSeen.set(snippetKey, r);
      } else {
        const dupNormPath = dup.path.replace(/:\d+(-\d+)?$/, "").trim();
        const samePath = normPath !== "" && dupNormPath === normPath;
        if (!samePath) {
          if (hasLineInfo(r) && !hasLineInfo(dup)) {
            // Replace the line-less copy with this one; keep its provider tag.
            const dupKey = seenKeyByResult.get(dup);
            if (dupKey !== undefined) {
              seen.delete(dupKey);
              seenKeyByResult.delete(dup);
            }
            const queryMatches = mergeQueryMatches(r.queryMatches, dup.queryMatches);
            r = {
              ...r,
              provider:
                dup.provider !== r.provider
                  ? `${r.provider}+${dup.provider}`
                  : r.provider,
              ...(queryMatches ? { queryMatches } : {}),
            };
            snippetSeen.set(snippetKey, r);
          } else {
            // Keep the earlier copy; just record the extra provider.
            if (dup.provider !== r.provider) {
              dup.provider = `${dup.provider}+${r.provider}`;
            }
            const queryMatches = mergeQueryMatches(dup.queryMatches, r.queryMatches);
            if (queryMatches) dup.queryMatches = queryMatches;
            continue;
          }
        }
      }
    }

    if (!normPath) {
      // No path to dedup on -- keep as is
      store(`__nopath_${nopathCounter++}`, r);
      continue;
    }

    const existing = seen.get(normPath);
    if (!existing) {
      store(normPath, r);
    } else {
      // Keep the result with the higher score, or the one with a score if the
      // other lacks one -- but merge so the loser's line ranges and sections
      // survive on the kept result.
      const existingScore = existing.score ?? -1;
      const newScore = r.score ?? -1;
      const merged =
        newScore > existingScore
          ? mergeSameFileResults(r, existing)
          : mergeSameFileResults(existing, r);
      seenKeyByResult.delete(existing);
      store(normPath, merged);
    }
  }

  return [...seen.values()];
}

/** Round-robin query buckets before canonical deduplication. This preserves
 * angle fairness whilst emitting one row for a result found by both queries. */
function aggregateQueryBuckets(
  buckets: ReadonlyArray<ReadonlyArray<UnifiedResult>>,
): UnifiedResult[] {
  const tagged: UnifiedResult[] = [];
  const maxLength = Math.max(0, ...buckets.map((bucket) => bucket.length));
  for (let rank = 0; rank < maxLength; rank++) {
    for (let angle = 0; angle < buckets.length; angle++) {
      const result = buckets[angle][rank];
      if (!result) continue;
      tagged.push({
        ...result,
        queryMatches: mergeQueryMatches(result.queryMatches, [
          { angle, ...(result.score != null ? { score: result.score } : {}) },
        ]),
      });
    }
  }
  return deduplicateResults(tagged);
}

function bestResultScore(result: UnifiedResult): number | null {
  const scores = [
    result.score,
    ...(result.queryMatches ?? []).map((match) => match.score),
  ].filter((score): score is number => score != null && Number.isFinite(score));
  return scores.length > 0 ? Math.max(...scores) : null;
}

/** Weak Fold-only rows fill a bounded fallback budget after full cross-query
 * deduplication. Strong, unscored and mixed-provider rows are protected. */
function filterFoldFallbackResults(results: UnifiedResult[]): UnifiedResult[] {
  const protectedFoldResults: UnifiedResult[] = [];
  const weakFoldResults: Array<{ result: UnifiedResult; score: number; index: number }> = [];
  results.forEach((result, index) => {
    if (foldProjectSlugFromProvider(result.provider) === null) return;
    const providers = result.provider.split("+");
    const foldOnly = providers.length > 0 && providers.every((provider) => provider.startsWith("fold:"));
    const score = bestResultScore(result);
    if (!foldOnly || score === null || score >= FOLD_STRONG_SCORE) {
      protectedFoldResults.push(result);
      return;
    }
    weakFoldResults.push({ result, score, index });
  });

  const weakBudget = Math.min(
    FOLD_WEAK_RESULT_LIMIT,
    Math.max(0, FOLD_RESULT_TARGET - protectedFoldResults.length),
  );
  if (weakFoldResults.length <= weakBudget) return results;

  const keptWeak = new Set(
    weakFoldResults
      .sort((left, right) =>
        right.score - left.score ||
        (right.result.queryMatches?.length ?? 0) - (left.result.queryMatches?.length ?? 0) ||
        left.index - right.index)
      .slice(0, weakBudget)
      .map(({ result }) => result),
  );
  const weakResults = new Set(weakFoldResults.map(({ result }) => result));
  return results.filter((result) =>
    !weakResults.has(result) || keptWeak.has(result));
}

// ---------------------------------------------------------------------------
// Interleaving -- round-robin across providers for diversity
// ---------------------------------------------------------------------------

function capSessionResultsPerChat(results: UnifiedResult[]): UnifiedResult[] {
  const counts = new Map<string, number>();
  return results.filter((result) => {
    const sessionKey = result.session?.sessionKey;
    if (!sessionKey) return true;
    const count = counts.get(sessionKey) ?? 0;
    if (count >= MAX_SESSION_RESULTS_PER_CHAT) return false;
    counts.set(sessionKey, count + 1);
    return true;
  });
}

/** Treat a chat as one top-level result. Each selected chat receives its two
 * best matches without consuming more result slots. Any unused top-level
 * capacity is then shared round-robin as extra matches, up to the hard
 * per-chat ceiling. */
function allocateGroupedSessionResults(
  results: UnifiedResult[],
  limit: number,
): UnifiedResult[] {
  const topLevelLimit = Math.max(0, Math.floor(limit));
  if (topLevelLimit === 0) return [];

  const sessionCandidates = new Map<string, UnifiedResult[]>();
  for (const result of results) {
    const sessionKey = result.session?.sessionKey;
    if (!sessionKey) continue;
    const candidates = sessionCandidates.get(sessionKey);
    if (candidates) candidates.push(result);
    else sessionCandidates.set(sessionKey, [result]);
  }

  const selected = new Set<UnifiedResult>();
  const selectedSessionKeys: string[] = [];
  const seenSessionKeys = new Set<string>();
  let topLevelCount = 0;
  for (const result of results) {
    const sessionKey = result.session?.sessionKey;
    if (sessionKey) {
      if (seenSessionKeys.has(sessionKey)) continue;
      seenSessionKeys.add(sessionKey);
      if (topLevelCount >= topLevelLimit) continue;
      selectedSessionKeys.push(sessionKey);
      topLevelCount++;
      continue;
    }
    if (topLevelCount >= topLevelLimit) continue;
    selected.add(result);
    topLevelCount++;
  }

  const selectedCounts = new Map<string, number>();
  for (const sessionKey of selectedSessionKeys) {
    const candidates = sessionCandidates.get(sessionKey) ?? [];
    const baseCount = Math.min(DEFAULT_SESSION_RESULTS_PER_CHAT, candidates.length);
    for (let index = 0; index < baseCount; index++) selected.add(candidates[index]);
    selectedCounts.set(sessionKey, baseCount);
  }

  let spareCapacity = topLevelLimit - topLevelCount;
  while (spareCapacity > 0) {
    let expanded = false;
    for (const sessionKey of selectedSessionKeys) {
      if (spareCapacity <= 0) break;
      const candidates = sessionCandidates.get(sessionKey) ?? [];
      const count = selectedCounts.get(sessionKey) ?? 0;
      if (count >= MAX_SESSION_RESULTS_PER_CHAT || count >= candidates.length) continue;
      selected.add(candidates[count]);
      selectedCounts.set(sessionKey, count + 1);
      spareCapacity--;
      expanded = true;
    }
    if (!expanded) break;
  }

  return results.filter((result) => selected.has(result));
}

function interleaveResults(results: UnifiedResult[]): UnifiedResult[] {
  // Group by base provider (fold:x -> fold, fts5:session -> fts5, etc.)
  const groups = new Map<string, UnifiedResult[]>();
  for (const r of results) {
    const base = r.provider.split("+")[0].split(":")[0];
    const group = groups.get(base) ?? [];
    group.push(r);
    groups.set(base, group);
  }

  // Sort each group by score descending
  for (const group of groups.values()) {
    group.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  }

  // Round-robin
  const out: UnifiedResult[] = [];
  const groupArrays = [...groups.values()];
  let idx = 0;
  while (groupArrays.some((g) => g.length > 0)) {
    const group = groupArrays[idx % groupArrays.length];
    if (group.length > 0) {
      out.push(group.shift()!);
    }
    idx++;
  }

  return out;
}

// ---------------------------------------------------------------------------
// Timeout helper
// ---------------------------------------------------------------------------

class TimeoutError extends Error {
  constructor(ms: number) {
    super(`Timed out after ${ms}ms`);
    this.name = "TimeoutError";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(ms)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Score banding -- dynamic result trimming based on score distribution
// ---------------------------------------------------------------------------

/**
 * Group results into bands by score proximity, then return complete bands
 * until the soft cap is reached. Never splits a band mid-way -- if adding
 * the next band exceeds the cap, include it anyway and stop.
 *
 * Results without scores are placed in their own band at the end.
 */
function bandTrim(results: UnifiedResult[], softCap: number): UnifiedResult[] {
  if (results.length === 0) return results;

  // Separate scored from unscored
  const scored = results.filter((r) => r.score != null);
  const unscored = results.filter((r) => r.score == null);

  // Sort scored descending
  scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

  if (scored.length === 0) {
    return unscored.slice(0, Math.min(softCap, FOLD_HARD_CEILING));
  }

  // Group into bands: new band when gap > FOLD_BAND_WIDTH
  const bands: UnifiedResult[][] = [];
  let currentBand: UnifiedResult[] = [scored[0]];

  for (let i = 1; i < scored.length; i++) {
    const gap = (currentBand[0].score ?? 0) - (scored[i].score ?? 0);
    if (gap > FOLD_BAND_WIDTH) {
      bands.push(currentBand);
      currentBand = [scored[i]];
    } else {
      currentBand.push(scored[i]);
    }
  }
  bands.push(currentBand);

  // Return complete bands until soft cap, never splitting a band
  const out: UnifiedResult[] = [];
  for (const band of bands) {
    if (out.length >= softCap) break;
    out.push(...band);
    if (out.length >= FOLD_HARD_CEILING) break;
  }

  // Append unscored up to ceiling
  const remaining = FOLD_HARD_CEILING - out.length;
  if (remaining > 0 && unscored.length > 0) {
    out.push(...unscored.slice(0, remaining));
  }

  return out;
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function truncate(str: string, maxLen: number): string {
  if (!str) return "";
  const clean = str.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 3) + "...";
}
