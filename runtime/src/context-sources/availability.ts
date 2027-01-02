/**
 * Whether each registered Fold source's project still exists (#700).
 *
 * The problem this closes: a discovered source whose Fold project was deleted
 * is indistinguishable, from the outside, from one whose project is fine. It
 * is offered as connectable, it links without complaint, and then every
 * `context_search` that includes it carries a raw `Fold API POST
 * /projects/<id>/search failed (404)` strand. Nine of tenant-1a2b3c4e's 55 rows
 * were in that state.
 *
 * The shape of the answer: the state is PERSISTED on the row and maintained by
 * the sweep that already lists every endpoint's projects. Nothing at search
 * time probes Fold -- a reader only reads the column. Re-checking happens when
 * the sweep runs, and a search never triggers one.
 *
 * The classification here is pure. `store.ts` owns the only write.
 */

import { sleepWithAbort } from "../infra/backoff.js";
import { foldEndpointKey } from "../knowledge/fold-instance-endpoints.js";
import { sourceBackendKind } from "./source-backend.js";
import {
  formatFoldUnreachableReason,
  listFoldSources,
  listMissingFoldSources,
  removeStaleMissingFoldSources,
  setFoldSourceAvailability,
  type FoldSource,
  type FoldSourceAvailability,
  type FoldSourceAvailabilityUpdate,
} from "./store.js";

/** How long a row may stay `missing` before the sweep removes it. */
export const FOLD_SOURCE_STALE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How many consecutive unanswered sweeps an endpoint must have before its
 * rows are marked `unreachable` (T-1210).
 *
 * Counts sweeps rather than elapsed time, shared between
 * `reconcileFoldSourceAvailability` and `syncSources` (so a boot-time heal
 * sync plus the boot availability sweep during one outage moment can count as
 * two misses before the first 30 s retry). Rows keep their last persisted
 * state until repeated misses confirm the endpoint is actually down.
 */
export const FOLD_SOURCE_UNREACHABLE_MISS_THRESHOLD = 3;

/**
 * Short-backoff delays (ms) between retries when an availability sweep has one
 * or more unanswered endpoints (T-1210): 30 s, 1 min, 2 min, 5 min.
 */
export const FOLD_SOURCE_AVAILABILITY_RETRY_DELAYS_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000];

/**
 * What one endpoint said when the sweep asked it for its projects.
 *
 * `answered: false` is the whole reason this type exists rather than a bare
 * list: an empty list from a working endpoint and silence from a broken one
 * mean opposite things, and collapsing them is how an outage becomes a
 * deletion.
 */
export type FoldEndpointProjectReading = {
  /** `foldEndpointKey` of the endpoint's URL. */
  endpointKey: string;
  answered: boolean;
  /** Fold project ids the endpoint listed. Empty when it did not answer. */
  projectIds: ReadonlySet<string>;
  /** Fold project slugs the endpoint listed, in the same reading. */
  projectSlugs: ReadonlySet<string>;
  /** Why it did not answer, in words, when it did not. */
  detail?: string;
};

export type FoldSourceAvailabilitySweep = {
  /** Rows whose state changed in this pass. */
  changed: string[];
  /** Rows removed for having been `missing` past the window. */
  removed: string[];
  counts: Record<FoldSourceAvailability, number>;
  /**
   * Rows this pass had nothing to say about: an endpoint it did not read, a
   * captured credential, no ref to look up. They are not in `counts`, so
   * without this the counts silently fail to add up to the table.
   */
  skipped: number;
  /**
   * How many endpoints the pass asked, and how many answered. `total` counts
   * the endpoints it set out to read, so one that produced no reading at all
   * shows as an unanswered endpoint rather than as silence.
   */
  endpoints: { total: number; answered: number };
};

/**
 * The endpoint a source belongs to.
 *
 * A legacy row carries no endpoint of its own and is served by the instance's
 * default Fold client, so it is reconciled against the default endpoint --
 * matching `getClientForSource`, which falls back to the same place.
 */
export function foldSourceEndpointKey(source: FoldSource, defaultEndpointKey: string): string {
  const configured = source.endpointUrl ?? (source.config as { url?: unknown }).url;
  const key = foldEndpointKey(typeof configured === "string" ? configured : null);
  return key || defaultEndpointKey;
}

/**
 * The refs a source can be recognised by in an endpoint's project list.
 *
 * Both, because the search path resolves both: a row whose stored id has gone
 * stale but whose slug still names a live project is searched successfully
 * through the slug (proved on tenant-1a2b3c4e, where such a row returned real
 * 0.81-scored hits). Marking it missing would break a source that works.
 */
