/**
 * `arc.records.list`'s service: an arc's filed tasks or decisions, from the
 * record repo checked out in the chat's project's own workspaces
 * (`sources.ts`), read through held folders (`walk.ts`) and parsed from each
 * record's header lines (`parse.ts`). Read-only.
 *
 * - The checkout is matched by the owner and repository its origin names
 *   (`git-facts.ts`); the origin URL, which can carry a token, is never
 *   answered or logged, and each item's `url` is built from the memory space's
 *   repository facts.
 * - A checkout inside a protected gateway path, or holding one, is refused
 *   (`infra/agent-protected-path.ts`).
 * - The stored secrets are masked as a tool result is (`vault/exact-scrub.ts`),
 *   since a record can quote one: in each file's raw text before it is parsed,
 *   and again in every string answered.
 * - The parsed list is kept per checkout, HEAD sha and set of stored secrets,
 *   so a call does not reparse thousands of files; a checkout whose HEAD
 *   cannot be read is parsed on every call.
 */

import { createHash } from "node:crypto";
import path from "node:path";
import { MASKED_VALUE } from "../../browser/secret-fields.js";
import type { RepositoryFacts } from "../../memory-providers/repository-facts.js";
import { scrubExactValues } from "../../vault/exact-scrub.js";
import { pinContainedDirectorySync } from "../../workspaces/pinned-fs.js";
import { holdPinnedFolder } from "../../workspaces/pinned-tree.js";
import type { TreeFolder } from "../../workspaces/pinned-tree-folders.js";
import { type ParsedRecord, parseRecord, type RecordKind } from "./parse.js";
import type { RecordsSources } from "./sources.js";
import { findCheckout, readRecordFiles } from "./walk.js";

export type RecordItem = ParsedRecord & { url: string };

export type RecordsQuery = {
  sessionKey: string;
  kind: RecordKind;
  division?: string;
  status?: string;
  limit: number;
};

export type RecordsAnswer =
  | { ok: true; items: RecordItem[]; truncated: boolean }
  | { ok: false; code: "no_record_repo" | "protected_path"; message: string };

type Parsed = { records: ParsedRecord[]; truncated: boolean };

/** Parsed lists kept, by checkout path and HEAD sha; a few, since a project has one record repo or two. */
const CACHE_ENTRIES = 4;
const cache = new Map<string, Parsed>();

export const __testing = {
  clearCache: () => cache.clear(),
  cacheSize: () => cache.size,
};

function remember(key: string, parsed: Parsed): void {
  cache.delete(key);
  cache.set(key, parsed);
  while (cache.size > CACHE_ENTRIES) {
    cache.delete(cache.keys().next().value as string);
  }
}

const NO_REPO = {
  ok: false as const,
  code: "no_record_repo" as const,
  message:
    "No checkout of this project's record repository was found in its own workspaces: connect the repository's memory space and clone it into one of the project's workspaces.",
};

/** The GitHub page of a record, from the memory space's facts, never from the checkout's origin. */
export function recordUrl(repo: RepositoryFacts, file: string): string {
  const encoded = file.split("/").map(encodeURIComponent).join("/");
  return `https://github.com/${repo.owner}/${repo.repo}/blob/${encodeURIComponent(repo.branch ?? "HEAD")}/${encoded}`;
}

/**
 * Every record of the checkout, parsed as each file is read. The stored
 * secrets are masked in the file's raw text first: parsing drops markdown
 * marks (`_`, `*`, backticks) and cuts long lines, either of which would hide
 * a secret from an exact match afterwards.
 */
async function parseCheckout(folder: TreeFolder, values: readonly string[]): Promise<Parsed> {
  const records: ParsedRecord[] = [];
  const { truncated } = await readRecordFiles(folder, (file) => {
    const text = values.length > 0 ? scrubExactValues(file.text, values, MASKED_VALUE).text : file.text;
    const record = parseRecord({ ...file, text });
    if (record) {
      records.push(record);
    }
  });
  return { records, truncated };
}

/** Which stored secrets a parsed list was masked for, so a list kept from before a secret was stored is not reused. */
function secretsKey(values: readonly string[]): string {
  const hash = createHash("sha256");
  for (const value of [...values].toSorted()) {
    hash.update(value).update("\0");
  }
  return hash.digest("hex");
}

/** Newest first; a record with no date after every dated one; then by id. */
function byDateThenId(left: ParsedRecord, right: ParsedRecord): number {
  if (left.date !== right.date) {
    return left.date === null ? 1 : right.date === null ? -1 : right.date.localeCompare(left.date);
  }
  return left.id.localeCompare(right.id);
}

function maskItem(item: RecordItem, values: readonly string[]): RecordItem {
  if (values.length === 0) {
    return item;
  }
  const masked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item)) {
    masked[key] = typeof value === "string" ? scrubExactValues(value, values, MASKED_VALUE).text : value;
  }
  return masked as RecordItem;
}

type Located = { parsed: Parsed; repo: RepositoryFacts } | { refused: RecordsAnswer };

/** Finds the record repo in one workspace and reads it, or null when the workspace holds none. */
async function readWorkspace(
  workspaceReal: string,
  repos: readonly RepositoryFacts[],
  sources: RecordsSources,
  values: readonly string[],
): Promise<Located | null> {
  let pin: ReturnType<typeof pinContainedDirectorySync>;
  try {
    pin = pinContainedDirectorySync(workspaceReal, workspaceReal);
  } catch {
    // A workspace whose folder is gone or is not a folder holds no checkout; the others are still looked in.
    return null;
  }
  try {
    const root = await holdPinnedFolder(pin);
    const found = await findCheckout(root, repos, workspaceReal);
    if (!found) {
      return null;
    }
    try {
      try {
        await sources.protectedPaths().assertFolderHoldsNoProtectedPath({ path: found.path, operation: "read" });
      } catch {
        return {
          refused: {
            ok: false,
            code: "protected_path",
            message: "The record repository's checkout is in or holds a protected gateway path, so it is not read.",
          },
        };
      }
      const key = found.facts.head ? `${found.path}\0${found.facts.head}\0${secretsKey(values)}` : null;
      const kept = key ? cache.get(key) : undefined;
      const parsed = kept ?? (await parseCheckout(found.folder, values));
      if (key && !kept) {
        remember(key, parsed);
      }
      return { parsed, repo: found.wanted };
    } finally {
      if (found.folder !== root) {
        await found.folder.close();
      }
    }
  } finally {
    pin.close();
  }
}

export async function listRecords(query: RecordsQuery, sources: RecordsSources): Promise<RecordsAnswer> {
  const projectId = sources.projectOf(query.sessionKey);
  const repos = sources.repositoriesOf(projectId);
  if (repos.length === 0) {
    return NO_REPO;
  }
  const values = (await sources.secrets()).map((secret) => secret.value);
  for (const workspace of await sources.workspacesOf(projectId)) {
    const located = await readWorkspace(path.resolve(workspace), repos, sources, values);
    if (!located) {
      continue;
    }
    if ("refused" in located) {
      return located.refused;
    }
    const matching = located.parsed.records
      .filter(
        (record) =>
          record.kind === query.kind &&
          (query.division === undefined || record.division === query.division) &&
          (query.status === undefined || record.status === query.status.toLowerCase()),
      )
      .toSorted(byDateThenId);
    // Masked again on the way out: the url and file are built after parsing.
    const items = matching
      .slice(0, query.limit)
      .map((record) => maskItem({ ...record, url: recordUrl(located.repo, record.file) }, values));
    return { ok: true, items, truncated: located.parsed.truncated || matching.length > query.limit };
  }
  return NO_REPO;
}
