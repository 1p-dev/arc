// The Active page (/automations) -- the pure normalisation layer.
//
// The hub aggregates three job types (flows, jobs, scheduled/cron) into one
// list of cards. Each source has its own wire shape; this module folds them
// into a single `AutomationCard` and provides the one comparator the hub sorts
// by (`active-order`: active first, then newest-created first). Keep this pure
// (no React, no runtime) so it is trivially testable and reused by the hook and
// the card alike.

import type { JobSummary } from "@/gateway/jobsApi";
import { deriveJobState, type JobStateTone } from "@/lib/jobState";
import type { FlowRun } from "@flowdown/types.js";
import type { CronJob, CronRunLogEntry } from "@/components/cron/cron-utils";

export type AutomationKind = "flow" | "job" | "cron";

/** Coarse bucket -- drives the tabs and the active-first ordering. */
export type AutomationBucket = "active" | "completed" | "failed";

/**
 * Fine-grained state -- drives the prominent per-card icon and whether the
 * card gets the rotating active border. The active sub-states
 * (working/needs_input/attention/recovering/paused) all live in the `active`
 * bucket; completed/failed are terminal.
 */
export type AutomationStateKey =
  | "working"
  | "needs_input"
  | "attention"
  | "recovering"
  | "paused"
  | "completed"
  | "skipped"
  | "failed";

export interface AutomationCard {
  /** Unique across sources, e.g. "flow:<id>" / "job:<id>" / "cron-run:<jobId>:<ts>". */
  id: string;
  kind: AutomationKind;
  bucket: AutomationBucket;
  stateKey: AutomationStateKey;
  title: string;
  description?: string;
  /** Short status chip label, e.g. "Running" / "Needs input" / "Completed". */
  statusLabel: string;
  /** Tone for the chip/dot, reusing the job-state tone palette. */
  statusTone: JobStateTone;
  /** Creation/start time in ms -- the active-order secondary key. */
  createdAtMs: number;
  startedAtMs?: number;
  endedAtMs?: number;
  /** Fixed runtime for terminal items (endedAt - startedAt). Live items compute it from startedAtMs. */
  runtimeMs?: number;
  /** Agent ids for the avatar (first is shown). */
  agentIds: string[];
  /** Where clicking the card navigates. */
  href: string;
  /** The thing that ran: the job id, the flow's name, the scheduled task's id. */
  sourceId?: string;
  /** Ended because someone cancelled it, as opposed to failing. */
  cancelled?: boolean;
  /** What the source can say about how far along it is. */
  progress?: AutomationProgress;
}

/**
 * Facts a source reports about its progress. Facts only: the dashboard's run
 * table decides how to draw them (`components/dashboard/run-rows.ts`).
 */
export interface AutomationProgress {
  /** Units finished: a job's tasks done, a flow's completed steps. */
  done?: number;
  /** Units planned. Absent when the source cannot know, as with a flow's path. */
  total?: number;
  /** Units that failed. */
  failed?: number;
  unit?: "tasks" | "steps";
  /** The step in hand, or why it is waiting, in the source's own words. */
  current?: string;
  /** How long the previous run took, for an estimate while this one runs. */
  typicalMs?: number;
}

export const ACTIVE_STATE_KEYS: ReadonlySet<AutomationStateKey> = new Set([
  "working", "needs_input", "attention", "recovering", "paused",
]);

export function isActiveCard(card: AutomationCard): boolean {
  return card.bucket === "active";
}

/** Per-kind display metadata. `varName` is the CSS type-colour token. */
export function automationKindMeta(kind: AutomationKind): { label: string; varName: "--flow" | "--job" | "--cron" } {
  switch (kind) {
    case "flow": return { label: "Flow", varName: "--flow" };
    case "job": return { label: "Job", varName: "--job" };
    case "cron": return { label: "Scheduled", varName: "--cron" };
  }
}

/**
 * The single ordering used everywhere in the hub: active bucket first, then
 * newest `createdAtMs` first. Mirrors the server-side `active-order` mode on
 * the jobs and flows list endpoints, so the merged cross-source list reads the
 * same way each source already pages.
 */
