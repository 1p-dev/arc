/**
 * The `context_search` fan-out: one retrieval, two readers. Raw mode
 * (`context-search.ts`) turns the buckets into today's grouped text, and
 * ranked mode (`context-search-ranked.ts`) turns them into candidates for a
 * ranker. The difference between the two is the profile each passes in (how
 * many rows each source may return), never a second copy of the policy.
 *
 * The work is the source seam's (`sources/`): the plan decides which sources
 * run and lists the rest with their reasons, the run settles them. The raw pin
 * (`context-search.raw-pin.test.ts`) holds the output byte for byte.
 */

import {
  getContextSourceResourceSnapshot,
  listSources,
  type ContextSource,
  type ContextSourceResourceSnapshot,
} from "../context-sources/service.js";
import { DEFAULT_AGENT_ID } from "../routing/session-key.js";
import { foldRootLocations } from "./context-search-format.js";
import { foldSourceSlug } from "./context-search-providers.js";
import { buildContextSearchResourceScope, resolveContextSearchSources } from "./context-search-scope.js";
import { type FoldRootLocation } from "./context-search-shared.js";
import { recordSessionSearchedRepos } from "./searched-repos-record.runtime.js";
import { sourceIdsForCall } from "./sources/named.js";
import { operatorCandidates, type SearchKind } from "./sources/operator-reach.js";
import { planSearch } from "./sources/plan.js";
import { chatSearchScope, type FanOutRefused } from "./sources/policy.js";
import { foldSourceTag } from "./sources/refs.js";
import type { RepoMatchResult } from "./sources/repos.js";
import { runPlannedSources } from "./sources/run.js";
import { spaceRefsBySource } from "./sources/space-refs.js";
import type {
  ContextSearchCallerPolicy,
  FanOutBucket,
  FanOutProfile,
  FanOutQuery,
  TimedOutSource,
} from "./sources/types.js";

export type FanOutRan = {
  kind: "ran";
  startTime: number;
  buckets: FanOutBucket[];
  /** Sources that did not run, each with its reason. */
  skipped: string[];
  strandRan: Set<string>;
  strandReturnedRows: Set<string>;
  /** Refs of the sources whose search rejected, in fan-out order. */
  rejectedLabels: string[];
  /** Sources that timed out or were shed for capacity without answering. */
  timedOutSources?: readonly TimedOutSource[];
  /** First failure reason per source id for strands that never answered. */
  failedReasons?: ReadonlyMap<string, string>;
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
  /** The searched sources the call named in `sources` or matched via `repos`: their rows take the
   *  result budget first, and the rest fill what they leave. */
  namedSourceIds: ReadonlySet<string>;
  /** Outcome of each repository name passed in `repos`, in call order. */
  repoMatches?: readonly RepoMatchResult[];
  /** Repository labels that actually answered in `strandRan` during this fan-out. */
  answeredRepos?: readonly string[];
  /** Each Fold source's id with the name answers show it by (`foldSourceRef`). */
  sourceRefs: ReadonlyMap<string, string>;
  /** Each memory space's shown name with its title beside it, for the lines that list spaces (`spaceLabelsOf`). */
  spaceLabels?: ReadonlyMap<string, string>;
  resourceSnapshot: ContextSourceResourceSnapshot;
  /** The project whose chats full text was limited to, by name (`SearchPlan`). */
  chatsProject?: string;
};

/** The row tags (`fold:<slug>`) of the searched sources the call named: a row
 *  carrying one takes the result budget before every other row. */
export function namedSourceTags(fan: Pick<FanOutRan, "foldSources" | "namedSourceIds">): ReadonlySet<string> {
  return new Set(fan.foldSources.filter((source) => fan.namedSourceIds.has(source.id)).map(foldSourceTag));
}

export async function runContextSearchFanOut(
  agentId: string,
  params: FanOutQuery,
  profile: FanOutProfile,
  workspaceDir?: string,
  projectId?: string,
  callerPolicy: ContextSearchCallerPolicy = { kind: "agent" },
  sessionKey?: string,
): Promise<FanOutRan | FanOutRefused> {
  const startTime = performance.now();
  const plan = await planSearch(agentId, params, profile, workspaceDir, projectId, callerPolicy);
  if (plan.kind === "refused") {
    return plan;
  }
  const run = await runPlannedSources(plan.planned, plan.angles);
  const answeredRepos = [
    ...new Set(
      [...plan.repositoryLabels.entries()]
        .filter(([sourceId]) => run.strandRan.has(sourceId))
        .map(([, label]) => label),
    ),
  ];
  if (answeredRepos.length > 0 && sessionKey && callerPolicy.kind === "agent") {
    await recordSessionSearchedRepos({ agentId, sessionKey }, answeredRepos);
  }
  return {
    kind: "ran",
    startTime,
    buckets: run.buckets,
    skipped: plan.skipped,
    strandRan: run.strandRan,
    strandReturnedRows: run.strandReturnedRows,
    rejectedLabels: run.rejectedLabels,
    ...(run.timedOutSources.length > 0 ? { timedOutSources: run.timedOutSources } : {}),
    ...(run.failedReasons.size > 0 ? { failedReasons: run.failedReasons } : {}),
    backpressureSkips: run.backpressureSkips,
    foldSources: plan.foldSources,
    trimmedSources: plan.trimmedSources,
    unusableSourceIds: plan.unusableSourceIds,
    searchedSourceCount: plan.searchedSourceCount,
    foldRoots: plan.foldRoots,
    ignoredSourceIds: plan.ignoredSourceIds,
    ...(plan.sourceNote ? { sourceNote: plan.sourceNote } : {}),
    namedSourceIds: plan.namedSourceIds,
    ...(plan.repoMatches ? { repoMatches: plan.repoMatches } : {}),
    ...(answeredRepos.length > 0 ? { answeredRepos } : {}),
    sourceRefs: plan.sourceRefs,
    spaceLabels: plan.spaceLabels,
    resourceSnapshot: plan.resourceSnapshot,
    ...(plan.chatsProject ? { chatsProject: plan.chatsProject } : {}),
  };
}

