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

import type { EasyConfig } from "../config/config.js";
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
import { classifyContextSearchCall, handleRankedSearch } from "./context-search-ranked.js";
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

/** What the ranker needs from the calling turn, beyond the agent itself. */
export type ContextSearchToolOptions = {
  config?: EasyConfig;
  agentDir?: string;
  /** The provider serving the calling agent's turn: the chat ranker's
   *  fallback runs on the cheapest model of this provider. */
  modelProvider?: string;
};

export function createContextSearchTool(
  agentId: string,
  workspaceDir?: string,
  sessionKey?: string,
  options: ContextSearchToolOptions = {},
) {
  return {
    name: "context_search",
    label: "Context Search",
    description:
      "Default discovery search across skills, tools, flows, triggers, agents, Forge templates, chats, jobs, tasks, workspace files and Fold memory. Give a `brief` and a ranker model reads every result against it: you get back only the items worth checking, best first, each with the probability that you need it and the identifier your next call takes. `query`, `query2` and `keywords` decide what is found; `brief` decides what is kept. `raw: true` returns the unranked list grouped by source instead.",
    parameters: {
      type: "object",
      properties: {
        brief: {
          type: "string",
          description:
            "What you are working on, what you need to find and what kind of thing it is (a skill or tool to use, a flow, an agent to hand work to, a past decision, a chat, a job, code, a file), what you already know, and any exact names or error text. Name every kind you would use: the ranker reads the brief literally and drops kinds it does not ask for. Nothing else from the chat reaches it.",
        },
        query: {
          type: "string",
          description:
            "Natural-language question for semantic search (Fold). Without keywords it also drives the keyword sources.",
        },
        query2: {
          type: "string",
          description:
            'Optional second query from a GENUINELY DIFFERENT angle, e.g. the concrete task plus the catalogue it belongs to ("upload telegram voice note and transcribe" + "skill for channel file handling"). Never a paraphrase.',
        },
        keywords: {
          type: "string",
          description:
            "Exact words for the full-text, skill, tool and flow sources. Falls back to query. Without query, Fold is not searched.",
        },
        after: {
          type: "string",
          description:
            'ISO date or RFC 3339 datetime, e.g. "2026-04-01" (a bare date is 00:00 UTC). Only timestamped results on or after it; sources without timestamps are skipped.',
        },
        before: {
          type: "string",
          description: "Same form as after. Only timestamped results before it.",
        },
        sources: {
          type: "array",
          items: { type: "string" },
          description:
            'Dynamic source IDs to search (e.g. ["fold:agency-agent"]). Narrows this call to available sources within project, Memory and Workspace access; it never widens access. Max 8 -- more fails fast.',
        },
        providers: {
          type: "object",
          properties: {
            fold: { type: "number" },
            fts5: { type: "number" },
            skills: { type: "number" },
            flows: { type: "number" },
            triggers: { type: "number" },
            tools: { type: "number" },
            forge_templates: { type: "number" },
            agents: { type: "number" },
          },
          description:
            "Per-source switches: 0 turns a source off. Ranked, a number caps a source below its own cap (15 for Fold and full text, 10 for skills and tools, 5 for the rest). With raw: true it is that source's result limit (defaults: fold 5 per source, fts5 5, skills 3 and at most 5, tools 2, flows 2, triggers 2, agents 5, forge_templates 0).",
        },
        raw: {
          type: "boolean",
          description:
            "true returns the unranked list grouped by source, as before ranking: for when ranking failed or you need the whole list. Only raw takes limit, timeout, types, verbose, detail and relaxed.",
        },
        limit: {
          type: "number",
          description: "raw: true only. Top-level result cap; a chat counts as one result.",
        },
        timeout: {
          type: "number",
          description: "raw: true only. Override every source's timeout in ms.",
        },
        types: {
          type: "array",
          items: { type: "string" },
          description:
            'raw: true only. Full-text document types, default all: "job", "task", "session", "session_message", "compaction_report", "workspace_file", "agent", "skill".',
        },
        verbose: {
          type: "boolean",
          description:
            "raw: true only. Expand each forge_templates hit to its full catalogue section (the Forge matching flow).",
        },
        detail: {
          type: "boolean",
          description: "raw: true only. Include diagnostic metadata such as transcript lineage.",
        },
        relaxed: {
          type: "boolean",
          description:
            "raw: true only. Loosen forge_templates matching so weaker matches surface (the Forge matching flow, with verbose).",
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

        // Management actions stay exactly as they were: parameter validation
        // below is for searches only.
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

        const call = classifyContextSearchCall(params);
        switch (call.mode) {
          case "error":
            return call.message;
          case "sources":
            return handleSources(agentId, projectId);
          case "raw":
            // Today's search, byte for byte (context-search.raw-pin.test.ts).
            return handleSearch(agentId, p, workspaceDir, projectId, { kind: "agent" });
          case "ranked": {
            const { createRankedSearchDeps } = await import("./context-search-ranker.runtime.js");
            return await handleRankedSearch(
              { agentId, workspaceDir, projectId },
              p,
              call.brief,
              createRankedSearchDeps({ agentId, workspaceDir, sessionKey, ...options }),
            );
          }
        }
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
