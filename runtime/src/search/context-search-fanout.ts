/**
 * The `context_search` fan-out: source policy, the provider strands, and the
 * settle loop that accounts for every strand. One retrieval, two readers: raw
 * mode (`context-search.ts`) turns the buckets into today's grouped text, and
 * ranked mode (`context-search-ranked.ts`) turns them into candidates for a
 * ranker. The difference between the two is the profile each passes in (how
 * many rows each source may return), never a second copy of the policy.
 *
 * Split out of `handleSearchWithHits` on 2026-09-24 for ranked search. The
 * body is the old one, moved: the raw pin (`context-search.raw-pin.test.ts`)
 * holds the output byte for byte.
 */

import { resolveEffectiveHintedSkills } from "../agents/prompt-config/config.js";
import { resolveAgentSkillRole } from "../agents/skills/agent-skill-role.js";
import {
  projectSkillScope,
  readScopeSearchableSkills,
  readScopeVisibility,
} from "../agents/skills/project-skill-scope.js";
import {
  getContextSourceResourceSnapshot,
  getSource,
  listSources,
  type ContextSource,
  type ContextSourceResourceSnapshot,
} from "../context-sources/service.js";
import { withTimeout } from "../infra/timeout.js";
import { memoryBindingOwnedByCaller } from "../knowledge/context-source-resolver.js";
import { foldRootLocations, formatError } from "./context-search-format.js";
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
  type FoldCeilings,
} from "./context-search-providers.js";
import {
  buildContextSearchResourceScope,
  buildProjectContextSearchScope,
  contextSourceResourceScope,
  MAX_SEARCH_SOURCES,
  resolveContextSearchSources,
} from "./context-search-scope.js";
import {
  DEFAULT_FOLD_TIMEOUT_MS,
  DEFAULT_FTS5_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  type FoldRootLocation,
  UnifiedResult,
  describeStrandFailure,
  searchCallBudgetMs,
} from "./context-search-shared.js";
import { unreachableSourcesNote } from "./context-search-sources.js";

export type ContextSearchCallerPolicy = { kind: "agent" } | { kind: "operator_memory"; sourceId: string };

/** Rows per strand, per query bucket. 0 switches a strand off. */
export type FanOutLimits = {
  fts5: number;
  skills: number;
  tools: number;
  flows: number;
  triggers: number;
  fold: number;
  forge_templates: number;
  agents: number;
};

/** How far each strand may reach. Raw mode passes today's numbers; ranked
 *  mode passes its own, so neither ever edits a constant the other reads. */
export type FanOutProfile = {
  limits: FanOutLimits;
  skillsCeiling: number;
  foldCeilings: FoldCeilings;
  types: string[];
  verbose: boolean;
  relaxed: boolean;
  /** Overrides every strand's timeout (raw mode's `timeout`). */
  timeout?: number;
};

/** The retrieval half of a search: what to look for and where. */
export type FanOutQuery = {
  query?: string;
  query2?: string;
  keywords?: string;
  sources?: string[];
  after?: string;
  before?: string;
  /** Also read public sandboxed agents' chats, fenced (`sessions/public-chat.ts`). */
  publicChats?: boolean;
};

export type FanOutBucket = {
  query?: string;
  keywords?: string;
  results: UnifiedResult[];
  errors: string[];
};

export type FanOutRan = {
  kind: "ran";
  startTime: number;
  buckets: FanOutBucket[];
  /** Strands that did not run, each with its reason. */
  skipped: string[];
  strandRan: Set<string>;
  strandReturnedRows: Set<string>;
  /** Labels of the strands whose promise rejected, in fan-out order. */
  rejectedLabels: string[];
  backpressureSkips: number;
  foldSources: ContextSource[];
  trimmedSources: string[];
  unusableSourceIds: string[];
  searchedSourceCount: number;
  /** Where each searched Fold source's files are (`foldRootLocations`). */
  foldRoots: Map<string, FoldRootLocation>;
  /** Pinned `sources` this chat cannot search, ignored: never searched. */
  ignoredSourceIds: string[];
  /** The one line saying so, and what the chat can search instead. */
  sourceNote?: string;
  /** Whether the call's own pinned sources were searched (some were
   *  reachable), rather than the chat's defaults. */
  pinned: boolean;
  resourceSnapshot: ContextSourceResourceSnapshot;
};

