/**
 * What `arc.records.list` keeps between calls, so that a call does not search
 * a workspace and reparse thousands of files again, and so that calls that
 * overlap do the work once:
 *
 * - the parsed list of a checkout, by its path, HEAD sha and the set of stored
 *   secrets it was masked for; four at most, or one per repo the arc names and headroom, and `PARSED_RECORDS_MAX` records
 *   between them, since one list can hold 20,000. A checkout whose HEAD cannot
 *   be read, or that was changing while it was parsed, is kept for a short
 *   time instead, so it is not reparsed on every call;
 * - where the checkout was found in a workspace, for a minute, so the next
 *   call opens it directly (and proves it is still the checkout) rather than
 *   searching the workspace's folders again;
 * - the work in flight, by the same key, so two tabs or ten calls on a cold
 *   cache share one search and one parse.
 *
 * Values only: nothing held open is kept here. Time comes in as a parameter.
 */

import type { Stats } from "node:fs";
import type { ParsedRecord } from "./parse.js";

export type Parsed = { records: ParsedRecord[]; truncated: boolean };
export type FileEntry = Pick<Stats, "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs"> & {
  readAt: number;
  record: ParsedRecord | null;
  rawText: string | null;
  masked: boolean;
};
export type FileCache = {
  files: Map<string, FileEntry>;
  patterns: readonly string[];
  secretsHash: string;
  rawBytes: number;
};
export type WorkspaceScan = {
  exhausted: boolean;
  origins: Map<string, readonly string[]>;
  multiOrigins: ReadonlySet<string>;
};

/** The fewest parsed lists kept: one repo's checkout, with room for a pull's new HEAD beside its old one. */
const PARSED_ENTRIES_MIN = 4;
/** Room past the repos an arc names, for HEADs moving while the old lists are still kept. */
const PARSED_ENTRIES_HEADROOM = 4;
let parsedEntries = PARSED_ENTRIES_MIN;

/**
 * Makes room for one parsed list per repo an arc names, and headroom (5d06abdb's look at #370): with four kept and
 * five or more repos read in turn, every call missed and parsed every checkout again. Grows only, so two arcs naming
 * different numbers of repos never shrink each other's room.
 */
export function makeRoomForRepos(repos: number): void {
  parsedEntries = Math.max(parsedEntries, PARSED_ENTRIES_MIN, Math.min(repos, 100) + PARSED_ENTRIES_HEADROOM);
}
/** The most records the kept lists hold between them (about 1.5 KB each); the oldest lists go first, the newest always stays. */
export const PARSED_RECORDS_MAX = 30_000;
/** Cap on total kept raw file texts across checkouts; past this, oldest raw texts are dropped. */
export const RAW_TEXT_BYTES_MAX = 64 * 1024 * 1024;
const LOCATION_ENTRIES = 64;
/** How long a list kept for a checkout whose HEAD cannot be read is answered again. */
export const UNREADABLE_HEAD_TTL_MS = 30_000;
/** How long a list parsed while the checkout was changing (a pull under way) is answered again. */
export const UNSETTLED_TTL_MS = 5_000;
/** How long the place a checkout was found is tried first. */
export const LOCATION_TTL_MS = 5 * 60_000;

const parsedLists = new Map<string, { parsed: Parsed; until: number; stamp?: string }>();
const parsedFiles = new Map<string, FileCache>();
const locations = new Map<string, { segments: readonly string[]; until: number }>();
const workspaceScans = new Map<string, WorkspaceScan & { until: number }>();
const inFlight = new Map<string, Promise<unknown>>();

/** Puts `value` last (newest) and drops the oldest past `max`. */
function keep<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    map.delete(map.keys().next().value as string);
  }
}

function fresh<V extends { until: number }>(map: Map<string, V>, key: string, now: number): V | undefined {
  const entry = map.get(key);
  if (entry && entry.until <= now) {
    map.delete(key);
    return undefined;
  }
  return entry;
}

export const keptParsedEntry = (key: string, now: number) => fresh(parsedLists, key, now);

