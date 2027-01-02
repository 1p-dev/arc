/**
 * One workspace's part of `arc.records.list`: hold its folder, find the record
 * repo's checkout in it (`walk.ts`), refuse one in or holding a protected
 * gateway path, and answer its parsed records, from `cache.ts` when HEAD has
 * not moved. Calls that overlap share one search and one parse.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { MASKED_VALUE } from "../../browser/secret-fields.js";
import { AgentProtectedPathError } from "../../infra/agent-protected-path.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { RepositoryFacts } from "../../memory-providers/repository-facts.js";
import { orderScrubValues, scrubOrderedValues } from "../../vault/exact-scrub.js";
import { type PinnedDirectory, pinContainedDirectorySync } from "../../workspaces/pinned-fs.js";
import type { TreeFolder } from "../../workspaces/pinned-tree-folders.js";
import { holdPinnedFolder } from "../../workspaces/pinned-tree.js";
import {
  dropCached,
  type FileCache,
  type FileEntry,
  keepFiles,
  keepLocation,
  keepParsed,
  keepWorkspaceScan,
  keptFiles,
  keptLocation,
  keptParsed,
  keptParsedEntry,
  keptWorkspaceScan,
  LOCATION_TTL_MS,
  type Parsed,
  singleFlight,
  UNREADABLE_HEAD_TTL_MS,
  UNSETTLED_TTL_MS,
} from "./cache.js";
import type { RecordsAnswer } from "./list.js";
import { dedupeById } from "./order.js";
import { type ParsedRecord, parseRecord, type RecordKind } from "./parse.js";
import type { RecordsSources } from "./sources.js";
import { type FoundCheckout, findCheckout, freshSearchBudget, readCheckoutFacts, readRecordFiles } from "./walk.js";

const log = createSubsystemLogger("arc-records");
const emptyStats = () => ({ filesRead: 0, filesReparsed: 0, listsKept: 0, listsBuilt: 0, why: new Set<string>() });
const stats = new AsyncLocalStorage<ReturnType<typeof emptyStats>>();
const cur = () => stats.getStore() ?? emptyStats();
const markWaited = () => cur().why.add("waited");
export function runTimedRead<T>(fn: () => Promise<T>): Promise<T> {
  const [t0, s] = [performance.now(), emptyStats()];
  return stats.run(s, fn).finally(() => {
    const ms = Math.round(performance.now() - t0);
    if (ms > 1_000) {
      log.info("slow read", { evt: "arc-records-list-slow", ms, ...s, why: [...s.why].join(",") || "hit" });
    }
  });
}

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
  let masked: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(record)) {
    const next =
      typeof value === "string"
        ? scrubText(value, patterns, minLen)
        : Array.isArray(value)
          ? value.map((e) => (typeof e === "string" ? scrubText(e, patterns, minLen) : e))
          : value;
    if (Array.isArray(value) ? (next as unknown[]).some((e, i) => e !== value[i]) : next !== value) {
      masked ??= { ...record };
      masked[key] = next;
    }
  }
  return (masked as ParsedRecord | undefined) ?? record;
}

const hasAny = (s: string, needles: readonly string[], min: number) =>
  s.length >= min && needles.some((p) => p.length <= s.length && s.includes(p));

const recordHasAny = (record: ParsedRecord | null, needles: readonly string[], min: number) =>
  record !== null &&
  Object.values(record).some((v) =>
    typeof v === "string"
      ? hasAny(v, needles, min)
      : Array.isArray(v) && v.some((e) => typeof e === "string" && hasAny(e, needles, min)),
  );

function maskAndParse(
  file: { kind: RecordKind; division: string; name: string; file: string; text: string; stats?: { mtimeMs: number } },
  patterns: readonly string[],
  minLen: number,
) {
  const text = scrubText(file.text, patterns, minLen);
  const parsed = parseRecord({ ...file, text });
  const record = parsed ? maskRecord(parsed, patterns, minLen) : null;
  return { record, masked: text !== file.text || record !== parsed };
}

/** Re-masks only affected files from kept raw text when secrets change; null falls back to disk. */
function remaskFiles(cache: FileCache, values: readonly string[], secretsHash: string) {
  if (cache.secretsHash === secretsHash) {
    return { cache, changed: false };
  }
  cur().why.add("secrets_changed");
  if (cache.rawBytes === 0 && cache.files.size > 0) {
    return null;
  }
  const nextPatterns = orderScrubValues(values);
  const nextMin = nextPatterns.length > 0 ? nextPatterns[nextPatterns.length - 1].length : Infinity;
  const prevSet = new Set(cache.patterns);
  const added = nextPatterns.filter((p) => !prevSet.has(p));
  const addedMin = added.length > 0 ? added[added.length - 1].length : Infinity;
  let updated: Map<string, FileEntry> | undefined;
  for (const [filePath, entry] of cache.files) {
    if (entry.rawText === null) {
      return null;
    }
    const hit =
      added.length > 0 &&
      (hasAny(entry.rawText, added, addedMin) ||
        hasAny(filePath, added, addedMin) ||
        recordHasAny(entry.record, added, addedMin));
    if (!entry.masked && !hit) {
      continue;
    }
    updated ??= new Map(cache.files);
    const parts = filePath.split("/");
    const meta =
      parts.length === 2
        ? { kind: "decision" as const, division: "", name: parts[1], file: filePath }
        : {
            kind: (parts[1] === "tasks" ? "task" : "decision") as RecordKind,
            division: parts[0],
            name: parts[2],
            file: filePath,
          };
    const { record, masked } = maskAndParse(
      { ...meta, text: entry.rawText, stats: { mtimeMs: entry.mtimeMs } },
      nextPatterns,
      nextMin,
    );
    cur().filesReparsed += 1;
    updated.set(filePath, { ...entry, record, masked });
  }
  return {
    cache: { files: updated ?? cache.files, patterns: nextPatterns, secretsHash, rawBytes: cache.rawBytes },
    changed: updated !== undefined,
  };
}