export function compareActiveOrder(a: AutomationCard, b: AutomationCard): number {
  const aRank = a.bucket === "active" ? 0 : 1;
  const bRank = b.bucket === "active" ? 0 : 1;
  if (aRank !== bRank) return aRank - bRank;
  return b.createdAtMs - a.createdAtMs;
}

// ---------------------------------------------------------------------------
// Normalisers (one per source). Pure; ignore archived/irrelevant rows by
// returning null so callers can `.filter(Boolean)`.
// ---------------------------------------------------------------------------

function parseMs(iso: string | null | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Map a job's derived state to the hub's bucket + state key. */
function jobStateToBucket(key: ReturnType<typeof deriveJobState>["key"]): { bucket: AutomationBucket; stateKey: AutomationStateKey } | null {
  switch (key) {
    case "working": return { bucket: "active", stateKey: "working" };
    case "needs_input": return { bucket: "active", stateKey: "needs_input" };
    case "attention": return { bucket: "active", stateKey: "attention" };
    case "recovering": return { bucket: "active", stateKey: "recovering" };
    case "paused": return { bucket: "active", stateKey: "paused" };
    case "completed": return { bucket: "completed", stateKey: "completed" };
    case "completed_with_failures": return { bucket: "failed", stateKey: "failed" };
    case "cancelled": return { bucket: "failed", stateKey: "failed" };
    case "archived": return null; // the hub never shows archived jobs
  }
}

export function fromJob(job: JobSummary): AutomationCard | null {
  const state = deriveJobState(job);
  const mapped = jobStateToBucket(state.key);
  if (!mapped) return null;
  const startedAtMs = parseMs(job.createdAt);
  const endedAtMs = mapped.bucket === "active" ? undefined : parseMs(job.updatedAt);
  return {
    id: `job:${job.id}`,
    kind: "job",
    bucket: mapped.bucket,
    stateKey: mapped.stateKey,
    title: job.title || job.id,
    description: job.shortDescription?.trim() || undefined,
    statusLabel: state.label,
    statusTone: state.tone,
    createdAtMs: startedAtMs ?? 0,
    startedAtMs,
    endedAtMs,
    runtimeMs: startedAtMs != null && endedAtMs != null ? endedAtMs - startedAtMs : undefined,
    agentIds: job.agents ?? [],
    href: `/jobs/${job.id}`,
    sourceId: job.id,
    cancelled: state.key === "cancelled" || undefined,
    progress: jobProgress(job),
  };
}

function jobProgress(job: JobSummary): AutomationProgress {
  const orchestrator = job.orchestrator;
  const current = orchestrator?.pendingReview?.summary
    ?? orchestrator?.needsOperatorReason
    ?? orchestrator?.needsResumeReason;
  const counts = job.counts;
  return {
    ...(counts && counts.tasks > 0
      ? { done: counts.tasksDone, total: counts.tasks, failed: counts.tasksFailed, unit: "tasks" as const }
      : {}),
    ...(current?.trim() ? { current: current.trim() } : {}),
  };
}

export function fromFlowRun(run: FlowRun): AutomationCard {
  const live = run.status === "running" || run.status === "suspended" || run.status === "awaiting_child";
  const awaitingOperator = live && run.waitState?.kind === "operator";

  let bucket: AutomationBucket;
  let stateKey: AutomationStateKey;
  let statusLabel: string;
  let statusTone: JobStateTone;
  if (awaitingOperator) {
    bucket = "active"; stateKey = "needs_input"; statusLabel = "Needs input"; statusTone = "input";
  } else if (live) {
    bucket = "active"; stateKey = "working";
    statusLabel = run.status === "awaiting_child" ? "Waiting on sub-flow" : run.status === "suspended" ? "Suspended" : "Running";
    statusTone = run.status === "running" ? "running" : "info";
  } else if (run.status === "failed" || run.status === "cancelled") {
    bucket = "failed"; stateKey = "failed";
    statusLabel = run.status === "failed" ? "Failed" : "Cancelled"; statusTone = "failed";
  } else {
    // completed | stopped
    bucket = "completed"; stateKey = "completed";
    statusLabel = run.status === "stopped" ? "Stopped" : "Completed"; statusTone = "muted";
  }

  const startedAtMs = parseMs(run.startedAt);
  const endedAtMs = parseMs(run.completedAt);
  const description = !live && run.terminalReason
    ? run.terminalReason
    : run.currentStep
      ? `Step: ${run.currentStep}`
      : run.runCode
        ? `Run ${run.runCode}`
        : undefined;
  return {
    id: `flow:${run.id}`,
    kind: "flow",
    bucket,
    stateKey,
    title: run.flowName || run.flowPath || run.id,
    description,
    statusLabel,
    statusTone,
    createdAtMs: startedAtMs ?? 0,
    startedAtMs,
    endedAtMs,
    runtimeMs: startedAtMs != null && endedAtMs != null ? endedAtMs - startedAtMs : undefined,
    agentIds: run.agentId ? [run.agentId] : [],
    href: `/manage/flows/${run.id}`,
    sourceId: run.flowName || run.flowPath || undefined,
    cancelled: run.status === "cancelled" || undefined,
    progress: {
      // A flow's path depends on its branches, so it has no honest total;
      // it can say how many steps it has finished and which one it is on.
      done: Object.values(run.steps ?? {}).filter((step) => step.status === "completed").length,
      unit: "steps",
      ...(live && run.currentStep ? { current: run.currentStep } : {}),
    },
  };
}

/** A cron job that is executing right now (state.runningAtMs set). */
export function fromCronRunningJob(job: CronJob): AutomationCard {
  const startedAtMs = job.state.runningAtMs ?? job.updatedAtMs;
  return {
    id: `cron:${job.id}`,
    kind: "cron",
    bucket: "active",
    stateKey: "working",
    title: job.name || job.id,
    description: job.description?.trim() || undefined,
    statusLabel: "Running",
    statusTone: "running",
    createdAtMs: startedAtMs,
    startedAtMs,
    agentIds: job.agentId ? [job.agentId] : [],
    href: `/cron/${encodeURIComponent(job.id)}`,
    sourceId: job.id,
    progress: job.state.lastDurationMs ? { typicalMs: job.state.lastDurationMs } : undefined,
  };
}

/** A finished cron run (from the cron run log). */
export function fromCronRunLog(entry: CronRunLogEntry): AutomationCard {
  const failed = entry.status === "error";
  const skipped = entry.status === "skipped";
  const startedAtMs = entry.runAtMs ?? (entry.durationMs != null ? entry.ts - entry.durationMs : entry.ts);
  const endedAtMs = entry.ts;
  return {
    id: `cron-run:${entry.jobId}:${entry.ts}`,
    kind: "cron",
    // Skipped runs are terminal-but-not-a-success: bucket them with completed
    // (the Completed tab filters to status "ok" so they only surface on
    // Overview) but give them their own state key so they don't read as a
    // green success tick.
    bucket: failed ? "failed" : "completed",
    stateKey: failed ? "failed" : skipped ? "skipped" : "completed",
    title: entry.jobName || entry.jobId,
    description: (entry.summary || entry.error)?.trim() || undefined,
    statusLabel: failed ? "Failed" : skipped ? "Skipped" : "Completed",
    statusTone: failed ? "failed" : "muted",
    createdAtMs: startedAtMs,
    startedAtMs,
    endedAtMs,
    runtimeMs: entry.durationMs ?? (endedAtMs - startedAtMs),
    agentIds: [],
    href: `/cron/${encodeURIComponent(entry.jobId)}/${entry.ts}`,
    sourceId: entry.jobId,
  };
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

/** Compact duration, e.g. "12s", "3m 12s", "1h 4m". */
export function formatRuntime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return secs % 60 ? `${mins}m ${secs % 60}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return mins % 60 ? `${hours}h ${mins % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}

/** "just now" / "5m ago" / "3h ago" / "2d ago" relative to nowMs. */
export function formatRelative(tsMs: number, nowMs: number): string {
  const diff = nowMs - tsMs;
  if (!Number.isFinite(diff)) return "";
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}
