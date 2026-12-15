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

import { agentProfileForceLoadsSkill } from "../agents/agent-profiles/resolve.js";
import { LEGACY_FOLD_TAG_PREFIX } from "../canon/memory-space-ref-legacy.js";
import type { PlayerOneConfig } from "../config/config.js";
import { getSessionProjectId } from "../projects/store.js";
import { PUBLIC_CHATS_PARAM, PUBLIC_CHATS_PARAM_DESCRIPTION } from "../sessions/public-chat.js";
import { namedSourceTags, runContextSearchFanOut } from "./context-search-fanout.js";
import { formatError, formatResults } from "./context-search-format.js";
import { foldSourceProjectRef, fullTextWorkspaceHeaders, RAW_FOLD_CEILINGS } from "./context-search-providers.js";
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
import {
  classifyContextSearchCall,
  handleRankedSearch,
  notSearchedNote,
  RAW_BRIEF_NOTE,
} from "./context-search-ranked.js";
import { handleFoldRead } from "./context-search-read.js";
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
  resultCap,
  UnifiedResult,
} from "./context-search-shared.js";
import {
  handleAddDefaults,
  handleRemoveDefaults,
  handleSetDefaults,
  handleSources,
  handleSync,
} from "./context-search-sources.js";
import { pointersOnly, readHydrateOptions } from "./hydrate/options.js";
import { handleNamedSources } from "./sources/named-sources-list.js";
import { foldSourceTag } from "./sources/refs.js";
import { buildSearchStatusLines, type RepoSearchCounts } from "./sources/repos.js";
import { refsByFoldSlug } from "./sources/space-refs.js";
import type { ContextSearchCallerPolicy } from "./sources/types.js";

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
  config?: PlayerOneConfig;
  agentDir?: string;
  /** Optional explicit Account Pool ID fencing search ranking and credentials. */
  poolId?: string;
  /** Optional project ID for pool hierarchy resolution when `poolId` is unset. */
  projectId?: string;
  /** The provider and model serving the calling agent's turn: the ranker's
   *  last resort is the model the turn runs on. */
  modelProvider?: string;
  modelId?: string;
  /** Whether the run's sender is the owner: owner-only tools attach for the
   *  owner alone, as tools_load reads the same flag. Absent reads as not. */
  senderIsOwner?: boolean;
  /** The running turn's id, used to verify the turn carries the owner flag. */
  runId?: string;
  /** Who is searching: the agent's own source policy unless said. The
   *  operator's key (`harness-search.ts`) searches every memory space here. */
  callerPolicy?: ContextSearchCallerPolicy;
};

