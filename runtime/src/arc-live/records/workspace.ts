/**
 * One workspace's part of `arc.records.list`: hold its folder, find the record
 * repo's checkout in it (`walk.ts`), refuse one in or holding a protected
 * gateway path, and answer its parsed records, from `cache.ts` when HEAD has
 * not moved. Calls that overlap share one search and one parse.
 */

import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { MASKED_VALUE } from "../../browser/secret-fields.js";
import { AgentProtectedPathError } from "../../infra/agent-protected-path.js";
import type { RepositoryFacts } from "../../memory-providers/repository-facts.js";
import { orderScrubValues, scrubOrderedValues } from "../../vault/exact-scrub.js";
import { type PinnedDirectory, pinContainedDirectorySync } from "../../workspaces/pinned-fs.js";
import type { TreeFolder } from "../../workspaces/pinned-tree-folders.js";
import { holdPinnedFolder } from "../../workspaces/pinned-tree.js";
import {
  type FileEntry,
  keepFiles,
  keepLocation,
  keepParsed,
  keepWorkspaceScan,
  keptFiles,
  keptLocation,
  keptParsed,
  keptWorkspaceScan,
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
import { type FoundCheckout, findCheckout, freshSearchBudget, readCheckoutFacts, readRecordFiles } from "./walk.js";

export type Located =
  | { parsed: Parsed; repo: RepositoryFacts }
  | { refused: RecordsAnswer }
  /** The search ran out of folders or bytes before it had looked everywhere, and found none. */
  | { incomplete: true }
  | null;

/** Masks `text` against ordered `patterns` without allocating when no secret appears in it. */
export function scrubText(text: string, patterns: readonly string[], minLen: number): string {
  if (patterns.length === 0 || text.length < minLen) {
    return text;
  }
  for (let i = 0; i < patterns.length; i += 1) {
    const p = patterns[i];
    if (p.length <= text.length && text.includes(p)) {
      return scrubOrderedValues(text, patterns, MASKED_VALUE).text;
    }
  }
  return text;
}

function maskRecord(record: ParsedRecord, patterns: readonly string[], minLen: number): ParsedRecord {
  if (patterns.length === 0) {
    return record;
  }
  const masked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    masked[key] =
      typeof value === "string"
        ? scrubText(value, patterns, minLen)
        : Array.isArray(value)
          ? value.map((e) => (typeof e === "string" ? scrubText(e, patterns, minLen) : e))
          : value;
  }
  return masked as ParsedRecord;
}

/**
 * Every record of the checkout, parsed as each file is read and masked once before caching under `secretsKey`.
 * Unchanged files across HEAD moves are reused by lstat identity and stamps (with a 1 s racy-stat guard).
 */
