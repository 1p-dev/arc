/**
 * One workspace's part of `arc.records.list`: hold its folder, find the record
 * repo's checkout in it (`walk.ts`), refuse one in or holding a protected
 * gateway path, and answer its parsed records, from `cache.ts` when HEAD has
 * not moved. Calls that overlap share one search and one parse.
 */

import { createHash } from "node:crypto";
import { MASKED_VALUE } from "../../browser/secret-fields.js";
import { AgentProtectedPathError } from "../../infra/agent-protected-path.js";
import type { RepositoryFacts } from "../../memory-providers/repository-facts.js";
import { orderScrubValues, scrubOrderedValues } from "../../vault/exact-scrub.js";
import { type PinnedDirectory, pinContainedDirectorySync } from "../../workspaces/pinned-fs.js";
import type { TreeFolder } from "../../workspaces/pinned-tree-folders.js";
import { holdPinnedFolder } from "../../workspaces/pinned-tree.js";
import {
  keepLocation,
  keepParsed,
  keptLocation,
  keptParsed,
  LOCATION_TTL_MS,
  type Parsed,
  singleFlight,
  UNREADABLE_HEAD_TTL_MS,
  UNSETTLED_TTL_MS,
} from "./cache.js";
import type { RecordsAnswer } from "./list.js";
import { dedupeById } from "./order.js";
import { type ParsedRecord, parseRecord } from "./parse.js";
import type { RecordsSources } from "./sources.js";
import { findCheckout, freshSearchBudget, readCheckoutFacts, readRecordFiles } from "./walk.js";

export type Located =
  | { parsed: Parsed; repo: RepositoryFacts }
  | { refused: RecordsAnswer }
  /** The search ran out of folders or bytes before it had looked everywhere, and found none. */
  | { incomplete: true }
  | null;

/**
 * Every record of the checkout, parsed as each file is read. The stored
 * secrets are masked in the file's raw text first: parsing drops markdown
 * marks (`_`, `*`, backticks) and cuts long lines, either of which would hide
 * a secret from an exact match afterwards. One record to an id (`order.ts`).
 */
async function parseCheckout(folder: TreeFolder, values: readonly string[]): Promise<Parsed & { unsettled: boolean }> {
  const records: ParsedRecord[] = [];
  // Ordered once for the checkout, not once a file.
  const patterns = orderScrubValues(values);
  const { truncated, unsettled } = await readRecordFiles(folder, (file) => {
    const text = patterns.length > 0 ? scrubOrderedValues(file.text, patterns, MASKED_VALUE).text : file.text;
    const record = parseRecord({ ...file, text });
    if (record) {
      records.push(record);
    }
  });
  return { records: dedupeById(records), truncated, unsettled };
}

/** Which stored secrets a parsed list was masked for, so a list kept from before a secret was stored is not reused. */
function secretsKey(values: readonly string[]): string {
  const hash = createHash("sha256");
  for (const value of [...values].toSorted()) {
    hash.update(value).update("\0");
  }
  return hash.digest("hex");
}

const reposKey = (repos: readonly RepositoryFacts[]): string =>
  repos.map((repo) => `${repo.owner}/${repo.repo}@${repo.branch ?? ""}`).join(",");

const PROTECTED: Located = {
  refused: {
    ok: false,
    code: "protected_path",
    message: "The record repository's checkout is in or holds a protected gateway path, so it is not read.",
  },
};

async function readHeld(
  pin: PinnedDirectory,
  repos: readonly RepositoryFacts[],
  sources: RecordsSources,
  values: readonly string[],
  now: number,
): Promise<Located> {
  const root = await holdPinnedFolder(pin);
  const budget = freshSearchBudget();
  const where = `${pin.real}\0${reposKey(repos)}`;
  // The path is built from the held root's own real path (the descriptor's, on Linux) and the names the walk opened.
  // A checkout's own descriptor is not read: the walk keeps it private, so a folder renamed after it was held is not
  // seen here. That is a window for a swap by someone who can already write the workspace, and the read itself
  // stays inside the held folders either way.
  const found = await findCheckout(root, repos, pin.real, { budget, hint: keptLocation(where, now) });
  if (!found) {
    return budget.exhausted ? { incomplete: true } : null;
  }
  try {
    // The place is kept for a minute from the search that found it: a hint that was only proven again does not
    // extend it, or a call every 30 seconds would keep a decoy or an old clone chosen for ever.
    if (!found.viaHint) {
      keepLocation(where, found.segments, now + LOCATION_TTL_MS);
    }
    try {
      await sources.protectedPaths().assertFolderHoldsNoProtectedPath({ path: found.path, operation: "read" });
    } catch (error) {
      // Only the policy's own refusal is "protected"; a check that could not run (the checkout was renamed since
      // it was found) fails the call, as any other read failure does.
      if (error instanceof AgentProtectedPathError) {
        return PROTECTED;
      }
      throw error;
    }
    const key = `${found.path}\0${found.facts.head ?? "unreadable"}\0${secretsKey(values)}`;
    const kept = keptParsed(key, now);
    if (kept) {
      return { parsed: kept, repo: found.wanted };
    }
    const { unsettled, ...parsed } = await parseCheckout(found.folder, values);
    // HEAD is read again: a pull that moved it while the files were read left a list that belongs to neither sha.
    const after = found.facts.head ? await readCheckoutFacts(found.folder) : null;
    if (found.facts.head && after?.head !== found.facts.head) {
      return { parsed, repo: found.wanted };
    }
    // A list read while a file went or was swapped is kept for seconds, not for as long as HEAD stands: a reset or
    // a checkout that puts the files back moves no HEAD.
    const until = unsettled
      ? now + UNSETTLED_TTL_MS
      : found.facts.head
        ? Infinity
        : now + UNREADABLE_HEAD_TTL_MS;
    keepParsed(key, parsed, until);
    return { parsed, repo: found.wanted };
  } finally {
    if (found.folder !== root) {
      await found.folder.close();
    }
  }
}

async function readWorkspaceOnce(
  workspaceReal: string,
  repos: readonly RepositoryFacts[],
  sources: RecordsSources,
  values: readonly string[],
  now: number,
): Promise<Located> {
  let pin: PinnedDirectory;
  try {
    pin = pinContainedDirectorySync(workspaceReal, workspaceReal);
  } catch {
    // A workspace whose folder is gone or is not a folder holds no checkout; the others are still looked in.
    return null;
  }
  try {
    return await readHeld(pin, repos, sources, values, now);
  } finally {
    pin.close();
  }
}

/** Finds the record repo in one workspace and reads it, or null when the workspace holds none. */
export function readWorkspace(
  workspaceReal: string,
  repos: readonly RepositoryFacts[],
  sources: RecordsSources,
  values: readonly string[],
): Promise<Located> {
  const now = sources.now?.() ?? Date.now();
  // The same workspace, repositories and secrets in flight are one piece of work, however many calls ask.
  const key = `${workspaceReal}\0${reposKey(repos)}\0${secretsKey(values)}`;
  return singleFlight(key, () => readWorkspaceOnce(workspaceReal, repos, sources, values, now));
}
