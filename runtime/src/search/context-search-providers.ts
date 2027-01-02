/**
 * The eight providers the `context_search` fan-out runs, the rendering of an
 * FTS5 hit into a path and a snippet, and the score banding that trims one Fold
 * source's rows.
 *
 * One function per backend -- FTS5, skills, tools, toolsets, flows, triggers,
 * agents, Forge templates and one Fold source -- each returning the shared
 * `UnifiedResult` shape, so the ranking above them does not care where a row
 * came from. Split out of `context-search.ts` on 2026-08-30. Bodies verbatim.
 */

import {
  listForgeTemplatesByCategory,
  renderTemplateSection,
  searchForgeTemplates,
} from "../agents/forge/template-search.js";
import { type AgentProfile } from "../agents/registry/builtin-profiles.js";
import { getAllAgentProfiles } from "../agents/registry/profiles.js";
import { resolveAgentSkillRole } from "../agents/skills/agent-skill-role.js";
import { skillsNotForChat } from "../agents/skills/harness-chat.js";
import { formatSearchableSkillLocation } from "../agents/skills/output.js";
import { resolveSkillsLeftOutOfSearch } from "../agents/skills/prefix-held.js";
import { resolveSkillWithContext, type SkillResolutionContext } from "../agents/skills/resolution.js";
import { skillSearchFacts, type SkillSearchFacts } from "../agents/skills/skill-search-facts.js";
import { searchSkills, type SearchableSkill } from "../agents/skills/sync.js";
import { searchTools, type ToolEntry } from "../agents/tools/registry/catalog.js";
import { toolSchemaBytes, toolsetSchemaBytes } from "../agents/tools/registry/tool-size.js";
import { searchToolsets } from "../agents/tools/registry/toolsets.js";
import { legacyFoldTag } from "../canon/memory-space-ref-legacy.js";
import { type ContextSource } from "../context-sources/service.js";
import { type SourceHit } from "../context-sources/source-backend.js";
import { searchFlowRuntime, type FlowRuntimeHit } from "../flowdown/runtime-search.js";
import { searchFlows, type SearchableFlow } from "../flowdown/search.js";
import { type GateRunOptions } from "../infra/request-gate.js";
import { foldSourceProjectRef } from "../memory-providers/fold-community/index.js";
import { providerFor } from "../memory-providers/registry.js";
import { toChatReference } from "../sessions/chat-reference.js";
import { type ChatRowSpeaker } from "../sessions/chat-row-speaker.js";
import { getAgentWorkspaceIdSync, workspaceGet, workspaceGetDefault } from "../workspaces/manager.js";
import { admitChatHits, readableSessionKeys, type ChatHitReader } from "./chat-hit-access.js";
import { productionChatMeaningDeps } from "./chat-meaning/deps.js";
import { mergeKeywordAndMeaningHits } from "./chat-meaning/merge.js";
import { chatMeaningQueryVector } from "./chat-meaning/query.js";
import { indexedWorkspaceHeader } from "./context-search-candidates.js";
import { allocateGroupedSessionResults } from "./context-search-rank.js";
import {
  filterProjectSkillShadows,
  projectScopeIncludesFlow,
  type ProjectContextSearchScope,
} from "./context-search-scope.js";
import {
  ALL_FTS5_TYPES,
  FOLD_BAND_SLACK,
  FOLD_BAND_WIDTH,
  FOLD_HARD_CEILING,
  FOLD_RAW_FETCH,
  FOLD_SNIPPET_LENGTH,
  FULL_TEXT_CHAT_TYPES,
  MAX_SESSION_RESULTS_PER_CHAT,
  RankFacts,
  SessionSearchLocator,
  SourceNotSearchedError,
  UnifiedResult,
  firstSentence,
  projectScopeIncludesRuntimeHit,
  stripHighlight,
  truncate,
  MAX_SKILLS_LIMIT,
} from "./context-search-shared.js";
import { filterSearchHitsForProject } from "./project-membership.js";
import { querySearchIndex, type SearchIndexGateOptions, type SearchQueryResult } from "./search-indexer.js";
import { foldSourceSlug } from "./sources/refs.js";
import { filterUnprojectedWorkspaceHits } from "./workspace-scope.js";

// ---------------------------------------------------------------------------
// Provider implementations
// ---------------------------------------------------------------------------

