/**
 * `arc.records.list`'s service: an arc's filed tasks or decisions, from the
 * record repo checked out in the chat's project's own workspaces
 * (`sources.ts`), read through held folders (`walk.ts`) and parsed from each
 * record's header lines (`parse.ts`). Read-only.
 *
 * - The checkout is matched by the owner and repository its GitHub origin
 *   names (`git-facts.ts`); the origin URL, which can carry a token, is never
 *   answered or logged, and each item's `url` is built from the memory space's
 *   repository facts.
 * - A checkout inside a protected gateway path, or holding one, is refused
 *   (`infra/agent-protected-path.ts`).
 * - The stored secrets are masked as a tool result is (`vault/exact-scrub.ts`),
 *   since a record can quote one: in each file's raw text and parsed fields
 *   before caching (keyed by the stored secrets), and in constructed fields
 *   (`url`, `section`) on the way out.
 * - The parsed list is kept per checkout, HEAD sha and set of stored secrets,
 *   so a call does not reparse thousands of files, and calls that overlap
 *   share one search and one parse (`workspace.ts`, `cache.ts`).
 * - A page at a time: `limit` (at most 1000) from `offset`, with `total`, the
 *   number that matched. The asking arc's own division and those below it come
 *   first, each newest first, so its own records are never the first cut
 *   (`own-divisions.ts`, A-1125-60); `newest` asks for plain newest first.
 * - A decision says whether it is still open (`open-decisions.ts`), and `open`
 *   keeps the open ones or the settled ones, so a page reads the questions
 *   whole and the settled a page at a time (A-1126-12).
 */

import path from "node:path";
import type { RepositoryFacts } from "../../memory-providers/repository-facts.js";
import { orderScrubValues } from "../../vault/exact-scrub.js";
import { type ArcRecordRepo, type ArcServes, readArcMap } from "./arc-repos.js";
import { __testing as cacheTesting, makeRoomForRepos } from "./cache.js";
import { isOpenDecision } from "./open-decisions.js";
import { byDateThenId } from "./order.js";
import type { DivisionRank } from "./own-divisions.js";
import type { ParsedRecord, RecordKind } from "./parse.js";
import { recordHolds } from "./search.js";
import type { RecordsSources } from "./sources.js";
import { TASK_SECTIONS, taskSectionOf, type TaskSection } from "./task-sections.js";
import { readWorkspace, runTimedRead, scrubText } from "./workspace.js";

/** Which records repo an item came from, and the name a page shows for it (`arc-repos.ts`). */
export type RecordSource = { repo: string; name: string };

/**
 * A decision carries `open`, whether it is still to be decided (`open-decisions.ts`); a task carries `section`, where
 * its filed status puts it (`task-sections.ts`).
 */
export type RecordItem = ParsedRecord & { url: string; source: RecordSource; open?: boolean; section?: TaskSection };

/** A records repo the arc names that was not read, and why. */
export type MissingRepo = { repo: string; name: string; code: "not_found" | "protected_path" | "search_incomplete" };

export type RecordsQuery = {
  /** The project the chat is in, read once by the caller (it has already checked the caller may read it). */
  projectId: string;
  kind: RecordKind;
  division?: string;
  status?: string;
  limit: number;
  /** How many of the ordered matches to skip: the page's start. */
  offset: number;
  /** One repo only, `owner/name`: its records, total and truncation alone. */
  repo?: string;
  /** The rank of each division for the asking chat, its own first (`own-divisions.ts`); every division alike when absent. */
  rankOf?: DivisionRank;
  /** Plain newest first: no division put first, whatever `rankOf` says (A-1126-12). */
  newest?: boolean;
  /** Decisions only: the open ones (true) or the settled ones (false); every one when absent. */
  open?: boolean;
  /** Tasks only: those in these sections by their filed status (`task-sections.ts`); every one when absent. */
  sections?: readonly TaskSection[];
  /** Only the records with these exact ids (a page's tasks the journal names); any when absent. */
  ids?: readonly string[];
  /** Only the records that hold these words (`search.ts`), trimmed and lower-cased; any when absent or empty. */
  text?: string;
  /** Stored display names for the asking arc's divisions (`sessions/arc-division-names.ts`), for text search. */
  divisionNames?: ReadonlyMap<string, string>;
};

