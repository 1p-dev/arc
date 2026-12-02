import { readHarnessContextFill } from "../acp/harness-client/context-fill.js";
import { HARNESS_REUSE_WARN_TOKENS, harnessReuseAdvice } from "../acp/harness-nudges.js";
import { isHarnessSessionRow } from "../acp/runtime/session-meta.js";
import type { SessionEntry, WorkerOverloadNudged } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isManagerRole } from "../sessions/session-role.js";
import { quoteSessionName } from "./session-branch-halt.js";

/**
 * Pure overload checks for worker sessions (both ACP coding harnesses and
 * embedded workers) (T-1202-runtime-flags-stale-waits-and-overloaded-workers):
 *
 * - Inline on `teammate(action="send")` (`workerReuseAdvice`, extending R3 in
 *   `acp/harness-nudges.ts`): warns the lead on any worker carrying >200k
 *   tokens, >=80% of its context window (>=100k window), >=2 compactions, or
 *   >=3 distinct journal tasks. Preserves exact R3 wording when triggered only
 *   by a harness's >200k tokens.
 * - Proactive at worker run end (`decideWorkerOverloadNudge`, wired in
 *   `gateway/worker-overload-check.ts`): nudges the worker's lead once when
 *   the worker reaches >=3 distinct tasks and once when it reaches >=350k
 *   tokens, >=80% window, or >=2 compactions. Division leads (`role: "manager"`)
 *   are never flagged as overloaded workers.
 */

const log = createSubsystemLogger("harness-nudge");

export const WORKER_OVERLOAD_TYPE = "worker-overload" as const;

/** Distinct journal tasks after which a worker is considered to have taken on several jobs. */
export const WORKER_OVERLOAD_TASKS = 3;
/** Token count at which a worker is proactively nudged as very large at run end. */
export const WORKER_VERY_LARGE_TOKENS = 350_000;
/** Share of the context window at which a worker counts as very large (when window >= 100k). */
export const WORKER_VERY_LARGE_RATIO = 0.8;
/** Minimum context window for percentage fill checks, avoiding noise on tiny synthetic windows. */
export const WORKER_OVERLOAD_RATIO_MIN_WINDOW = 100_000;
/** Compaction count after which an embedded worker counts as very large. */
export const WORKER_OVERLOAD_COMPACTIONS = 2;

export type WorkerOverloadReason = "tasks" | "size";

export type WorkerLoadSnapshot = {
  isHarness: boolean;
  usedTokens: number | undefined;
  windowTokens: number | undefined;
  fillPct: number | undefined;
  compactions: number;
  tasks: number;
};

export type WorkerOverloadDecision = {
  reasons: WorkerOverloadReason[];
  text: string;
  patch: WorkerOverloadNudged;
  snapshot: WorkerLoadSnapshot;
};

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

/** Unified load snapshot for either a coding harness or an embedded worker session. */
export function readWorkerLoadSnapshot(
  sessionKey: string,
  entry:
    | Pick<
        SessionEntry,
        "acp" | "harnessContextFill" | "totalTokens" | "totalTokensFresh" | "contextTokens" | "compactionCount"
      >
    | undefined,
  taskCount: number,
): WorkerLoadSnapshot {
  const isHarness = isHarnessSessionRow(sessionKey, entry);
  const fill = readHarnessContextFill(entry);
  const usedTokens = fill
    ? positiveInt(fill.used)
    : entry?.totalTokensFresh === false
      ? undefined
      : positiveInt(entry?.totalTokens);
  const windowTokens = fill ? positiveInt(fill.size) : positiveInt(entry?.contextTokens);
  const fillPct =
    usedTokens !== undefined && windowTokens !== undefined && windowTokens >= WORKER_OVERLOAD_RATIO_MIN_WINDOW
      ? Math.round((usedTokens / windowTokens) * 100)
      : undefined;
  const compactions = positiveInt(entry?.compactionCount) ?? 0;
  const tasks = Math.max(0, Math.floor(Number.isFinite(taskCount) ? taskCount : 0));
  return { isHarness, usedTokens, windowTokens, fillPct, compactions, tasks };
}

function sizeFacts(snapshot: WorkerLoadSnapshot, tokenThreshold: number): string[] {
  const facts: string[] = [];
  if (snapshot.usedTokens !== undefined && snapshot.usedTokens > tokenThreshold) {
    facts.push(`carries ${Math.round(snapshot.usedTokens / 1000)}k tokens`);
  } else if (
    snapshot.usedTokens !== undefined &&
    snapshot.fillPct !== undefined &&
    snapshot.fillPct >= Math.round(WORKER_VERY_LARGE_RATIO * 100)
  ) {
    facts.push(`is at ${snapshot.fillPct}% of its context window (${Math.round(snapshot.usedTokens / 1000)}k)`);
  }
  if (snapshot.compactions >= WORKER_OVERLOAD_COMPACTIONS) {
    facts.push(`has compacted ${snapshot.compactions} times (${snapshot.compactions} compactions)`);
  }
  return facts;
}