export async function searchFts5(
  keywords: string,
  types: string[],
  limit: number,
  after: string | undefined,
  before: string | undefined,
  gateOpts: SearchIndexGateOptions | undefined,
  projectScope: ProjectContextSearchScope | undefined,
  projectSkillNames: ReadonlySet<string> | undefined,
  /** The caller, as its `skills_load` resolves: which skill rows it may see. */
  skillCaller: SkillResolutionContext,
  /** Who reads the chat rows: a public sandboxed agent's chats are left out
   *  unless this reader may see them (`chat-hit-access.ts`, audit item A3). */
  chatReader: ChatHitReader,
  /** The call's natural-language question: with "Search chats by meaning" on,
   *  chats are found by meaning as well as by words (`search/chat-meaning/`). */
  meaningQuery?: string,
  /** Authorised workspace ids for an unprojected search (`projectScope === undefined`),
   *  so project-private and other agents' private workspaces stay excluded from FTS5. */
  allowedWorkspaceIds?: ReadonlySet<string>,
  /** Called when the indexer returned partial pass-1 hits after the wider pass timed out. */
  onPartial?: () => void,
): Promise<UnifiedResult[]> {
  // Build filters
  const filterParts: string[] = [];
  if (types.length > 0 && types.length < ALL_FTS5_TYPES.length) {
    const typeClause = types.map((t) => `type = ${JSON.stringify(t)}`).join(" OR ");
    filterParts.push(types.length > 1 ? `(${typeClause})` : typeClause);
  }
  if (after) {
    filterParts.push(`updated_at >= ${JSON.stringify(after)}`);
  }
  if (before) {
    filterParts.push(`updated_at <= ${JSON.stringify(before)}`);
  }

  const filter = filterParts.length > 0 ? filterParts.join(" AND ") : undefined;

  // Meaning search, when the operator switched it on and the call asked a question in words: the question's vector
  // goes with the keyword search, so the indexer finds the nearest chat titles and summaries inside the same filter.
  const meaning = meaningQuery ? await chatMeaningQueryVector(meaningQuery, productionChatMeaningDeps) : undefined;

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
              // The chats this reader may see, so a public chat never takes a
              // place in the ranked page (the filter below is the guarantee).
              sessions: readableSessionKeys(projectScope.sessions, chatReader),
              workspaces: [...projectScope.workspaces],
              jobs: [...projectScope.jobs],
              agents: [...projectScope.agents],
            },
          }
        : allowedWorkspaceIds !== undefined
          ? { workspaceIds: [...allowedWorkspaceIds] }
          : {}),
      ...(meaning?.ok
        ? { vector: { model: meaning.model, values: meaning.values, limit: Math.min(limit * 2, 50) } }
        : {}),
    },
    gateOpts,
  );
  if (result.partial) {
    onPartial?.();
  }

  // Both lists made one, then every filter below runs on the meaning hits exactly as on the keyword hits.
  const { hits: foundHits, byMeaning } = mergeKeywordAndMeaningHits(result.hits, result.vectorHits ?? []);
  const projectHits = projectScope ? filterSearchHitsForProject(foundHits, projectScope) : foundHits;
  // Without a project, membership isn't sent; enforce workspace scope on `workspace_file`
  // hits here as the runtime-side guarantee beside the indexer's SQL push-down.
  const workspaceScopedHits = projectScope
    ? projectHits
    : filterUnprojectedWorkspaceHits(projectHits, allowedWorkspaceIds);
  const unshadowedHits = filterProjectSkillShadows(workspaceScopedHits, projectSkillNames);
  const { hits: loadableHits, facts: skillFacts } = await filterLoadableSkillHits(unshadowedHits, skillCaller);
  // Without a project there is no membership to narrow, so this is the only
  // place a public chat is left out; with one, it is the second.
  const readableHits = admitChatHits(loadableHits, chatReader);

  const mappedHits = readableHits
    .map(({ hit, speaker }) => {
      const docType = (hit.type as string) ?? "";
      const path = buildFts5Path(hit, docType);
      const snippet = buildFts5Snippet(hit, docType);
      const session = speaker ? buildFts5SessionLocator(hit, docType, speaker) : undefined;

      // Skip results with no useful content
      if (!snippet) {
        return null;
      }

      return {
        provider: "fts5",
        type: docType,
        path,
        snippet,
        ...(session ? { session } : {}),
        rank: withSkillFacts(buildFts5RankFacts(hit, docType), skillFacts),
        ...(typeof hit.id === "string" && byMeaning.has(hit.id) ? { matchedBy: "meaning" } : {}),
      } as UnifiedResult;
    })
    .filter((r): r is UnifiedResult => r !== null);

  return allocateGroupedSessionResults(mappedHits, limit);
}