/** How many records of the kind each section and each division holds, for a page's counts (A-1126-23). */
export type RecordCounts = {
  /** Tasks only: by section, after every filter but `sections`. */
  sections?: Record<TaskSection, number>;
  /** By division id, before the division, text, section and id filters, so a page's choice lists them all. */
  divisions: Record<string, number>;
};

export type RecordsAnswer =
  | {
      ok: true;
      items: RecordItem[];
      /** How many records matched, all pages together and every repo (at most the walk's caps). */
      total: number;
      /** How many matched in each repo, by `owner/repo`. */
      totals: Record<string, number>;
      /** The repos the arc names that could not be read; absent when none. The rest are still answered. */
      missing?: MissingRepo[];
      /** Tasks only: how many match in each section, all pages together, every filter but `sections`. */
      sections?: Record<TaskSection, number>;
      /** How many records of the kind each division holds, every repo. */
      divisions?: Record<string, number>;
      /** The repos the arc's map names, each with the folders its line names (null: every one); absent with no list. */
      repos?: Array<{ name: string; repo: string; divisions: string[] | null }>;
      /** Which division serves which, as the arc's map says (`[*]`: every division); absent when it says none. */
      serves?: ArcServes[];
      /** More matched than this page holds after it, or the walk left a record file out. */
      truncated: boolean;
    }
  | { ok: false; code: "no_record_repo" | "protected_path" | "search_incomplete"; message: string };

export const __testing = {
  clearCache: () => cacheTesting.clear(),
  cacheSize: () => cacheTesting.parsedSize(),
};

const NO_REPO = {
  ok: false as const,
  code: "no_record_repo" as const,
  message:
    "No checkout of this project's record repository was found in its own workspaces: connect the repository's memory space and clone it into one of the project's workspaces.",
};

/** Every repo the arc names was refused for a protected path: answered as one refused repo is (`workspace.ts`). */
const PROTECTED_ANSWER = {
  ok: false as const,
  code: "protected_path" as const,
  message: "The record repository's checkout is in or holds a protected gateway path, so it is not read.",
};

const SEARCH_INCOMPLETE = {
  ok: false as const,
  code: "search_incomplete" as const,
  message:
    "The search for this project's record repository stopped before it had looked in every folder of its workspaces (too many folders, or too much to read): clone the repository nearer the top of a workspace.",
};

/** The GitHub page of a record, from the memory space's facts, never from the checkout's origin. */
export function recordUrl(repo: RepositoryFacts, file: string): string {
  const encoded = file.split("/").map(encodeURIComponent).join("/");
  return `https://github.com/${repo.owner}/${repo.repo}/blob/${encodeURIComponent(repo.branch ?? "HEAD")}/${encoded}`;
}

/**
 * The records of one read checkout that the query asks for, and the counts a page shows beside them: by division
 * before the narrower filters, and for tasks by section before `sections`.
 */
function matchingOf(records: readonly ParsedRecord[], query: RecordsQuery, divisions: readonly string[] | null) {
  const counts: RecordCounts = { divisions: {} };
  const sections: Record<TaskSection, number> = { open: 0, waiting: 0, blocked: 0, done: 0 };
  const ids = query.ids ? new Set(query.ids) : null;
  const words = query.text?.trim().toLowerCase() ?? "";
  const matching = records.filter((record) => {
    const kept =
      record.kind === query.kind &&
      // A line's folders, and the repo's own top `decisions/` (division "") as well (5d06abdb's look at #370).
      (divisions === null || record.division === "" || divisions.includes(record.division)) &&
      (query.status === undefined || record.status === query.status.toLowerCase()) &&
      (query.open === undefined || (record.kind === "decision" && isOpenDecision(record.status) === query.open));
    if (!kept) {
      return false;
    }
    counts.divisions[record.division] = (counts.divisions[record.division] ?? 0) + 1;
    if (
      (query.division !== undefined && record.division !== query.division) ||
      (ids !== null && !ids.has(record.id)) ||
      !recordHolds(record, words, query.divisionNames)
    ) {
      return false;
    }
    if (record.kind !== "task") {
      return true;
    }
    const section = taskSectionOf(record.status);
    sections[section] += 1;
    return query.sections === undefined || query.sections.includes(section);
  });
  if (query.kind === "task") {
    counts.sections = sections;
  }
  return { matching, counts };
}

