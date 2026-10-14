/**
 * The periodic pass that asks every Fold source what it could not index, fills
 * the cache in `fold-unindexed.ts`, and says one thing in chat when a count
 * rises.
 *
 * There was no periodic Fold health poll here before: health was read on
 * demand, by a page that was open or a tool that was called, which is exactly
 * why nobody learned about 18 unindexed files until somebody went looking. This
 * is the smallest standing pass that closes that, and its budget is deliberate
 * (operator, 2026-09-12):
 *
 * - ONE timer for the whole gateway, not one per source. Fifteen minutes by
 *   default, jittered, and `fold.healthSweepMinutes` (or
 *   `PLAYER_ONE_FOLD_HEALTH_SWEEP_MINUTES`) lengthens or disables it.
 * - The fewest calls that answer the question. Whether a server carries the
 *   fold#44 report is a property of the ENDPOINT, so it is probed once per pass
 *   and every other project on that endpoint skips straight to its fallback.
 *   Per-file failures come from ONE `/status/jobs` read for the whole pass
 *   rather than one per project.
 * - A pass is skipped whole when nothing is configured, when there are no
 *   sources, when a pass is already in flight, or when the last pass failed
 *   less than an interval ago.
 * - Nothing else may call Fold for this. Every consumer -- the RPCs, the
 *   `fold_status` tool, the UI -- reads the cache, page loads included.
 */

import { createHash } from "node:crypto";
import type { PlayerOneConfig } from "../config/types.js";
import { runPeriodicTask } from "../infra/periodic-tasks.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { FoldClient, FoldJobInfo } from "./fold-client.js";
import { isFoldConfigured, resolveFoldHealthSweepMinutes } from "./fold-endpoint-url.js";
import { getFoldRuntimeService, mapFoldRuntimeWithConcurrency } from "./fold-runtime/service.js";
import {
  FOLD_UNINDEXED_NOTICE_SOURCE_CAP,
  foldUnindexedNoticeText,
  readFoldUnindexedNoticeState,
  shouldNoticeFoldUnindexed,
  writeFoldUnindexedNoticeState,
  type FoldUnindexedNoticeState,
} from "./fold-unindexed-notice.js";
import {
  buildFoldUnindexedBlockFromReport,
  buildFoldUnindexedBlockFromStats,
  noteFoldUnindexedSweepFailed,
  writeFoldUnindexedEntries,
  type FoldUnindexedBlock,
  type FoldUnindexedEntry,
} from "./fold-unindexed.js";

const log = createSubsystemLogger("fold-unindexed");

/** Fifteen minutes, the operator's number. Ninety-six passes a day. */
export const FOLD_UNINDEXED_SWEEP_DEFAULT_MINUTES = 15;
/** Never shorter than this, whatever the config says: a typo must not become a hot loop. */
export const FOLD_UNINDEXED_SWEEP_FLOOR_MS = 60_000;
/** Plus or minus this share of the interval, so a fleet of tenants does not sweep in step. */
export const FOLD_UNINDEXED_SWEEP_JITTER = 0.2;
/**
 * The first pass runs this long after boot -- late enough that the Fold sidecar
 * is up (routinely 20 to 30 seconds behind the runtime) and the boot heal has
 * had the loop, early enough that an operator opening the Memories page a
 * couple of minutes in finds the strip already filled.
 */
export const FOLD_UNINDEXED_SWEEP_BOOT_DELAY_MS = 120_000;
/**
 * Unindexed files fetched per source, and Fold's own server-side maximum.
 *
 * One page is enough to classify all but a pathological project, and the report
 * carries the complete per-reason breakdown separately, so a longer list would
 * only sharpen the transient split. Asking for more is pointless: 0.5.57 clamps
 * `files_limit` to 200.
 */
const FOLD_UNINDEXED_PAGE_LIMIT = 200;
/** Recent jobs read once for the whole pass, to find each project's last failure count. */
const FOLD_UNINDEXED_JOBS_LIMIT = 50;
/** Kinder than the on-demand fan-out (4): nothing here is waiting on the answer. */
const FOLD_UNINDEXED_SWEEP_CONCURRENCY = 2;

