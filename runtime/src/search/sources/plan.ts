/**
 * Which sources a search runs, and which it does not, each with its reason.
 *
 * The policy is the one `context_search` has always applied, moved here from
 * the fan-out: the caller's own Memory Spaces always searched, a pin that only
 * narrows what the chat may reach, the limit of eight semantic sources. Then
 * every source kind (`registry.ts`) yields its sources for this caller, and
 * every source the plan leaves out is listed with its reason, so the "Not
 * searched" lines come from one place.
 */

import {
  getContextSourceResourceSnapshot,
  getSource,
  listSources,
  type ContextSource,
  type ContextSourceResourceSnapshot,
} from "../../context-sources/service.js";
import { memoryBindingOwnedByCaller } from "../../knowledge/context-source-resolver.js";
import { foldRootLocations, formatError } from "../context-search-format.js";
import { foldSourceSlug } from "../context-search-providers.js";
import {
  buildContextSearchResourceScope,
  buildProjectContextSearchScope,
  contextSourceResourceScope,
  MAX_SEARCH_SOURCES,
  resolveContextSearchSources,
} from "../context-search-scope.js";
import { searchCallBudgetMs, type FoldRootLocation } from "../context-search-shared.js";
import { unreachableSourcesNote } from "../context-search-sources.js";
import { SOURCE_KINDS } from "./registry.js";
import type {
  ContextSearchCallerPolicy,
  FanOutProfile,
  FanOutQuery,
  PlannedSource,
  SearchCaller,
  SearchSource,
  SourceQuery,
} from "./types.js";

/** The call was refused before any source ran; `text` is the answer. */
export type FanOutRefused = { kind: "refused"; text: string; unsearchedSourceIds: string[] };