/** Counts of several repos added up. */
function addCounts(into: RecordCounts, from: RecordCounts) {
  for (const [division, n] of Object.entries(from.divisions)) {
    into.divisions[division] = (into.divisions[division] ?? 0) + n;
  }
  if (from.sections) {
    into.sections ??= { open: 0, waiting: 0, blocked: 0, done: 0 };
    for (const section of TASK_SECTIONS) {
      into.sections[section] += from.sections[section];
    }
  }
}

/** The item a record is answered as: its link and source, and for a decision whether it is open. */
function itemOf(
  record: ParsedRecord,
  repo: RepositoryFacts,
  source: RecordSource,
  patterns: readonly string[],
  minLen: number,
): RecordItem {
  // Record fields are already masked for these secrets in `parseCheckout`; only newly constructed fields need masking.
  const url = scrubText(recordUrl(repo, record.file), patterns, minLen);
  return record.kind === "decision"
    ? { ...record, url, source, open: isOpenDecision(record.status) }
    : { ...record, url, source, section: scrubText(taskSectionOf(record.status), patterns, minLen) as TaskSection };
}

const repoKey = (repo: { owner: string; repo: string }) => `${repo.owner}/${repo.repo}`;

/** The arc's map beside the records (A-1127-19): its repos and who serves whom, for Live arc's Organization diagram. */
function withMap(answer: RecordsAnswer, listed: readonly ArcRecordRepo[] | null, serves: readonly ArcServes[]) {
  if (!answer.ok) {
    return answer;
  }
  const repos = listed?.map((entry) => ({ name: entry.name, repo: repoKey(entry), divisions: entry.divisions }));
  return { ...answer, ...(repos ? { repos } : {}), ...(serves.length > 0 ? { serves: [...serves] } : {}) };
}

export async function listRecords(query: RecordsQuery, sources: RecordsSources): Promise<RecordsAnswer> {
  return runTimedRead(async () => {
    const workspaces = (await sources.workspacesOf(query.projectId)).map((workspace) => path.resolve(workspace));
    const map = await readArcMap(workspaces);
    return withMap(await listFrom(query, sources, workspaces, map.repos), map.repos, map.serves);
  });
}

async function listFrom(
  query: RecordsQuery,
  sources: RecordsSources,
  workspaces: readonly string[],
  listed: readonly ArcRecordRepo[] | null,
): Promise<RecordsAnswer> {
  const { projectId } = query;
  // The repos the arc names (A-1125-60), each read on its own; with none named, the project's memory's, as before.
  if (listed && listed.length > 0) {
    const asked = query.repo?.toLowerCase();
    const named = asked === undefined ? listed : listed.filter((entry) => repoKey(entry).toLowerCase() === asked);
    // A repo the map does not name is no repo this arc reads: an empty answer, not another repo's.
    if (named.length === 0) {
      return { ok: true, items: [], total: 0, totals: {}, truncated: false };
    }
    return await listNamedRepos(query, sources, workspaces, named);
  }
  const repos = sources.repositoriesOf(projectId);
  if (repos.length === 0) {
    return NO_REPO;
  }
  const values = (await sources.secrets()).map((secret) => secret.value);
  const patterns = orderScrubValues(values);
  const minLen = patterns.length > 0 ? patterns[patterns.length - 1].length : Infinity;
  let incomplete = false;
  for (const workspace of workspaces) {
    const located = await readWorkspace(workspace, repos, sources, values);
    if (!located) {
      continue;
    }
    if ("refused" in located) {
      return located.refused;
    }
    if ("incomplete" in located) {
      incomplete = true;
      continue;
    }
    const { matching: found, counts } = matchingOf(located.parsed.records, query, null);
    const matching = found.toSorted((left, right) => {
      const rank = query.rankOf && !query.newest ? query.rankOf(left.division) - query.rankOf(right.division) : 0;
      return rank !== 0 ? rank : byDateThenId(left, right);
    });
    const end = query.offset + query.limit;
    const source = { repo: repoKey(located.repo), name: located.repo.repo };
    if (query.repo !== undefined && query.repo.toLowerCase() !== source.repo.toLowerCase()) {
      return { ok: true, items: [], total: 0, totals: {}, truncated: false };
    }
    // Record fields are already masked for these secrets; itemOf masks constructed fields (url, section).
    const items = matching
      .slice(query.offset, end)
      .map((record) => itemOf(record, located.repo, source, patterns, minLen));
    return {
      ok: true,
      items,
      total: matching.length,
      totals: { [source.repo]: matching.length },
      truncated: located.parsed.truncated || matching.length > end,
      ...(counts.sections ? { sections: counts.sections } : {}),
      divisions: counts.divisions,
    };
  }
  return incomplete ? SEARCH_INCOMPLETE : NO_REPO;
}