export type FoldUnindexedSweepResult = {
  ran: boolean;
  reason?: "not_configured" | "no_sources" | "in_flight" | "recent_failure" | "disabled";
  sources: number;
  /** Sources whose block came from the fold#44 report rather than stats + status. */
  withReport: number;
  unreadable: number;
  noticed: string[];
  calls: number;
  line: string;
};

export function resolveFoldUnindexedSweepIntervalMs(): number | null {
  const minutes = resolveFoldHealthSweepMinutes();
  if (minutes === 0) {
    return null;
  }
  const chosen = minutes ?? FOLD_UNINDEXED_SWEEP_DEFAULT_MINUTES;
  return Math.max(FOLD_UNINDEXED_SWEEP_FLOOR_MS, Math.round(chosen * 60_000));
}

/** The interval with jitter applied, for the next tick. */
export function jitterFoldUnindexedInterval(intervalMs: number, random: () => number = Math.random): number {
  const spread = intervalMs * FOLD_UNINDEXED_SWEEP_JITTER;
  return Math.max(FOLD_UNINDEXED_SWEEP_FLOOR_MS, Math.round(intervalMs - spread + random() * spread * 2));
}

/**
 * The last completed index job per project, from one read of the job list.
 *
 * A project whose last job is older than the window reads as null rather than
 * as zero failures: "we did not look back far enough" and "nothing failed" are
 * different answers and only one of them is safe to show.
 */
export function indexFoldJobsByProject(jobs: readonly FoldJobInfo[]): Map<string, FoldJobInfo> {
  const byProject = new Map<string, FoldJobInfo>();
  for (const job of jobs) {
    const projectId = job.project_id?.trim();
    // Newest first, so the first row seen for a project is its latest job. A
    // search or token-usage job carries no `failed_items` about the index, so
    // only indexing work is eligible to be a project's answer here.
    if (!projectId || byProject.has(projectId) || !/index|reindex|sync/iu.test(job.job_type ?? "")) {
      continue;
    }
    byProject.set(projectId, job);
  }
  return byProject;
}

type SweepTarget = {
  runtimeId: string;
  project: { id: string; slug: string | null; name: string };
  client: FoldClient;
  endpointKey: string;
  /** A digest of the token behind `client`, never the token. */
  credentialKey: string;
};

/**
 * Read one source's block from stats + status, the shape every Fold in the
 * fleet answers today. Null when the server said nothing usable at all: a
 * source that could not be read must not be cached as a source with nothing
 * wrong.
 */
async function readFallbackBlock(params: {
  target: SweepTarget;
  lastJob: FoldJobInfo | null;
  countCall: () => void;
  checkedAt: string;
}): Promise<FoldUnindexedBlock | null> {
  const { target, countCall, checkedAt } = params;
  countCall();
  countCall();
  const [stats, status] = await Promise.all([
    target.client.getProjectStats(target.project.id).catch(() => null),
    target.client.getProjectStatus(target.project.id).catch(() => null),
  ]);
  if (!stats && !status) {
    return null;
  }
  return buildFoldUnindexedBlockFromStats({
    projectName: target.project.name,
    stats,
    status,
    lastJob: params.lastJob,
    checkedAt,
  });
}

/** Read one source's block from the fold#44 report. Null when the read failed. */
async function readReportBlock(params: {
  target: SweepTarget;
  countCall: () => void;
  checkedAt: string;
}): Promise<FoldUnindexedBlock | null> {
  const { target, countCall, checkedAt } = params;
  countCall();
  const reading = await target.client.getProjectIndexHealth(target.project.id, {
    offset: 0,
    limit: FOLD_UNINDEXED_PAGE_LIMIT,
  });
  if (!reading.supported) {
    return null;
  }
  return buildFoldUnindexedBlockFromReport({
    projectName: target.project.name,
    report: reading.report,
    checkedAt,
  });
}

export type FoldUnindexedNoticeDelivery = (params: {
  /** Every source that rose in this pass, biggest first. Never empty. */
  entries: readonly FoldUnindexedEntry[];
  text: string;
}) => Promise<void> | void;

