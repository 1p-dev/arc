/**
 * The vocabulary every part of the `context_search` fan-out speaks: the tuning
 * constants, the internal result shape, and the two helpers that are not about
 * search at all.
 *
 * Split out of `context-search.ts` (2,750 lines) on 2026-08-30 by
 * responsibility. This module is the bottom of that split: it imports no
 * sibling, and every other piece imports it. Bodies verbatim.
 */

import { type FlowRuntimeHit } from "../flowdown/runtime-search.js";
import { gateWidthFromEnv } from "../infra/request-gate.js";
import {
  FOLD_EMBEDDING_UNAVAILABLE_MESSAGE,
  isFoldEmbeddingUnavailableError,
} from "../knowledge/fold-embedding-outage.js";
import { type ChatRowSpeaker } from "../sessions/chat-row-speaker.js";
import { FULL_TEXT_CHAT_TYPES } from "./chat-hit-access.js";
import { projectScopeIncludesFlow, type ProjectContextSearchScope } from "./context-search-scope.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DEFAULT_TIMEOUT_MS = 2000;
/** Skills does local disk scans (workspace + project skills) that can pass 2 s under load; other catalogues stay at DEFAULT_TIMEOUT_MS. */
export const DEFAULT_SKILLS_TIMEOUT_MS = 5000;
/** Above the search indexer's 8 s SearchRunner deadline so 5-8 s queries finish cleanly and pass-1 fallbacks arrive before socket abort; still below READ_REQUEST_TIMEOUT_MS (10 s). */
export const DEFAULT_FTS5_TIMEOUT_MS = 8500;
export const DEFAULT_SESSION_RESULTS_PER_CHAT = 2;
export const MAX_SESSION_RESULTS_PER_CHAT = 4;
/**
 * Fold per-source execution deadline, measured AFTER admission by the
 * per-endpoint gate (see fold-client / request-gate). Post-admission, a
 * gated search competes with at most gate-width-1 others, so 3500ms covers
 * the realistic worst case; the old 2000ms was measured across queue wait
 * and manufactured spurious timeouts under fan-out.
 */
export const DEFAULT_FOLD_TIMEOUT_MS = 3500;

export const DEFAULT_FTS5_LIMIT = 5;
export const DEFAULT_SKILLS_LIMIT = 3;
/** The ceiling on skill rows per search: each row carries the skill's whole
 *  description, so five is already a page (operator ruling 2026-09-16). */
export const MAX_SKILLS_LIMIT = 5;
export const DEFAULT_FLOWS_LIMIT = 2;
export const DEFAULT_TRIGGERS_LIMIT = 2;
export const DEFAULT_FOLD_LIMIT = 5;
export const DEFAULT_TOOLS_LIMIT = 2;
// Off by default (operator ruling 2026-09-16): a regular search carries no
// catalogue templates. An agent that wants them asks with
// providers.forge_templates (a few for a garnish; the Forge matching flow
// asks for 10-20 with verbose + relaxed).
export const DEFAULT_FORGE_TEMPLATES_LIMIT = 0;
// Existing-team-agent hits: capped and overridable like every other provider
// so a regular search can dial them down or off (providers.agents:0). Both
// this and forge_templates default to <=5 to keep regular results low-noise --
// only genuinely-scored matches surface (the primary-field gate stays on).
export const DEFAULT_AGENTS_LIMIT = 5;

/** How many results to fetch from Fold before banding trims them */
export const FOLD_RAW_FETCH = 10;
/** Score gap that starts a new band (e.g. 0.05 = 5% cosine distance) */
export const FOLD_BAND_WIDTH = 0.05;
/** A band may push past the soft cap by this many rows, no more: on a generic
 *  question every hit sits within one band, and "never split a band" once meant
 *  the whole raw fetch (thirteen memory files for "make a new haiku job"). */
export const FOLD_BAND_SLACK = 2;
/** Fold rows on the merged result, best score first, whichever query found
 *  them: the per-source caps run before the two query buckets merge. */
export const FOLD_FINAL_CAP = 6;
/** Forge template rows on the merged result, best score first. */
export const FORGE_TEMPLATES_FINAL_CAP = 3;
/**
 * Forge template rows under this score are dropped before the cap. A score is
 * the sum of field hits (title 5 down to 1) times the token's idf times the
 * coverage, so a template that touched one common word of a request sits
 * well under one while a real match sits above it (operator ruling
 * 2026-09-16: nothing under 0.60 by default).
 */