/** Bounds concurrent named-repo reads so a multi-repo list does not saturate the gateway's 8-thread libuv pool. */
const NAMED_REPOS_CONCURRENCY = 3;

/**
 * Every repo the arc names, merged newest first (the page groups them in tabs by `source`). Each is found in the
 * project's own workspaces by its origin, as one repo is; one that is not there, or is refused, is named in `missing`
 * and the rest are still answered. The asking arc's own divisions are not put first across repos: every repo's newest
 * come first, and the page reads them whole and sorts.
 */
async function listNamedRepos(
  query: RecordsQuery,
  sources: RecordsSources,
  workspaces: readonly string[],
  listed: readonly ArcRecordRepo[],
): Promise<RecordsAnswer> {
  const values = (await sources.secrets()).map((secret) => secret.value);
  const patterns = orderScrubValues(values);
  const minLen = patterns.length > 0 ? patterns[patterns.length - 1].length : Infinity;
  // One kept parse per repo named, so reading them in turn does not push each other out of the cache.
  makeRoomForRepos(listed.length);
  const known = sources.repositoriesOf(query.projectId);
  const all: Array<{ record: ParsedRecord; repo: RepositoryFacts; source: RecordSource }> = [];
  const totals: Record<string, number> = {};
  const missing: MissingRepo[] = [];
  const allCounts: RecordCounts = { divisions: {} };
  let truncated = false;
  const readNamed = async (named: ArcRecordRepo) => {
    // The branch the project's memory knows for it, for the page's links; else the checkout's default.
    const facts: RepositoryFacts = known.find(
      (repo) => repoKey(repo).toLowerCase() === repoKey(named).toLowerCase(),
    ) ?? { owner: named.owner, repo: named.repo, branch: null };
    const source = { repo: repoKey(named), name: named.name };
    let incomplete = false;
    let refused = false;
    for (const workspace of workspaces) {
      const located = await readWorkspace(workspace, [facts], sources, values);
      if (!located) {
        continue;
      }
      if ("refused" in located) {
        refused = true;
        break;
      }
      if ("incomplete" in located) {
        incomplete = true;
        continue;
      }
      return { named, source, read: located, refused, incomplete };
    }
    return { named, source, read: null, refused, incomplete };
  };
  const loaded: Array<Awaited<ReturnType<typeof readNamed>>> = [];
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: Math.min(NAMED_REPOS_CONCURRENCY, listed.length) }, async () => {
      while (nextIndex < listed.length) {
        const index = nextIndex;
        nextIndex += 1;
        loaded[index] = await readNamed(listed[index]);
      }
    }),
  );
  for (const { named, source, read, refused, incomplete } of loaded) {
    if (!read) {
      missing.push({ ...source, code: refused ? "protected_path" : incomplete ? "search_incomplete" : "not_found" });
      continue;
    }
    const { matching, counts } = matchingOf(read.parsed.records, query, named.divisions);
    addCounts(allCounts, counts);
    totals[source.repo] = matching.length;
    truncated ||= read.parsed.truncated;
    for (const record of matching) {
      all.push({ record, repo: read.repo, source });
    }
  }
  if (all.length === 0 && Object.keys(totals).length === 0) {
    // Not one named repo could be read: the reason the first was not, as one repo answers it.
    const first = missing[0]?.code;
    return first === "protected_path" ? PROTECTED_ANSWER : first === "search_incomplete" ? SEARCH_INCOMPLETE : NO_REPO;
  }
  const ordered = all.toSorted(
    (left, right) => byDateThenId(left.record, right.record) || left.source.repo.localeCompare(right.source.repo),
  );
  const end = query.offset + query.limit;
  const items = ordered
    .slice(query.offset, end)
    .map(({ record, repo, source }) => itemOf(record, repo, source, patterns, minLen));
  return {
    ok: true,
    items,
    total: ordered.length,
    totals,
    truncated: truncated || ordered.length > end,
    ...(missing.length > 0 ? { missing } : {}),
    ...(allCounts.sections ? { sections: allCounts.sections } : {}),
    divisions: allCounts.divisions,
  };
}
