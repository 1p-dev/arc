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

import { getSessionProjectId } from "../projects/store.js";
import { runContextSearchFanOut, type ContextSearchCallerPolicy } from "./context-search-fanout.js";
import { formatError, formatResults } from "./context-search-format.js";
import { foldSourceProjectRef, foldSourceSlug, RAW_FOLD_CEILINGS } from "./context-search-providers.js";
import {
  aggregateQueryBuckets,
  allocateGroupedSessionResults,
  capSessionResultsPerChat,
  deduplicateResults,
  filterFoldFallbackResults,
  interleaveResults,
  orderAndCapFoldResults,
  orderAndCapForgeTemplateResults,
} from "./context-search-rank.js";
/**
 * The project scope and source policy live beside this file
 * (`context-search-scope.ts`). They were split out of it so the callers that
 * use context_search as a SERVICE can bind them without this module's provider
 * fan-out. Re-exported here, so nothing that bound these names through this
 * module had to change.
 */
import {
  buildContextSearchResourceScope,
  buildProjectContextSearchScope,
  filterProjectSkillShadows,
  MAX_SEARCH_SOURCES,
  projectScopeIncludesFlow,
  resolveContextSearchSources,
  type ProjectContextSearchScope,
} from "./context-search-scope.js";
import {
  ALL_FTS5_TYPES,
  ContextSearchParams,
  DEFAULT_AGENTS_LIMIT,
  DEFAULT_FLOWS_LIMIT,
  DEFAULT_FOLD_LIMIT,
  DEFAULT_FORGE_TEMPLATES_LIMIT,
  DEFAULT_FTS5_LIMIT,
  DEFAULT_SKILLS_LIMIT,
  DEFAULT_TOOLS_LIMIT,
  DEFAULT_TRIGGERS_LIMIT,
  MAX_SKILLS_LIMIT,
  UnifiedResult,
} from "./context-search-shared.js";
import {
  handleAddDefaults,
  handleRemoveDefaults,
  handleSetDefaults,
  handleSources,
  handleSync,
} from "./context-search-sources.js";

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