export const FORGE_TEMPLATES_MIN_SCORE = 0.6;
/** Hard ceiling per source even if banding wants more */
export const FOLD_HARD_CEILING = 10;
/** Weak semantic-only rows are fallback recall, not an unlimited result class. */
export const FOLD_RESULT_TARGET = 10;
export const FOLD_WEAK_RESULT_LIMIT = 5;
export const FOLD_STRONG_SCORE = 0.7;
export const FOLD_SNIPPET_LENGTH = 600;
/**
 * How many grouped same-file sections to list under a hit. Each is just a
 * pointer (line range + score), not a full snippet, so it's cheap -- show all
 * the server gives us (it caps related_sections at 5).
 */
export const FOLD_SECTIONS_SHOWN = 2;

/**
 * Per-call admission budget for the remote (gated) providers: a sub-search
 * not admitted to its backend gate within this window is shed and reported
 * as "skipped (search backend at capacity)" -- distinct from a timeout --
 * so a pile-up degrades to partial results instead of a wall of blind
 * timeout errors. CONTEXT_SEARCH_BUDGET_MS overrides; 0 disables shedding.
 */
export function searchCallBudgetMs(): number | undefined {
  // gateWidthFromEnv's "<= 0 -> unbounded" sentinel maps to "no deadline" here.
  const v = gateWidthFromEnv("CONTEXT_SEARCH_BUDGET_MS", 12_000);
  return Number.isFinite(v) ? v : undefined;
}

export const ALL_FTS5_TYPES = [
  "job",
  "task",
  "session",
  "session_message",
  "compaction_report",
  "workspace_file",
  "agent",
  "skill",
];

/** The full-text document types that come from a chat's transcript, each
 *  carrying the chat it belongs to (`buildFts5SessionLocator`). Owned by
 *  `chat-hit-access.ts`, where the public-chat rule reads it. */
export { FULL_TEXT_CHAT_TYPES };

/**
 * The cap a caller's `limit` sets, one rule for both modes: a whole number
 * (floored), never below 0, so anything under 1 shows nothing, and no cap
 * when `limit` is not a finite number. Raw mode caps its top-level results
 * with it, a chat counting as one; ranked mode caps the rows it shows, after
 * ranking.
 */