/** The call was refused before any strand ran; `text` is the answer. */
export type FanOutRefused = { kind: "refused"; text: string; unsearchedSourceIds: string[] };

export async function runContextSearchFanOut(
  agentId: string,
  params: FanOutQuery,
  profile: FanOutProfile,
  workspaceDir?: string,
  projectId?: string,
  callerPolicy: ContextSearchCallerPolicy = { kind: "agent" },
): Promise<FanOutRan | FanOutRefused> {
  const startTime = performance.now();
  if (params.sources && params.sources.length > MAX_SEARCH_SOURCES) {
    return {
      kind: "refused",
      text: formatError(
        `too many sources: ${params.sources.length} pinned, max ${MAX_SEARCH_SOURCES} -- split into two searches or trim the list`,
      ),
      unsearchedSourceIds: [...params.sources],
    };
  }
  const registeredSources = listSources();
  const projectScope = projectId ? buildProjectContextSearchScope(projectId, agentId) : undefined;
  const resourceScope = projectScope
    ? contextSourceResourceScope(projectScope)
    : buildContextSearchResourceScope(undefined, agentId);
  const resourceSnapshot = getContextSourceResourceSnapshot(agentId, resourceScope, registeredSources);
  // OPERATOR RULING 2026-09-03: the caller's OWN Memory Space is always in the
  // searched set. Its own memory must never be the strand a cap trims or a pin
  // of other spaces narrows away. Ownership is read from the bindings the
  // source policy itself resolved -- canonical primary, or a legacy engram
  // whose access.json owners name this agent -- so a jailed agent keeps its
  // own space on exactly the terms the access policy already grants.
  const ownSourceIds = [
    ...new Set(
      resourceSnapshot.memories
        // search-scope-allow: this list is keyed on OWNERSHIP, through the
        // resolver's own exported predicate, and it only ever ADDS the caller's
        // own Spaces to a set the resolver has already decided. The
        // `searchAccess` read is the fail-closed half: a Space the access
        // policy will not search is not hoisted past the cap either.
        .filter((binding) => memoryBindingOwnedByCaller(binding) && binding.searchAccess)
        .map((binding) => binding.sourceId),
    ),
  ];

  const hasQuery2 = !!params.query2;
  const { limits } = profile;
  const timeoutMs = profile.timeout ?? DEFAULT_TIMEOUT_MS;

  // Time filters
  const after = params.after;
  const before = params.before;
  const hasTimeFilter = !!after || !!before;

  // Resolve FTS5 types
  const types = profile.types;

  // Explicit `sources` only narrows the structurally available set. It never
  // bypasses project/global policy, primary ownership or legacy direct grants.
  let dynamicSourceIds: string[];
  let ignoredSourceIds: string[] = [];
  let sourceNote: string | undefined;
  let pinned = !!params.sources && params.sources.length > 0;
  if (callerPolicy.kind === "operator_memory") {
    const pinned = params.sources ?? [];
    if (pinned.length !== 1 || pinned[0] !== callerPolicy.sourceId) {
      return {
        kind: "refused",
        text: formatError("operator memory search must pin its resolved Memory Space source"),
        unsearchedSourceIds: [callerPolicy.sourceId],
      };
    }
    if (!getSource(callerPolicy.sourceId)) {
      return {
        kind: "refused",
        text: formatError(`unknown source: ${callerPolicy.sourceId}`),
        unsearchedSourceIds: [callerPolicy.sourceId],
      };
    }
    dynamicSourceIds = [callerPolicy.sourceId];
  } else {
    const resolution = resolveContextSearchSources(
      agentId,
      registeredSources,
      projectScope,
      params.sources ? { kind: "explicit", sourceIds: params.sources } : { kind: "automatic" },
      resourceSnapshot,
    );
    dynamicSourceIds = resolution.allowedSourceIds;
    if (params.sources && resolution.rejected.length > 0) {
      // Operator ruling: a pinned source this chat cannot search is ignored,
      // never fatal and never searched. The rest of the pin is searched, or
      // the chat's own sources when none of it is reachable, and one line says
      // which were ignored, why, and what this chat can search.
      const automatic = resolveContextSearchSources(
        agentId,
        registeredSources,
        projectScope,
        { kind: "automatic" },
        resourceSnapshot,
      );
      ignoredSourceIds = resolution.rejected.map((entry) => entry.sourceId);
      sourceNote = unreachableSourcesNote(resolution, [...new Set([...ownSourceIds, ...automatic.allowedSourceIds])], {
        projectId,
        snapshot: resourceSnapshot,
      });
      if (resolution.allowedSourceIds.length === 0) {
        dynamicSourceIds = automatic.allowedSourceIds;
        pinned = false;
      }
    }
  }
  if (callerPolicy.kind !== "operator_memory" && ownSourceIds.length > 0) {
    // First, so the source ceiling below can never reach them. In automatic
    // mode this is the documented order anyway (own space, global shared,
    // project-connected shared, retained legacy); in explicit mode the pin
    // narrows the rest and the own space is appended to it.
    const own = new Set(ownSourceIds);
    dynamicSourceIds = [...ownSourceIds, ...dynamicSourceIds.filter((id) => !own.has(id))];
  }
  const foldSources: ContextSource[] = [];
  // Sources the policy allowed but this fan-out cannot run. The policy rejects
  // an unknown or non-Fold id before it gets here, so this list is normally
  // empty -- it exists because "allowed, then quietly not searched" is the
  // exact shape of #676 and must never be reachable without a line saying so.
  const unusableSourceIds: string[] = [];
  for (const id of dynamicSourceIds) {
    const s = registeredSources.find((source) => source.id === id);
    if (s && s.type === "fold") {
      foldSources.push(s);
    } else {
      unusableSourceIds.push(id);
    }
  }

  // Source-count ceiling. An explicitly pinned oversized list is the caller's
  // specific request -- fail fast before any promise is created. A
  // automatic project/resource list is trimmed instead: refusing a mid-task
  // search over state the agent may not control teaches retry-thrash, not hygiene.
  const ownFoldIds = new Set(ownSourceIds);
  // The caller's own spaces are free of the ceiling: a caller pinning
  // MAX_SEARCH_SOURCES other spaces still searches its own. They are bounded by
  // the same number, so an agent owning many Spaces cannot fan out without end.
  const sourceCeiling =
    MAX_SEARCH_SOURCES + Math.min(foldSources.filter((source) => ownFoldIds.has(source.id)).length, MAX_SEARCH_SOURCES);
  let trimmedSources: string[] = [];
  if (foldSources.length > sourceCeiling) {
    trimmedSources = foldSources.splice(sourceCeiling).map((s) => s.id);
  }
  const searchedSourceCount = foldSources.length;
  const foldRoots = foldRootLocations(
    foldSources.map((source) => ({ slug: foldSourceSlug(source), config: source.config })),
    resourceSnapshot.memoryProvenanceByFoldSlug,
  );

  const agentRole = resolveAgentSkillRole(agentId) ?? undefined;
  // Keyed on the chat's project alone, as these two reads always were: the
  // skills strand and the FTS loadability filter pass the agent too, so a
  // passthrough caller's project drops out of those and not out of these.
  // Aligning them changes what a passthrough caller sees; not done here.
  const skillScope = projectSkillScope({ projectId });
  const projectSkillNames =
    skillScope.layers.length > 0
      ? new Set((await readScopeSearchableSkills(skillScope)).map((skill) => skill.name))
      : undefined;

  // Resolve the agent's effective hint list once per call -- searchSkills
  // applies a small nudge to hinted skills so near-tie matches surface the
  // agent's own toolkit first. Cheap: getPromptConfigCached is cached.
  const hintedSkills = await resolveEffectiveHintedSkills(agentId, workspaceDir);
  for (const skillName of (await readScopeVisibility(skillScope)).hinted) {
    hintedSkills.add(skillName);
  }

  // Track skipped providers for time filtering (shared across both queries).
  //
  // Every entry here is a strand that will NOT run, with the reason. A strand
  // the caller switched off (`providers.<name>: 0`) is not listed: that is the
  // caller's own instruction, visible in their own parameters. Everything else
  // is a decision this function made on their behalf, and #676 is what those
  // decisions look like when they are not reported.
  const skipped: string[] = [];
  if (hasTimeFilter) {
    if (limits.skills > 0) {
      skipped.push("skills (no timestamp support)");
    }
    if (limits.tools > 0) {
      skipped.push("tools (no timestamp support)");
    }
    if (limits.flows > 0 && workspaceDir) {
      skipped.push("flows (no timestamp support)");
    }
    if (limits.triggers > 0) {
      skipped.push("triggers (no timestamp support)");
    }
    if (limits.forge_templates > 0) {
      skipped.push("forge_templates (no timestamp support)");
    }
    if (limits.agents > 0) {
      skipped.push("agents (no timestamp support)");
    }
  }
  if (limits.flows > 0 && !hasTimeFilter && !workspaceDir) {
    skipped.push("flows (this session has no workspace)");
  }
  for (const id of unusableSourceIds) {
    skipped.push(`${id} (not a registered Fold source)`);
  }
  if (foldSources.length > 0 && limits.fold > 0 && !params.query) {
    // Semantic sources need the natural-language `query`; a keywords-only call
    // never reaches Fold. The parameter documentation says so, but the ANSWER
    // did not, so a caller who sent only `keywords` read an empty Fold strand
    // as an empty Memory Space.
    for (const source of foldSources) {
      skipped.push(`${source.id} (no natural-language query -- semantic sources need \`query\`)`);
    }
  }

  // Two query buckets: q1 always runs, q2 runs only when params.query2 is set.
  // Each bucket keeps its own dedup, interleave and cap so both framings get a
  // fair chance to surface. The final display then aggregates the buckets;
  // queryMatches retains convergence and per-angle scores without duplicate
  // rows.
  const buckets: FanOutBucket[] = [];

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

    if (!query && !keywords) {
      continue;
    }

    if (limits.fts5 > 0 && keywords) {
      const fts5TimeoutMs = profile.timeout ?? DEFAULT_FTS5_TIMEOUT_MS;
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
          // The context skills_load resolves in, so a skill row is one it loads.
          { agentId, workspaceDir, projectId },
          // Whose chats it may read: public chats only fenced, and only on request.
          { requesterAgentId: agentId, publicChats: params.publicChats === true },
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
          profile.skillsCeiling,
        ),
      });
    }

    if (limits.tools > 0 && keywords && !hasTimeFilter) {
      searches.push({
        bucketIdx: idx,
        label: "tools",
        timeoutMs,
        // Tools are named by verbs the keywords rarely keep ("make a new haiku
        // job" keeps "haiku job", which every job tool matches alike), so the
        // tool search reads the question as well as the keywords.
        promise: searchToolsProvider(
          query && keywords && query !== keywords ? `${query} ${keywords}` : query || keywords,
          limits.tools,
        ),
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
          verbose: profile.verbose,
          relaxed: profile.relaxed,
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
      const foldTimeoutMs = profile.timeout ?? DEFAULT_FOLD_TIMEOUT_MS;
      for (const source of foldSources) {
        searches.push({
          bucketIdx: idx,
          label: source.id,
          timeoutMs: foldTimeoutMs,
          gated: true,
          promise: searchFoldSource(
            source,
            query,
            limits.fold,
            after,
            before,
            {
              timeoutMs: foldTimeoutMs,
              admitWithinMs,
            },
            profile.foldCeilings,
          ),
        });
      }
    }
  }

  // Single fan-out across all buckets' searches. Gated (remote) providers
  // enforce their own post-admission deadline; only in-process providers get
  // the wall-clock race.
  const settled = await Promise.allSettled(
    // Stop waiting only: an in-process search is already running and takes no signal.
    searches.map(({ promise, label, timeoutMs: providerTimeoutMs, gated }) =>
      gated ? promise : withTimeout(() => promise, { timeoutMs: providerTimeoutMs, label: `search ${label}` }),
    ),
  );

  let backpressureSkips = 0;
  /**
   * Per strand label: did it run, and did it return anything? A label appears
   * once per query bucket, so "ran empty" means every bucket that ran it came
   * back with nothing. This is what separates the three honest answers -- ran
   * and matched nothing, never ran, failed -- which #676 had collapsed into
   * one silent absence.
   */
  const strandRan = new Set<string>();
  const strandReturnedRows = new Set<string>();
  const rejectedLabels: string[] = [];
  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i];
    const { bucketIdx, label } = searches[i];
    if (outcome.status === "fulfilled") {
      strandRan.add(label);
      if (outcome.value.length > 0) {
        strandReturnedRows.add(label);
      }
      buckets[bucketIdx].results.push(...outcome.value);
    } else {
      rejectedLabels.push(label);
      const reason = outcome.reason;
      if ((reason as { name?: unknown } | null | undefined)?.name === "GateSkippedError") {
        backpressureSkips++;
      }
      buckets[bucketIdx].errors.push(describeStrandFailure(label, reason, searches[i].timeoutMs));
    }
  }

  return {
    kind: "ran",
    startTime,
    buckets,
    skipped,
    strandRan,
    strandReturnedRows,
    rejectedLabels,
    backpressureSkips,
    foldSources,
    trimmedSources,
    unusableSourceIds,
    searchedSourceCount,
    foldRoots,
    ignoredSourceIds,
    ...(sourceNote ? { sourceNote } : {}),
    pinned,
    resourceSnapshot,
  };
}