/**
 * Every record of the checkout, parsed as each file is read and masked once before caching under `secretsKey`.
 * Unchanged files across HEAD moves are reused by lstat identity and stamps (with a 1 s racy-stat guard).
 */
async function parseCheckout(
  folder: TreeFolder,
  values: readonly string[],
  checkoutPath: string,
  secretsHash: string,
  useFileCache: boolean,
): Promise<Parsed & { unsettled: boolean; fileCache: FileCache | null }> {
  const records: ParsedRecord[] = [];
  // Ordered once for the checkout, not once a file.
  const patterns = orderScrubValues(values);
  const minLen = patterns.length > 0 ? patterns[patterns.length - 1].length : Infinity;
  const readAt = Date.now();
  const prevCache = useFileCache ? keptFiles(checkoutPath) : undefined;
  const prev = prevCache ? remaskFiles(prevCache, values, secretsHash)?.cache.files : undefined;
  const next = new Map<string, FileEntry>();
  let rawBytes = 0;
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
        rawBytes += c.rawText !== null ? c.size : 0;
        if (c.record) {
          records.push(c.record);
        }
        return true;
      }
    : undefined;
  const { truncated, unsettled } = await readRecordFiles(
    folder,
    (file) => {
      cur().filesRead += 1;
      const { record, masked } = maskAndParse(file, patterns, minLen);
      if (record) {
        records.push(record);
      }
      if (file.stats) {
        const { dev, ino, size, mtimeMs, ctimeMs } = file.stats;
        rawBytes += size;
        next.set(file.file, { dev, ino, size, mtimeMs, ctimeMs, readAt, record, rawText: file.text, masked });
      }
    },
    reuse,
  );
  const fileCache = useFileCache ? { files: next, patterns, secretsHash, rawBytes } : null;
  return { records: dedupeById(records), truncated, unsettled, fileCache };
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
    // Share one workspace walk across sibling repos; unique origins live inside the scan entry for 5 min (fixed).
    const scanWorkspace = async () => {
      if (keptWorkspaceScan(pin.real, now())) {
        return;
      }
      const origins = new Map<string, readonly string[]>();
      const multiOrigins = new Set<string>();
      const seen = new Set<string>();
      const scanBudget = freshSearchBudget();
      cur().why.add("place_expired");
      const hit = await findCheckout(root, repos, pin.real, {
        budget: scanBudget,
        onOrigin: (origin, segs) => {
          seen.add([pin.real, ...segs].join("/"));
          const k = originKey(origin);
          if (origins.delete(k)) {
            multiOrigins.add(k);
          } else if (!multiOrigins.has(k)) {
            origins.set(k, segs);
          }
        },
      });
      const until = now() + LOCATION_TTL_MS;
      if (!scanBudget.exhausted) {
        dropCached(pin.real, true, seen);
      }
      keepWorkspaceScan(pin.real, { exhausted: scanBudget.exhausted, origins, multiOrigins }, until);
      if (hit) {
        keepLocation(where, hit.segments, until);
      }
      state.found = hit;
      state.budget = scanBudget;
    };
    await singleFlight(`scan\0${pin.real}`, scanWorkspace, markWaited);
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
    const tried = hint ?? scanHint;
    state.found = await findCheckout(root, repos, pin.real, { budget: state.budget, hint: tried });
    if (tried && !state.found?.viaHint) {
      dropCached([pin.real, ...tried].join("/"));
    }
    if (state.found && !state.found.viaHint) {
      keepLocation(where, state.found.segments, curNow + LOCATION_TTL_MS);
      if (singleOrigin && scan?.origins.has(singleOrigin)) {
        scan.origins.set(singleOrigin, state.found.segments);
      }
    } else if (!state.found) {
      keepLocation(where, null, 0);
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
      dropCached(found.path);
      // Only the policy's own refusal is "protected"; a check that could not run (the checkout was renamed since
      // it was found) fails the call, as any other read failure does.
      if (error instanceof AgentProtectedPathError) {
        return PROTECTED;
      }
      throw error;
    }
    const secretsHash = secretsKey(values);
    const headTag = found.facts.head ?? "unreadable";
    const stamp = `${headTag}\0${secretsHash}`;
    const kept = keptParsed(found.path, curNow, stamp);
    if (kept) {
      cur().listsKept += 1;
      return { parsed: kept, repo: found.wanted };
    }
    const prevFiles = found.facts.head !== null ? keptFiles(found.path) : undefined;
    const prevList = prevFiles ? keptParsedEntry(found.path, curNow) : undefined;
    if (prevFiles && prevList?.stamp === `${headTag}\0${prevFiles.secretsHash}`) {
      const remasked = remaskFiles(prevFiles, values, secretsHash);
      if (remasked) {
        keepFiles(found.path, remasked.cache);
        const parsed: Parsed = remasked.changed
          ? {
              records: dedupeById([...remasked.cache.files.values()].flatMap((e) => (e.record ? [e.record] : []))),
              truncated: prevList.parsed.truncated,
            }
          : prevList.parsed;
        keepParsed(found.path, parsed, prevList.until, stamp);
        cur().listsKept += 1;
        return { parsed, repo: found.wanted };
      }
    }
    cur().why.add(!prevList ? "start" : prevList.stamp?.startsWith(`${headTag}\0`) ? "secrets_changed" : "new_commit");
    cur().listsBuilt += 1;
    const { unsettled, fileCache, ...parsed } = await parseCheckout(
      found.folder,
      values,
      found.path,
      secretsHash,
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
    keepFiles(found.path, fileCache);
    keepParsed(found.path, parsed, until, stamp);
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
    dropCached(workspaceReal, true);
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
  return singleFlight(key, () => readWorkspaceOnce(workspaceReal, repos, sources, values), markWaited);
}