export function keptParsed(key: string, now: number, stamp?: string): Parsed | undefined {
  const entry = fresh(parsedLists, key, now);
  if (!entry || entry.stamp !== stamp) {
    return undefined;
  }
  parsedLists.delete(key);
  parsedLists.set(key, entry);
  return entry.parsed;
}

/** Keeps one parsed list per checkout key until `until` (`Infinity` when keyed by HEAD). */
export function keepParsed(key: string, parsed: Parsed, until: number, stamp?: string): void {
  keep(parsedLists, key, { parsed, until, stamp }, parsedEntries);
  while (parsedLists.size > 1 && recordsKept() > PARSED_RECORDS_MAX) {
    parsedLists.delete(parsedLists.keys().next().value as string);
  }
}

function recordsKept(): number {
  let total = 0;
  for (const entry of parsedLists.values()) {
    total += entry.parsed.records.length;
  }
  return total;
}

export function keptFiles(key: string): FileCache | undefined {
  const entry = parsedFiles.get(key);
  if (entry) {
    parsedFiles.delete(key);
    parsedFiles.set(key, entry);
  }
  return entry;
}

export function keepFiles(key: string, cache: FileCache | null): void {
  if (!cache || cache.files.size === 0) {
    parsedFiles.delete(key);
    return;
  }
  keep(parsedFiles, key, cache, parsedEntries);
  let total = [...parsedFiles.values()].reduce((n, c) => n + c.files.size, 0);
  while (parsedFiles.size > 1 && total > PARSED_RECORDS_MAX) {
    const oldest = parsedFiles.keys().next().value as string;
    total -= parsedFiles.get(oldest)?.files.size ?? 0;
    parsedFiles.delete(oldest);
  }
  let rawTotal = [...parsedFiles.values()].reduce((n, c) => n + c.rawBytes, 0);
  for (const entry of parsedFiles.values()) {
    if (rawTotal <= RAW_TEXT_BYTES_MAX) {
      break;
    }
    if (entry.rawBytes > 0) {
      rawTotal -= entry.rawBytes;
      entry.rawBytes = 0;
      for (const file of entry.files.values()) {
        file.rawText = null;
      }
    }
  }
}

export function keptWorkspaceScan(workspaceReal: string, now: number): WorkspaceScan | undefined {
  return fresh(workspaceScans, workspaceReal, now);
}

export function keepWorkspaceScan(workspaceReal: string, scan: WorkspaceScan, until: number): void {
  keep(workspaceScans, workspaceReal, { ...scan, until }, LOCATION_ENTRIES);
}

/** The folder names from a workspace's root to the checkout found there, when found lately. */
export function keptLocation(key: string, now: number): readonly string[] | undefined {
  return fresh(locations, key, now)?.segments;
}

export function keepLocation(key: string, segments: readonly string[] | null, until: number): void {
  if (!segments) {
    locations.delete(key);
    return;
  }
  keep(locations, key, { segments, until }, LOCATION_ENTRIES);
}

export function dropCached(target: string, tree = false, keep?: ReadonlySet<string>): void {
  const prefix = `${target}/`;
  for (const map of [parsedLists, parsedFiles]) {
    for (const key of map.keys()) {
      if ((key === target || (tree && key.startsWith(prefix))) && !keep?.has(key)) {
        map.delete(key);
      }
    }
  }
  if (tree && !keep) {
    workspaceScans.delete(target);
  }
}

/** Runs `work` once for every caller that asks for `key` while it is running; each gets its answer or its failure. */
export function singleFlight<T>(key: string, work: () => Promise<T>, onWait?: () => void): Promise<T> {
  const running = inFlight.get(key) as Promise<T> | undefined;
  if (running) {
    onWait?.();
    return running;
  }
  const started = work().finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, started);
  return started;
}

export const __testing = {
  clear: () => {
    parsedLists.clear();
    parsedFiles.clear();
    locations.clear();
    workspaceScans.clear();
  },
  parsedSize: () => parsedLists.size,
  filesSize: () => parsedFiles.size,
  parsedRecords: recordsKept,
  inFlightSize: () => inFlight.size,
};