function sourceRefs(source: FoldSource): { id: string | null; slug: string | null } {
  const config = source.config as { projectId?: unknown; slug?: unknown };
  const id =
    (typeof source.foldProjectId === "string" && source.foldProjectId.trim()) ||
    (typeof config.projectId === "string" && config.projectId.trim()) ||
    null;
  const slug = (typeof config.slug === "string" && config.slug.trim()) || null;
  return { id: id || null, slug: slug || null };
}

/** Whether a source is searched with a key of its own, in whatever form its config names that key. */
function hasOwnKey(source: FoldSource): boolean {
  return Boolean((source.config as { credentialRef?: unknown }).credentialRef);
}

/**
 * One row's state from one endpoint reading, or `null` when this sweep has
 * nothing to say about it.
 *
 * Null is returned for a source on an endpoint the sweep did not read at all --
 * a Fold this instance does not register, and therefore holds no credential
 * for. Such a row keeps whatever state it had; guessing at one from a reading
 * that never happened is the same mistake as reading an outage as a deletion.
 */
export function classifyFoldSourceAvailability(
  source: FoldSource,
  reading: FoldEndpointProjectReading | undefined,
  options: { markUnreachable?: boolean } = {},
): FoldSourceAvailabilityUpdate | null {
  // A source with its own captured credential is searched with THAT token, so
  // the endpoint token's project list is not evidence about it: Fold scopes
  // `/projects` per credential, and a project this instance's token cannot see
  // is not a project that has gone. Judge a row only when the sweep used the
  // same client the search would. A mark such a row still carries came from
  // that list too, so it is taken back, before the clean-up goes by it.
  if (hasOwnKey(source)) {
    return source.availability === "ok" ? null : { id: source.id, availability: "ok", reason: null };
  }
  if (!reading || sourceBackendKind(source) === "fold-spaces") {
    // A Fold Space is not in any Fold server's project list, so no endpoint
    // reading is evidence about it.
    return null;
  }
  if (!reading.answered) {
    if (options.markUnreachable === false) {
      // Below the consecutive-miss threshold (T-1210): leave the row in its
      // last persisted state so a single transient miss never drops every
      // source on the endpoint from search.
      return null;
    }
    return {
      id: source.id,
      availability: "unreachable",
      reason: formatFoldUnreachableReason(reading.detail),
    };
  }
  const { id, slug } = sourceRefs(source);
  if (!id && !slug) {
    // Nothing to look up. The fan-out already refuses this row by itself, and
    // it is not evidence that anything was deleted.
    return null;
  }
  if ((id && reading.projectIds.has(id)) || (slug && reading.projectSlugs.has(slug))) {
    return { id: source.id, availability: "ok", reason: null };
  }
  return {
    id: source.id,
    availability: "missing",
    reason: `${id ?? slug} is not in the endpoint's project list`,
  };
}

/**
 * Update per-endpoint consecutive unanswered-sweep counts from one pass's
 * readings, and return the endpoint keys that have NOT yet reached the
 * threshold for marking rows `unreachable` (T-1210).
 */
export function recordFoldEndpointAvailabilityReadings(
  missesByEndpoint: Map<string, number>,
  readings: readonly FoldEndpointProjectReading[],
  threshold: number = FOLD_SOURCE_UNREACHABLE_MISS_THRESHOLD,
): Set<string> {
  const deferred = new Set<string>();
  for (const reading of readings) {
    if (reading.answered) {
      missesByEndpoint.delete(reading.endpointKey);
      continue;
    }
    const misses = (missesByEndpoint.get(reading.endpointKey) ?? 0) + 1;
    missesByEndpoint.set(reading.endpointKey, misses);
    if (misses < threshold) {
      deferred.add(reading.endpointKey);
    }
  }
  return deferred;
}

/**
 * Reconcile every source against the readings, then remove the rows that have
 * been missing past the window.
 *
 * Cleanup runs after the write so a row that has just been re-observed as `ok`
 * is never removed on the strength of the state it held a moment earlier.
 */
