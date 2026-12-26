/**
 * Which Fold sources a search from this chat may reach, in what order, and
 * which of those the call names: the source policy `context_search` has always
 * applied, moved here from the fan-out. The caller's own Memory Spaces are
 * always searched, a pin only narrows what the chat may reach, and the limit
 * of eight trims an automatic list. The kinds that serve these sources
 * (`kinds/memory.ts`, `kinds/fold-project.ts`) are handed the result.
 */

import {
  getContextSourceResourceSnapshot,
  getSource,
  listSources,
  type ContextSource,
  type ContextSourceResourceSnapshot,
} from "../../context-sources/service.js";
import { memoryBindingOwnedByCaller, memoryReachedAutomatically } from "../../knowledge/context-source-resolver.js";
import { memoryUse } from "../../memory-providers/accounts/connection.js";
import { memoryAccountPlaces } from "../../memory-providers/accounts/store.js";
import { repositoryName } from "../../memory-providers/repository-facts.js";
import { listConnectedMemorySpaces, type ConnectedMemorySpace } from "../../memory-space-registry/registry.js";
import { foldRootLocations, formatError } from "../context-search-format.js";
import { foldSourceSlug } from "../context-search-providers.js";
import {
  buildContextSearchResourceScope,
  buildProjectContextSearchScope,
  contextSourceResourceScope,
  MAX_SEARCH_SOURCES,
  resolveContextSearchSources,
  type ProjectContextSearchScope,
} from "../context-search-scope.js";
import type { FoldRootLocation } from "../context-search-shared.js";
import { unreachableSourcesNote } from "../context-search-sources.js";
import { resolveUnprojectedAllowedWorkspaceIds } from "../workspace-scope.js";
import type { SearchableSourceHintCandidate } from "./close-match.js";
import type { NamedOnlySourceKind } from "./named-only-summary.js";
import { sourceIdsForCall } from "./named.js";
import { operatorReach } from "./operator-reach.js";
import { foldSourceRefs } from "./refs.js";
import { formatRepoTarget, matchRepositorySpaces, type RepoMatchCandidate, type RepoMatchResult } from "./repos.js";
import { spaceLabelsOf, withSpaceRefs } from "./space-refs.js";
import type { ContextSearchCallerPolicy, FanOutQuery } from "./types.js";
import { unsearchableEntries } from "./unsearchable.js";

/** The call was refused before any source ran; `text` is the answer. */
export type FanOutRefused = { kind: "refused"; text: string; unsearchedSourceIds: string[] };