/** The scope a search from this chat runs under: the same inputs the fan-out
 *  reads, for the read action's questions about one source. */
function chatSearchScope(agentId: string, projectId?: string) {
  const registeredSources = listSources();
  const projectScope = projectId ? buildProjectContextSearchScope(projectId, agentId) : undefined;
  const resourceScope = projectScope
    ? contextSourceResourceScope(projectScope)
    : buildContextSearchResourceScope(undefined, agentId);
  const resourceSnapshot = getContextSourceResourceSnapshot(agentId, resourceScope, registeredSources);
  const own = [
    ...new Set(
      resourceSnapshot.memories
        // search-scope-allow: the same ownership read the fan-out makes; it
        // only ever admits the caller's own searchable Spaces.
        .filter((binding) => memoryBindingOwnedByCaller(binding) && binding.searchAccess)
        .map((binding) => binding.sourceId),
    ),
  ];
  return { registeredSources, projectScope, resourceSnapshot, own };
}

/**
 * The Fold source a `read` may open, and where its files are on this host, or
 * null. The same effective-source resolution and project scope a search runs,
 * asked about one source, so a read never reaches a source the caller could
 * not search: an explicit pin that the resolver allows, or one of the
 * caller's own searchable Memory Spaces (which a search always includes).
 * `ref` is a source id or the `fold:<slug>` a ranked row names. `root` is the
 * folder the source's paths are relative to (a Memory Space's indexed
 * `memory` folder), as the search's Roots block names it.
 */