/**
 * The full-text skill rows this caller's `skills_load` accepts, with every
 * other row untouched.
 *
 * The index is the instance's, not the caller's: the search indexer files
 * every registered agent's workspace skills in one table
 * (`services/search-indexer/src/sources/player-one.ts`), and a row outlives
 * its folder until the next pass. `skills_load` resolves for one caller only:
 * its project, its own workspace, its role tree and the shared trees. So a row
 * could name a skill the agent cannot load, such as another agent's workspace
 * skill (`writing-style` from main's workspace, offered to pip on mai,
 * 2026-10-16, and refused by the load that followed).
 *
 * Each name is asked of the loader's own resolver, so the two cannot drift.
 * The explicit-load rescue is not used (`resolution.ts` keeps it off every
 * path but `skills_load`), so a skill written since the catalog's last sweep
 * may be missing from this strand for a few minutes. The skills catalogue
 * strand walks the workspace live and still lists it, and a missing row is
 * the safe way round: a listed name that will not load is the defect. A skill
 * the caller's kind of chat is not given (`skillsNotForChat`) is left out too.
 *
 * It also returns what the body the loader read says about itself (description
 * and size), keyed by name, so the rows that survive can carry them.
 */
async function filterLoadableSkillHits(
  hits: Array<Record<string, unknown>>,
  caller: SkillResolutionContext,
): Promise<{ hits: Array<Record<string, unknown>>; facts: ReadonlyMap<string, SkillSearchFacts> }> {
  const skillName = (hit: Record<string, unknown>) => nonEmptyHitString(hit.skill_key) ?? "";
  const names = [...new Set(hits.filter((hit) => hit.type === "skill").map(skillName))];
  if (names.length === 0) {
    return { hits, facts: new Map() };
  }
  const resolved = await Promise.all(
    names.map(async (name) => ({ name, skill: await resolveSkillWithContext(name, caller).catch(() => null) })),
  );
  // The loader already read each body it accepts, so the description the judge
  // reads and the skill's size come from that read: the skill this caller would
  // load, not a same-named one elsewhere.
  const facts = new Map<string, SkillSearchFacts>();
  for (const { name, skill } of resolved) {
    if (skill?.content) {
      facts.set(name, skillSearchFacts(skill.content));
    }
  }
  const notForChat = skillsNotForChat(caller.sessionKey);
  const loadable = new Set(
    resolved.filter(({ name, skill }) => skill !== null && !notForChat.has(name)).map(({ name }) => name),
  );
  return { hits: hits.filter((hit) => hit.type !== "skill" || loadable.has(skillName(hit))), facts };
}

/** A full-text skill row's rank facts with the description and size of the body the caller would load. */
function withSkillFacts(rank: RankFacts, facts: ReadonlyMap<string, SkillSearchFacts>): RankFacts {
  const found = rank.name ? facts.get(rank.name) : undefined;
  if (!found) {
    return rank;
  }
  return { ...rank, ...(found.description ? { description: found.description } : {}), sizeBytes: found.sizeBytes };
}

export async function searchSkillsProvider(
  keywords: string,
  limit: number,
  workspaceDir?: string,
  agentRole?: ReturnType<typeof resolveAgentSkillRole>,
  hintedSkills?: Set<string>,
  projectId?: string,
  agentId?: string,
  /** Raw mode's ceiling is MAX_SKILLS_LIMIT; ranked mode passes its own. */
  ceiling: number = MAX_SKILLS_LIMIT,
  /** The chat searching: one on a coding harness holds none of the agent's skills in its prompt. */
  sessionKey?: string,
): Promise<UnifiedResult[]> {
  const results = await searchSkills(
    keywords,
    Math.min(limit, ceiling),
    workspaceDir,
    agentRole ?? undefined,
    hintedSkills,
    {
      projectId,
      workspaceDir,
      agentId,
    },
    // The caller's prefix already holds these, or its kind of chat is not given them, so a row for one is noise.
    await resolveSkillsLeftOutOfSearch(agentId, workspaceDir, sessionKey),
  );
  return results.map(skillSearchResult);
}

/** A skill as a search result row, from the catalogue strand or the whole catalogue. */
export function skillSearchResult(s: SearchableSkill): UnifiedResult {
  return {
    provider: "skills",
    path: formatSearchableSkillLocation(s),
    // Skill descriptions are the agent's signal for whether to load the skill --
    // truncating them mid-sentence drops the trigger criteria ("Load when X")
    // and forces a wasteful skills_load round-trip just to read what would
    // have decided the call. Show the full text (SKILL_DESCRIPTION_MAX_CHARS
    // at most); whitespace still collapsed.
    snippet: (s.description ?? "").replace(/\s+/g, " ").trim(),
    rank: {
      name: s.name,
      description: s.description ?? "",
      ...(s.sizeBytes !== undefined ? { sizeBytes: s.sizeBytes } : {}),
    },
  };
}