export function createContextSearchTool(agentId: string, workspaceDir?: string, sessionKey?: string) {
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
            'Optional second query from a GENUINELY DIFFERENT angle. Highest-value use: concrete task + meta/catalogue ("upload telegram voice note and transcribe" + "skill for channel file handling") -- hits live skill/tool/flow catalogues directly. Also: literal-vs-symptom, implementation-vs-concept, your-phrasing-vs-operator-phrasing. Skip when the first query is the only obvious framing -- do NOT add a paraphrase.',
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
            'Dynamic source IDs to search (e.g. ["fold:agency-agent"]). Narrows this call to available sources within project, Memory and Workspace access; it never widens access. Max 8 -- more fails fast.',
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
            'ISO date, e.g. "2026-04-01" (a full RFC 3339 datetime also works). Only return timestamped FTS5 and Fold results on or after this date; a bare date is read as 00:00 UTC, so the named day is included. Catalogue providers without timestamps are skipped.',
        },
        before: {
          type: "string",
          description:
            'ISO date, e.g. "2026-04-01" (a full RFC 3339 datetime also works). Only return timestamped FTS5 and Fold results before this date; a bare date is read as 00:00 UTC, so the named day onward is excluded. Catalogue providers without timestamps are skipped.',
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
              description: "Max top-level FTS5 results (0 = skip). A session chat group counts as one. Default: 5.",
            },
            skills: {
              type: "number",
              description: "Max skill results (0 = skip). Default: 3, at most 5; ordered by relevance.",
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
                "Max Forge gallery template results. Off by default (0): pass a number to include " +
                "catalogue templates, e.g. 3 when the work might fit a ready-made agent. " +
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
        if (p.action === "sources") {
          return handleSources(agentId, projectId);
        }
        if (p.action === "sync") {
          return handleSync(agentId, projectId);
        }
        if (p.action === "set_defaults") {
          return handleSetDefaults(agentId, projectId, p.sourceIds ?? []);
        }
        if (p.action === "add_defaults") {
          return handleAddDefaults(agentId, projectId, p.sourceIds ?? []);
        }
        if (p.action === "remove_defaults") {
          return handleRemoveDefaults(agentId, projectId, p.sourceIds ?? []);
        }

        // Search mode -- need at least query or keywords
        if (!p.query && !p.keywords) {
          return handleSources(agentId, projectId);
        }

        return handleSearch(agentId, p, workspaceDir, projectId, { kind: "agent" });
      } catch (error) {
        return formatError((error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/** Who is searching: an agent under the source policy, or the operator
 *  reading one Memory Space. Defined with the fan-out that enforces it. */
export type { ContextSearchCallerPolicy };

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
 *  that build links (Memories SearchTab). Same policy, same output text.
 *
 *  `unsearchedSourceIds` names every Fold source the call was to search that
 *  gave no answer: never asked (refused, not a Fold source, past the source
 *  ceiling, no natural-language query) or failed in every query bucket. The
 *  text says the same in prose; this is for a caller that keeps only the hits
 *  and must still tell "matched nothing" from "did not answer" (#676). */
export async function handleSearchWithHits(
  agentId: string,
  params: ContextSearchParams,
  workspaceDir?: string,
  projectId?: string,
  callerPolicy: ContextSearchCallerPolicy = { kind: "agent" },
): Promise<{ text: string; hits: ContextSearchHit[]; unsearchedSourceIds: string[] }> {
  // Two-query mode: when query2 is set, per-provider defaults halve so total
  // output stays roughly comparable to single-query mode. User-supplied
  // provider caps always win.
  const hasQuery2 = !!params.query2;
  const providerDefaults = hasQuery2
    ? { fts5: 3, skills: 2, tools: 1, flows: 1, triggers: 1, fold: 3, forge_templates: 0, agents: 2 }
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

  const limits = {
    fts5: params.providers?.fts5 ?? providerDefaults.fts5,
    skills: params.providers?.skills ?? providerDefaults.skills,
    tools: params.providers?.tools ?? providerDefaults.tools,
    flows: params.providers?.flows ?? providerDefaults.flows,
    triggers: params.providers?.triggers ?? providerDefaults.triggers,
    fold: params.providers?.fold ?? providerDefaults.fold,
    forge_templates: params.providers?.forge_templates ?? providerDefaults.forge_templates,
    agents: params.providers?.agents ?? providerDefaults.agents,
  };

  const fan = await runContextSearchFanOut(
    agentId,
    params,
    {
      limits,
      skillsCeiling: MAX_SKILLS_LIMIT,
      foldCeilings: RAW_FOLD_CEILINGS,
      types: params.types ?? ALL_FTS5_TYPES,
      verbose: params.verbose === true,
      relaxed: params.relaxed === true,
      timeout: params.timeout,
    },
    workspaceDir,
    projectId,
    callerPolicy,
  );
  if (fan.kind === "refused") {
    return { text: fan.text, hits: [], unsearchedSourceIds: fan.unsearchedSourceIds };
  }
  const {
    buckets,
    skipped,
    strandRan,
    strandReturnedRows,
    backpressureSkips,
    foldSources,
    trimmedSources,
    unusableSourceIds,
    searchedSourceCount,
    foldRootPathBySlug,
    resourceSnapshot,
    startTime,
  } = fan;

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
  const agentsHeadroom = params.providers?.agents === undefined ? limits.agents : 0;
  const perBucketLimit =
    params.limit ??
    Math.max(
      7 + foldSources.length * providerDefaults.fold,
      explicitProviderCaps.length > 0 ? explicitSum + agentsHeadroom : 0,
    );
  // A source the caller PINNED goes to the front of the round-robin. Fold
  // strands are pushed last, so five unpinned groups filled `limit: 5` and the
  // one source the call actually named fell outside the cap -- the measured
  // cause of #676 on the tenant. Only the explicit form gets this: an
  // automatic project fan-out has asked for nothing in particular.
  const pinnedProviderBases = params.sources && params.sources.length > 0 ? new Set(["fold"]) : undefined;
  for (const b of buckets) {
    const deduped = deduplicateResults(b.results);
    b.results = allocateGroupedSessionResults(interleaveResults(deduped, pinnedProviderBases), perBucketLimit);
  }
  const aggregatedResults = hasQuery2
    ? aggregateQueryBuckets(buckets.map((bucket) => bucket.results))
    : (buckets[0]?.results ?? []);
  const results = capSessionResultsPerChat(
    orderAndCapForgeTemplateResults(orderAndCapFoldResults(filterFoldFallbackResults(aggregatedResults))),
  );

  // The two accounting lines the answer owes, in the order the strands ran.
  //
  // `emptyStrands` -- ran, returned nothing. A Fold source carries the project
  // reference it was searched against, because that single fact turns "the
  // Memory Space is empty" into a comparison the operator can make against
  // their own `POST /projects/<ref>/search` in one step. It is exactly the
  // check that would have named the #676 fault in seconds.
  //
  // `droppedStrands` -- returned rows that no longer appear anywhere in the
  // displayed set. Merging keeps a provider's tag on the surviving row
  // (`fts5+fold:x`), so this is only ever the result cap or a rank filter
  // eating the last row a source contributed. Reporting overall success while
  // that happens to a requested source is the defect, not the trimming.
  const foldProjectRefById = new Map(foldSources.map((source) => [source.id, foldSourceProjectRef(source)]));
  // A Fold strand is labelled by its SOURCE ID but tagged on a row by its
  // slug, and the two are not always the same string (a manual source's id is
  // `manual-fold:<name>`). Comparing the label against the displayed tags
  // directly would report every such source as dropped on every search.
  const providerTagByLabel = new Map(foldSources.map((source) => [source.id, `fold:${foldSourceSlug(source)}`]));
  const displayedStrands = new Set(results.flatMap((result) => result.provider.split("+")));
  const emptyStrands: string[] = [];
  const droppedStrands: string[] = [];
  for (const label of strandRan) {
    if (!strandReturnedRows.has(label)) {
      const projectRef = foldProjectRefById.get(label);
      emptyStrands.push(projectRef ? `${label} (fold project ${projectRef})` : label);
    } else if (!displayedStrands.has(providerTagByLabel.get(label) ?? label)) {
      droppedStrands.push(label);
    }
  }

  const elapsed = Math.round(performance.now() - startTime);

  const text = formatResults({
    buckets,
    results,
    skipped,
    emptyStrands,
    droppedStrands,
    elapsed,
    agentId,
    backpressureSkips,
    trimmedSources,
    searchedSourceCount,
    foldRootPathBySlug,
    memoryProvenanceByFoldSlug: resourceSnapshot.memoryProvenanceByFoldSlug,
    detail: params.detail === true,
  });
  const foldSourceIds = new Set(foldSources.map((source) => source.id));
  const failedFoldSourceIds = fan.rejectedLabels.filter((label) => foldSourceIds.has(label) && !strandRan.has(label));
  // Keywords-only: the Fold strands were skipped above for want of a query.
  const unasked = !params.query && limits.fold > 0 ? [...foldSourceIds] : [];
  const unsearchedSourceIds = [
    ...new Set([...unusableSourceIds, ...trimmedSources, ...unasked, ...failedFoldSourceIds]),
  ];
  return { text, hits: collectHits(results, hasQuery2), unsearchedSourceIds };
}