/**
 * Write the pass's ONE notice into the operator's main chat as a PASSIVE line.
 *
 * It used to arrive through `deliverSystemSessionInput`, which queues a typed
 * TURN. Measured on mai (2026-09-12): every notice woke the main chat into a
 * tool-free turn, the agent answered "No tools again this turn, so I still
 * can't look at any of it ... nine consecutive turns", and the runtime logged
 * `[diagnostic] steer batch failed ... reason=no_active_run` beside each one.
 * The reader of this notice is the OPERATOR, not the model: a background sweep
 * is not a reason to start a turn, and the offer it ends with ("Say 'prepare
 * them'") is one only a person can take up.
 *
 * So it is an `appendSystemEntryInSessionLane`, the same passive append
 * `sidekick-mode-changed` uses (dev-skills/system-entry-turns: "Use
 * appendSystemEntry for passive transcript events"). The line is durable, the
 * chat renders it, and the agent reads it in context on the operator's NEXT
 * turn -- which has ordinary tools, so "prepare them" still works. The session
 * lane is what keeps it behind any run already writing that transcript.
 *
 * The idempotency and rollup keys are unchanged, so a pass redelivered after a
 * restart is still discarded and a later notice still supersedes the earlier
 * one in model context. A refused append THROWS: the caller records nothing it
 * could not deliver, and the next pass says the whole set again.
 *
 * The imports stay dynamic so the sweep's module graph does not carry the
 * config loader and the gateway's session writer for every reader of it.
 */
export const deliverFoldUnindexedNoticePassively: FoldUnindexedNoticeDelivery = async ({ entries, text }) => {
  const [{ appendSystemEntryInSessionLane }, { buildAgentMainSessionKey }, { resolveDefaultAgentId }, { loadConfig }] =
    await Promise.all([
      import("../gateway/system-entry.js"),
      import("../routing/session-key.js"),
      import("../agents/agent-scope.js"),
      import("../config/io.js"),
    ]);
  let cfg: PlayerOneConfig = {};
  try {
    cfg = loadConfig();
  } catch {
    cfg = {};
  }
  const sessionKey = buildAgentMainSessionKey({ agentId: resolveDefaultAgentId(cfg) });
  const result = await appendSystemEntryInSessionLane({
    sessionKey,
    type: "fold-unindexed",
    text,
    severity: "warn",
    // One rollup key for the whole surface, not one per source: a later pass
    // supersedes the earlier notice rather than stacking beside it.
    rollupKey: "fold-unindexed",
    modelContextLimit: 1,
    // Keyed on the exact set of sources and counts, so the same pass rewritten
    // after a restart is discarded by the transcript rather than said twice.
    idempotencyKey: `fold-unindexed:${createHash("sha256")
      .update(entries.map((entry) => `${entry.runtimeId}:${entry.block.actionable}`).join("|"))
      .digest("hex")
      .slice(0, 16)}`,
    data: {
      source: "fold-unindexed-sweep",
      sources: entries.map((entry) => ({
        runtime_id: entry.runtimeId,
        project: entry.project.slug ?? entry.project.id,
        name: entry.project.name,
        unindexed: entry.block.actionable,
      })),
    },
  });
  if (!result.ok) {
    throw new Error(result.error ?? "the fold notice could not be written to the operator's chat");
  }
};

export type FoldUnindexedSweepDeps = {
  deliver?: FoldUnindexedNoticeDelivery | null;
  readNotices?: () => FoldUnindexedNoticeState;
  writeNotices?: (state: FoldUnindexedNoticeState) => void;
  now?: () => number;
};

/**
 * One pass. Unguarded: the guards live in `maybeRunFoldUnindexedSweep` so a
 * test can drive the pass directly.
 */