/**
 * Resolve one authorised Fold source's root and Memory Space provenance by its
 * exact `ContextSource.id` (never by display slug alone, since distinct sources
 * can share a slug across endpoints or projects).
 */
function foldRootForSource(
  source: ContextSource,
  resourceSnapshot: ContextSourceResourceSnapshot,
): { root: FoldRootLocation | undefined; memorySpace: boolean } {
  const slug = foldSourceSlug(source);
  const indexedRoot = resourceSnapshot.memoryProvenanceBySourceId?.get(source.id)?.indexedRoot;
  if (indexedRoot) {
    return { root: { kind: "local", path: indexedRoot }, memorySpace: true };
  }
  return {
    root: foldRootLocations([{ slug, config: source.config }], new Map()).get(slug),
    memorySpace: false,
  };
}

/**
 * The Fold source a `read` may open, and where its files are on this host, or
 * null. The same effective-source resolution and project scope a search runs,
 * asked about one source, so a read never reaches a source the caller could
 * not search: an explicit pin that the resolver allows, or one of the
 * caller's own searchable Memory Spaces (which a search always includes).
 * `ref` is a source id or the `fold:<slug>` a ranked row names. `root` is the
 * folder the source's paths are relative to (a Memory Space's indexed
 * `memory` folder), as the search's Roots block names it; `memorySpace` is
 * true when `root` comes from Memory Space provenance bound to `source.id`.
 */
export function resolveReadableFoldSource(
  agentId: string,
  ref: string,
  projectId?: string,
): { source: ContextSource; root: FoldRootLocation | undefined; memorySpace?: boolean } | null {
  const { registeredSources, projectScope, resourceSnapshot, own } = chatSearchScope(agentId, projectId);
  // A source id, its tag, a memory space's ref or an older form of naming it.
  const named = new Set(sourceIdsForCall([ref], registeredSources));
  const matches = registeredSources.filter(
    (source) => source.type === "fold" && (named.has(source.id) || foldSourceTag(source) === ref),
  );
  const withRoot = (source: ContextSource) => {
    const { root, memorySpace } = foldRootForSource(source, resourceSnapshot);
    return {
      source,
      root,
      ...(memorySpace ? { memorySpace: true } : {}),
    };
  };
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
 * The source the operator's key may read, and where its files are: one the
 * operator's search reaches for these kinds (`operator-reach.ts`), named by
 * its id, its tag, a memory space's ref or an older form. Null when it names
 * none of them; nothing is contacted to find out.
 */
export function operatorReadableFoldSource(
  ref: string,
  kinds: readonly SearchKind[],
): { source: ContextSource; root: FoldRootLocation | undefined; spaceRef?: string } | null {
  const registered = listSources();
  const reach = new Set(operatorCandidates(kinds, registered).map((candidate) => candidate.sourceId));
  const id = sourceIdsForCall([ref], registered).find((entry) => reach.has(entry));
  const source = id ? registered.find((entry) => entry.id === id && entry.type === "fold") : undefined;
  if (!source) {
    return null;
  }
  const snapshot = getContextSourceResourceSnapshot(
    DEFAULT_AGENT_ID,
    buildContextSearchResourceScope(undefined, DEFAULT_AGENT_ID),
    registered,
  );
  const { root } = foldRootForSource(source, snapshot);
  const spaceRef = spaceRefsBySource([source]).get(source.id);
  return { source, root, ...(spaceRef ? { spaceRef } : {}) };
}

function foldRootsForIds(
  ids: readonly string[],
  registeredSources: readonly ContextSource[],
  resourceSnapshot: ContextSourceResourceSnapshot,
): Map<string, FoldRootLocation> {
  const sources = ids.flatMap((id) => registeredSources.filter((source) => source.id === id && source.type === "fold"));
  const roots = new Map<string, FoldRootLocation>();
  for (const source of sources) {
    const { root } = foldRootForSource(source, resourceSnapshot);
    if (root) {
      roots.set(source.id, root);
    }
  }
  return roots;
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
  return {
    ids,
    roots: foldRootsForIds(ids, registeredSources, resourceSnapshot),
  };
}

/**
 * Every local/Fold root this chat is allowed to search — its own Spaces,
 * automatic sources, and named-only sources permitted by an explicit search —
 * used when `read` is given a hit's absolute path with no `source`.
 */
export function chatReadableFoldRoots(agentId: string, projectId?: string): Map<string, FoldRootLocation> {
  const { registeredSources, projectScope, resourceSnapshot, own } = chatSearchScope(agentId, projectId);
  const automatic = resolveContextSearchSources(
    agentId,
    registeredSources,
    projectScope,
    { kind: "automatic" },
    resourceSnapshot,
  );
  const namedOnly = automatic.namedOnlySourceIds ?? [];
  const allowedNamedOnly =
    namedOnly.length > 0
      ? resolveContextSearchSources(
          agentId,
          registeredSources,
          projectScope,
          { kind: "explicit", sourceIds: namedOnly },
          resourceSnapshot,
        ).allowedSourceIds
      : [];
  const ids = [...new Set([...own, ...automatic.allowedSourceIds, ...allowedNamedOnly])];
  return foldRootsForIds(ids, registeredSources, resourceSnapshot);
}
