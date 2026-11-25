/**
 * What `arc.records.list` keeps between calls, so that a call does not search
 * a workspace and reparse thousands of files again, and so that calls that
 * overlap do the work once:
 *
 * - the parsed list of a checkout, by its path, HEAD sha and the set of stored
 *   secrets it was masked for; four at most, since a project has one record
 *   repo or two. A checkout whose HEAD cannot be read is kept for a short time
 *   instead, so it is not reparsed on every call;
 * - where the checkout was found in a workspace, for a minute, so the next
 *   call opens it directly (and proves it is still the checkout) rather than
 *   searching the workspace's folders again;
 * - the work in flight, by the same key, so two tabs or ten calls on a cold
 *   cache share one search and one parse.
 *
 * Values only: nothing held open is kept here. Time comes in as a parameter.
 */

import type { ParsedRecord } from "./parse.js";

export type Parsed = { records: ParsedRecord[]; truncated: boolean };

const PARSED_ENTRIES = 4;
const LOCATION_ENTRIES = 16;
/** How long a list kept for a checkout whose HEAD cannot be read is answered again. */
export const UNREADABLE_HEAD_TTL_MS = 30_000;
/** How long the place a checkout was found is tried first. */
export const LOCATION_TTL_MS = 60_000;

const parsedLists = new Map<string, { parsed: Parsed; until: number }>();
const locations = new Map<string, { segments: readonly string[]; until: number }>();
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

export function keptParsed(key: string, now: number): Parsed | undefined {
  return fresh(parsedLists, key, now)?.parsed;
}

/** Keeps a parsed list until `until` (`Infinity` for a list keyed by HEAD, which changes when the list can). */
export function keepParsed(key: string, parsed: Parsed, until: number): void {
  keep(parsedLists, key, { parsed, until }, PARSED_ENTRIES);
}

/** The folder names from a workspace's root to the checkout found there, when found lately. */
export function keptLocation(key: string, now: number): readonly string[] | undefined {
  return fresh(locations, key, now)?.segments;
}

export function keepLocation(key: string, segments: readonly string[], until: number): void {
  keep(locations, key, { segments, until }, LOCATION_ENTRIES);
}

/** Runs `work` once for every caller that asks for `key` while it is running; each gets its answer or its failure. */
export function singleFlight<T>(key: string, work: () => Promise<T>): Promise<T> {
  const running = inFlight.get(key) as Promise<T> | undefined;
  if (running) {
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
    locations.clear();
  },
  parsedSize: () => parsedLists.size,
  inFlightSize: () => inFlight.size,
};