export function resultCap(limit: unknown): number | undefined {
  return typeof limit === "number" && Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : undefined;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ContextSearchParams = {
  /** Ranked mode: what the caller is working on and what it needs to find.
   *  Drives ranking only; retrieval runs on query, query2 and keywords. */
  brief?: string;
  /** Today's unranked output, byte for byte (operator decision 6, 2026-09-24). */
  raw?: boolean;
  /** Also search public sandboxed agents' chats, fenced (`sessions/public-chat.ts`). */
  publicChats?: boolean;
  /** Hydrated call (search/hydrate/options.ts): which groups may be attached or
   *  inlined; `[]` asks for pointers alone. */
  attach?: string[];
  /** Hydrated call: the aim in bytes for this result. */
  budget?: number;
  /** Hydrated call: names to return again although the session has them. */
  refresh?: string[];
  query?: string;
  query2?: string;
  keywords?: string;
  sources?: string[];
  repos?: string[];
  limit?: number;
  timeout?: number;
  types?: string[];
  after?: string;
  before?: string;
  providers?: {
    fold?: number;
    fts5?: number;
    skills?: number;
    flows?: number;
    triggers?: number;
    tools?: number;
    forge_templates?: number;
    agents?: number;
  };
  /** Expand forge_templates hits to their full catalogue section (description,
   *  strengths, capabilities, will-nots, skills) instead of a one-line snippet.
   *  The Forge matching flow sets this; regular searches stay compact. */
  verbose?: boolean;
  /** Include low-level diagnostic metadata in text output. Structured hits
   *  retain the same fields regardless. */
  detail?: boolean;
  /** Loosen forge_templates matching (waive the primary-field gate) so weaker
   *  matches surface. The Forge matching flow sets this; regular searches
   *  stay strict -- no match means no result. */
  relaxed?: boolean;
  action?:
    | "search"
    | "sources"
    | "named_sources"
    | "sync"
    | "set_defaults"
    | "add_defaults"
    | "remove_defaults"
    | "read";
  sourceIds?: string[];
  /** read: the `fold:<slug>` a ranked row names, the path inside that Fold
   *  project, and an optional line range such as "120-160". */
  source?: string;
  path?: string;
  lines?: string;
};

/**
 * Where a Fold source's files are, as raw mode's Roots block and ranked mode's
 * identifiers need it: a path on this host, a GitHub or GitLab repository
 * (`owner/repo@branch`) whose files exist only inside Fold, or any other root
 * only Fold holds. Either of the last two opens with the read action.
 */
export type FoldRootLocation = { kind: "local"; path: string } | { kind: "repo"; repo: string } | { kind: "fold-only" };

export type UnifiedResult = {
  provider: string;
  type?: string;
  score?: number;
  path: string;
  snippet: string;
  /** Raw file path + line span for structured consumers (fold hits only).
   *  `path` embeds the range as a `:start-end` suffix for the text output;
   *  these fields carry the same facts without string parsing -- a numeric
   *  tail on an FTS5 path (`job:1234`) must never be misread as a line. */
  filePath?: string;
  lineStart?: number;
  lineEnd?: number;
  /**
   * Extra sections of the SAME file that also matched, grouped by Fold under
   * this (best) hit (server >= 0.5.24). Carried through so the agent sees a
   * file matched in several places and can read each span directly, rather
   * than us collapsing them to one line. Each entry is a line range + score,
   * plus a short snippet so the agent can pick the right span before reading.
   */
  sections?: Array<{ range: string; score?: number; snippet?: string }>;
  /** Zero-based query buckets which produced this canonical result. Scores
   * stay per query because one merged row may rank differently by angle. */
  queryMatches?: Array<{ angle: number; score?: number }>;
  /** Structured coordinates for FTS session-family hits. Text output groups
   * these by the canonical session key instead of making agents parse the
   * human citation form. */
  session?: SessionSearchLocator;
  /** What ranked mode reads off this hit. Raw mode never renders it. */
  rank?: RankFacts;
  /**
   * Set on a chat hit only meaning search found (`search/chat-meaning/`), so the
   * answer and the ranker say it matched by meaning, not by its words. Absent on
   * every keyword hit, and on every hit while meaning search is off.
   */
  matchedBy?: "meaning";
};

/**
 * The facts a ranked search needs about one hit, carried beside the rendered
 * `path` and `snippet` so the candidate builders never parse formatted text
 * back apart (private-repo/1p/plans/context-search-ranking/). Providers fill what they have;
 * every field is optional because every kind uses a different handful.
 *
 * The text fields hold the source's own text, uncut and with any markup the
 * backend returned: the builders strip and clip it, so raw rendering and ranked
 * text can never be the same string by accident.
 */
export type RankFacts = {
  /** What the next call takes: a skill, tool, toolset or flow name, an agent
   *  id, a template id, a trigger's flow, a full-text skill key. */
  name?: string;
  /** A name for people where it differs from `name`: an agent's or a
   *  template's display name. */
  displayName?: string;
  /** The full description the snippet was cut from, or Fold's summary. */
  description?: string;
  /** Tools: what the tool is for and when it applies, written for the
   *  hydrated search's judge (`tools/registry/summaries/`). Absent,
   *  `description` stands in. A skill has no summary: its description is the
   *  one text (`agents/skills/skill-search-facts.ts`). */
  summary?: string;
  /** Skills, tools and toolsets: what inlining or attaching it costs in bytes
   *  (a skill's SKILL.md, a tool's schema JSON), when the source knows. */
  sizeBytes?: number;
  /** Full-text hits: the matched text the index returned (`_formatted.body`). */
  matchedText?: string;
  /** A full-text document's title, a Fold chunk's title, a template's title. */
  title?: string;
  /** Jobs and tasks. */
  status?: string;
  /** Tasks: the agent the task is assigned to (`agent_id`). */
  assignee?: string;
  createdAt?: string;
  updatedAt?: string;
  /** Fold: the titles of the same-file sections grouped under this hit. */
  sectionTitles?: string[];
  /** Full-text workspace files, flows and triggers: the owning workspace. */
  workspaceId?: string;
  /** Full-text workspace files: the path inside the workspace. */
  workspacePath?: string;
  /** Toolsets: how many tools loading the set attaches. */
  toolCount?: number;
  /** Flows without a description are described by their steps. */
  stepNames?: string[];
  /** Agents and templates. */
  domain?: string;
  category?: string;
  /** Triggers: the event, schedule or binding that fires it. */
  event?: string;
  /** Fold: where the memory came from (`file`, `agent` or `git`). */
  origin?: string;
};

export type SessionSearchLocator = {
  sessionKey: string;
  sessionTitle?: string;
  agentId?: string;
  role?: string;
  entryId?: string;
  entryTs?: number;
  seq?: number;
  lineage?: string;
  turnNo?: number;
  /** How many matches this chat had before the per-chat cap, stamped by the
   *  rank step so the formatter can say when a chat's list was cut. */
  matchTotal?: number;
  /** Who said it, and whether it is shown fenced (`chat-hit-access.ts`). */
  speaker: ChatRowSpeaker;
};

export function projectScopeIncludesRuntimeHit(scope: ProjectContextSearchScope, hit: FlowRuntimeHit): boolean {
  if (hit.kind === "provider") {
    return scope.workspaces.has(hit.workspaceId);
  }
  return projectScopeIncludesFlow(scope, hit.workspaceId, hit.flowName);
}

/**
 * A source the call asked for that could not be searched at all: no client
 * could be built for it, or it carries no Fold project to query. Nothing was
 * asked of the backend, so it is not a failed search -- but it is not an empty
 * one either, and returning `[]` for it made the two indistinguishable (#676).
 * Thrown by a provider, classified by the fan-out into a `not searched` line.
 */
export class SourceNotSearchedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SourceNotSearchedError";
  }
}