export async function runFoldUnindexedSweep(deps: FoldUnindexedSweepDeps = {}): Promise<FoldUnindexedSweepResult> {
  const now = deps.now ?? Date.now;
  const checkedAt = new Date(now()).toISOString();
  if (!isFoldConfigured()) {
    return {
      ran: false,
      reason: "not_configured",
      sources: 0,
      withReport: 0,
      unreadable: 0,
      noticed: [],
      calls: 0,
      line: "[fold-unindexed] skipped: fold is not configured",
    };
  }
  let calls = 0;
  const countCall = () => {
    calls += 1;
  };

  // The inventory is the instance's own list of Fold indexes, already
  // deduplicated across memory systems, workspaces, context sources and
  // projects, and already cached for a few seconds. The catalogue leg costs one
  // paged `GET /projects` per endpoint and is the pass's only overhead beyond
  // the per-source reads.
  const targets: SweepTarget[] = (await getFoldRuntimeService().sweepTargets()).map((target) => ({
    runtimeId: target.runtime_id,
    project: target.project,
    client: target.client,
    endpointKey: target.endpointKey,
    credentialKey: target.credentialKey ?? "none",
  }));
  if (targets.length === 0) {
    // Nothing to read. The cache is emptied rather than left stale: a source
    // that has gone must not keep a warning strip alive behind it.
    writeFoldUnindexedEntries([], now());
    return {
      ran: true,
      reason: "no_sources",
      sources: 0,
      withReport: 0,
      unreadable: 0,
      noticed: [],
      calls: 0,
      line: "[fold-unindexed] no fold sources",
    };
  }

  // One jobs read for the whole pass, not one per project.
  let jobsByProject = new Map<string, FoldJobInfo>();
  try {
    countCall();
    const page = await targets[0].client.listJobs({ limit: FOLD_UNINDEXED_JOBS_LIMIT });
    jobsByProject = indexFoldJobsByProject(page.jobs);
  } catch {
    // No job list: per-file failure counts read as unknown this pass.
  }

  // Whether a server carries the fold#44 report is a property of the ENDPOINT,
  // so it is asked ONCE per endpoint per pass, BEFORE the fan-out. Probing
  // inside the fan-out would race: two workers starting together both ask
  // before either has an answer to share, which is how "one call per pass"
  // quietly becomes one per concurrent worker.
  //
  // The group is per endpoint AND per CREDENTIAL, because Fold answers 404 both
  // for a route it does not serve and for a project this token cannot see, and
  // `getProjectIndexHealth` reads both as `route_missing`. On mai (2026-09-12)
  // that cost three sources their report: they are carried on a second Fold
  // token, the probe was made with a credential that cannot see them, and the
  // sweep line read `84 with fold#44 report` out of 87. One probe per view of
  // an endpoint is still one probe per pass for an instance with one token.
  const byEndpoint = new Map<string, SweepTarget[]>();
  for (const target of targets) {
    const key = `${target.endpointKey}\u0000${target.credentialKey}`;
    const group = byEndpoint.get(key) ?? [];
    group.push(target);
    byEndpoint.set(key, group);
  }
  const blocksByRuntimeId = new Map<string, FoldUnindexedBlock | null>();
  await mapFoldRuntimeWithConcurrency([...byEndpoint.values()], FOLD_UNINDEXED_SWEEP_CONCURRENCY, async (group) => {
    const [first, ...rest] = group;
    let supported = false;
    let firstBlock: FoldUnindexedBlock | null = null;
    try {
      firstBlock = await readReportBlock({ target: first, countCall, checkedAt });
      supported = firstBlock !== null;
    } catch (error) {
      // A failed probe says nothing about whether the report exists. The pass
      // falls back for this endpoint rather than assuming either way; the next
      // pass asks again.
      log.debug?.(
        `[${first.project.name}] health report probe failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const readOne = async (target: SweepTarget): Promise<FoldUnindexedBlock | null> => {
      try {
        if (supported) {
          return await readReportBlock({ target, countCall, checkedAt });
        }
        return await readFallbackBlock({
          target,
          lastJob: jobsByProject.get(target.project.id) ?? null,
          countCall,
          checkedAt,
        });
      } catch {
        return null;
      }
    };
    blocksByRuntimeId.set(
      first.runtimeId,
      firstBlock ??
        (await readFallbackBlock({
          target: first,
          lastJob: jobsByProject.get(first.project.id) ?? null,
          countCall,
          checkedAt,
        }).catch(() => null)),
    );
    await mapFoldRuntimeWithConcurrency(rest, FOLD_UNINDEXED_SWEEP_CONCURRENCY, async (target) => {
      blocksByRuntimeId.set(target.runtimeId, await readOne(target));
    });
  });
  const blocks = targets.map((target) => blocksByRuntimeId.get(target.runtimeId) ?? null);

  const entries: FoldUnindexedEntry[] = [];
  let unreadable = 0;
  let withReport = 0;
  for (const [index, block] of blocks.entries()) {
    if (!block) {
      unreadable += 1;
      continue;
    }
    if (block.source === "health_report") {
      withReport += 1;
    }
    entries.push({ runtimeId: targets[index].runtimeId, project: targets[index].project, block });
  }
  writeFoldUnindexedEntries(entries, now());

  const noticed = await deliverFoldUnindexedNotices(entries, deps);
  const retrying = entries.filter((entry) => entry.block.retrying > 0).length;
  const line =
    `[fold-unindexed] ${entries.length} source(s), ${withReport} with fold#44 report, ` +
    `${entries.filter((entry) => entry.block.actionable > 0).length} with unindexed files, ` +
    (retrying > 0 ? `${retrying} with files fold is retrying, ` : "") +
    `${unreadable} unreadable, ${calls} fold call(s)` +
    (noticed.length > 0 ? `, one notice covering ${noticed.length} source(s)` : "");
  return { ran: true, sources: entries.length, withReport, unreadable, noticed, calls, line };
}

/**
 * Decide which sources rose, then say it ONCE.
 *
 * The rise rule and the persisted counts are per source and unchanged: a source
 * notices when its actionable count is higher than the number the operator was
 * last told, and a count that fell is recorded silently so the next rise is
 * measured from where they actually are. What changed is the delivery -- all of
 * a pass's risers ride one line.
 */
async function deliverFoldUnindexedNotices(
  entries: readonly FoldUnindexedEntry[],
  deps: FoldUnindexedSweepDeps,
): Promise<string[]> {
  const deliver = deps.deliver === null ? null : (deps.deliver ?? deliverFoldUnindexedNoticePassively);
  if (!deliver) {
    return [];
  }
  const read = deps.readNotices ?? readFoldUnindexedNoticeState;
  const write = deps.writeNotices ?? writeFoldUnindexedNoticeState;
  const state = read();
  const risers: FoldUnindexedEntry[] = [];
  let changed = false;
  for (const entry of entries) {
    const previous = state.sources[entry.runtimeId]?.count ?? null;
    const current = entry.block.actionable;
    if (shouldNoticeFoldUnindexed({ previous, current })) {
      risers.push(entry);
      continue;
    }
    // A count that FELL is still recorded, so the next rise is measured from
    // where the operator actually is rather than from the old high-water mark.
    if (previous !== null && current !== previous) {
      state.sources[entry.runtimeId] = { count: current, noticedAt: entry.block.checkedAt };
      changed = true;
    }
  }
  if (risers.length === 0) {
    if (changed) {
      write(state);
    }
    return [];
  }

  risers.sort((left, right) => right.block.actionable - left.block.actionable);
  const named = risers.slice(0, FOLD_UNINDEXED_NOTICE_SOURCE_CAP);
  const text = foldUnindexedNoticeText(
    named.map((entry) => entry.block.summary),
    risers.length - named.length,
  );
  try {
    await deliver({ entries: risers, text });
  } catch (error) {
    // An undelivered notice records NOTHING, so the next pass tries the whole
    // set again rather than losing the sources it had already accounted for.
    log.warn(`notice delivery failed: ${error instanceof Error ? error.message : String(error)}`);
    if (changed) {
      write(state);
    }
    return [];
  }
  for (const entry of risers) {
    state.sources[entry.runtimeId] = { count: entry.block.actionable, noticedAt: entry.block.checkedAt };
  }
  write(state);
  return risers.map((entry) => entry.runtimeId);
}

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

type SchedulerState = {
  inFlight: boolean;
  lastFailedAt: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  stopped: boolean;
};

const scheduler: SchedulerState = { inFlight: false, lastFailedAt: null, timer: null, stopped: false };

/**
 * Run a pass unless one of the four skip rules applies.
 *
 * This is what the timer calls, and what anything observing a Fold job finish
 * should call: the guards make an extra trigger cheap rather than dangerous.
 */
export async function maybeRunFoldUnindexedSweep(deps: FoldUnindexedSweepDeps = {}): Promise<FoldUnindexedSweepResult> {
  const now = deps.now ?? Date.now;
  const skipped = (reason: FoldUnindexedSweepResult["reason"], line: string): FoldUnindexedSweepResult => ({
    ran: false,
    reason,
    sources: 0,
    withReport: 0,
    unreadable: 0,
    noticed: [],
    calls: 0,
    line,
  });
  const intervalMs = resolveFoldUnindexedSweepIntervalMs();
  if (intervalMs === null) {
    return skipped("disabled", "[fold-unindexed] skipped: disabled by configuration");
  }
  if (scheduler.inFlight) {
    return skipped("in_flight", "[fold-unindexed] skipped: a pass is already running");
  }
  if (scheduler.lastFailedAt !== null && now() - scheduler.lastFailedAt < intervalMs) {
    return skipped("recent_failure", "[fold-unindexed] skipped: the last pass failed less than an interval ago");
  }
  scheduler.inFlight = true;
  try {
    const result = await runFoldUnindexedSweep(deps);
    scheduler.lastFailedAt = null;
    return result;
  } catch (error) {
    scheduler.lastFailedAt = now();
    noteFoldUnindexedSweepFailed(now());
    throw error;
  } finally {
    scheduler.inFlight = false;
  }
}

/**
 * Start the gateway's one unindexed sweep.
 *
 * A self-rescheduling timeout rather than `setInterval`, because the period
 * carries jitter and changes between ticks; `runPeriodicTask` is the seam that
 * keeps the tick named in the loop-holder line either way. Returns a stop
 * function, or null when the operator has turned the sweep off.
 */
export function startFoldUnindexedSweep(
  deps: FoldUnindexedSweepDeps & { random?: () => number } = {},
): (() => void) | null {
  const intervalMs = resolveFoldUnindexedSweepIntervalMs();
  if (intervalMs === null) {
    log.info("sweep disabled by configuration");
    return null;
  }
  scheduler.stopped = false;
  const random = deps.random ?? Math.random;

  const schedule = (delayMs: number) => {
    if (scheduler.stopped) {
      return;
    }
    scheduler.timer = setTimeout(() => {
      void runPeriodicTask(
        "fold-unindexed-sweep",
        async () => {
          const result = await maybeRunFoldUnindexedSweep(deps);
          if (result.ran || result.reason !== "in_flight") {
            log.info(result.line);
          }
        },
        (error) => log.warn(`sweep failed: ${error instanceof Error ? error.message : String(error)}`),
      ).finally(() => schedule(jitterFoldUnindexedInterval(intervalMs, random)));
    }, delayMs);
    scheduler.timer.unref?.();
  };

  schedule(FOLD_UNINDEXED_SWEEP_BOOT_DELAY_MS);
  log.info(
    `sweep started (every ${Math.round(intervalMs / 60_000)} min, first pass in ${Math.round(FOLD_UNINDEXED_SWEEP_BOOT_DELAY_MS / 1000)}s)`,
  );
  return () => {
    scheduler.stopped = true;
    if (scheduler.timer) {
      clearTimeout(scheduler.timer);
      scheduler.timer = null;
    }
  };
}

export function resetFoldUnindexedSchedulerForTests(): void {
  scheduler.stopped = true;
  if (scheduler.timer) {
    clearTimeout(scheduler.timer);
  }
  scheduler.inFlight = false;
  scheduler.lastFailedAt = null;
  scheduler.timer = null;
  scheduler.stopped = false;
}
