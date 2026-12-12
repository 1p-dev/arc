/**
 * Every planned source, every angle, in parallel, each inside its own
 * deadline, and one outcome each: hits, nothing found, not searched or failed.
 *
 * The settle loop the fan-out always ran, moved: what separates the three
 * honest answers -- ran and matched nothing, never ran, failed -- which #676
 * had collapsed into one silent absence.
 */

import { withTimeout } from "../../infra/timeout.js";
import { describeStrandFailure } from "../context-search-shared.js";
import type { FanOutBucket, PlannedSource, SearchSource, SourceHit, SourceQuery, TimedOutSource } from "./types.js";

export type SourceRun = {
  /** One per angle, in angle order. */
  buckets: FanOutBucket[];
  /** Sources that answered in at least one angle. */
  strandRan: Set<string>;
  /** Sources that answered with rows in at least one angle. */
  strandReturnedRows: Set<string>;
  /** Sources whose search failed or refused, once per angle, in fan-out order. */
  rejectedLabels: string[];
  /** Sources that timed out or were shed for capacity without answering in any angle. */
  timedOutSources: TimedOutSource[];
  /** First failure reason per source id for strands that never answered. */
  failedReasons: Map<string, string>;
  backpressureSkips: number;
};

/** Whether this angle carries what the source needs to be asked. */
function angleServes(source: SearchSource, angle: SourceQuery): boolean {
  if (source.needs === "query") {
    return !!angle.query;
  }
  if (source.needs === "keywords") {
    return !!angle.keywords;
  }
  return !!angle.query || !!angle.keywords;
}

export async function runPlannedSources(planned: readonly PlannedSource[], angles: readonly SourceQuery[]) {
  // Each angle keeps its own results, so both framings get a fair chance to
  // surface; the answers merge them afterwards.
  const buckets: FanOutBucket[] = angles.map(({ query, keywords }) => ({ query, keywords, results: [], errors: [] }));
  const searches: Array<{ angle: number; source: SearchSource; promise: Promise<SourceHit[]> }> = [];
  angles.forEach((angle, index) => {
    if (!angle.query && !angle.keywords) {
      return;
    }
    for (const { source, limit } of planned) {
      if (angleServes(source, angle)) {
        searches.push({ angle: index, source, promise: source.search(angle, limit) });
      }
    }
  });

  // A gated (remote) source enforces its own deadline from admission; only an
  // in-process source gets the wall-clock race, which stops waiting only: an
  // in-process search is already running and takes no signal.
  const settled = await Promise.allSettled(
    searches.map(({ promise, source }) =>
      source.gated
        ? promise
        : withTimeout(() => promise, { timeoutMs: source.deadlineMs, label: `search ${source.ref}` }),
    ),
  );

  const run: SourceRun = {
    buckets,
    strandRan: new Set(),
    strandReturnedRows: new Set(),
    rejectedLabels: [],
    timedOutSources: [],
    failedReasons: new Map(),
    backpressureSkips: 0,
  };
  const timedOutBySourceId = new Map<string, TimedOutSource>();
  settled.forEach((outcome, index) => {
    const { angle, source } = searches[index];
    if (outcome.status === "fulfilled") {
      run.strandRan.add(source.ref);
      if (outcome.value.length > 0) {
        run.strandReturnedRows.add(source.ref);
      }
      buckets[angle].results.push(...outcome.value.map((hit) => ({ ...hit, bucket: source.bucket })));
      return;
    }
    run.rejectedLabels.push(source.ref);
    const errorName = (outcome.reason as { name?: unknown } | null | undefined)?.name;
    if (errorName === "GateSkippedError") {
      run.backpressureSkips++;
      if (!timedOutBySourceId.has(source.ref)) {
        timedOutBySourceId.set(source.ref, {
          sourceId: source.ref,
          shownAs: source.shownAs ?? source.ref,
          reason: "backpressure",
          deadlineMs: source.deadlineMs,
        });
      }
    } else if (errorName === "TimeoutError" || errorName === "GateTimeoutError") {
      if (!timedOutBySourceId.has(source.ref)) {
        timedOutBySourceId.set(source.ref, {
          sourceId: source.ref,
          shownAs: source.shownAs ?? source.ref,
          reason: "timeout",
          deadlineMs: source.deadlineMs,
        });
      }
    }
    const described = describeStrandFailure(source.shownAs ?? source.ref, outcome.reason, source.deadlineMs);
    if (!run.failedReasons.has(source.ref)) {
      const stripped = described.replace(/^\[[^\]]+\]\s*/, "");
      run.failedReasons.set(source.ref, stripped);
    }
    buckets[angle].errors.push(described);
  });
  for (const [sourceId, entry] of timedOutBySourceId) {
    if (!run.strandRan.has(sourceId)) {
      run.timedOutSources.push(entry);
    }
  }
  return run;
}
