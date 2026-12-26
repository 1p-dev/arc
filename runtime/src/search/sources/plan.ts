/**
 * Which sources a search runs, and which it does not, each with its reason.
 *
 * The policy (`policy.ts`) decides which Fold sources the chat may reach. Then
 * every source kind (`registry.ts`) yields its sources for this caller, and
 * every source the plan leaves out is listed with its reason, so the "Not
 * searched" lines come from one place.
 */

import type { ContextSource, ContextSourceResourceSnapshot } from "../../context-sources/service.js";
import { getProject } from "../../projects/store.js";
import { searchCallBudgetMs, type FoldRootLocation } from "../context-search-shared.js";
import { formatNamedOnlySummary } from "./named-only-summary.js";
import { resolvePolicySources, type FanOutRefused } from "./policy.js";
import { SOURCE_KINDS } from "./registry.js";
import type { RepoMatchResult } from "./repos.js";
import type {
  ContextSearchCallerPolicy,
  FanOutProfile,
  FanOutQuery,
  PlannedSource,
  SearchCaller,
  SearchSource,
  SourceQuery,
} from "./types.js";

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
  /** The searched sources the call named in `sources` or matched via `repos` (`PolicySources`). */
  namedSourceIds: ReadonlySet<string>;
  /** Outcome of each repository name passed in `repos` (`PolicySources`). */
  repoMatches?: readonly RepoMatchResult[];
  /** Repository labels for each planned repository Fold source (`PolicySources`). */
  repositoryLabels: ReadonlyMap<string, string>;
  /** Each Fold source's id with the name answers show it by. */
  sourceRefs: ReadonlyMap<string, string>;
  /** Each memory space's shown name with its title beside it (`PolicySources`). */
  spaceLabels: ReadonlyMap<string, string>;
  resourceSnapshot: ContextSourceResourceSnapshot;
  /** The project whose chats full text was limited to, by name, when the
   *  search ran in one: the Searched line says so (`chatsProjectName`). */
  chatsProject?: string;
};

export async function planSearch(
  agentId: string,
  params: FanOutQuery,
  profile: FanOutProfile,
  workspaceDir?: string,
  projectId?: string,
  callerPolicy: ContextSearchCallerPolicy = { kind: "agent" },
): Promise<SearchPlan | FanOutRefused> {
  const policy = resolvePolicySources(agentId, params, projectId, callerPolicy);
  if (policy.kind === "refused") {
    return policy;
  }
  const { foldSources, unusableSourceIds } = policy;
  const caller: SearchCaller = {
    agentId,
    ...(callerPolicy.kind === "agent" && callerPolicy.sessionKey ? { sessionKey: callerPolicy.sessionKey } : {}),
    workspaceDir,
    projectId,
    projectScope: policy.projectScope,
    allowedWorkspaceIds: policy.allowedWorkspaceIds,
    profile,
    publicChats: params.publicChats === true,
    admitWithinMs: searchCallBudgetMs(),
    foldSources,
    ownSourceIds: policy.ownSourceIds,
    pickedSourceIds: policy.pickedSourceIds,
    sourceRefs: policy.sourceRefs,
    resourceSnapshot: policy.resourceSnapshot,
  };
  const sources = inPolicyOrder(
    (await Promise.all(SOURCE_KINDS.map((kind) => kind.sources(caller)))).flat(),
    foldSources,
  );

  const hasTimeFilter = !!params.after || !!params.before;
  const planned: PlannedSource[] = [];
  const skipped: string[] = [];
  const unusable = unusableSourceIds.map((id) => `${id} (not a registered Fold source)`);
  const shown = (source: SearchSource) => source.shownAs ?? source.ref;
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
      skipped.push(`${shown(source)} (${source.unavailable})`);
      continue;
    }
    if (hasTimeFilter && !source.dateFilter) {
      skipped.push(`${shown(source)} (no timestamp support)`);
      continue;
    }
    if (source.needs === "query" && !params.query) {
      // A semantic source needs the natural-language `query`; a keywords-only
      // call never reaches it. The parameter documentation says so, but the
      // ANSWER did not, so a caller who sent only `keywords` read an empty
      // Memory Space as an empty search. It stays planned: a `query2` angle
      // is natural language, and the run asks it there.
      skipped.push(`${shown(source)} (no natural-language query -- semantic sources need \`query\`)`);
    }
    planned.push({ source, limit });
  }
  skipped.push(...unusable);
  skipped.push(
    ...policy.waitingForPick.map((ref) => `${ref} (only when you pick it: name it in \`sources\` to search it)`),
  );
  const namedOnlySummary = formatNamedOnlySummary({
    count: policy.namedOnly?.length ?? 0,
    surface: callerPolicy.kind === "operator" ? "operator" : "agent",
    kinds: policy.namedOnlyKinds,
  });
  if (namedOnlySummary) {
    // One compact count + per-surface discovery hint instead of repeating the
    // full connected source directory on every search result.
    skipped.push(namedOnlySummary);
  }
  // The memory spaces no search can ask here, said rather than dropped, so a
  // search over spaces with no index never reads as "matched nothing".
  skipped.push(...(policy.unsearchable ?? []));

  const angles: SourceQuery[] = [
    {
      query: params.query,
      keywords: params.keywords ?? params.query ?? "",
      after: params.after,
      before: params.before,
    },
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
    trimmedSources: policy.trimmedSources,
    unusableSourceIds,
    searchedSourceCount: foldSources.filter((source) => source.availability !== "missing").length,
    foldRoots: policy.foldRoots,
    ignoredSourceIds: policy.ignoredSourceIds,
    ...(policy.sourceNote ? { sourceNote: policy.sourceNote } : {}),
    namedSourceIds: policy.namedSourceIds,
    ...(policy.repoMatches ? { repoMatches: policy.repoMatches } : {}),
    repositoryLabels: policy.repositoryLabels,
    sourceRefs: policy.sourceRefs,
    spaceLabels: policy.spaceLabels,
    resourceSnapshot: policy.resourceSnapshot,
    ...(policy.projectScope ? { chatsProject: chatsProjectName(policy.projectScope.projectId) } : {}),
  };
}

/**
 * The name of the project a search's chat rows come from. A search from a
 * chat reads only its own project's chats (`buildProjectContextSearchScope`),
 * and an answer that did not say so read as "no such chat" (voice chat
 * 420d4fab on mai, 2026-11-16). One line, whatever the name holds; the id
 * when the name cannot be read, so a search never fails over its label.
 */
function chatsProjectName(projectId: string): string {
  try {
    return (getProject(projectId)?.name ?? projectId).replace(/\s+/g, " ").trim();
  } catch {
    return projectId;
  }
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