async function parseCheckout(
  folder: TreeFolder,
  values: readonly string[],
  filesKey: string,
  useFileCache: boolean,
): Promise<Parsed & { unsettled: boolean }> {
  const records: ParsedRecord[] = [];
  // Ordered once for the checkout, not once a file.
  const patterns = orderScrubValues(values);
  const minLen = patterns.length > 0 ? patterns[patterns.length - 1].length : Infinity;
  const parseStartMs = Date.now();
  const prev = useFileCache ? keptFiles(filesKey) : undefined;
  const next = new Map<string, FileEntry>();
  const reuse = prev
    ? (filePath: string, s: Stats) => {
        const c = prev.get(filePath);
        if (
          !c ||
          c.dev !== s.dev ||
          c.ino !== s.ino ||
          c.size !== s.size ||
          c.mtimeMs !== s.mtimeMs ||
          c.ctimeMs !== s.ctimeMs ||
          s.mtimeMs >= c.readAt - 1_000
        ) {
          return false;
        }
        next.set(filePath, c);
        if (c.record) {
          records.push(c.record);
        }
        return true;
      }
    : undefined;
  const { truncated, unsettled } = await readRecordFiles(
    folder,
    (file) => {
      const parsed = parseRecord({ ...file, text: scrubText(file.text, patterns, minLen) });
      const record = parsed ? maskRecord(parsed, patterns, minLen) : null;
      if (record) {
        records.push(record);
      }
      if (file.stats) {
        const { dev, ino, size, mtimeMs, ctimeMs } = file.stats;
        next.set(file.file, { dev, ino, size, mtimeMs, ctimeMs, readAt: parseStartMs, record });
      }
    },
    reuse,
  );
  if (useFileCache) {
    keepFiles(filesKey, next);
  }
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

const originKey = (repo: { owner: string; repo: string }): string =>
  `${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}`;

async function readHeld(
  pin: PinnedDirectory,
  repos: readonly RepositoryFacts[],
  sources: RecordsSources,
  values: readonly string[],
): Promise<Located> {
  const now = () => sources.now?.() ?? Date.now();
  const root = await holdPinnedFolder(pin);
  const where = `${pin.real}\0${reposKey(repos)}`;
  const state: { found: FoundCheckout<RepositoryFacts> | null; budget: ReturnType<typeof freshSearchBudget> } = {
    found: null,
    budget: freshSearchBudget(),
  };
  let curNow = now();
  let hint = keptLocation(where, curNow);
  if (!hint && !keptWorkspaceScan(pin.real, curNow)) {
    // Share one workspace walk across sibling repos; unique origins live inside the scan entry for 60 s (fixed).
    await singleFlight(`scan\0${pin.real}`, async () => {
      if (keptWorkspaceScan(pin.real, now())) {
        return;
      }
      const origins = new Map<string, readonly string[]>();
      const multiOrigins = new Set<string>();
      const scanBudget = freshSearchBudget();
      const hit = await findCheckout(root, repos, pin.real, {
        budget: scanBudget,
        onOrigin: (origin, segs) => {
          const k = originKey(origin);
          if (origins.delete(k)) {
            multiOrigins.add(k);
          } else if (!multiOrigins.has(k)) {
            origins.set(k, segs);
          }
        },
      });
      const until = now() + LOCATION_TTL_MS;
      keepWorkspaceScan(pin.real, { exhausted: scanBudget.exhausted, origins, multiOrigins }, until);
      if (hit) {
        keepLocation(where, hit.segments, until);
      }
      state.found = hit;
      state.budget = scanBudget;
    });
    curNow = now();
  }
  if (!state.found) {
    hint = keptLocation(where, curNow);
    const scan = keptWorkspaceScan(pin.real, curNow);
    const singleOrigin = repos.length === 1 ? originKey(repos[0]) : undefined;
    const scanHint = !hint && singleOrigin ? scan?.origins.get(singleOrigin) : undefined;
    if (!hint && scan && !repos.some((r) => scan.origins.has(originKey(r)) || scan.multiOrigins.has(originKey(r)))) {
      return scan.exhausted ? { incomplete: true } : null;
    }
    state.found = await findCheckout(root, repos, pin.real, { budget: state.budget, hint: hint ?? scanHint });
    if (state.found && !state.found.viaHint) {
      keepLocation(where, state.found.segments, curNow + LOCATION_TTL_MS);
      if (singleOrigin && scan?.origins.has(singleOrigin)) {
        scan.origins.set(singleOrigin, state.found.segments);
      }
    } else if (!state.found) {
      if (hint) {
        keepLocation(where, null, 0);
      }
      if (singleOrigin && !state.budget.exhausted) {
        scan?.origins.delete(singleOrigin);
      }
    }
  }
  const found = state.found;
  if (!found) {
    return state.budget.exhausted ? { incomplete: true } : null;
  }
  try {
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
    const secretsHash = secretsKey(values);
    const key = `${found.path}\0${found.facts.head ?? "unreadable"}\0${secretsHash}`;
    const kept = keptParsed(key, curNow);
    if (kept) {
      return { parsed: kept, repo: found.wanted };
    }
    const { unsettled, ...parsed } = await parseCheckout(
      found.folder,
      values,
      `${found.path}\0${secretsHash}`,
      found.facts.head !== null,
    );
    // HEAD is read again: a pull that moved it while the files were read left a list that belongs to neither sha.
    const after = found.facts.head ? await readCheckoutFacts(found.folder) : null;
    if (found.facts.head && after?.head !== found.facts.head) {
      return { parsed, repo: found.wanted };
    }
    // A list read while a file went or was swapped is kept for seconds, not for as long as HEAD stands: a reset or
    // a checkout that puts the files back moves no HEAD.
    const until = unsettled ? curNow + UNSETTLED_TTL_MS : found.facts.head ? Infinity : curNow + UNREADABLE_HEAD_TTL_MS;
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
): Promise<Located> {
  let pin: PinnedDirectory;
  try {
    pin = pinContainedDirectorySync(workspaceReal, workspaceReal);
  } catch {
    // A workspace whose folder is gone or is not a folder holds no checkout; the others are still looked in.
    return null;
  }
  try {
    return await readHeld(pin, repos, sources, values);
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
  // The same workspace, repositories and secrets in flight are one piece of work, however many calls ask.
  const key = `${workspaceReal}\0${reposKey(repos)}\0${secretsKey(values)}`;
  return singleFlight(key, () => readWorkspaceOnce(workspaceReal, repos, sources, values));
}
