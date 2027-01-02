/**
 * Ranked context_search: the default for every agent (operator decisions,
 * 2026-09-24, private-repo/1p/plans/context-search-ranking/).
 *
 * The same fan-out raw mode uses, with ranked-mode caps, then: build
 * candidates from the structured hits, drop what cannot be judged, merge
 * duplicates, fill the budget, rank, join the ranker's keys back, render the
 * pointers worth checking and write the drop log. A ranker model reads the
 * candidates, never the calling agent; the agent receives only the list.
 *
 * The ranker calls, the model choice and every other piece of I/O come in as
 * `RankedSearchDeps`, built by `context-search-ranker.runtime.ts` (loaded only
 * when a ranked search runs). Parameter validation is here and pure.
 */

import type { HelperAttempt, HelperChoice, HelperKind, HelperStep } from "../agents/routing/helper-model.js";
import { fromFoldPath } from "../canon/paths.js";
import { labelledName } from "../memory-space-registry/space-label.js";
import { PUBLIC_CHATS_PARAM, UNTRUSTED_CHAT_NOTICE } from "../sessions/public-chat.js";
import {
  applyCatalogueGates,
  buildCandidates,
  hasExactName,
  hasExactPhrase,
  prioritiseNameMatches,
  type Candidate,
  type UnjudgeableHit,
} from "./context-search-candidates.js";
import { HEADER_EXPLANATION, ignoredParameterKey } from "./context-search-explained.js";
import { namedSourceTags, runContextSearchFanOut, type FanOutRan } from "./context-search-fanout.js";
import { foldProjectSlugFromProvider, namesWithMore } from "./context-search-format.js";
import {
  assignCandidateKeys,
  buildRankedSearchLog,
  CHAT_RANKER_FLOOR,
  joinRankerScores,
  MAX_SHOWN,
  RANKED_BUCKETS,
  RANKED_SOURCE_CAPS,
  RANKED_TOTAL_BUDGET,
  rankedSourceCap,
  RANKER_THRESHOLDS,
  rescueNamedBelowThreshold,
  selectBelowThreshold,
  renderNothingFound,
  renderRankedResult,
  renderRankingFailure,
  selectShown,
  type KeyedCandidate,
  type RankedCandidate,
  type RankedRow,
  type RankedSearchLog,
} from "./context-search-rankers.js";
import { ALL_FTS5_TYPES, resultCap, type ContextSearchParams } from "./context-search-shared.js";
import { fillBucketBudget, mergeDuplicateCandidates, mergeQueryAngles } from "./sources/merge.js";
import { foldSourceSlug, foldSourceTag } from "./sources/refs.js";
import { buildSearchStatusLines, type RepoSearchCounts } from "./sources/repos.js";
import { refsByFoldSlug } from "./sources/space-refs.js";
import type { ContextSearchCallerPolicy, FanOutProfile } from "./sources/types.js";
import { shownCandidateId } from "./space-ref-ids.js";

// ---------------------------------------------------------------------------
// The call's shape
// ---------------------------------------------------------------------------

/** Decision 8: the only parameters a ranked search takes. `limit` joined
 *  them on 2026-09-29: it caps the rows shown, after ranking. */
export const RANKED_SEARCH_PARAMETERS = [
  "brief",
  "query",
  "query2",
  "keywords",
  "after",
  "before",
  "sources",
  "repos",
  "providers",
  "limit",
  // Public sandboxed agents' chats, fenced, only on request (audit item A3).
  PUBLIC_CHATS_PARAM,
  // The hydrated call's own (hydrate/options.ts): which groups may attach or
  // inline, the aim in bytes, and names wanted again.
  "attach",
  "budget",
  "refresh",
] as const;

const RANKED_ACCEPTED = new Set<string>([...RANKED_SEARCH_PARAMETERS, "raw"]);

export const RANKED_CALL_SHAPE =
  'Ranked (the default): context_search({ brief: "<what you are working on; what you need to find and what kind of thing it is: a skill or tool to use, a flow, an agent, a past decision, a chat, a job, code, a file; what you already know; exact names or error text>", query: "<natural-language question>", keywords: "<exact words>" })';
export const RAW_CALL_SHAPE =
  'Unranked, the full list grouped by source: context_search({ query: "...", keywords: "...", raw: true })';

/** The line a raw call gets when a brief came with it (raw ignores the brief). */
export const RAW_BRIEF_NOTE = "raw: true ignores the brief; drop raw to rank against it.";

export type ContextSearchCall =
  | { mode: "sources" }
  | { mode: "raw" }
  | { mode: "ranked"; brief: string; ignored?: string[] }
  | { mode: "error"; message: string };