export function sweepFoldSourceAvailability(
  sources: readonly FoldSource[],
  readings: readonly FoldEndpointProjectReading[],
  options: {
    now?: Date;
    staleWindowMs?: number;
    defaultEndpointKey?: string;
    /** Sources that back a Memory Space or a Workspace. They are marked like
     *  any other row, and never deleted: the binding is the resource's.
     *  Resolved lazily, and only when a row is actually due for removal. */
    protectedSourceIds?: () => ReadonlySet<string>;
    /** How many endpoints the caller set out to read. Defaults to the number
     *  of readings; passing it is how an endpoint that produced no reading at
     *  all (a credential resolution that threw) stays visible in the summary. */
    endpointCount?: number;
    /** Endpoints whose unanswered reading has not yet reached the repeated-miss
     *  threshold (T-1210). Rows on these endpoints keep their last state rather
     *  than flipping to `unreachable`. */
    deferUnreachableEndpoints?: ReadonlySet<string>;
  } = {},
): FoldSourceAvailabilitySweep {
  const now = options.now ?? new Date();
  const byEndpoint = new Map(readings.map((reading) => [reading.endpointKey, reading]));
  const defaultEndpointKey = options.defaultEndpointKey ?? "";
  const updates: FoldSourceAvailabilityUpdate[] = [];
  for (const source of sources) {
    const endpointKey = foldSourceEndpointKey(source, defaultEndpointKey);
    const update = classifyFoldSourceAvailability(source, byEndpoint.get(endpointKey), {
      markUnreachable: !options.deferUnreachableEndpoints?.has(endpointKey),
    });
    if (update) {
      updates.push(update);
    }
  }
  const { changed } = setFoldSourceAvailability(updates, now);
  // Never remove a stale `missing` row on an endpoint that did not answer this
  // pass: we could not verify whether the project came back while the endpoint
  // was unresponsive.
  const unansweredEndpointKeys = new Set(
    readings.filter((reading) => !reading.answered).map((reading) => reading.endpointKey),
  );
  const protectedSourceIds = () => {
    const base = options.protectedSourceIds?.() ?? new Set<string>();
    if (unansweredEndpointKeys.size === 0) {
      return base;
    }
    const merged = new Set(base);
    for (const source of sources) {
      if (unansweredEndpointKeys.has(foldSourceEndpointKey(source, defaultEndpointKey))) {
        merged.add(source.id);
      }
    }
    return merged;
  };
  // Fails closed: a removal that cannot establish which rows back a resource
  // removes nothing. The next sweep tries again, and in the meantime the rows
  // are marked, skipped and visible, which is the whole fix already.
  let removed: string[] = [];
  try {
    removed = removeStaleMissingFoldSources(
      now,
      options.staleWindowMs ?? FOLD_SOURCE_STALE_WINDOW_MS,
      protectedSourceIds,
    );
  } catch {
    removed = [];
  }
  const counts: Record<FoldSourceAvailability, number> = { ok: 0, missing: 0, unreachable: 0 };
  for (const update of updates) {
    counts[update.availability]++;
  }
  return {
    changed,
    removed,
    counts,
    skipped: sources.length - updates.length,
    endpoints: {
      total: options.endpointCount ?? readings.length,
      answered: readings.filter((reading) => reading.answered).length,
    },
  };
}

/**
 * The one line the sweep logs. Always, on every run.
 *
 * A quiet run used to log nothing, which made a sweep that had silently
 * stopped running indistinguishable from a healthy one -- exactly the reading
 * this whole surface exists to prevent, turned on the sweep itself (F4,
 * 0.3.187). So the counts, the endpoints and `changed 0` are unconditional,
 * and only the per-source ids are held back until something moves.
 */
export function describeFoldSourceAvailabilitySweep(sweep: FoldSourceAvailabilitySweep): string {
  const parts = [
    `[fold-sources] availability: ${sweep.counts.ok} ok, ${sweep.counts.missing} missing, ` +
      `${sweep.counts.unreachable} unreachable, ${sweep.skipped} skipped`,
    `endpoints ${sweep.endpoints.answered}/${sweep.endpoints.total} answered`,
  ];
  parts.push(sweep.changed.length > 0 ? `changed ${sweep.changed.length} (${sweep.changed.join(", ")})` : "changed 0");
  if (sweep.removed.length > 0) {
    parts.push(`removed ${sweep.removed.length} stale (${sweep.removed.join(", ")})`);
  }
  return parts.join("; ");
}

/**
 * Fold answered "Project not found" (404) for `projectId` on the endpoint at
 * `endpointUrl`, outside a sweep (the workspace watcher's catch-up reindex):
 * mark the sources for that project on that endpoint `missing`, so the state
 * is shown at once rather than at the next sweep. Rows on another endpoint, a
 * Fold Space and a row searched with its own credential are left alone, by the
 * same rules as `classifyFoldSourceAvailability`: this answer is not evidence
 * about them. The next sweep re-reads the project list and corrects the row
 * either way. Returns the ids whose state changed.
 */