/** What a proxy answers for a Fold server that is stopped, with nothing from Fold in the body. */
const FOLD_DOWN_STATUSES: ReadonlySet<number> = new Set([404, 502, 503, 504]);

/**
 * Whether a Fold search failed because no Fold server answered: the connection
 * failed, or something in front of Fold answered for it. Fold's own refusals
 * carry a code or a message, which the client puts after the status. Read by
 * name, as the other classes are.
 */
function isFoldServerDown(reason: unknown): boolean {
  if (!(reason instanceof Error)) {
    return false;
  }
  if (reason.name === "TypeError") {
    return reason.message === "fetch failed";
  }
  const { status, code } = reason as { status?: unknown; code?: unknown };
  return (
    reason.name === "FoldApiError" &&
    !code &&
    typeof status === "number" &&
    FOLD_DOWN_STATUSES.has(status) &&
    reason.message.endsWith(`failed (${status})`)
  );
}

/**
 * The one line a strand gets when it did not return results, for every class
 * of not-returning there is. Classified by error NAME, not `instanceof`: gate
 * errors may cross bundle copies and an abort can surface as a DOMException.
 *
 * The classes are deliberately distinguishable in the text the model reads
 * (#676: "ran and matched nothing", "never ran" and "failed" had collapsed
 * into one silent absence). Fold's embedding outage is its own class for the
 * same reason: `error: Fold API POST /projects/.../search failed (503)` reads
 * as a broken index, and it is a provider quota that clears itself
 * (1p-dev/fold#41, fold's issue #39).
 */
const SEARCH_INDEXER_TIMEOUT_RE = /^search_indexer_(?:http_504|timeout):/;

/** Whether a strand failure is a client deadline or a search-indexer timeout / 504. */
export function isSearchIndexerTimeoutError(reason: unknown): boolean {
  const name = (reason as { name?: unknown } | null | undefined)?.name;
  if (name === "TimeoutError" || name === "GateTimeoutError") {
    return true;
  }
  const message = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "";
  return SEARCH_INDEXER_TIMEOUT_RE.test(message);
}

export function describeStrandFailure(label: string, reason: unknown, timeoutMs: number): string {
  const name = (reason as { name?: unknown } | null | undefined)?.name;
  if (name === "GateSkippedError") {
    return `[${label}] skipped (search backend at capacity)`;
  }
  if (isSearchIndexerTimeoutError(reason)) {
    return `[${label}] timed out (${timeoutMs}ms)`;
  }
  if (isFoldEmbeddingUnavailableError(reason)) {
    return `[${label}] ${FOLD_EMBEDDING_UNAVAILABLE_MESSAGE}`;
  }
  if (isFoldServerDown(reason)) {
    return `[${label}] not searched: its Fold server is not answering. Try it again later`;
  }
  const message = reason instanceof Error ? reason.message : String(reason);
  if (name === "SourceNotSearchedError") {
    // Asked for, never asked of the backend. Same `[label] ...` surface as a
    // failure, because from the caller's side it is one: the source they
    // requested contributed nothing and the reason is not "no matches".
    return `[${label}] not searched: ${message}`;
  }
  return `[${label}] error: ${message}`;
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

export function truncate(str: string, maxLen: number): string {
  if (!str) {
    return "";
  }
  const clean = str.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) {
    return clean;
  }
  return clean.slice(0, maxLen - 3) + "...";
}

/** The index's match highlight, removed. */
export function stripHighlight(s: string): string {
  return s.replace(/<\/?mark>/g, "");
}

/** The first sentence of a description, whitespace collapsed (one reader, `shared/text/first-sentence.ts`). */
export { firstSentence } from "../shared/text/first-sentence.js";