function present(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function nonEmpty(value: unknown): boolean {
  return typeof value === "string" ? value.trim().length > 0 : !!value;
}

function quoteList(names: readonly string[]): string {
  const quoted = names.map((name) => `\`${name}\``);
  return quoted.length <= 1 ? (quoted[0] ?? "") : `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}`;
}

function callError(message: string, ...shapes: string[]): { mode: "error"; message: string } {
  return { mode: "error", message: [`context_search: error | ${message}`, ...shapes].join("\n") };
}

/** The parameters only raw mode takes; a ranked call that carries them runs
 *  without them and says so. */
const RAW_ONLY_PARAMETERS = new Set(["timeout", "types", "verbose", "detail", "relaxed"]);

/**
 * The short line naming parameters ranked mode ran without, those not already
 * explained this session: "`types` is raw-only; this ranked search ran
 * without it." Information, not an error: "Ranked mode ignores `limit`" read
 * as a failed call on mai (2026-09-29), and the search it heads ran normally.
 */
export function ignoredParametersNote(ignored: readonly string[]): string | undefined {
  if (ignored.length === 0) {
    return undefined;
  }
  const rawOnly = ignored.filter((name) => RAW_ONLY_PARAMETERS.has(name));
  const others = ignored.filter((name) => !RAW_ONLY_PARAMETERS.has(name));
  const is = (names: readonly string[]) => (names.length === 1 ? "is" : "are");
  const parts = [
    ...(rawOnly.length > 0 ? [`${quoteList(rawOnly)} ${is(rawOnly)} raw-only`] : []),
    ...(others.length > 0
      ? [`${quoteList(others)} ${others.length === 1 ? "is not a search parameter" : "are not search parameters"}`]
      : []),
  ];
  return `${parts.join(" and ")}; this ranked search ran without ${ignored.length === 1 ? "it" : "them"}.`;
}

/** `text` with the non-empty `notes` joined into one line in front of it. */
export function withLead(text: string, notes: ReadonlyArray<string | undefined>): string {
  const line = notes.filter((note): note is string => !!note).join(" ");
  return line ? `${line}\n${text}` : text;
}

/**
 * Which kind of search a call is (a management `action` is handled before
 * this and never reaches it).
 *
 *   raw: true                  today's unranked output, whatever else is sent;
 *   brief + query or keywords  ranked, and only the ranked parameters;
 *   neither brief nor raw      an error that shows both shapes (decision 7);
 *   nothing to search with     the source listing, as a bare call always was.
 */
export function classifyContextSearchCall(params: Record<string, unknown>): ContextSearchCall {
  const retrieves = nonEmpty(params.query) || nonEmpty(params.keywords);
  if (params.raw === true) {
    return retrieves ? { mode: "raw" } : { mode: "sources" };
  }
  if (present(params.brief) && typeof params.brief !== "string") {
    return callError("`brief` must be text.", RANKED_CALL_SHAPE);
  }
  const brief = typeof params.brief === "string" ? params.brief.trim() : "";
  if (brief) {
    // Operator ruling: a parameter ranked mode does not take is ignored and
    // named in one line, never a failed call, and the line reads as
    // information (`ignoredParametersNote`). `limit` is one it takes.
    const unknown = Object.keys(params).filter(
      (name) =>
        present(params[name]) && !RANKED_ACCEPTED.has(name) && !(name === "action" && params.action === "search"),
    );
    if (!retrieves) {
      return callError(
        "a ranked search needs `query` or `keywords` to search with; `brief` only ranks what they find.",
        RANKED_CALL_SHAPE,
      );
    }
    return unknown.length > 0 ? { mode: "ranked", brief, ignored: unknown } : { mode: "ranked", brief };
  }
  if (retrieves) {
    return callError(
      "a search needs a `brief` (ranked, the default) or `raw: true` (unranked).",
      RANKED_CALL_SHAPE,
      RAW_CALL_SHAPE,
    );
  }
  return { mode: "sources" };
}

/**
 * Ranked retrieval: every source on by default, agents and Forge templates
 * included (decision 9), each up to its own cap (RANKED_SOURCE_CAPS).
 * `providers` switches a source off with 0 or caps it lower, never higher.
 * Forge matching stays strict (raw mode's primary-field gate, never relaxed).
 */
export function rankedFanOutProfile(
  providers?: ContextSearchParams["providers"],
  skillsCap: number = RANKED_SOURCE_CAPS.skills,
): FanOutProfile {
  const cap = (value: number | undefined, sourceCap: number) =>
    typeof value === "number" && Number.isFinite(value)
      ? Math.max(0, Math.min(Math.floor(value), sourceCap))
      : sourceCap;
  return {
    limits: {
      fts5: cap(providers?.fts5, RANKED_SOURCE_CAPS.fts5),
      skills: cap(providers?.skills, skillsCap),
      tools: cap(providers?.tools, RANKED_SOURCE_CAPS.tools),
      flows: cap(providers?.flows, RANKED_SOURCE_CAPS.flows),
      triggers: cap(providers?.triggers, RANKED_SOURCE_CAPS.triggers),
      fold: cap(providers?.fold, RANKED_SOURCE_CAPS.fold),
      forge_templates: cap(providers?.forge_templates, RANKED_SOURCE_CAPS.forge_templates),
      agents: cap(providers?.agents, RANKED_SOURCE_CAPS.agents),
    },
    skillsCeiling: skillsCap,
    foldCeilings: { rawFetch: RANKED_SOURCE_CAPS.fold, hardCeiling: RANKED_SOURCE_CAPS.fold },
    types: ALL_FTS5_TYPES,
    verbose: false,
    relaxed: false,
  };
}

// ---------------------------------------------------------------------------
// The search
// ---------------------------------------------------------------------------

export type RankerRun =
  | {
      ok: true;
      scores: ReadonlyMap<string, number>;
      /** The model that answered, as the ranker names it (`jev-1.13.0`). */
      model: string;
      /** The ranker route that actually answered, when failover moved from judgement to chat. */
      kind?: HelperKind;
      /** Which step of the model choice answered, when failover moved down the ladder. */
      step?: HelperStep;
      /** The answering provider, when failover moved to another provider or chat chain entry. */
      provider?: string;
      level?: string;
      latencyMs: number;
      inputTokens?: number;
      outputTokens?: number;
      /** Chain entries that failed before the answer. */
      attempts?: readonly HelperAttempt[];
    }
  | { ok: false; reason: string; latencyMs: number; attempts?: readonly HelperAttempt[] };

/** A workspace as the search indexer sees it: its local root, and the lines
 *  it writes above each file's text (name, slug, description). */
export type IndexedWorkspace = { root?: string; header: readonly string[] };

export type RankedSearchDeps = {
  chooseRanker: () => HelperChoice | null;
  /** Chat fallback (fast pick, else session model) when an automatic decision-model pick fails at runtime. */
  chooseChatFallback?: () => HelperChoice | null;
  /**
   * Why `chooseRanker` found no ranker, when it knows more than "nothing is
   * connected": an operator's tools invoke on an account whose terms rule out
   * background use, say (agents/model-picks.ts). The failure line names it.
   */
  noRankerReason?: () => string | undefined;
  runRanker: (choice: HelperChoice, brief: string, keyed: readonly KeyedCandidate[]) => Promise<RankerRun>;
  /** The tools attached to the calling agent now, or null when that cannot be
   *  told cheaply (then no row is marked). */
  attachedToolNames: () => Promise<ReadonlySet<string> | null>;
  /** Workspace id -> what the search indexer wrote about it, for the ones
   *  that resolve. */
  workspaces: (workspaceIds: readonly string[]) => Promise<ReadonlyMap<string, IndexedWorkspace>>;
  /** The local system roots of the Memory Spaces on this host. */
  memorySpaceRoots: () => readonly string[];
  /** Of these explanation keys, the ones this session has not been told since
   *  its last compaction; they are recorded as told (`takeExplanations`). */
  explanations: (keys: readonly string[]) => ReadonlySet<string>;
  /** Record repository memory spaces that answered in `strandRan` on this session's entry. */
  recordSearchedRepos?: (repos: readonly string[]) => Promise<void>;
  log: (entry: RankedSearchLog) => void;
};

export type RankedSearchContext = {
  agentId: string;
  workspaceDir?: string;
  projectId?: string;
  sessionKey?: string;
  /** Who is searching; an agent unless said (`sources/types.ts`). */
  callerPolicy?: ContextSearchCallerPolicy;
};

export const NO_RANKER_REASON =
  "no ranker is available: no judgement provider is connected and no chat model was found";

/** The built-in catalogue providers, which the Searched line counts as one. */
const CATALOGUE_PROVIDERS = new Set(["skills", "tools", "toolsets", "flows", "triggers", "agents", "forge_templates"]);

/** Past this many Fold sources, the Searched line names only those with hits. */
export const SEARCHED_FOLD_LISTED = 10;

export type SearchedSourceCount = {
  id: string;
  shown: number;
  /** Candidates this source produced before ranking; distinguishes "0 kept (N candidates)" from "0 candidates". */
  candidates?: number;
};

function formatSearchedCount(shown: number, candidates?: number, extra?: string): string {
  if (shown > 0) {
    return extra ? `${shown} (${extra})` : String(shown);
  }
  if (candidates !== undefined && candidates > 0) {
    const noun = candidates === 1 ? "candidate" : "candidates";
    const detail = extra ? `${candidates} ${noun}; ${extra}` : `${candidates} ${noun}`;
    return `0 kept (${detail})`;
  }
  return extra ? `0 candidates (${extra})` : "0 candidates";
}

/**
 * The line that says what was searched and how many shown rows each source
 * gave (operator ruling): every Fold source that ran, one that showed nothing
 * included, distinguishing `0 kept (N candidates)` (matched, then dropped by
 * the ranker) from `0 candidates` (no matches returned); full text as one
 * entry, naming the one project whose chats it read when it was limited to
 * one; the built-in catalogues as one. Past eight Fold sources, those with
 * hits and a count of the rest.
 */
export function searchedNote(params: {
  fold: ReadonlyArray<SearchedSourceCount>;
  fullText?: number;
  fullTextCandidates?: number;
  /** The project full text's chats came from, when the search ran in one. */
  chatsProject?: string;
  catalogues?: number;
  cataloguesCandidates?: number;
}): string | null {
  const fold =
    params.fold.length > SEARCHED_FOLD_LISTED
      ? (() => {
          const withHits = params.fold.filter(({ shown }) => shown > 0).map(({ id, shown }) => `${id} ${shown}`);
          const dropped = params.fold.filter(({ shown, candidates }) => shown === 0 && (candidates ?? 0) > 0);
          const empty = params.fold.filter(({ shown, candidates }) => shown === 0 && (candidates ?? 0) === 0);
          const rest: string[] = [];
          if (dropped.length > 0) {
            const total = dropped.reduce((sum, entry) => sum + (entry.candidates ?? 0), 0);
            rest.push(`${dropped.length} with 0 kept (${total} ${total === 1 ? "candidate" : "candidates"})`);
          }
          if (empty.length > 0) {
            rest.push(`${empty.length} with 0 candidates`);
          }
          return [...withHits, ...(rest.length > 0 ? [`and ${rest.join(", ")}`] : [])];
        })()
      : params.fold.map(({ id, shown, candidates }) => `${id} ${formatSearchedCount(shown, candidates)}`);
  const parts = [
    ...fold,
    ...(params.fullText !== undefined
      ? [
          `full-text ${formatSearchedCount(
            params.fullText,
            params.fullTextCandidates,
            params.chatsProject ? `chats: ${params.chatsProject} only` : undefined,
          )}`,
        ]
      : []),
    ...(params.catalogues !== undefined
      ? [`catalogues ${formatSearchedCount(params.catalogues, params.cataloguesCandidates)}`]
      : []),
  ];
  return parts.length > 0 ? `Searched: ${parts.join(", ")}.` : null;
}

function countBySourceGroup(
  items: ReadonlyArray<{ sources: readonly string[] }>,
  sourceIdByTag: ReadonlyMap<string, string>,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const groups = new Set(
      item.sources.map((provider) =>
        provider === "fts5"
          ? "full-text"
          : CATALOGUE_PROVIDERS.has(provider)
            ? "catalogues"
            : (sourceIdByTag.get(provider) ?? provider),
      ),
    );
    for (const group of groups) {
      counts.set(group, (counts.get(group) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * The Searched line for this fan-out, its shown rows and (when given) the
 * candidates produced before ranking. A source counts only when it ran and did
 * not fail, so it is never also on the Not searched line. A row merged from
 * several sources counts for each of them.
 */
export function searchedNoteOf(
  fan: FanOutRan,
  shown: readonly RankedCandidate[],
  candidates: readonly Candidate[] = [],
): string | null {
  const failed = new Set(fan.rejectedLabels);
  const ran = (label: string) => fan.strandRan.has(label) && !failed.has(label);
  const sourceIdByTag = new Map(fan.foldSources.map((source) => [foldSourceTag(source), source.id]));
  const shownCounts = countBySourceGroup(
    shown.map(({ candidate }) => candidate),
    sourceIdByTag,
  );
  const candidateCounts = countBySourceGroup(candidates, sourceIdByTag);
  const catalogueRan = ["skills", "tools", "flows", "triggers", "agents", "forge_templates"].some(ran);
  return searchedNote({
    fold: fan.foldSources
      .filter((source) => ran(source.id))
      .map((source) => ({
        id: labelledName(fan.sourceRefs.get(source.id) ?? source.id, fan.spaceLabels),
        shown: shownCounts.get(source.id) ?? 0,
        candidates: candidateCounts.get(source.id) ?? 0,
      })),
    ...(ran("fts5")
      ? {
          fullText: shownCounts.get("full-text") ?? 0,
          fullTextCandidates: candidateCounts.get("full-text") ?? 0,
          ...(fan.chatsProject ? { chatsProject: fan.chatsProject } : {}),
        }
      : {}),
    ...(catalogueRan
      ? {
          catalogues: shownCounts.get("catalogues") ?? 0,
          cataloguesCandidates: candidateCounts.get("catalogues") ?? 0,
        }
      : {}),
  });
}

/**
 * Prominent top-of-answer status lines for named `repos` and any timed-out
 * sources, shared by ranked and hydrated search results.
 */
export function searchStatusLinesOf(
  fan: FanOutRan,
  shown: readonly RankedCandidate[],
  candidates: readonly Candidate[] = [],
): string[] {
  const sourceIdByTag = new Map(fan.foldSources.map((source) => [foldSourceTag(source), source.id]));
  const shownCounts = countBySourceGroup(
    shown.map(({ candidate }) => candidate),
    sourceIdByTag,
  );
  const candidateCounts = countBySourceGroup(candidates, sourceIdByTag);
  const countsBySourceId = new Map<string, RepoSearchCounts>();
  for (const source of fan.foldSources) {
    countsBySourceId.set(source.id, {
      shown: shownCounts.get(source.id) ?? 0,
      candidates: candidateCounts.get(source.id) ?? 0,
    });
  }
  return buildSearchStatusLines({
    repoMatches: fan.repoMatches,
    timedOutSources: fan.timedOutSources,
    ranSourceIds: fan.strandRan,
    failedReasons: fan.failedReasons,
    countsBySourceId,
    spaceLabels: fan.spaceLabels,
  });
}

/**
 * What the fan-out could not search, on one line. Sources skipped for the
 * same reason share it: `fold:a, fold:b (no natural-language query -- ...)`
 * rather than the reason once per source. A memory space shows with its title
 * beside its ref (`spaceLabels`), after the grouping, which reads the refs.
 */
export function notSearchedNote(
  fan: Pick<FanOutRan, "buckets" | "skipped" | "trimmedSources"> &
    Partial<Pick<FanOutRan, "sourceRefs" | "spaceLabels">>,
): string | null {
  const items = [
    ...new Set([
      ...fan.buckets.flatMap((bucket) => bucket.errors),
      ...fan.skipped,
      ...fan.trimmedSources.map((id) => `${fan.sourceRefs?.get(id) ?? id} (past the source limit)`),
    ]),
  ];
  const grouped: Array<{ names: string[]; reason?: string }> = [];
  for (const item of items) {
    const match = /^(\S+) \((.+)\)$/.exec(item);
    const same = match ? grouped.find((group) => group.reason === match[2]) : undefined;
    if (match && same) {
      same.names.push(match[1]);
    } else {
      grouped.push(match ? { names: [match[1]], reason: match[2] } : { names: [item] });
    }
  }
  const label = (name: string) => labelledName(name, fan.spaceLabels);
  const parts = grouped.map(({ names, reason }) =>
    reason ? `${namesWithMore(names.map(label))} (${reason})` : label(names[0]),
  );
  return parts.length > 0 ? `Not searched: ${parts.join("; ")}` : null;
}

/**
 * Where each Fold source's files are on THIS host (a Memory Space's indexed
 * root, or a Fold root `fromFoldPath` maps back), and which are GitHub or
 * GitLab repositories whose rows name the repository and open with the read
 * action: the fan-out's `foldRoots`, shared with raw mode's Roots block.
 */
function foldRootsOf(fan: FanOutRan): { roots: Map<string, string>; repos: Map<string, string> } {
  const roots = new Map<string, string>();
  const repos = new Map<string, string>();
  for (const [slug, location] of fan.foldRoots) {
    if (location.kind === "local") {
      roots.set(slug, location.path);
    } else if (location.kind === "repo") {
      repos.set(slug, location.repo);
    }
  }
  return { roots, repos };
}

/**
 * Each Fold source's display name (Memory Space title, else Fold source name
 * when distinct from its slug and id), so the ranker reads which source or
 * repository a file belongs to even when the path and summary omit it.
 */
function foldSourceNamesOf(fan: FanOutRan): Map<string, string> {
  const titleBySourceId = new Map<string, string>();
  for (const binding of fan.resourceSnapshot.memories ?? []) {
    const title = binding.title?.trim();
    if (title && !titleBySourceId.has(binding.sourceId)) {
      titleBySourceId.set(binding.sourceId, title);
    }
  }
  const names = new Map<string, string>();
  for (const source of fan.foldSources) {
    const slug = foldSourceSlug(source);
    const title = titleBySourceId.get(source.id);
    if (title && title !== slug && title !== source.id) {
      names.set(slug, title);
      continue;
    }
    const name = source.name.trim();
    if (name && name !== slug && name !== source.id) {
      names.set(slug, name);
    }
  }
  return names;
}

/**
 * A row's label says when a Fold hit came from a Memory Space other than the
 * caller's own internal one: raw mode's "Memory sources" rule, one row at a
 * time, because it is a trust boundary.
 */
export function memorySpaceTag(candidate: Candidate, fan: FanOutRan, agentId: string): string {
  const slug = candidate.foldSlug ?? foldProjectSlugFromProvider(candidate.source) ?? undefined;
  const ref = slug ? refsByFoldSlug(fan.foldSources, fan.sourceRefs).get(slug) : undefined;
  const provenance = slug ? fan.resourceSnapshot.memoryProvenanceByFoldSlug.get(slug) : undefined;
  if (!provenance) {
    return "";
  }
  if (provenance.audience === "internal" && provenance.owners.includes(agentId)) {
    return "";
  }
  return ` [memory space ${ref ? labelledName(ref, fan.spaceLabels) : provenance.slug}, ${provenance.audience}]`;
}

export async function handleRankedSearch(
  ctx: RankedSearchContext,
  params: ContextSearchParams,
  brief: string,
  deps: RankedSearchDeps,
  /** Parameters the call carried that ranked mode ignores. */
  ignored: readonly string[] = [],
): Promise<string> {
  // Said once per session and again after each compaction (operator ruling):
  // the explanation and raw fallback line with a result, and each ignored
  // parameter. `explain` records what it returns as told.
  const explain = (withHeader: boolean) => {
    const told = deps.explanations([...(withHeader ? [HEADER_EXPLANATION] : []), ...ignored.map(ignoredParameterKey)]);
    return {
      header: told.has(HEADER_EXPLANATION),
      note: ignoredParametersNote(ignored.filter((name) => told.has(ignoredParameterKey(name)))),
    };
  };
  const gathered = await gatherRankedCandidates(ctx, params, deps);
  if (gathered.kind === "refused") {
    return withLead(gathered.text, [explain(false).note]);
  }
  const { fan, sent, overBudget, unjudgeable, notSearched } = gathered;
  // One line first for what the call asked and did not get: ignored
  // parameters, pinned sources this chat cannot search.
  const lead = (told: { note?: string }) => [told.note, fan.sourceNote];

  if (sent.length === 0) {
    deps.log(buildRankedSearchLog({ outcome: "empty", overBudget, unjudgeable }));
    const told = explain(true);
    const searched = searchedNoteOf(fan, [], []);
    const statusLines = searchStatusLinesOf(fan, [], []);
    return withLead(
      renderNothingFound(
        [searched, notSearched].filter((note): note is string => !!note),
        told.header,
        statusLines,
      ),
      lead(told),
    );
  }

  const choice = deps.chooseRanker();
  if (!choice) {
    const reason = deps.noRankerReason?.() ?? NO_RANKER_REASON;
    deps.log(
      buildRankedSearchLog({
        outcome: "failed",
        reason,
        sentUnranked: sent,
        overBudget,
        unjudgeable,
      }),
    );
    return withLead(renderRankingFailure(reason), lead(explain(false)));
  }

  const keyed = assignCandidateKeys(sent);
  const run = await deps.runRanker(choice, brief, keyed);
  if (!run.ok) {
    deps.log(
      buildRankedSearchLog({
        outcome: "failed",
        reason: run.reason,
        ranker: choice,
        attempts: run.attempts,
        latencyMs: run.latencyMs,
        sentUnranked: sent,
        overBudget,
        unjudgeable,
      }),
    );
    return withLead(renderRankingFailure(run.reason), lead(explain(false)));
  }

  return finishRankedSearch({
    ctx,
    params,
    deps,
    fan,
    sent,
    overBudget,
    unjudgeable,
    notSearched,
    choice,
    run,
    lead,
    explain,
  });
}

/** What the fan-out and the candidate budget produced, before any ranker. */
export type GatheredCandidates =
  | { kind: "refused"; text: string }
  | {
      kind: "candidates";
      fan: FanOutRan;
      /** The candidates to judge, exact matches marked. */
      sent: Candidate[];
      overBudget: Candidate[];
      unjudgeable: UnjudgeableHit[];
      notSearched: string | null;
    };

/**
 * Steps one to three of a ranked search, shared with the hydrated search
 * (context-search-hydrated.ts): the fan-out, the candidates, and the budget.
 */
export async function gatherRankedCandidates(
  ctx: RankedSearchContext,
  params: ContextSearchParams,
  deps: Pick<RankedSearchDeps, "workspaces" | "memorySpaceRoots" | "recordSearchedRepos">,
  skillsCap: number = RANKED_SOURCE_CAPS.skills,
): Promise<GatheredCandidates> {
  const fan = await runContextSearchFanOut(
    ctx.agentId,
    params,
    rankedFanOutProfile(params.providers, skillsCap),
    ctx.workspaceDir,
    ctx.projectId,
    ctx.callerPolicy,
  );
  if (fan.kind === "refused") {
    return { kind: "refused", text: fan.text };
  }
  if (fan.answeredRepos && fan.answeredRepos.length > 0 && (ctx.callerPolicy?.kind ?? "agent") === "agent") {
    await deps.recordSearchedRepos?.(fan.answeredRepos);
  }
  const results = applyCatalogueGates(mergeQueryAngles(fan.buckets.map((bucket) => bucket.results)));
  const workspaceIds = [
    ...new Set(
      results.flatMap((result) =>
        result.provider === "fts5" && result.type === "workspace_file" && result.rank?.workspaceId
          ? [result.rank.workspaceId]
          : [],
      ),
    ),
  ];
  const workspaces: ReadonlyMap<string, IndexedWorkspace> =
    workspaceIds.length > 0 ? await deps.workspaces(workspaceIds) : new Map();
  const fold = foldRootsOf(fan);
  const foldSourceNames = foldSourceNamesOf(fan);
  const { candidates, unjudgeable } = buildCandidates(results, {
    foldRoots: fold.roots,
    foldRepos: fold.repos,
    ...(foldSourceNames.size > 0 ? { foldSourceNames } : {}),
    localiseFoldPath: (foldPath) => fromFoldPath(foldPath),
    workspaceRoots: new Map(
      [...workspaces].flatMap(
        ([id, workspace]): Array<[string, string]> => (workspace.root ? [[id, workspace.root]] : []),
      ),
    ),
    workspaceHeaders: new Map(
      [...workspaces].map(([id, workspace]): [string, readonly string[]] => [id, workspace.header]),
    ),
    // Only full-text workspace files need them; Fold rows go by their path.
    memorySpaceRoots: workspaceIds.length > 0 ? deps.memorySpaceRoots() : [],
    memorySpaceSlugs: new Set(fan.resourceSnapshot.memoryProvenanceByFoldSlug.keys()),
  });
  // A candidate a named source found takes the budget first, and is shown
  // before the rest of what the ranker keeps.
  const named = namedSourceTags(fan);
  const capOf = (source: string) => (source === "skills" ? skillsCap : rankedSourceCap(source));
  const budgeted = fillBucketBudget(
    prioritiseNameMatches(mergeDuplicateCandidates(candidates), params.keywords?.trim() || params.query).map(
      (candidate): Candidate =>
        candidate.sources.some((tag) => named.has(tag)) ? { ...candidate, named: true } : candidate,
    ),
    { buckets: RANKED_BUCKETS, total: RANKED_TOTAL_BUDGET, capOf },
  );
  const overBudget = budgeted.overBudget;
  // A candidate the caller named in its keywords or query (#868), or one
  // carrying their phrase (#855), is shown whatever it scores. Never the
  // brief: it is free prose, and a common two-word name there is noise.
  const sent = budgeted.sent.map((candidate): Candidate => {
    const exact = hasExactName(candidate, [params.keywords, params.query])
      ? "name"
      : hasExactPhrase(candidate, [params.query, params.keywords])
        ? "phrase"
        : undefined;
    return exact ? { ...candidate, exact } : candidate;
  });
  return {
    kind: "candidates",
    fan,
    sent,
    overBudget,
    unjudgeable,
    notSearched: notSearchedNote(fan),
  };
}

/** Steps four to six of a ranked search: the scores joined, the rows chosen, the result rendered. */
async function finishRankedSearch(input: {
  ctx: RankedSearchContext;
  params: ContextSearchParams;
  deps: RankedSearchDeps;
  fan: FanOutRan;
  sent: Candidate[];
  overBudget: Candidate[];
  unjudgeable: UnjudgeableHit[];
  notSearched: string | null;
  choice: HelperChoice;
  run: Extract<RankerRun, { ok: true }>;
  lead: (told: { note?: string }) => Array<string | undefined>;
  explain: (withHeader: boolean) => { header: boolean; note?: string };
}): Promise<string> {
  const { ctx, params, deps, fan, sent, overBudget, unjudgeable, notSearched, choice, run, lead, explain } = input;
  const keyed = assignCandidateKeys(sent);
  const activeKind = run.kind ?? choice.kind;
  // The chat ranker lists only what reaches its floor; what it leaves out is
  // below the floor, not unanswered, and `{}` is its answer that nothing is.
  const omittedBelow = activeKind === "chat" ? CHAT_RANKER_FLOOR : undefined;
  const { ranked, unanswered, belowFloor, invented } = joinRankerScores(keyed, run.scores, omittedBelow);
  const ranker = {
    ...choice,
    kind: activeKind,
    ...(run.step ? { step: run.step } : {}),
    model: run.model,
    ...(run.provider ? { provider: run.provider, level: run.level } : {}),
  };
  const attempts = run.attempts;
  if (ranked.length === 0 && (omittedBelow === undefined || run.scores.size > 0)) {
    const reason = "the ranker's answer named none of the candidates";
    deps.log(
      buildRankedSearchLog({
        outcome: "failed",
        reason,
        ranker,
        attempts,
        latencyMs: run.latencyMs,
        inputTokens: run.inputTokens,
        outputTokens: run.outputTokens,
        unanswered,
        overBudget,
        unjudgeable,
        invented,
      }),
    );
    return withLead(renderRankingFailure(reason), lead(explain(false)));
  }

  // Nothing over the lower threshold: the best few above the floor, said to
  // be below it, rather than nothing (#855).
  const thresholds = RANKER_THRESHOLDS[activeKind];
  // An exact-phrase match the chat ranker left out is shown all the same,
  // unscored, after the scored exact matches (#855).
  const unscoredExact: RankedCandidate[] =
    omittedBelow === undefined
      ? []
      : belowFloor
          .filter(({ candidate }) => candidate.exact)
          .map((entry) => ({ ...entry, probability: 0, below: omittedBelow }));
  const selectable = [...ranked, ...unscoredExact];
  // The caller's `limit` caps the rows shown, after ranking, the way raw mode
  // reads it (`resultCap`); it never widens the fan-out or the ten-row list.
  const cap = Math.min(MAX_SHOWN, resultCap(params.limit) ?? MAX_SHOWN);
  const regular = selectShown(selectable, thresholds, cap);
  const belowThreshold = regular.shown.length === 0 ? selectBelowThreshold(selectable, thresholds, cap) : undefined;
  const rescued =
    regular.shown.length > 0 ? rescueNamedBelowThreshold(regular, namedSourceTags(fan), thresholds, cap) : undefined;
  const { shown, notShown } = belowThreshold && belowThreshold.shown.length > 0 ? belowThreshold : (rescued ?? regular);
  const namedBelowThreshold = rescued && rescued.rescuedCount > 0 ? thresholds.lower : undefined;
  const attached = shown.some(({ candidate }) => candidate.kind === "tool") ? await deps.attachedToolNames() : null;
  const spaceRefs = refsByFoldSlug(fan.foldSources, fan.sourceRefs);
  const rows: RankedRow[] = shown.map(({ candidate, probability, below }) => ({
    probability,
    ...(below !== undefined ? { below } : {}),
    kind: `${
      candidate.kind === "tool" && attached && !attached.has(candidate.id)
        ? "tool, needs tools_load"
        : candidate.foldOnly
          ? `${candidate.kind}, via read`
          : candidate.kind
    }${candidate.exact ? `, exact ${candidate.exact}` : ""}`,
    id: shownCandidateId(candidate, spaceRefs, ctx.callerPolicy?.kind === "operator"),
    label: `${candidate.untrusted && candidate.bareLabel ? candidate.bareLabel : candidate.label}${memorySpaceTag(candidate, fan, ctx.agentId)}`,
    ...(candidate.untrusted && candidate.bareLabel ? { untrusted: true as const } : {}),
  }));

  // No "Fold hits are index summaries" line here, unlike raw mode: a ranked
  // row is a pointer the agent opens anyway, and the line would cost tokens on
  // every search (coordinator ruling, 2026-09-24).
  // A file with no copy here is named `fold:<slug> <path>:<lines>` and its
  // kind says `via read`, so no row points at a path this host cannot open.
  const notes: string[] = [];
  if (shown.some(({ candidate }) => candidate.untrusted)) {
    // Every result that shows fenced chat text says once what the fence means.
    notes.push(UNTRUSTED_CHAT_NOTICE);
  }
  const searched = searchedNoteOf(fan, shown, [...sent, ...overBudget]);
  if (searched) {
    notes.push(searched);
  }
  if (notSearched) {
    notes.push(notSearched);
  }

  deps.log(
    buildRankedSearchLog({
      outcome: "ranked",
      ranker,
      attempts,
      latencyMs: run.latencyMs,
      inputTokens: run.inputTokens,
      outputTokens: run.outputTokens,
      shown,
      notShown,
      unanswered,
      // The exact matches among them are logged with the rows they joined.
      belowFloor: belowFloor.filter(({ candidate }) => !candidate.exact),
      belowFloorLimit: omittedBelow,
      overBudget,
      unjudgeable,
      invented,
    }),
  );
  const told = explain(true);
  const statusLines = searchStatusLinesOf(fan, shown, [...sent, ...overBudget]);
  return withLead(
    renderRankedResult({
      candidateCount: sent.length,
      model: run.model,
      rows,
      notes,
      ...(statusLines.length > 0 ? { statusLines } : {}),
      ...(shown === belowThreshold?.shown ? { belowThreshold: thresholds.lower } : {}),
      ...(namedBelowThreshold !== undefined ? { namedBelowThreshold } : {}),
      ...(cap === 0 ? { limitZero: true } : {}),
      explain: told.header,
    }),
    lead(told),
  );
}