export function markFoldProjectSourcesMissing(
  projectId: string,
  endpointUrl: string,
  now: Date = new Date(),
): string[] {
  const endpointKey = foldEndpointKey(endpointUrl);
  if (!projectId || !endpointKey) {
    return [];
  }
  const updates: FoldSourceAvailabilityUpdate[] = [];
  for (const source of listFoldSources()) {
    if (
      sourceRefs(source).id !== projectId ||
      foldSourceEndpointKey(source, endpointKey) !== endpointKey ||
      sourceBackendKind(source) === "fold-spaces" ||
      hasOwnKey(source)
    ) {
      continue;
    }
    updates.push({ id: source.id, availability: "missing", reason: `${projectId} was not found on its Fold (404)` });
  }
  return setFoldSourceAvailability(updates, now).changed;
}

/** Every row an operator-facing removal would delete right now. */
export function listRemovableFoldSources(protectedSourceIds?: ReadonlySet<string>): FoldSource[] {
  return listMissingFoldSources(protectedSourceIds);
}

export type FoldSourceAvailabilitySweepWithLine = FoldSourceAvailabilitySweep & { line: string };

export type RetryFoldSourceAvailabilityOptions = {
  /** Performs one availability sweep. */
  run: () => Promise<FoldSourceAvailabilitySweepWithLine>;
  /**
   * The sweep that already ran before starting retries. When all its endpoints
   * answered, no retry is scheduled and this returns immediately. Omit when
   * the initial sweep threw.
   */
  initialSweep?: FoldSourceAvailabilitySweep;
  /** Backoff delays between retries (ms). Defaults to 30 s, 1 min, 2 min, 5 min. */
  retryDelaysMs?: readonly number[];
  /** Cancels pending sleeps when the gateway closes or reloads. */
  signal?: AbortSignal;
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void };
  /** Injectable sleep for tests; defaults to `sleepWithAbort`. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

function hasUnansweredEndpoints(sweep: FoldSourceAvailabilitySweep): boolean {
  return sweep.endpoints.answered < sweep.endpoints.total;
}

function formatRetryDelay(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) {
    return `${ms / 60_000}m`;
  }
  if (ms >= 1_000 && ms % 1_000 === 0) {
    return `${ms / 1_000}s`;
  }
  return `${ms}ms`;
}

function unansweredSummary(sweep: FoldSourceAvailabilitySweep): string {
  const unanswered = Math.max(0, sweep.endpoints.total - sweep.endpoints.answered);
  return `${unanswered}/${sweep.endpoints.total} endpoint${sweep.endpoints.total === 1 ? "" : "s"} did not answer`;
}

/**
 * Retry an availability sweep with short backoff whenever an endpoint failed
 * to answer (or the initial sweep threw), stopping as soon as every endpoint
 * answers, retries are exhausted, or `signal` aborts (T-1210).
 */
export async function retryFoldSourceAvailability(
  options: RetryFoldSourceAvailabilityOptions,
): Promise<{ attempts: number; lastSweep: FoldSourceAvailabilitySweepWithLine | null; settled: boolean }> {
  const {
    run,
    initialSweep,
    retryDelaysMs = FOLD_SOURCE_AVAILABILITY_RETRY_DELAYS_MS,
    signal,
    logger,
    sleep = sleepWithAbort,
  } = options;
  if (initialSweep && !hasUnansweredEndpoints(initialSweep)) {
    return { attempts: 0, lastSweep: null, settled: true };
  }
  let lastSweep: FoldSourceAvailabilitySweepWithLine | null = null;
  let lastReason = initialSweep ? unansweredSummary(initialSweep) : "sweep failed";
  let attempts = 0;

  for (const delayMs of retryDelaysMs) {
    signal?.throwIfAborted();
    attempts += 1;
    logger?.info?.(
      `[fold-sources] availability: ${lastReason}; retrying in ${formatRetryDelay(delayMs)} (${attempts}/${retryDelaysMs.length})`,
    );
    await sleep(delayMs, signal);
    signal?.throwIfAborted();
    try {
      lastSweep = await run();
      logger?.info?.(lastSweep.line);
      if (!hasUnansweredEndpoints(lastSweep)) {
        return { attempts, lastSweep, settled: true };
      }
      lastReason = unansweredSummary(lastSweep);
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      lastReason = "sweep failed";
      logger?.warn?.(
        `[fold-sources] availability retry ${attempts}/${retryDelaysMs.length} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  logger?.warn?.(`[fold-sources] availability: ${lastReason} after ${retryDelaysMs.length} retries`);
  return { attempts, lastSweep, settled: false };
}