export function createContextSearchTool(
  agentId: string,
  workspaceDir?: string,
  sessionKey?: string,
  options: ContextSearchToolOptions = {},
) {
  const hasNanoLoop = agentProfileForceLoadsSkill(agentId, "nano-loop");
  const boundaryPrefix = hasNanoLoop
    ? ""
    : "Your first call at every boundary: a new conversation, a new task, or a change of direction. Skip it only when the answer is the same for everyone and touches nothing this person owns, chose or configured. ";
  return {
    name: "context_search",
    label: "Context Search",
    description:
      boundaryPrefix +
      "Searches memory, files, past chats, jobs, skills, tools, flows and agents; a judge reads the results against your `brief` and returns what you need: matching notes and files, full skills, attached tools ready to call, and pointers with sizes to the rest. Items this chat already holds are named rather than repeated, and return after compaction. `query` and `keywords` decide what can be found; `brief` decides what you get. Work from the result and search again for a different subject. If you can already name a skill or tool, load it directly with skills_load or tools_load. Do not run `raw: true` alongside a ranked search.",
    parameters: {
      type: "object",
      properties: {
        brief: {
          type: "string",
          description:
            "Needed unless raw. What you're doing and what you're looking for, the most important first (a file, a past decision, a skill, a tool, an agent to hand work to...), with what you already know (facts, not guesses), any exact names or error text, and what to leave out. The judge sees only this, so say what would actually help you. No contact details.",
        },
        query: {
          type: "string",
          description:
            "What you're looking for, as a sentence: searched by meaning in memory, and by keyword too when you give no keywords. A search needs query or keywords.",
        },
        query2: {
          type: "string",
          description:
            "A second, different angle, usually the capability behind the task (writing, connecting, researching), which helps reach the right skills and tools. Not a rewording of query.",
        },
        keywords: {
          type: "string",
          description:
            "A few exact terms (names, file names, error text) for the keyword sources: files, chats, jobs, skills, tools, flows. Without query, memory is not searched.",
        },
        after: {
          type: "string",
          description:
            'ISO date or datetime ("2026-04-01" is 00:00 UTC). Only timestamped results on or after it; catalogue sources are skipped.',
        },
        before: {
          type: "string",
          description: "Same form as after; only results before it.",
        },
        sources: {
          type: "array",
          items: { type: "string" },
          description:
            'Fold source IDs to search, e.g. ["fold:player-one"]. Narrows within your access, never widens it. Max 10.',
        },
        repos: {
          type: "array",
          items: { type: "string" },
          description: "Repositories you are working in, by name (`owner/repo`): their memory is searched too.",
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
          description: "Per source: 0 turns it off, a number caps it. With raw, forge_templates is off unless set.",
        },
        raw: {
          type: "boolean",
          description:
            "true: the unranked list grouped by source, whatever else is sent. For exact lookups, catalogue sweeps, or after ranking failed.",
        },
        [PUBLIC_CHATS_PARAM]: {
          type: "boolean",
          description: PUBLIC_CHATS_PARAM_DESCRIPTION,
        },
        limit: {
          type: "number",
          description:
            "Result cap. Ranked: the rows shown, never more than 10. Raw: top-level results, a chat counting as one.",
        },
        attach: {
          type: "array",
          items: { type: "string", enum: ["skills", "tools", "memory"] },
          description:
            "Which kinds the result may bring in, default all three. [] gives pointers only, for when you want to know what exists rather than do the work.",
        },
        budget: {
          type: "number",
          description:
            "Roughly how many bytes the result may bring in (default 50000). It stays as small as the task allows.",
        },
        refresh: {
          type: "array",
          items: { type: "string" },
          description: "Skills or notes to bring in again, by name or reference, though this chat already has them.",
        },
        timeout: {
          type: "number",
          description: "Per-source timeout in ms (raw only).",
        },
        types: {
          type: "array",
          items: { type: "string" },
          description:
            "Full-text document types, default all: job, task, session, session_message, compaction_report, workspace_file, agent, skill (raw only).",
        },
        verbose: {
          type: "boolean",
          description: "Return each forge_templates hit as its full catalogue section (raw only).",
        },
        detail: {
          type: "boolean",
          description: "Include diagnostic metadata such as transcript lineage (raw only).",
        },
        relaxed: {
          type: "boolean",
          description: "Looser forge_templates matching when used with verbose (raw only).",
        },
        action: {
          type: "string",
          enum: [
            "search",
            "sources",
            "named_sources",
            "sync",
            "set_defaults",
            "add_defaults",
            "remove_defaults",
            "read",
          ],
          description:
            "Default is search (leaving action out still searches). Other actions: read opens a via read row's file; named_sources lists named-only sources (optional query); sources lists the project's custom Fold sources, sync re-discovers them, set_defaults, add_defaults and remove_defaults replace, add or remove them.",
        },
        sourceIds: {
          type: "array",
          items: { type: "string" },
          description: "Custom standalone Fold-source IDs for the three defaults actions; any other ID is rejected.",
        },
        source: { type: "string", description: "read: fold:<slug>." },
        path: { type: "string", description: "read: the path." },
        lines: { type: "string", description: 'read: "120-160".' },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const p = params as ContextSearchParams;
      const callerPolicy: ContextSearchCallerPolicy = options.callerPolicy ?? {
        kind: "agent",
        ...(options.senderIsOwner !== undefined ? { senderIsOwner: options.senderIsOwner } : {}),
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
      };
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
        if (p.action === "named_sources") {
          return handleNamedSources(agentId, projectId, typeof p.query === "string" ? p.query : undefined);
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
        if (p.action === "read") {
          return await handleFoldRead(agentId, projectId, params, callerPolicy);
        }

        const call = classifyContextSearchCall(params);
        switch (call.mode) {
          case "error":
            return call.message;
          case "sources":
            return handleSources(agentId, projectId);
          case "raw": {
            // Today's search, byte for byte (context-search.raw-pin.test.ts),
            // with one line first when a brief came along, which raw ignores.
            const onAnsweredRepos =
              sessionKey && callerPolicy.kind === "agent"
                ? async (repos: readonly string[]) => {
                    const mod = await import("./context-search-ranker.runtime.js");
                    if (typeof mod.recordSessionSearchedRepos === "function") {
                      await mod.recordSessionSearchedRepos({ agentId, sessionKey }, repos);
                    }
                  }
                : undefined;
            const text = await handleSearch(agentId, p, workspaceDir, projectId, callerPolicy, onAnsweredRepos);
            return typeof p.brief === "string" && p.brief.trim() ? `${RAW_BRIEF_NOTE}\n${text}` : text;
          }
          case "ranked": {
            // Hydration is the default (private-repo/1p/plans/hydrated-context-search/):
            // `attach: []` asks for today's pointer-only result instead.
            const hydrate = readHydrateOptions(params);
            const ignored = [...(call.ignored ?? []), ...hydrate.malformed];
            if (pointersOnly(hydrate)) {
              const { createRankedSearchDeps } = await import("./context-search-ranker.runtime.js");
              return await handleRankedSearch(
                { agentId, workspaceDir, projectId, sessionKey, callerPolicy },
                p,
                call.brief,
                createRankedSearchDeps({ agentId, workspaceDir, sessionKey, ...options }),
                ignored,
              );
            }
            const { createHydratedSearchDeps } = await import("./context-search-hydrated.runtime.js");
            const { handleHydratedSearch } = await import("./context-search-hydrated.js");
            return await handleHydratedSearch(
              { agentId, workspaceDir, projectId, sessionKey, callerPolicy },
              p,
              call.brief,
              hydrate,
              createHydratedSearchDeps({ agentId, workspaceDir, sessionKey, ...options }),
              ignored,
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
  onAnsweredRepos?: (repos: readonly string[]) => Promise<void>,
): Promise<string> {
  return (await handleSearchWithHits(agentId, params, workspaceDir, projectId, callerPolicy, onAnsweredRepos)).text;
}

/** handleSearch plus the structured hits behind the text -- for RPC consumers
 *  that build links (Memories SearchTab). Same policy, same output text.
 *
 *  `unsearchedSourceIds` names every Fold source the call was to search that
 *  gave no answer: never asked (refused, not a Fold source, past the source
 *  ceiling, no natural-language query) or failed in every query bucket. The
 *  text says the same in prose; this is for a caller that keeps only the hits
 *  and must still tell "matched nothing" from "did not answer" (#676).
 *  `notSearched` is the same in one line, naming every source and memory
 *  space the call did not search and why, for a caller that shows no text. */
export async function handleSearchWithHits(
  agentId: string,
  params: ContextSearchParams,
  workspaceDir?: string,
  projectId?: string,
  callerPolicy: ContextSearchCallerPolicy = { kind: "agent" },
  onAnsweredRepos?: (repos: readonly string[]) => Promise<void>,
): Promise<{
  text: string;
  hits: ContextSearchHit[];
  unsearchedSourceIds: string[];
  notSearched: string | null;
}> {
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
    return { text: fan.text, hits: [], unsearchedSourceIds: fan.unsearchedSourceIds, notSearched: fan.text };
  }
  if (fan.answeredRepos && fan.answeredRepos.length > 0 && onAnsweredRepos) {
    await onAnsweredRepos(fan.answeredRepos);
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
    foldRoots,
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
    resultCap(params.limit) ??
    Math.max(
      7 + foldSources.length * providerDefaults.fold,
      explicitProviderCaps.length > 0 ? explicitSum + agentsHeadroom : 0,
    );
  // The sources the call NAMED take the budget first: their rows lead the
  // round-robin and no Fold cap cuts them, and the rest (the caller's own
  // Memory Spaces, the catalogues, full text) fill what is left. Fold strands
  // are pushed last, so five unnamed groups filled `limit: 5` and the one
  // source the call named fell outside the cap (#676); on mai the six-row
  // Fold cap went to two own Spaces and dropped the named fold space (roll
  // 60). An automatic fan-out has named nothing.
  const named = namedSourceTags(fan);
  for (const b of buckets) {
    const deduped = deduplicateResults(b.results);
    b.results = allocateGroupedSessionResults(interleaveResults(deduped, named), perBucketLimit);
  }
  const aggregatedResults = hasQuery2
    ? aggregateQueryBuckets(buckets.map((bucket) => bucket.results))
    : (buckets[0]?.results ?? []);
  const results = capSessionResultsPerChat(
    orderAndCapForgeTemplateResults(orderAndCapFoldResults(filterFoldFallbackResults(aggregatedResults, named), named)),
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
  const providerTagByLabel = new Map(foldSources.map((source) => [source.id, foldSourceTag(source)]));
  // Each line names a source the way `sources` takes it back (`foldSourceRef`).
  const shownAs = (id: string) => fan.sourceRefs.get(id) ?? id;
  const displayedStrands = new Set(results.flatMap((result) => result.provider.split("+")));
  // What fitted the result cap, before the per-kind caps ran: a strand that
  // got that far was cut by a cap `limit` does not move, and is told so.
  const withinLimit = new Set(aggregatedResults.flatMap((result) => result.provider.split("+")));
  const emptyStrands: string[] = [];
  const droppedStrands: string[] = [];
  const foldCappedStrands: string[] = [];
  const kindCappedStrands: string[] = [];
  for (const label of strandRan) {
    const tag = providerTagByLabel.get(label) ?? label;
    if (!strandReturnedRows.has(label)) {
      const projectRef = foldProjectRefById.get(label);
      emptyStrands.push(projectRef ? `${shownAs(label)} (fold project ${projectRef})` : shownAs(label));
    } else if (displayedStrands.has(tag)) {
      continue;
    } else if (!withinLimit.has(tag)) {
      droppedStrands.push(shownAs(label));
    } else if (tag.startsWith(LEGACY_FOLD_TAG_PREFIX)) {
      foldCappedStrands.push(shownAs(label));
    } else {
      kindCappedStrands.push(shownAs(label));
    }
  }

  const elapsed = Math.round(performance.now() - startTime);
  // Full-text workspace file rows show their matched text without the search
  // indexer's header block, whose workspace lines come from here (#827).
  const workspaceHeaders = await fullTextWorkspaceHeaders(results);

  const rawCountsBySourceId = new Map<string, RepoSearchCounts>();
  if (fan.repoMatches && fan.repoMatches.length > 0) {
    const sourceIdByTag = new Map(foldSources.map((source) => [foldSourceTag(source), source.id]));
    for (const row of results) {
      for (const part of row.provider.split("+")) {
        const sourceId = sourceIdByTag.get(part);
        if (sourceId) {
          const prev = rawCountsBySourceId.get(sourceId);
          rawCountsBySourceId.set(sourceId, { shown: (prev?.shown ?? 0) + 1 });
        }
      }
    }
  }
  const statusLines = buildSearchStatusLines({
    repoMatches: fan.repoMatches,
    timedOutSources: fan.timedOutSources,
    ranSourceIds: strandRan,
    failedReasons: fan.failedReasons,
    countsBySourceId: rawCountsBySourceId,
    spaceLabels: fan.spaceLabels,
  });

  const resultsText = formatResults({
    buckets,
    results,
    skipped,
    ...(statusLines.length > 0 ? { statusLines } : {}),
    emptyStrands,
    droppedStrands,
    foldCappedStrands,
    kindCappedStrands,
    elapsed,
    agentId,
    backpressureSkips,
    trimmedSources: trimmedSources.map(shownAs),
    searchedSourceCount,
    foldRoots,
    workspaceHeaders,
    memoryProvenanceByFoldSlug: resourceSnapshot.memoryProvenanceByFoldSlug,
    spaceRefs: refsByFoldSlug(foldSources, fan.sourceRefs),
    spaceLabels: fan.spaceLabels,
    ...(callerPolicy.kind === "operator"
      ? {
          trimmedAdvice:
            "The spaces searched are those whose descriptions fit the query best; name others in `sources` to search them.",
          refRows: true,
        }
      : {}),
    detail: params.detail === true,
  });
  // A pinned source this chat cannot search was ignored: one line says so.
  const text = fan.sourceNote ? `${fan.sourceNote}\n${resultsText}` : resultsText;
  const foldSourceIds = new Set(foldSources.map((source) => source.id));
  const failedFoldSourceIds = fan.rejectedLabels.filter((label) => foldSourceIds.has(label) && !strandRan.has(label));
  // Keywords-only: the Fold strands were skipped above for want of a query.
  const unasked = !params.query && limits.fold > 0 ? [...foldSourceIds] : [];
  const unsearchedSourceIds = [
    ...new Set([...fan.ignoredSourceIds, ...unusableSourceIds, ...trimmedSources, ...unasked, ...failedFoldSourceIds]),
  ];
  return {
    text,
    hits: collectHits(results, hasQuery2),
    unsearchedSourceIds,
    notSearched: notSearchedNote({
      buckets,
      skipped,
      trimmedSources,
      sourceRefs: fan.sourceRefs,
      spaceLabels: fan.spaceLabels,
    }),
  };
}