/**
 * Toolset rows appended to the tools provider, capped at three.
 *
 * Named groups used to be listed in full in every base prompt. Searching for
 * them instead means the group has to be findable from the same query that
 * finds its members, so `searchToolsets` matches member tool names too.
 *
 * Three, and last in the bucket, because a toolset attaches EVERY schema it
 * holds. The rows carry the id, the size and the description only; the
 * formatter files them under their own `[toolsets]` heading with one line of
 * guidance, so no row has to teach the agent how to load anything (operator
 * ruling, 2026-09-16).
 */
export function toolsetResults(keywords: string): UnifiedResult[] {
  // The toolsets table left the base prompt (operator ruling, 2026-09-16), so
  // these rows are the only place a toolset is discovered by description.
  return searchToolsets(keywords, 3).map((set) => ({
    provider: "tools",
    type: "toolset",
    path: set.id,
    snippet: `${set.tools.length} tools -- ${truncate(set.description, 180)}`,
    rank: {
      name: set.id,
      description: set.description,
      toolCount: set.tools.length,
      sizeBytes: toolsetSchemaBytes(set.tools),
    },
  }));
}

export async function searchToolsProvider(keywords: string, limit: number): Promise<UnifiedResult[]> {
  const results = searchTools(keywords, limit);
  return [...results.map(toolSearchResult), ...toolsetResults(keywords)];
}

/** A tool as a search result row, from the catalogue strand or the whole catalogue. */
export function toolSearchResult(t: ToolEntry): UnifiedResult {
  return {
    provider: "tools",
    type: t.source, // "plugin" | "player-one"
    path: t.name,
    snippet: truncate(t.description, 200),
    rank: {
      name: t.name,
      description: t.description,
      ...(t.summary ? { summary: t.summary } : {}),
      sizeBytes: toolSchemaBytes(t),
    },
  };
}

export async function searchFlowsProvider(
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
    if (defaultWs?.localPath) {
      globalWorkspacePath = defaultWs.localPath;
    }
    if (defaultWs?.id) {
      globalWorkspaceId = defaultWs.id;
    }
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
    .filter((flow) => !projectScope || projectScopeIncludesFlow(projectScope, flow.workspaceId, flow.name))
    .map((f: SearchableFlow) => {
      const scope = f.isAgentLocal ? "agent" : "global";
      // Direct-callable flows: surface the call signature in the path
      // so a consuming agent reading the result sees both the flow name
      // AND how to invoke it (no separate flow_describe round-trip just
      // to learn whether it's callable). See runtime/assets/skills/flowdown-invoke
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
        rank: {
          name: f.name,
          description: f.description,
          stepNames: f.stepNames,
          ...(f.workspaceId ? { workspaceId: f.workspaceId } : {}),
        },
      };
    });
}

