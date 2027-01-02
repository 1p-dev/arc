/**
 * Seam 1 of the memory provider design: what `context_search` searches
 * (private-repo/1p/plans/memory-space-providers/sections/05-two-seams-sources-and-saves.md).
 *
 * A source kind yields the sources a caller may search now; each source
 * answers one query angle with hits. The plan (`plan.ts`) decides which
 * sources run and lists every one it leaves out with the reason; the run
 * (`run.ts`) settles them in parallel, one outcome each; the merge (`merge.ts`)
 * turns the angles into candidates and the budget. The budget reads the bucket
 * a source declares, never its name.
 */

import type { ContextSource, ContextSourceResourceSnapshot } from "../../context-sources/service.js";
import type { FoldCeilings } from "../context-search-providers.js";
import type { ProjectContextSearchScope } from "../context-search-scope.js";
import type { UnifiedResult } from "../context-search-shared.js";
import type { SearchKind } from "./operator-reach.js";

/** Where a source's hits wait in a ranked search's budget, each bucket with its share. */
export type SourceBucket = "memory" | "full text" | "tools" | "skills" | "flows" | "agents";

/** The `providers` entry that sets how many rows a source gives per angle; 0 switches it off. */
export type SourceLimitName =
  | "fts5"
  | "skills"
  | "tools"
  | "flows"
  | "triggers"
  | "fold"
  | "forge_templates"
  | "agents";

/** Rows per source, per query angle. 0 switches a source off. */
export type FanOutLimits = Record<SourceLimitName, number>;

/** How far each source may reach. Raw mode passes today's numbers; ranked
 *  mode passes its own, so neither ever edits a constant the other reads. */
export type FanOutProfile = {
  limits: FanOutLimits;
  skillsCeiling: number;
  foldCeilings: FoldCeilings;
  types: string[];
  verbose: boolean;
  relaxed: boolean;
  /** Overrides every source's deadline (raw mode's `timeout`). */
  timeout?: number;
};

/** The retrieval half of a search: what to look for and where. */
export type FanOutQuery = {
  query?: string;
  query2?: string;
  keywords?: string;
  sources?: string[];
  /** Repository names (`repo`, `owner/repo`, git URL, optional `@branch`) whose reachable repository spaces are searched too. */
  repos?: string[];
  after?: string;
  before?: string;
  /** Also read public sandboxed agents' chats, fenced (`sessions/public-chat.ts`). */
  publicChats?: boolean;
};

/**
 * Who is searching. `agent`: an agent under the source policy, from the chat
 * `sessionKey` names when it searches from one. `operator_memory`:
 * one Memory Space read for the operator (Engram's search of a space).
 * `operator`: the operator's key (`operator-reach.ts`): every memory space
 * here, and with `code` the plain Fold sources, in `order` when the call names
 * none (the spaces whose descriptions fit the query best first, `space-fit.ts`).
 */
export type ContextSearchCallerPolicy =
  | { kind: "agent"; senderIsOwner?: boolean; runId?: string; sessionKey?: string }
  | { kind: "operator_memory"; sourceId: string }
  | { kind: "operator"; kinds: readonly SearchKind[]; order?: readonly string[]; instanceOnly?: boolean };

/** One query angle, as every source reads it. */
export type SourceQuery = {
  /** The natural-language angle, which semantic sources need. */
  query?: string;
  /** The keyword angle: `keywords`, else the query. Empty when neither. */
  keywords: string;
  after?: string;
  before?: string;
};

/**
 * One hit, normalised. Today's `UnifiedResult`, with the source's bucket
 * stamped on it by the run, so the budget reads where it waits from the source
 * that found it rather than from its strand label.
 */
export type SourceHit = UnifiedResult & { bucket?: SourceBucket };

/** One thing a search can ask: a catalogue, the instance's index, one Fold source. */
export type SearchSource = {
  /** The strand's key: `fts5`, `skills`, a Fold source's id. */
  ref: string;
  /** What answers name it by, and `sources` takes, when that is not `ref`: a
   *  Fold source's `fold:<slug>` (`foldSourceRef`). */
  shownAs?: string;
  /** Who answers, as people read it: "this instance", "Fold Community", "Fold". */
  provider: string;
  bucket: SourceBucket;
  /** The `providers` entry that sets its rows. */
  limitName: SourceLimitName;
  /** What an angle must carry for this source to be asked. */
  needs: "query" | "keywords" | "either";
  /** Whether a search can be bounded by date. A source that cannot is left
   *  out of a dated search, with the reason. A Fold source answers this itself,
   *  from its backend, when it is searched. */
  dateFilter: boolean;
  /** The caller's own memory: first, and never trimmed by the limit of eight. */
  own: boolean;
  /** Whether it is used on every search or only when a call names it: a
   *  memory on an account set to "only when you pick it" is `when-named`, and
   *  the policy leaves it out of a call that does not name it. */
  billed: "automatic" | "when-named";
  deadlineMs: number;
  /** It enforces its own deadline behind its backend's gate, counted from
   *  admission, so the run does not race it against the wall clock (which
   *  would count queue wait and leak the request it abandons). */
  gated: boolean;
  /** Why this source cannot be searched in this session at all. The plan
   *  lists it as not searched and never asks it. */
  unavailable?: string;
  search(query: SourceQuery, limit: number, report?: { markPartial: () => void }): Promise<UnifiedResult[]>;
};

/** Who is searching, and what the policy has already decided for this call. */
export type SearchCaller = {
  agentId: string;
  /** The chat an agent searches from: which skills it is offered depends on it. */
  sessionKey?: string;
  workspaceDir?: string;
  projectId?: string;
  projectScope?: ProjectContextSearchScope;
  /** Authorised workspace ids for an unprojected agent search (`projectScope === undefined`). */
  allowedWorkspaceIds?: ReadonlySet<string>;
  profile: FanOutProfile;
  publicChats: boolean;
  /** The admission budget for the gated sources (`searchCallBudgetMs`). */
  admitWithinMs?: number;
  /** The Fold sources this call searches, in the policy's order, the
   *  caller's own first, already within the limit of eight. */
  foldSources: readonly ContextSource[];
  ownSourceIds: ReadonlySet<string>;
  /** The sources a paying account serves, searched because the call named them. */
  pickedSourceIds: ReadonlySet<string>;
  /** Each Fold source's id with the name answers show it by (`foldSourceRefs`). */
  sourceRefs: ReadonlyMap<string, string>;
  resourceSnapshot: ContextSourceResourceSnapshot;
};

/** A kind of source, which yields the sources this caller may search now. */
export type SourceKind = {
  id: string;
  sources(caller: SearchCaller): Promise<SearchSource[]>;
};

/** A source the plan runs, and how many rows it may give per angle. */
export type PlannedSource = { source: SearchSource; limit: number };

/** A source whose search timed out or was shed for backend capacity (never answered). */
export type TimedOutSource = {
  sourceId: string;
  shownAs: string;
  reason: "timeout" | "backpressure" | "partial";
  deadlineMs: number;
  /** True when another query angle of this source still answered. */
  partialAngle?: boolean;
};

/** One query angle's results and failures, in the order the sources ran. */
export type FanOutBucket = {
  query?: string;
  keywords?: string;
  results: SourceHit[];
  errors: string[];
};