export type SearchPlan = {
  kind: "planned";
  /** The query angles: `query` always, `query2` when set. */
  angles: SourceQuery[];
  /** The sources to run, in fan-out order. */
  planned: PlannedSource[];
  /** Sources that will not run, each `ref (reason)`. A source the caller
   *  switched off (`providers.<name>: 0`) is not listed: that is the caller's
   *  own instruction, visible in their own parameters. Everything else is a
   *  decision made on their behalf, and #676 is what those decisions look like
   *  when they are not reported. */
  skipped: string[];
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

/** The scope a search from this chat runs under: the registered sources, the
 *  project's scope and the resource bindings the policy reads. */
export function chatSearchScope(agentId: string, projectId?: string) {
  const registeredSources = listSources();
  const projectScope = projectId ? buildProjectContextSearchScope(projectId, agentId) : undefined;
  const resourceScope = projectScope
    ? contextSourceResourceScope(projectScope)
    : buildContextSearchResourceScope(undefined, agentId);
  const resourceSnapshot = getContextSourceResourceSnapshot(agentId, resourceScope, registeredSources);
  return { registeredSources, projectScope, resourceSnapshot, own: ownSearchableSourceIds(resourceSnapshot) };
}

/**
 * The caller's own searchable Memory Spaces. OPERATOR RULING 2026-09-03: they
 * are always in the searched set, never the source a cap trims or a pin of
 * other spaces narrows away. Ownership is read from the bindings the source
 * policy itself resolved -- canonical primary, or a legacy engram whose
 * access.json owners name this agent -- so a jailed agent keeps its own space
 * on exactly the terms the access policy already grants.
 */
function ownSearchableSourceIds(resourceSnapshot: ContextSourceResourceSnapshot): string[] {
  return [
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
}

export async function planSearch(
  agentId: string,
  params: FanOutQuery,
  profile: FanOutProfile,
  workspaceDir?: string,
  projectId?: string,
  callerPolicy: ContextSearchCallerPolicy = { kind: "agent" },
): Promise<SearchPlan | FanOutRefused> {
  if (params.sources && params.sources.length > MAX_SEARCH_SOURCES) {
    return {
      kind: "refused",
      text: formatError(
        `too many sources: ${params.sources.length} pinned, max ${MAX_SEARCH_SOURCES} -- split into two searches or trim the list`,
      ),
      unsearchedSourceIds: [...params.sources],
    };
  }
  const { registeredSources, projectScope, resourceSnapshot, own: ownSourceIds } = chatSearchScope(agentId, projectId);

  // Explicit `sources` only narrows the structurally available set. It never
  // bypasses project/global policy, primary ownership or legacy direct grants.
  let dynamicSourceIds: string[];
  let ignoredSourceIds: string[] = [];
  let sourceNote: string | undefined;
  let pinned = !!params.sources && params.sources.length > 0;
  if (callerPolicy.kind === "operator_memory") {
    const pinnedIds = params.sources ?? [];
    if (pinnedIds.length !== 1 || pinnedIds[0] !== callerPolicy.sourceId) {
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
  // Sources the policy allowed but no kind can run. The policy rejects an
  // unknown or non-Fold id before it gets here, so this list is normally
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
  // specific request, refused above before any promise is created. An
  // automatic project/resource list is trimmed instead: refusing a mid-task
  // search over state the agent may not control teaches retry-thrash, not
  // hygiene. The caller's own spaces are free of the ceiling: a caller pinning
  // MAX_SEARCH_SOURCES other spaces still searches its own. They are bounded by
  // the same number, so an agent owning many Spaces cannot fan out without end.
  const ownFoldIds = new Set(ownSourceIds);
  const sourceCeiling =
    MAX_SEARCH_SOURCES + Math.min(foldSources.filter((source) => ownFoldIds.has(source.id)).length, MAX_SEARCH_SOURCES);
  let trimmedSources: string[] = [];
  if (foldSources.length > sourceCeiling) {
    trimmedSources = foldSources.splice(sourceCeiling).map((s) => s.id);
  }
  const foldRoots = foldRootLocations(
    foldSources.map((source) => ({ slug: foldSourceSlug(source), config: source.config })),
    resourceSnapshot.memoryProvenanceByFoldSlug,
  );

  const caller: SearchCaller = {
    agentId,
    workspaceDir,
    projectId,
    projectScope,
    profile,
    publicChats: params.publicChats === true,
    admitWithinMs: searchCallBudgetMs(),
    foldSources,
    ownSourceIds: ownFoldIds,
    resourceSnapshot,
  };
  const sources = inPolicyOrder(
    (await Promise.all(SOURCE_KINDS.map((kind) => kind.sources(caller)))).flat(),
    foldSources,
  );

  const hasTimeFilter = !!params.after || !!params.before;
  const planned: PlannedSource[] = [];
  const skipped: string[] = [];
  const unusable = unusableSourceIds.map((id) => `${id} (not a registered Fold source)`);
  const policyIds = new Set(foldSources.map((source) => source.id));
  for (const source of sources) {
    // Ids the policy allowed but could not run are listed where the policy's
    // own sources begin.
    if (policyIds.has(source.ref)) {
      skipped.push(...unusable.splice(0));
    }
    const limit = profile.limits[source.limitName];
    // Written so that a limit that is not a number switches the source off,
    // as it always has.
    if (!(limit > 0)) {
      continue;
    }
    if (source.unavailable) {
      skipped.push(`${source.ref} (${source.unavailable})`);
      continue;
    }
    if (hasTimeFilter && !source.dateFilter) {
      skipped.push(`${source.ref} (no timestamp support)`);
      continue;
    }
    if (source.needs === "query" && !params.query) {
      // A semantic source needs the natural-language `query`; a keywords-only
      // call never reaches it. The parameter documentation says so, but the
      // ANSWER did not, so a caller who sent only `keywords` read an empty
      // Memory Space as an empty search. It stays planned: a `query2` angle
      // is natural language, and the run asks it there.
      skipped.push(`${source.ref} (no natural-language query -- semantic sources need \`query\`)`);
    }
    planned.push({ source, limit });
  }
  skipped.push(...unusable);

  const angles: SourceQuery[] = [
    { query: params.query, keywords: params.keywords ?? params.query ?? "", after: params.after, before: params.before },
  ];
  if (params.query2) {
    // query2 is a natural-language angle; reuse it for keyword sources too,
    // mirroring the query -> keywords fallback for the first angle.
    angles.push({ query: params.query2, keywords: params.query2, after: params.after, before: params.before });
  }

  return {
    kind: "planned",
    angles,
    planned,
    skipped,
    foldSources,
    trimmedSources,
    unusableSourceIds,
    searchedSourceCount: foldSources.length,
    foldRoots,
    ignoredSourceIds,
    ...(sourceNote ? { sourceNote } : {}),
    pinned,
    resourceSnapshot,
  };
}

/**
 * The sources in registry order, except that the policy's sources keep the
 * policy's order among themselves (the caller's own first), whichever kind
 * yielded them: a Memory Space and a Fold project the policy interleaved stay
 * interleaved.
 */
function inPolicyOrder(sources: readonly SearchSource[], policyOrder: readonly ContextSource[]): SearchSource[] {
  const position = new Map(policyOrder.map((source, index) => [source.id, index]));
  const policySources = sources
    .filter((source) => position.has(source.ref))
    .toSorted((left, right) => position.get(left.ref)! - position.get(right.ref)!);
  let next = 0;
  return sources.map((source) => (position.has(source.ref) ? policySources[next++] : source));
}