export async function searchTriggersProvider(
  keywords: string,
  limit: number,
  projectScope?: ProjectContextSearchScope,
): Promise<UnifiedResult[]> {
  const rawHits = await searchFlowRuntime(
    keywords,
    {},
    projectScope ? Math.min(Math.max(limit * 4, limit), 200) : limit,
  );
  const hits = rawHits
    .filter((hit) => {
      if (!projectScope) {
        return true;
      }
      return projectScopeIncludesRuntimeHit(projectScope, hit);
    })
    .slice(0, limit);
  return hits.map((h: FlowRuntimeHit) => {
    // Full workspaceId rather than an 8-char prefix -- agents reading the
    // hit often need it verbatim for follow-up calls (flow_describe,
    // flow_runs_start, provider lifecycle RPCs). The `*` sentinel for
    // workspace-agnostic providers is preserved.
    const wsTag = h.workspaceId === "*" ? "ws:*" : `ws:${h.workspaceId}`;
    if (h.kind === "provider") {
      const errTag = h.lastError ? ` ⚠ ${truncate(h.lastError, 60)}` : "";
      const snippet = truncate(h.description || `(${h.providerKind} provider, ${h.state}, no description)`, 220);
      return {
        provider: "triggers",
        type: "provider",
        score: h.score,
        path: `provider:${h.name} [${h.providerKind}|${h.state}|${wsTag}]${errTag}`,
        snippet,
        rank: { name: h.name, description: h.description, event: h.providerKind, workspaceId: h.workspaceId },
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
      rank: { name: h.flowName, event: `${h.triggerType} ${h.binding}`.trim(), workspaceId: h.workspaceId },
    };
  });
}

export async function searchAgentsProvider(
  keywords: string,
  limit: number,
  projectScope?: ProjectContextSearchScope,
): Promise<UnifiedResult[]> {
  const { tokenise, SYNONYMS, scoreAgent } = await import("../agents/forge/template-search.js");
  const { resolveAgentLocalResourcePrincipal } = await import("../agents/policy/local-resource-principal.js");
  const { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } = await import("../agents/policy/system-agents.js");
  const profiles = getAllAgentProfiles();
  if (profiles.length === 0) {
    return [];
  }

  const tokens = tokenise(keywords);
  if (tokens.length === 0) {
    return [];
  }

  const scored: Array<{ profile: AgentProfile; score: number }> = [];
  for (const p of profiles) {
    if (projectScope && !projectScope.agents.has(p.agentId)) {
      continue;
    }
    // Don't surface coordinators/orchestrators as work targets.
    if (p.role === "coordinator" || p.role === "orchestrator") {
      continue;
    }
    // Nor the reserved system agents. The relay endpoint has no tools,
    // skills or memory and cannot claim a task, report completion or reply;
    // engram is reserved for memory maintenance. Both are listed by
    // agents_list with `dispatchable: false`, and a routing search that
    // still offered them would contradict that roster -- which is exactly
    // how a coordinator ends up escalating a dispatch it cannot make.
    if (p.agentId === PASSTHROUGH_AGENT_ID || p.agentId === ENGRAM_AGENT_ID) {
      continue;
    }
    // Don't surface sandboxed (public/customer-facing) agents as work
    // targets either. They run with a tight exclusive allowlist (no
    // shell, no workspace browse) -- assigning them produces an
    // immediate fail. Every agents_list entry still carries a `sandbox`
    // flag so the operator can find and configure them, but routing
    // searches treat them as "not an option". The same goes for an agent
    // with no local principal at all: it is somebody else's, and section
    // 02 owns whether anything can be sent to it.
    if (resolveAgentLocalResourcePrincipal(p.agentId) !== "local") {
      continue;
    }
    const score = scoreAgent(p, tokens, SYNONYMS);
    if (score > 0) {
      scored.push({ profile: p, score });
    }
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
      rank: {
        name: p.agentId,
        displayName: label,
        domain: p.domain,
        description: p.strengths || p.description || "",
      },
    };
  });
}