function isSizeOver(snapshot: WorkerLoadSnapshot, tokenThreshold: number, inclusiveTokens: boolean): boolean {
  const overTokens =
    snapshot.usedTokens !== undefined &&
    (inclusiveTokens ? snapshot.usedTokens >= tokenThreshold : snapshot.usedTokens > tokenThreshold);
  const overRatio =
    snapshot.usedTokens !== undefined &&
    snapshot.windowTokens !== undefined &&
    snapshot.windowTokens >= WORKER_OVERLOAD_RATIO_MIN_WINDOW &&
    snapshot.usedTokens / snapshot.windowTokens >= WORKER_VERY_LARGE_RATIO;
  const overCompactions = snapshot.compactions >= WORKER_OVERLOAD_COMPACTIONS;
  return overTokens || overRatio || overCompactions;
}

function describeLoad(snapshot: WorkerLoadSnapshot, tokenThreshold: number): string {
  const parts: string[] = [];
  if (snapshot.tasks >= WORKER_OVERLOAD_TASKS) {
    parts.push(`has worked on ${snapshot.tasks} tasks`);
  }
  parts.push(...sizeFacts(snapshot, tokenThreshold - 1));
  return parts.join(" and ");
}

/**
 * Extended inline reuse advice for `teammate(action="send")` from a worker's lead.
 * Preserves R3's exact wording and log line when triggered only by a harness's >200k tokens.
 */
export function workerReuseAdvice(params: {
  fromLead: boolean;
  startsTurn: boolean;
  sessionKey: string;
  entry: SessionEntry | undefined;
  taskCount: number;
}): string | undefined {
  if (!params.fromLead || !params.startsTurn || !params.entry || isManagerRole(params.entry.role)) {
    return undefined;
  }
  const snapshot = readWorkerLoadSnapshot(params.sessionKey, params.entry, params.taskCount);
  const tasksOver = snapshot.tasks >= WORKER_OVERLOAD_TASKS;
  const sizeOver = isSizeOver(snapshot, HARNESS_REUSE_WARN_TOKENS, false);
  if (!tasksOver && !sizeOver) {
    return undefined;
  }
  // Exact backwards-compatible R3 path for a coding harness triggered solely by >200k tokens.
  const fill = readHarnessContextFill(params.entry);
  if (
    snapshot.isHarness &&
    !tasksOver &&
    snapshot.compactions < WORKER_OVERLOAD_COMPACTIONS &&
    fill?.used !== undefined &&
    fill.used > HARNESS_REUSE_WARN_TOKENS
  ) {
    return harnessReuseAdvice({
      fromLead: true,
      startsTurn: true,
      fill,
      sessionKey: params.sessionKey,
    });
  }
  const summary = describeLoad(snapshot, HARNESS_REUSE_WARN_TOKENS + 1);
  log.info(
    `evt=harness-nudge rule=R3 session=${params.sessionKey} used=${snapshot.usedTokens ?? "unknown"} tasks=${snapshot.tasks} compactions=${snapshot.compactions}`,
  );
  return `This worker ${summary}. A new piece of work does better on a fresh worker; a follow-up on its own work still goes to this worker.`;
}

/** Plain-word runtime nudge delivered once per threshold to the worker's lead at run end. */
export function buildWorkerOverloadNoticeText(params: {
  sessionKey: string;
  label?: string;
  snapshot: WorkerLoadSnapshot;
}): string {
  const label = params.label?.trim();
  const name = label ? `${quoteSessionName(label)} (${params.sessionKey})` : params.sessionKey;
  const summary = describeLoad(params.snapshot, WORKER_VERY_LARGE_TOKENS);
  return [
    `Worker ${name}, below you, ${summary}.`,
    "Start a fresh worker for the next unrelated job; keep follow-ups on its current work with this worker. This notice comes from the runtime, not from a person, and fires once per threshold.",
  ].join("\n");
}

/**
 * Pure decision at a worker's clean run end: returns a nudge for newly crossed
 * thresholds (`tasks` and/or `size`), or null if nothing new was crossed or if
 * the session is a manager or lacks a live lead.
 */
export function decideWorkerOverloadNudge(params: {
  sessionKey: string;
  entry: SessionEntry;
  taskCount: number;
  hasLiveLead: boolean;
  nowMs: number;
}): WorkerOverloadDecision | null {
  if (!params.hasLiveLead || isManagerRole(params.entry.role)) {
    return null;
  }
  const snapshot = readWorkerLoadSnapshot(params.sessionKey, params.entry, params.taskCount);
  const nudged = params.entry.workerOverloadNudged;
  const reasons: WorkerOverloadReason[] = [];
  const patch: WorkerOverloadNudged = {};

  if (snapshot.tasks >= WORKER_OVERLOAD_TASKS && nudged?.tasksAt === undefined) {
    reasons.push("tasks");
    patch.tasksAt = params.nowMs;
  }
  if (isSizeOver(snapshot, WORKER_VERY_LARGE_TOKENS, true) && nudged?.sizeAt === undefined) {
    reasons.push("size");
    patch.sizeAt = params.nowMs;
  }
  if (reasons.length === 0) {
    return null;
  }
  return {
    reasons,
    patch,
    snapshot,
    text: buildWorkerOverloadNoticeText({
      sessionKey: params.sessionKey,
      ...(params.entry.label ? { label: params.entry.label } : {}),
      snapshot,
    }),
  };
}