export type PolicySources = {
  kind: "allowed";
  projectScope?: ProjectContextSearchScope;
  /**
   * Authorised workspace ids for an unprojected scoped search (`projectScope === undefined`),
   * resolved by principal and owner turn flag (`resolveUnprojectedAllowedWorkspaceIds`).
   * Undefined when `projectScope` is set, for `callerPolicy.kind === "operator"`, or for
   * an owner-sent turn on a full-local non-public agent.
   */
  allowedWorkspaceIds?: ReadonlySet<string>;
  resourceSnapshot: ContextSourceResourceSnapshot;
  /** The Fold sources this call searches, the caller's own first, within the limit. */
  foldSources: ContextSource[];
  ownSourceIds: ReadonlySet<string>;
  /** Past the limit of eight, never searched. */
  trimmedSources: string[];
  /** Allowed by the policy but not a registered Fold source. */
  unusableSourceIds: string[];
  /** Memories on an account set to "only when you pick it" that this call
   *  did not name: never searched, and listed with the reason, each by the
   *  name `sources` takes (`foldSourceRef`). */
  waitingForPick: string[];
  /** Sources this chat reaches whose connection is set to be searched only when
   *  named, left out of this automatic call, each by the name `sources` takes.
   *  Empty when the call named its sources. */
  namedOnly?: string[];
  /** Raw source ids corresponding to `namedOnly`, in order, for scoped read-only
   *  discovery (`action: "named_sources"`). */
  namedOnlySourceIds?: readonly string[];
  /** Connection kinds represented by `namedOnly`, so the compact summary names
   *  the right noun for agent callers. */
  namedOnlyKinds?: readonly NamedOnlySourceKind[];
  /** The memory spaces a search that names none would have asked and cannot
   *  (no search index here, not connected here), each group one
   *  `names (reason: step)` entry (`unsearchable.ts`): every such space here
   *  for the operator, those its automatic search reaches for an agent. Empty
   *  when the call named its sources. */
  unsearchable?: string[];
  /** The searched sources a paying account serves because the call named them. */
  pickedSourceIds: ReadonlySet<string>;
  /** Where each searched Fold source's files are (`foldRootLocations`). */
  foldRoots: Map<string, FoldRootLocation>;
  /** Pinned `sources` this chat cannot search, ignored: never searched. */
  ignoredSourceIds: string[];
  /** The one line saying so, and what the chat can search instead. */
  sourceNote?: string;
  /** The searched sources the call named in `sources` or matched through `repos`.
   *  They take the result budget first, and the rest fill what they leave; empty
   *  when the call named none, or none it named was reachable. */
  namedSourceIds: ReadonlySet<string>;
  /** Outcome of each repository name passed in `repos`, in call order. */
  repoMatches?: readonly RepoMatchResult[];
  /** Repository label (`owner/repo`, or `owner/repo@branch` when multiple branches exist) for each planned repository Fold source. */
  repositoryLabels: ReadonlyMap<string, string>;
  /** Each registered Fold source's id with the name answers show it by. */
  sourceRefs: ReadonlyMap<string, string>;
  /** Each memory space's shown name with its title beside it, as lists show it (`spaceLabelsOf`). */
  spaceLabels: ReadonlyMap<string, string>;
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
  return {
    registeredSources,
    projectScope,
    resourceScope,
    resourceSnapshot,
    own: ownSearchableSourceIds(resourceSnapshot),
  };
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

export function resolvePolicySources(
  agentId: string,
  params: Pick<FanOutQuery, "sources" | "repos">,
  projectId: string | undefined,
  callerPolicy: ContextSearchCallerPolicy,
): PolicySources | FanOutRefused {
  if (params.sources && params.sources.length > MAX_SEARCH_SOURCES) {
    return {
      kind: "refused",
      text: formatError(
        `too many sources: ${params.sources.length} pinned, max ${MAX_SEARCH_SOURCES} -- split into two searches or trim the list`,
      ),
      unsearchedSourceIds: [...params.sources],
    };
  }
  const repoQueries = Array.isArray(params.repos)
    ? params.repos.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
  if (repoQueries.length > MAX_SEARCH_SOURCES) {
    return {
      kind: "refused",
      text: formatError(
        `too many repos: ${repoQueries.length} named, max ${MAX_SEARCH_SOURCES} -- split into two searches or trim the list`,
      ),
      unsearchedSourceIds: [...repoQueries],
    };
  }
  const {
    registeredSources,
    projectScope,
    resourceScope,
    resourceSnapshot,
    own: ownSourceIds,
  } = chatSearchScope(agentId, projectId);
  // A call names a source by its id or by the `fold:<slug>` its rows, its
  // memory card and the Skipped line show; from here on, ids only.
  const named = params.sources ? sourceIdsForCall(params.sources, registeredSources) : undefined;
  // A memory space's source is shown by the space's ref; any other by its tag (`foldSourceRef`).
  const sourceRefs = withSpaceRefs(foldSourceRefs(registeredSources), registeredSources, resourceSnapshot);
  const shownAs = (id: string) => sourceRefs.get(id) ?? id;
  const spaceLabels = spaceLabelsOf(resourceSnapshot, sourceRefs);

  // Explicit `sources` only narrows the structurally available set. It never
  // bypasses project/global policy, primary ownership or legacy direct grants.
  let dynamicSourceIds: string[];
  let namedOnlySourceIds: string[] = [];
  let unsearchable: string[] = [];
  let ignoredSourceIds: string[] = [];
  let sourceNote: string | undefined;
  let repoMatches: RepoMatchResult[] = [];
  let matchedRepoSourceIds: string[] = [];
  let pinned = !!named && named.length > 0;
  if (callerPolicy.kind === "operator_memory") {
    const pinnedIds = named ?? [];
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
  } else if (callerPolicy.kind === "operator") {
    const operator = operatorReach(callerPolicy.kinds, registeredSources, {
      instanceOnly: callerPolicy.instanceOnly === true,
    });
    const candidates = operator.candidates;
    const reach = candidates.map((candidate) => candidate.sourceId);
    const reachable = new Set(reach);
    // A repository space waits for a call to name it, and is listed as such.
    const namedOnly = new Set(candidates.flatMap((candidate) => (candidate.namedOnly ? [candidate.sourceId] : [])));
    // The spaces whose descriptions fit the query best first, then the rest in registry order.
    const order = (callerPolicy.order ?? []).filter((id) => reachable.has(id));
    dynamicSourceIds = [...new Set([...order, ...reach])].filter((id) => !namedOnly.has(id));
    namedOnlySourceIds = named ? [] : [...namedOnly];
    unsearchable = named ? [] : operator.unsearchable;
    if (named) {
      dynamicSourceIds = named.filter((id) => reachable.has(id));
      ignoredSourceIds = named.filter((id) => !reachable.has(id));
      if (ignoredSourceIds.length > 0) {
        sourceNote = operatorIgnoredNote(ignoredSourceIds, params.sources ?? [], callerPolicy.kinds, shownAs);
      }
      // The operator named what to search: when none of it can be, nothing
      // else is searched in its place, and the note says why.
      pinned = dynamicSourceIds.length > 0;
    }
  } else {
    if (repoQueries.length > 0) {
      const reachableRepos = reachableRepositoryCandidates(
        agentId,
        registeredSources,
        projectScope,
        resourceSnapshot,
        shownAs,
      );
      repoMatches = matchRepositorySpaces(repoQueries, reachableRepos);
      matchedRepoSourceIds = [
        ...new Set(repoMatches.flatMap((entry) => (entry.status === "matched" ? [entry.sourceId] : []))),
      ];
    }
    const explicitCombined = named ? [...new Set([...named, ...matchedRepoSourceIds])] : undefined;
    if (explicitCombined && explicitCombined.length > MAX_SEARCH_SOURCES) {
      return {
        kind: "refused",
        text: formatError(
          `too many sources: ${explicitCombined.length} named across sources and repos, max ${MAX_SEARCH_SOURCES} -- split into two searches or trim the list`,
        ),
        unsearchedSourceIds: [...explicitCombined],
      };
    }
    const resolution = resolveContextSearchSources(
      agentId,
      registeredSources,
      projectScope,
      explicitCombined ? { kind: "explicit", sourceIds: explicitCombined } : { kind: "automatic" },
      resourceSnapshot,
    );
    if (explicitCombined) {
      dynamicSourceIds = resolution.allowedSourceIds;
      namedOnlySourceIds = [];
      unsearchable = [];
    } else if (matchedRepoSourceIds.length > 0) {
      // `repos` adds matched repository spaces ahead of automatic project sources
      // so the trim ceiling drops automatic sources before named repositories.
      const matchedSet = new Set(matchedRepoSourceIds);
      dynamicSourceIds = [...matchedRepoSourceIds, ...resolution.allowedSourceIds.filter((id) => !matchedSet.has(id))];
      namedOnlySourceIds = (resolution.namedOnlySourceIds ?? []).filter((id) => !matchedSet.has(id));
      unsearchable = agentUnsearchable(resourceSnapshot, projectScope);
    } else {
      dynamicSourceIds = resolution.allowedSourceIds;
      namedOnlySourceIds = resolution.namedOnlySourceIds ?? [];
      unsearchable = agentUnsearchable(resourceSnapshot, projectScope);
    }
    if (named && resolution.rejected.length > 0) {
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
      const hintCandidates = resolution.rejected.some((entry) => entry.reason === "unknown_source")
        ? searchableHintCandidates(
            [...new Set([...ownSourceIds, ...automatic.allowedSourceIds, ...(automatic.namedOnlySourceIds ?? [])])],
            registeredSources,
            resourceSnapshot,
            shownAs,
          )
        : undefined;
      ignoredSourceIds = resolution.rejected.map((entry) => entry.sourceId);
      sourceNote = unreachableSourcesNote(
        resolution,
        [...new Set([...ownSourceIds, ...automatic.allowedSourceIds])].map(shownAs),
        { projectId, snapshot: resourceSnapshot, shownAs, ...(hintCandidates ? { hintCandidates } : {}) },
      );
      if (resolution.allowedSourceIds.length === 0) {
        dynamicSourceIds = automatic.allowedSourceIds;
        pinned = false;
      }
    }
  }
  if (callerPolicy.kind === "agent" && ownSourceIds.length > 0) {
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

  // A memory on an account set to "only when you pick it" is searched only
  // when the call names it (section 03, "No surprise bills"), and leaves no
  // gap in the limit of eight below for the others.
  const explicitRequestedIds =
    named || matchedRepoSourceIds.length > 0 ? [...new Set([...(named ?? []), ...matchedRepoSourceIds])] : undefined;
  const { kept, waitingForPick, picked } = withoutUnpicked(foldSources, explicitRequestedIds);
  foldSources.splice(0, foldSources.length, ...kept);

  // Source-count ceiling. An explicitly pinned oversized list is the caller's
  // specific request, refused above before any promise is created. An
  // automatic project/resource list is trimmed instead: refusing a mid-task
  // search over state the agent may not control teaches retry-thrash, not
  // hygiene. The caller's own spaces are free of the ceiling: a caller pinning
  // MAX_SEARCH_SOURCES other spaces still searches its own. They are bounded by
  // the same number, so an agent owning many Spaces cannot fan out without end.
  // The operator's key owns no space of its own: every space is one of many.
  const ownFoldIds = new Set(callerPolicy.kind === "agent" ? ownSourceIds : []);
  // A source whose Fold project is gone is reported as not searched without
  // asking anything, so it takes no place from one that can be searched. One
  // the call named counts as it always has.
  const placed = foldSources.filter(
    (source) => source.availability !== "missing" || explicitRequestedIds?.includes(source.id),
  );
  const sourceCeiling =
    MAX_SEARCH_SOURCES + Math.min(placed.filter((source) => ownFoldIds.has(source.id)).length, MAX_SEARCH_SOURCES);
  const trimmedSources = placed.slice(sourceCeiling).map((source) => source.id);
  if (trimmedSources.length > 0) {
    foldSources.splice(0, foldSources.length, ...foldSources.filter((source) => !trimmedSources.includes(source.id)));
  }
  const foldRoots = foldRootLocations(
    foldSources.map((source) => ({ slug: foldSourceSlug(source), config: source.config })),
    resourceSnapshot.memoryProvenanceByFoldSlug,
  );

  const filteredNamedOnlyIds = namedOnlySourceIds.filter((id) => !ownFoldIds.has(id));
  const namedOnlyKinds =
    filteredNamedOnlyIds.length === 0
      ? undefined
      : callerPolicy.kind === "operator"
        ? (["memory_spaces"] as const)
        : classifyNamedOnlyKinds(filteredNamedOnlyIds, resourceSnapshot);

  const allowedWorkspaceIds: ReadonlySet<string> | undefined = projectScope
    ? undefined
    : resolveUnprojectedAllowedWorkspaceIds({
        agentId,
        resourceScope,
        callerPolicy,
      });

  const priorityNamedIds = new Set([...(pinned ? (named ?? []) : []), ...matchedRepoSourceIds]);
  const repositoryLabels = repositoryLabelsForSources(foldSources);
  return {
    kind: "allowed",
    projectScope,
    ...(allowedWorkspaceIds !== undefined ? { allowedWorkspaceIds } : {}),
    resourceSnapshot,
    foldSources,
    ownSourceIds: ownFoldIds,
    trimmedSources,
    unusableSourceIds,
    waitingForPick: waitingForPick.map(shownAs),
    namedOnly: filteredNamedOnlyIds.map(shownAs),
    ...(filteredNamedOnlyIds.length > 0 ? { namedOnlySourceIds: filteredNamedOnlyIds } : {}),
    ...(namedOnlyKinds ? { namedOnlyKinds } : {}),
    ...(unsearchable.length > 0 ? { unsearchable } : {}),
    pickedSourceIds: picked,
    foldRoots,
    ignoredSourceIds,
    ...(sourceNote ? { sourceNote } : {}),
    namedSourceIds: new Set(foldSources.filter((source) => priorityNamedIds.has(source.id)).map((s) => s.id)),
    ...(repoMatches.length > 0 ? { repoMatches } : {}),
    repositoryLabels,
    sourceRefs,
    spaceLabels,
  };
}

/**
 * Label every planned Fold source that indexes a repository memory space:
 * `owner/repo`, or `owner/repo@branch` when multiple connected spaces share
 * the same `owner/repo`. Covers repos reached via `repos`, `sources`, or
 * automatic project sources; trimmed and refused sources are already absent.
 */
function repositoryLabelsForSources(foldSources: readonly ContextSource[]): ReadonlyMap<string, string> {
  if (foldSources.length === 0) {
    return new Map();
  }
  let connected: ConnectedMemorySpace[];
  try {
    connected = listConnectedMemorySpaces();
  } catch {
    return new Map();
  }
  const repoSpaces = connected.filter((space) => space.kind === "repository");
  if (repoSpaces.length === 0) {
    return new Map();
  }
  const countsByName = new Map<string, number>();
  for (const space of repoSpaces) {
    const key = repositoryName(space.repository).toLowerCase();
    countsByName.set(key, (countsByName.get(key) ?? 0) + 1);
  }
  const plannedIds = new Set(foldSources.map((source) => source.id));
  const labels = new Map<string, string>();
  for (const space of repoSpaces) {
    if (!plannedIds.has(space.indexSource)) {
      continue;
    }
    const key = repositoryName(space.repository).toLowerCase();
    const label =
      (countsByName.get(key) ?? 0) > 1 ? formatRepoTarget(space.repository) : repositoryName(space.repository);
    labels.set(space.indexSource, label);
  }
  return labels;
}

/**
 * The repository spaces this chat is already allowed to search under its own
 * policy (named-only or automatic). Out-of-project spaces are filtered out
 * before matching, so they never widen reach and never leak as "ambiguous".
 */
function reachableRepositoryCandidates(
  agentId: string,
  registeredSources: readonly ContextSource[],
  projectScope: ProjectContextSearchScope | undefined,
  resourceSnapshot: ContextSourceResourceSnapshot,
  shownAs: (id: string) => string,
): RepoMatchCandidate[] {
  let connected: ConnectedMemorySpace[];
  try {
    connected = listConnectedMemorySpaces();
  } catch {
    return [];
  }
  const repoSpaces = connected.filter((space) => space.kind === "repository");
  if (repoSpaces.length === 0) {
    return [];
  }
  const candidateIds = [...new Set(repoSpaces.map((space) => space.indexSource))];
  const allowed = new Set(
    resolveContextSearchSources(
      agentId,
      registeredSources,
      projectScope,
      { kind: "explicit", sourceIds: candidateIds },
      resourceSnapshot,
    ).allowedSourceIds,
  );
  return repoSpaces
    .filter((space) => allowed.has(space.indexSource))
    .map((space) => ({
      sourceId: space.indexSource,
      ref: shownAs(space.indexSource),
      repository: space.repository,
    }));
}

function searchableHintCandidates(
  sourceIds: readonly string[],
  registeredSources: readonly ContextSource[],
  resourceSnapshot: ContextSourceResourceSnapshot,
  shownAs: (id: string) => string,
): SearchableSourceHintCandidate[] {
  const registeredById = new Map(registeredSources.map((source) => [source.id, source]));
  const out: SearchableSourceHintCandidate[] = [];
  for (const sourceId of sourceIds) {
    const ref = shownAs(sourceId);
    const provenance =
      resourceSnapshot.memoryProvenanceBySourceId?.get(sourceId) ??
      (() => {
        const source = registeredById.get(sourceId);
        return source ? resourceSnapshot.memoryProvenanceByFoldSlug.get(foldSourceSlug(source)) : undefined;
      })();
    const slug = provenance?.slug;
    out.push({ ref, ...(slug && slug !== ref ? { slug } : {}) });
  }
  return out;
}

function classifyNamedOnlyKinds(
  sourceIds: readonly string[],
  snapshot: Pick<ContextSourceResourceSnapshot, "memories" | "workspaces">,
): NamedOnlySourceKind[] {
  const memorySourceIds = new Set(snapshot.memories.map((binding) => binding.sourceId));
  const workspaceSourceIds = new Set(snapshot.workspaces.map((binding) => binding.sourceId));
  const kinds = new Set<NamedOnlySourceKind>();
  for (const id of sourceIds) {
    if (memorySourceIds.has(id)) {
      kinds.add("memory_spaces");
    } else if (workspaceSourceIds.has(id)) {
      kinds.add("workspaces");
    } else {
      kinds.add("sources");
    }
  }
  return [...kinds];
}

/**
 * The memory spaces an agent's search that names none would have asked and
 * cannot (Frank, 2026-11-20: the operator's search said so, an agent's did
 * not): those its automatic set reaches by the resolver's own rule, with no
 * search index or index record here. Read from the search's own snapshot.
 */
function agentUnsearchable(
  snapshot: ContextSourceResourceSnapshot,
  projectScope: ProjectContextSearchScope | undefined,
): string[] {
  const reached = (snapshot.unindexedMemories ?? []).filter((memory) =>
    memoryReachedAutomatically(memory, projectScope?.namedOnly?.memories),
  );
  return unsearchableEntries(
    reached.flatMap((memory) => (memory.space.kind === "instance" ? [memory.space] : [])),
    reached.flatMap((memory) => (memory.space.kind === "instance" ? [] : [memory.space])),
  );
}

/** The sources a paying account's place keeps out of this call, unless the call named them. */
export function withoutUnpicked(
  sources: readonly ContextSource[],
  named: readonly string[] | undefined,
  readPlaces: () => ReadonlyMap<string, string> = memoryAccountPlaces,
  connected: readonly ConnectedMemorySpace[] = listConnectedMemorySpaces(),
): { kept: ContextSource[]; waitingForPick: string[]; picked: ReadonlySet<string> } {
  const spaceOf = new Map(connected.map((space) => [space.indexSource, space]));
  if (!sources.some((source) => spaceOf.has(source.id))) {
    // No memory from an account: nothing to read, as on most instances.
    return { kept: [...sources], waitingForPick: [], picked: new Set() };
  }
  const places = readPlaces();
  const pinned = new Set(named ?? []);
  const kept: ContextSource[] = [];
  const waitingForPick: string[] = [];
  const picked = new Set<string>();
  for (const source of sources) {
    const space = spaceOf.get(source.id);
    // The account's switch, a migrated space's card or another payer (decision 15); a memory
    // whose account cannot be read is used only when picked.
    if (!space || memoryUse(space, places.get(space.account)) !== "when-picked") {
      kept.push(source);
    } else if (pinned.has(source.id)) {
      kept.push(source);
      picked.add(source.id);
    } else {
      waitingForPick.push(source.id);
    }
  }
  return { kept, waitingForPick, picked };
}

/**
 * The one line an operator search gives for names in `sources` it cannot
 * search: what was named, that it was looked up among the memory spaces (and
 * code indexes) here, and where the list is.
 */
function operatorIgnoredNote(
  ignored: readonly string[],
  asked: readonly string[],
  kinds: readonly string[],
  shownAs: (id: string) => string,
): string {
  const what = kinds.includes("code") ? "memory space or code index" : "memory space";
  const names = ignored.map((id) => JSON.stringify(asked.includes(id) ? id : shownAs(id))).join(", ");
  const codeHint = kinds.includes("code") ? "" : ' A code index is searched with kinds: ["code"].';
  return `Not searched: ${names} -- no ${what} here goes by that name, so the search ran without it. List what can be searched with memory_spaces, and name a space by its ref.${codeHint}`;
}
