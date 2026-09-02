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
  listForgeTemplatesByCategory,
  renderTemplateSection,
  searchForgeTemplates,
} from "../agents/forge/template-search.js";
import {
  arePromptCataloguesHidden,
  resolveEffectiveHintedSkills,
} from "../agents/prompt-config/config.js";
import {
  type AgentProfile,
} from "../agents/registry/builtin-profiles.js";
import {
  getAllAgentProfiles,
} from "../agents/registry/profiles.js";
import {
  resolveAgentSkillRole,
} from "../agents/skills/agent-skill-role.js";
import {
  formatSearchableSkillLocation,
} from "../agents/skills/output.js";
import {
  searchSkills,
  type SearchableSkill,
} from "../agents/skills/sync.js";
import {
  searchTools,
} from "../agents/tools/registry/catalog.js";
import {
  searchToolsets,
} from "../agents/tools/registry/toolsets.js";
import {
  sessionIndexProjectMembershipSet,
} from "../chat-catalog/session-index.js";
import {
  buildSourceAgentIndex,
  ensureSourcesSynced,
  getAgentOwnFoldSourceId,
  getClientForSource,
  getContextSourceResourceBindings,
  getContextSourceResourceSnapshot,
  getContextSourceResourceSourceIds,
  getProjectSourceIds,
  getSource,
  listSources,
  setProjectSources,
  syncSources,
  type ContextSource,
  type ContextSourceProjectResourceScope,
  type ContextSourceResourceSnapshot,
  type MemoryProvenance,
} from "../context-sources/service.js";
import {
  getFoldSource,
  listFoldSourceProjectLinks,
} from "../context-sources/store.js";
import {
  searchFlowRuntime,
  type FlowRuntimeHit,
} from "../flowdown/runtime-search.js";
import {
  searchFlows,
  type SearchableFlow,
} from "../flowdown/search.js";
import {
  gateWidthFromEnv,
  type GateRunOptions,
} from "../infra/request-gate.js";
import {
  resolveEffectiveContextSources,
  type ContextProjectRelation,
  type ContextSourceSelection,
  type EffectiveContextProjectScope,
  type EffectiveContextSources,
} from "../knowledge/context-source-resolver.js";
import {
  type FoldSearchResult,
} from "../knowledge/fold-client.js";
import {
  memorySystemScopePoliciesFromConnections,
  resolveMemorySystemScopePolicies,
} from "../knowledge/memory-system-access-store.js";
import {
  resolveMemoryConnections,
} from "../projects/memory-connections.js";
import {
  listProjectSkills,
  readProjectSkillsConfig,
} from "../projects/skills-store.js";
import {
  flowProjectEntityId,
  getProject,
  getSessionProjectId,
  listGlobalLinks,
  listProjectsForEntity,
  projectMembershipSet,
  resolveEntityLinks,
  type ResolvedEntityLink,
} from "../projects/store.js";
import {
  projectWorkspaceOwnershipById,
} from "../projects/workspace-scope.js";
import {
  toChatReference,
} from "../sessions/chat-reference.js";
import {
  getAgentWorkspaceIdSync,
  workspaceGetDefault,
} from "../workspaces/manager.js";
import {
  formatError,
  formatResults,
} from "./context-search-format.js";
import {
  foldSourceSlug,
  searchAgentsProvider,
  searchFlowsProvider,
  searchFoldSource,
  searchForgeTemplatesProvider,
  searchFts5,
  searchSkillsProvider,
  searchToolsProvider,
  searchTriggersProvider,
} from "./context-search-providers.js";
import {
  aggregateQueryBuckets,
  allocateGroupedSessionResults,
  capSessionResultsPerChat,
  deduplicateResults,
  filterFoldFallbackResults,
  interleaveResults,
} from "./context-search-rank.js";
import {
  ALL_FTS5_TYPES,
  ContextSearchParams,
  DEFAULT_AGENTS_LIMIT,
  DEFAULT_FLOWS_LIMIT,
  DEFAULT_FOLD_LIMIT,
  DEFAULT_FOLD_TIMEOUT_MS,
  DEFAULT_FORGE_TEMPLATES_LIMIT,
  DEFAULT_FTS5_LIMIT,
  DEFAULT_FTS5_TIMEOUT_MS,
  DEFAULT_SKILLS_LIMIT,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TOOLS_LIMIT,
  DEFAULT_TRIGGERS_LIMIT,
  TimeoutError,
  UnifiedResult,
  searchCallBudgetMs,
  withTimeout,
} from "./context-search-shared.js";
import {
  formatSourceRejections,
  handleAddDefaults,
  handleRemoveDefaults,
  handleSetDefaults,
  handleSources,
  handleSync,
} from "./context-search-sources.js";
import {
  filterSearchHitsForProject,
  type ProjectSearchMembership,
} from "./project-membership.js";
import {
  querySearchIndex,
  type SearchQueryResult,
} from "./search-indexer.js";

/**
 * The project scope and source policy live beside this file
 * (`context-search-scope.ts`). They were split out of it so the callers that
 * use context_search as a SERVICE can bind them without this module's provider
 * fan-out. Imported for the fan-out below and re-exported here, so nothing that
 * bound these names through this module had to change.
 */
import {
  buildContextSearchResourceScope,
  buildProjectContextSearchScope,
  contextSourceResourceScope,
  filterProjectSkillShadows,
  MAX_SEARCH_SOURCES,
  projectScopeIncludesFlow,
  resolveContextSearchSources,
  type ProjectContextSearchScope,
} from "./context-search-scope.js";

export {
  buildContextSearchResourceScope,
  buildProjectContextSearchScope,
  filterProjectSkillShadows,
  MAX_SEARCH_SOURCES,
  projectScopeIncludesFlow,
  resolveContextSearchSources,
  type ProjectContextSearchScope,
};

/**
 * SPLIT, 2026-08-30. This file was 2,750 lines carrying five responsibilities.
 * It is now the entry point and the orchestration; the rest sit beside it:
 *
 *   context-search-shared.ts     the tuning constants and the result shape
 *   context-search-providers.ts  the eight backends, FTS5 rendering, banding
 *   context-search-format.ts     everything prompt-visible about a result
 *   context-search-rank.ts       dedup, the Fold fallback budget, interleave
 *   context-search-sources.ts    the four source-management actions
 *
 * Those five export freely so this one can bind them, and NOTHING re-exports
 * them onward. What this module publishes is the same twelve names it
 * published before the split -- pinned by
 * `context-search-export-surface.test.ts` -- because a caller able to run one
 * provider, or format its own results, would be a caller outside the source
 * policy every search goes through.
 */

/**
 * Three names the split moved into siblings but which the surface must keep
 * publishing: the two FTS5 renderers (a locator suite binds them directly) and
 * the flow-runtime scope predicate. Re-exported rather than left behind,
 * because the export-surface fence treats a LOST export as the same defect as
 * a gained one -- and it caught all three on the first run.
 */
export { buildFts5Path, buildFts5Snippet } from "./context-search-providers.js";
export { projectScopeIncludesRuntimeHit } from "./context-search-shared.js";

/** The tool's own parameter shape lives with the rest of the vocabulary now;
 *  re-exported because the seam and its RPC consumers bind it. */
export type { ContextSearchParams } from "./context-search-shared.js";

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

