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
 *   since a record can quote one: in each file's raw text before it is parsed,
 *   and again in every string answered.
 * - The parsed list is kept per checkout, HEAD sha and set of stored secrets,
 *   so a call does not reparse thousands of files, and calls that overlap
 *   share one search and one parse (`workspace.ts`, `cache.ts`).
 * - A page at a time: `limit` (at most 1000) from `offset`, with `total`, the
 *   number that matched. The asking arc's own division and those below it come
 *   first, each newest first, so its own records are never the first cut
 *   (`own-divisions.ts`, A-1125-60).
 */

import path from "node:path";
import { MASKED_VALUE } from "../../browser/secret-fields.js";
import type { RepositoryFacts } from "../../memory-providers/repository-facts.js";
import { orderScrubValues, scrubOrderedValues } from "../../vault/exact-scrub.js";
import { __testing as cacheTesting } from "./cache.js";
import { byDateThenId } from "./order.js";
import type { DivisionRank } from "./own-divisions.js";
import type { ParsedRecord, RecordKind } from "./parse.js";
import type { RecordsSources } from "./sources.js";
import { readWorkspace } from "./workspace.js";

export type RecordItem = ParsedRecord & { url: string };

export type RecordsQuery = {
  /** The project the chat is in, read once by the caller (it has already checked the caller may read it). */
  projectId: string;
  kind: RecordKind;
  division?: string;
  status?: string;
  limit: number;
  /** How many of the ordered matches to skip: the page's start. */
  offset: number;
  /** The rank of each division for the asking chat, its own first (`own-divisions.ts`); every division alike when absent. */
  rankOf?: DivisionRank;
};

export type RecordsAnswer =
  | {
      ok: true;
      items: RecordItem[];
      /** How many records matched, all pages together (at most the walk's caps). */
      total: number;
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

/** `patterns` are the stored secrets in the order `orderScrubValues` gives, made once for the call. */
function maskItem(item: RecordItem, patterns: readonly string[]): RecordItem {
  if (patterns.length === 0) {
    return item;
  }
  const masked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item)) {
    masked[key] = maskValue(value, patterns);
  }
  return masked as RecordItem;
}

/** A string masked, a list of strings masked string by string (the ids a record replaces); any other value as it is. */
function maskValue(value: unknown, patterns: readonly string[]): unknown {
  if (typeof value === "string") {
    return scrubOrderedValues(value, patterns, MASKED_VALUE).text;
  }
  return Array.isArray(value) ? value.map((entry) => maskValue(entry, patterns)) : value;
}

export async function listRecords(query: RecordsQuery, sources: RecordsSources): Promise<RecordsAnswer> {
  const { projectId } = query;
  const repos = sources.repositoriesOf(projectId);
  if (repos.length === 0) {
    return NO_REPO;
  }
  const values = (await sources.secrets()).map((secret) => secret.value);
  const patterns = orderScrubValues(values);
  let incomplete = false;
  for (const workspace of await sources.workspacesOf(projectId)) {
    const located = await readWorkspace(path.resolve(workspace), repos, sources, values);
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
    const matching = located.parsed.records
      .filter(
        (record) =>
          record.kind === query.kind &&
          (query.division === undefined || record.division === query.division) &&
          (query.status === undefined || record.status === query.status.toLowerCase()),
      )
      .toSorted((left, right) => {
        const rank = query.rankOf ? query.rankOf(left.division) - query.rankOf(right.division) : 0;
        return rank !== 0 ? rank : byDateThenId(left, right);
      });
    const end = query.offset + query.limit;
    // Masked again on the way out: the url and file are built after parsing.
    const items = matching
      .slice(query.offset, end)
      .map((record) => maskItem({ ...record, url: recordUrl(located.repo, record.file) }, patterns));
    return {
      ok: true,
      items,
      total: matching.length,
      truncated: located.parsed.truncated || matching.length > end,
    };
  }
  return incomplete ? SEARCH_INCOMPLETE : NO_REPO;
}