export async function searchForgeTemplatesProvider(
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
    if (byCategory.size === 0) {
      return [];
    }
    const lines: string[] = [
      "No template matched those keywords. Full catalogue below -- reason over it, re-search with different words, or offer build-from-scratch.",
    ];
    for (const cat of [...byCategory.keys()].toSorted()) {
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
    const namePart = t.name && t.name !== t.title ? `${t.name}, ${t.title}` : t.title || t.name;
    const path = t.category ? `${namePart} (${t.category.toLowerCase()})` : namePart;
    const rank: RankFacts = {
      name: t.id,
      ...(t.name ? { displayName: t.name } : {}),
      ...(t.title ? { title: t.title } : {}),
      ...(t.category ? { category: t.category } : {}),
      description: t.description || "",
    };

    // Verbose: the full catalogue section (multi-line markdown) -- the Forge
    // matching flow reasons over these instead of a retired CATALOGUE.md read.
    if (options.verbose) {
      return {
        provider: "forge_templates",
        type: "template",
        score,
        path: truncate(path, 120),
        snippet: renderTemplateSection(t),
        rank,
      };
    }

    const domainPrefix = t.domain ? `${t.domain} -- ` : "";
    const sentence = firstSentence(t.description || "");
    const body = truncate(`${domainPrefix}${sentence}`, 220);

    const topSkills = [...(t.skills?.forceLoaded ?? []), ...(t.skills?.hinted ?? [])].slice(0, 3);
    const payload = { id: t.id, category: t.category, topSkills };

    const snippet = `${body} | ${JSON.stringify(payload)}`;
    return {
      provider: "forge_templates",
      type: "template",
      score,
      path: truncate(path, 120),
      snippet: truncate(snippet, 380),
      rank,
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
export function toRfc3339(value?: string): string | undefined {
  if (!value) {
    return undefined;
  }
  const v = value.trim();
  if (!v) {
    return undefined;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    return `${v}T00:00:00Z`;
  } // date-only -> start of day UTC
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v)) {
    return `${v}Z`;
  } // datetime without tz -> assume UTC
  if (/^\d+$/.test(v)) {
    // unix epoch (seconds or ms)
    const n = Number(v);
    return new Date(v.length > 10 ? n : n * 1000).toISOString();
  }
  return v; // already RFC 3339 (or unknown) -> pass through
}

/** Format a Fold hit's line span as a `:start-end` (or `:start`) suffix. */
export function foldLineRange(r: { line_start?: number; line_end?: number }): string {
  if (r.line_start != null && r.line_end != null) {
    return `:${r.line_start}-${r.line_end}`;
  }
  if (r.line_start != null) {
    return `:${r.line_start}`;
  }
  return "";
}

// One definition, beside the names a search shows a source by.
export { foldSourceSlug };

// Kept exported from here for the callers that name the project in an answer.
export { foldSourceProjectRef };

/**
 * How long a reader trusts an `unreachable` reading before trying anyway.
 *
 * The two states are not symmetrical. `missing` is a durable fact about the
 * endpoint's catalogue and stays true until something changes it. `unreachable`
 * is an observation of a moment, and the sweep that made it may not run again
 * for days -- so a reader that honoured it indefinitely would keep asserting
 * "the endpoint is down" long after it stopped looking, and a Fold that was
 * briefly down during one sync would stay unsearchable until the next boot.
 *
 * So the skip is bounded. Inside the window it saves a whole fan-out of
 * requests to an endpoint we have just watched fail; past it the source is
 * tried again and its own failure is the honest answer, exactly as before this
 * existed. The stamp moves only when the STATE changes, so a continuing outage
 * does not keep renewing the window -- one hour of quiet per outage, then back
 * to normal behaviour.
 */
export const FOLD_SOURCE_UNREACHABLE_TRUST_MS = 60 * 60 * 1000;

/**
 * Why this source is not worth asking, from the state the availability sweep
 * persisted (#700).
 *
 * Reading the column rather than probing is the point: on tenant-1a2b3c4e one
 * dangling row put a raw `Fold API POST /projects/<id>/search failed (404)`
 * strand on EVERY context_search the project ran. One named line, decided from
 * a column, costs nothing and says what to do about it.
 */
export function describeUnavailableFoldSource(source: ContextSource, now: number = Date.now()): string | null {
  const since = source.availabilityCheckedAt ? `, since ${source.availabilityCheckedAt}` : "";
  const reason = source.availabilityReason ? `: ${source.availabilityReason}` : "";
  if (source.availability === "missing") {
    return (
      `its Fold project no longer exists on its Fold endpoint${reason}${since}. ` +
      "If it is a Workspace's index, nothing needs doing: its files just aren't in semantic search. " +
      "A Memory Space gets a new index with memory_system_attach_fold. Any other source can be cleared " +
      "with context_connections(action: remove_stale, kind: sources), or its project re-created in Fold"
    );
  }
  if (source.availability !== "unreachable") {
    return null;
  }
  const observedAt = source.availabilityCheckedAt ? Date.parse(source.availabilityCheckedAt) : Number.NaN;
  if (Number.isNaN(observedAt) || now - observedAt > FOLD_SOURCE_UNREACHABLE_TRUST_MS) {
    return null;
  }
  return (
    `its Fold endpoint could not be reached when the source catalogue was last checked${reason}${since}. ` +
    "It is retried on the next sync, and nothing has been deleted"
  );
}

/** How far one Fold source may reach before banding trims it. Raw mode uses
 *  FOLD_RAW_FETCH and FOLD_HARD_CEILING; ranked mode passes its own. */
export type FoldCeilings = { rawFetch: number; hardCeiling: number };

export const RAW_FOLD_CEILINGS: FoldCeilings = { rawFetch: FOLD_RAW_FETCH, hardCeiling: FOLD_HARD_CEILING };

export async function searchFoldSource(
  source: ContextSource,
  query: string,
  softCap: number,
  after?: string,
  before?: string,
  gateOpts?: GateRunOptions,
  ceilings: FoldCeilings = RAW_FOLD_CEILINGS,
): Promise<UnifiedResult[]> {
  // Every refusal below THROWS rather than returning an empty array. An empty
  // array from here is the answer "Fold has nothing for that query", and a
  // source that was never asked must never wear it: that is the silent drop of
  // #676, where a pinned Memory Space produced no strand, no error, and a
  // reported success. The fan-out turns these into a `not searched` line.
  const unavailable = describeUnavailableFoldSource(source);
  if (unavailable) {
    throw new SourceNotSearchedError(unavailable);
  }
  const provider = providerFor(source);
  const opened = await provider.open(source);
  if ("unavailable" in opened) {
    throw new SourceNotSearchedError(opened.unavailable);
  }
  const { backend } = opened;
  const slug = foldSourceSlug(source);

  // A date-bounded search that came back unbounded would pass old notes off
  // as recent ones, so a provider that cannot bound by date is not searched.
  if ((after || before) && !provider.declares.dateFilter) {
    throw new SourceNotSearchedError(
      "this source cannot yet bound a search by date -- search it again without the dates",
    );
  }

  // Fetch generously, then band-trim
  const fetchLimit = Math.max(ceilings.rawFetch, softCap);
  const searchParams: { query: string; limit: number; after?: string; before?: string } = { query, limit: fetchLimit };
  // Fold's search API requires RFC 3339 datetimes; a bare date 422s. Normalise here (the
  // FTS5 path handles bare dates itself, so it is left untouched).
  const foldAfter = toRfc3339(after);
  const foldBefore = toRfc3339(before);
  if (foldAfter) {
    searchParams.after = foldAfter;
  }
  if (foldBefore) {
    searchParams.before = foldBefore;
  }

  const hits = await backend.search(searchParams, gateOpts);
  const mapped = hits.map((hit: SourceHit): UnifiedResult => {
    const filePath = hit.filePath ?? "";
    const lines = foldLineRange({ line_start: hit.lineStart, line_end: hit.lineEnd });
    // Non-file memories fall back to the title but keep any line span Fold
    // returned, so a ranged hit is never silently flattened.
    const path = filePath ? `${filePath}${lines}` : hit.title ? `${hit.title}${lines}` : "";
    const snippet = truncate(hit.text || hit.title || "", FOLD_SNIPPET_LENGTH);

    // Same-file sibling sections the server grouped under this best hit
    // (Fold >= 0.5.24). Don't dedupe them away -- surface each span so the
    // agent knows the file matched in several places and can read them
    // directly. A server that groups nothing sends none, so this is a safe no-op.
    const sections = hit.sections
      .map((s) => {
        const sectionSnippet = truncate(s.text, 80);
        return {
          range:
            foldLineRange({ line_start: s.lineStart, line_end: s.lineEnd }) ||
            (s.title ? `(${truncate(s.title, 40)})` : ""),
          score: s.score,
          ...(sectionSnippet ? { snippet: sectionSnippet } : {}),
        };
      })
      .filter((s) => s.range);

    const sectionTitles = hit.sections
      .map((s) => s.title?.trim() ?? "")
      .filter((title): title is string => title.length > 0);
    return {
      provider: legacyFoldTag(slug),
      score: hit.score,
      path,
      snippet,
      ...(filePath ? { filePath } : {}),
      ...(hit.lineStart != null ? { lineStart: hit.lineStart } : {}),
      ...(hit.lineEnd != null ? { lineEnd: hit.lineEnd } : {}),
      ...(sections.length > 0 ? { sections } : {}),
      rank: {
        ...(hit.title ? { title: hit.title } : {}),
        description: hit.text,
        ...(hit.createdAt ? { createdAt: hit.createdAt } : {}),
        ...(sectionTitles.length > 0 ? { sectionTitles } : {}),
        ...(hit.origin ? { origin: hit.origin } : {}),
      },
    };
  });

  return bandTrim(mapped, softCap, ceilings.hardCeiling);
}

// ---------------------------------------------------------------------------
// FTS5 path + snippet builders
// ---------------------------------------------------------------------------

export function nonEmptyHitString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function finiteHitNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function buildFts5SessionLocator(
  hit: Record<string, unknown>,
  docType: string,
  /** Who said it, from `admitChatHits`: the locator never exists without one. */
  speaker: ChatRowSpeaker,
): SessionSearchLocator | undefined {
  if (!FULL_TEXT_CHAT_TYPES.has(docType)) {
    return undefined;
  }
  const sessionKey = nonEmptyHitString(hit.session_key);
  if (!sessionKey) {
    return undefined;
  }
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
    speaker,
  };
}