export function resolveReadableFoldSource(
  agentId: string,
  ref: string,
  projectId?: string,
): { source: ContextSource; root: FoldRootLocation | undefined } | null {
  const { registeredSources, projectScope, resourceSnapshot, own } = chatSearchScope(agentId, projectId);
  const matches = registeredSources.filter(
    (source) => source.type === "fold" && (source.id === ref || `fold:${foldSourceSlug(source)}` === ref),
  );
  const withRoot = (source: ContextSource) => ({
    source,
    root: foldRootLocations(
      [{ slug: foldSourceSlug(source), config: source.config }],
      resourceSnapshot.memoryProvenanceByFoldSlug,
    ).get(foldSourceSlug(source)),
  });
  for (const source of matches) {
    if (own.includes(source.id)) {
      return withRoot(source);
    }
    const resolution = resolveContextSearchSources(
      agentId,
      registeredSources,
      projectScope,
      { kind: "explicit", sourceIds: [source.id] },
      resourceSnapshot,
    );
    if (resolution.rejected.length === 0 && resolution.allowedSourceIds.includes(source.id)) {
      return withRoot(source);
    }
  }
  return null;
}

/**
 * What a search from this chat reaches: the caller's own Spaces and its
 * automatic sources, in that order, and where each one's files are on this
 * host (`foldRootLocations`). The read action names them when it refuses, and
 * looks under the local ones for a path the caller guessed the wrong source
 * for. Never more than a search would reach.
 */
export function chatSearchableFoldSources(
  agentId: string,
  projectId?: string,
): { ids: string[]; roots: Map<string, FoldRootLocation> } {
  const { registeredSources, projectScope, resourceSnapshot, own } = chatSearchScope(agentId, projectId);
  const automatic = resolveContextSearchSources(
    agentId,
    registeredSources,
    projectScope,
    { kind: "automatic" },
    resourceSnapshot,
  );
  const ids = [...new Set([...own, ...automatic.allowedSourceIds])];
  const sources = ids.flatMap((id) => registeredSources.filter((source) => source.id === id && source.type === "fold"));
  const bySlug = foldRootLocations(
    sources.map((source) => ({ slug: foldSourceSlug(source), config: source.config })),
    resourceSnapshot.memoryProvenanceByFoldSlug,
  );
  const roots = new Map<string, FoldRootLocation>();
  for (const source of sources) {
    const location = bySlug.get(foldSourceSlug(source));
    if (location) {
      roots.set(source.id, location);
    }
  }
  return { ids, roots };
}