/**
 * The facts ranked mode reads off a full-text hit. The matched text is the
 * index's own match-centred snippet (`_formatted.body`, or the legacy top-level
 * `hl_body`), never the title: buildFts5Snippet shows a job's, task's or
 * file's title in preference to it, which is what sent files to the ranker as
 * bare paths. Raw mode keeps that rendering; this is the ranked half.
 */
export function buildFts5RankFacts(hit: Record<string, unknown>, docType: string): RankFacts {
  const formatted = (hit._formatted as Record<string, unknown> | undefined) ?? {};
  const matchedText = nonEmptyHitString(hit.hl_body) ?? nonEmptyHitString(formatted.body);
  const title = nonEmptyHitString(hit.title);
  const tags = Array.isArray(hit.tags) ? hit.tags.filter((tag): tag is string => typeof tag === "string") : [];
  // Job and task documents carry their status as the second tag
  // (`["job", status]`, `["task", status, assignee]`, search-documents.ts).
  const status = (docType === "job" || docType === "task") && tags[0] === docType ? tags[1] : undefined;
  const name =
    docType === "skill"
      ? nonEmptyHitString(hit.skill_key)
      : docType === "agent"
        ? (nonEmptyHitString(hit.source_id) ?? nonEmptyHitString(hit.agent_id))
        : undefined;
  const createdAt = nonEmptyHitString(hit.message_created_at) ?? nonEmptyHitString(hit.created_at);
  const updatedAt = nonEmptyHitString(hit.updated_at);
  const workspaceId = nonEmptyHitString(hit.workspace_id);
  const workspacePath = nonEmptyHitString(hit.workspace_path);
  const assignee = docType === "task" ? nonEmptyHitString(hit.agent_id) : undefined;
  return {
    ...(name ? { name } : {}),
    ...(matchedText ? { matchedText } : {}),
    ...(title ? { title } : {}),
    ...(status ? { status } : {}),
    ...(assignee ? { assignee } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(workspacePath ? { workspacePath } : {}),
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
      const labels = [agentId, sessionTitle ? `"${sessionTitle.slice(0, 40)}"` : ""].filter(Boolean).join(", ");
      return labels ? `${ref} (${labels})` : ref;
    }
    case "session_message": {
      const agentId = (hit.agent_id as string) ?? "";
      const sessionKey = (hit.session_key as string) ?? "";
      const entryId = (hit.entry_id as string) ?? "";
      const role = (hit.message_role as string) ?? "";
      const hasLocator = Boolean(sessionKey && entryId);
      const ref = sessionKey ? toChatReference(sessionKey, hasLocator ? entryId : undefined) : "chat";
      const labels = [!hasLocator ? "no entry locator" : "", agentId, role].filter(Boolean).join("|");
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

/**
 * Workspace id -> the lines the search indexer writes above its files' text,
 * for the full-text workspace file rows among `results` (raw mode's display,
 * #827). A workspace that does not resolve is left out; its rows are read
 * with the path alone.
 */
export async function fullTextWorkspaceHeaders(
  results: readonly UnifiedResult[],
): Promise<Map<string, readonly string[]>> {
  const ids = new Set(
    results.flatMap((result) =>
      result.type === "workspace_file" && result.rank?.workspaceId ? [result.rank.workspaceId] : [],
    ),
  );
  const headers = new Map<string, readonly string[]>();
  await Promise.all(
    [...ids].map(async (id) => {
      try {
        const workspace = await workspaceGet(id);
        if (workspace) {
          headers.set(id, indexedWorkspaceHeader(workspace));
        }
      } catch {
        // Unresolvable: the row is read with its path alone.
      }
    }),
  );
  return headers;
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
      if (/^tool/i.test(role)) {
        return "";
      }

      const content = hlBody || body;
      if (!content || content.length < 10) {
        return "";
      }

      const trimmed = content.trim();
      // Skip tool result noise patterns
      if (/^toolResult\s#/i.test(trimmed)) {
        return "";
      }
      if (/^(assistant|user)\s#\d+\s\(agent:/i.test(trimmed)) {
        return "";
      }
      // Skip framing/injection prefixes (chat context, subagent context, timestamps)
      if (/^\[(Chat messages|Subagent Context|Current message|Sat|Sun|Mon|Tue|Wed|Thu|Fri)\b/i.test(trimmed)) {
        return "";
      }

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
// Score banding -- dynamic result trimming based on score distribution
// ---------------------------------------------------------------------------

/**
 * Group results into bands by score proximity, then return complete bands
 * until the soft cap is reached. A band is not split unless it would carry
 * the answer more than FOLD_BAND_SLACK rows past the cap: on a generic
 * question every hit sits within one band, and an unbounded band was the whole
 * raw fetch (thirteen memory files for "make a new haiku job", 2026-09-16).
 *
 * Results without scores are placed in their own band at the end.
 */
export function bandTrim(
  results: UnifiedResult[],
  softCap: number,
  hardCeiling: number = FOLD_HARD_CEILING,
): UnifiedResult[] {
  if (results.length === 0) {
    return results;
  }

  // Separate scored from unscored
  const scored = results.filter((r) => r.score != null);
  const unscored = results.filter((r) => r.score == null);

  // Sort scored descending
  scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

  if (scored.length === 0) {
    return unscored.slice(0, Math.min(softCap, hardCeiling));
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

  // Return complete bands until the soft cap; a band may overrun it by the
  // slack, never more, and never past the hard ceiling.
  const hardCap = Math.min(softCap + FOLD_BAND_SLACK, hardCeiling);
  const out: UnifiedResult[] = [];
  for (const band of bands) {
    if (out.length >= softCap) {
      break;
    }
    out.push(...band.slice(0, Math.max(0, hardCap - out.length)));
    if (out.length >= hardCap) {
      break;
    }
  }

  // Append unscored up to the soft cap
  const remaining = softCap - out.length;
  if (remaining > 0 && unscored.length > 0) {
    out.push(...unscored.slice(0, remaining));
  }

  return out;
}
