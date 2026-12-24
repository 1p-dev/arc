// The dashboard's run tables -- the pure model.
//
// Two lists share one row: what is running now (agent conversations, jobs,
// flows, scheduled tasks) and what finished in the last 24 hours (jobs, flows,
// scheduled tasks; agent turns are not history here). Every row resolves to a
// bar from the facts its source reports, preferring the most honest one:
//
//   counted  a job's tasks done over tasks planned
//   timed    a scheduled task's elapsed time against its previous run
//   sweep    no total exists (an agent at work, a flow's branching path)
//
// Keep this pure (no React, no runtime) so the rules stay testable.

import type { ActiveAgentConversation, TurnQueueHold, TurnQueueWaiter } from "@/hooks/useActiveAgentConversations";
import type { AutomationCard, AutomationKind, AutomationProgress } from "@/lib/automations";
import { formatRuntime, looksLikeRawUuid } from "@/lib/automations";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import { chatPreviewText } from "@/lib/chat-preview-text";
import { lastPlainLine } from "@/lib/plain-line";
import { isInternalPassthroughSession } from "@/lib/sidebarSessions";
import type { AgentEntry } from "@/monitors/agents";

export type RunKind = "agent" | AutomationKind;
export type RunPhase = "running" | "waiting" | "paused" | "queued";
export type RunOutcome = "done" | "failed" | "stopped" | "skipped";

export const HISTORY_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface LiveRun {
  id: string;
  kind: RunKind;
  title: string;
  agentId?: string;
  href: string;
  phase: RunPhase;
  /** The source's words for a waiting or paused run. */
  phaseLabel?: string;
  startedAtMs?: number;
  progress?: AutomationProgress;
  /** Place in the turn queue, 1-based. */
  queuePosition?: number;
  /** For an agent run: true once its first message read has answered. */
  messageLoaded?: boolean;
  /** How to stop it from the row; absent when the row only opens. */
  stop?: { kind: "agent"; sessionKey: string } | { kind: "job"; jobId: string };
}

export interface FinishedRun {
  id: string;
  kind: RunKind;
  title: string;
  agentId?: string;
  href: string;
  outcome: RunOutcome;
  endedAtMs: number;
  durationMs?: number;
  /** One line on what came of it: the summary, the error, the reason. */
  result?: string;
  progress?: AutomationProgress;
  /** A repeating schedule's runs in the window, oldest first. */
  repeats?: RunOutcome[];
}

export type RunBarShape =
  | { shape: "fill"; fraction: number }
  | { shape: "sweep" }
  | { shape: "overrun" }
  | { shape: "held" }
  | { shape: "queued" }
  | { shape: "segments"; outcomes: RunOutcome[] };

export type RunTone = RunPhase | RunOutcome;

export interface RunView {
  tone: RunTone;
  bar: RunBarShape;
  /** Left of the bar: the step in hand, the reason, or the result. */
  detail?: string;
  /** Right of the bar: the count, the estimate or the outcome. */
  status: string;
}

// ---------------------------------------------------------------------------
// Running now
// ---------------------------------------------------------------------------

/**
 * Sessions the dashboard lists as agents at work. Scheduled, flow and job
 * sessions are drawn by their own rows, so listing them again would count the
 * same work twice; internal passthrough callers are infrastructure.
 */
export function isDashboardAgentSession(sessionKey: string): boolean {
  if (sessionKey.includes(":cron:") || sessionKey.includes(":flowdown:")) return false;
  if (sessionKey.includes(":subagent:job-")) return false;
  return !isInternalPassthroughSession(sessionKey);
}

export function agentDisplayName(agent: AgentEntry | undefined, agentId: string | undefined): string | undefined {
  return agent?.name || agentId;
}

export function agentIdFromSessionKey(sessionKey: string | undefined): string | undefined {
  return sessionKey ? /^agent:([^:]+):/.exec(sessionKey)?.[1] : undefined;
}

export function liveRunFromCard(card: AutomationCard): LiveRun | null {
  if (card.bucket !== "active") return null;
  const base = {
    id: card.id,
    kind: card.kind,
    title: card.title,
    agentId: card.agentIds[0],
    href: card.href,
    startedAtMs: card.startedAtMs,
    progress: card.progress,
  };
  const stop = card.kind === "job" && card.sourceId ? { kind: "job" as const, jobId: card.sourceId } : undefined;
  switch (card.stateKey) {
    case "needs_input":
      return { ...base, phase: "waiting", phaseLabel: "Needs you", stop };
    case "attention":
      return { ...base, phase: "waiting", phaseLabel: "Needs attention", stop };
    case "paused":
      return { ...base, phase: "paused", phaseLabel: card.statusLabel || "Paused" };
    case "recovering":
      return {
        ...base,
        phase: "running",
        progress: { ...card.progress, current: card.progress?.current ?? "Recovering" },
        stop,
      };
    default:
      return { ...base, phase: "running", stop };
  }
}

function lastLine(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.at(-1);
}

export function liveRunFromConversation(conversation: ActiveAgentConversation, agent?: AgentEntry): LiveRun {
  const sessionTitle = conversation.session?.title?.trim();
  const agentName = agentDisplayName(agent, conversation.agentId)?.trim();
  const title = (sessionTitle && !looksLikeRawUuid(sessionTitle) ? sessionTitle : undefined)
    || lastLine(conversation.session?.firstText)
    || (agentName && !looksLikeRawUuid(agentName) ? agentName : undefined)
    || "Agent run";
  // The streaming reply is raw model output: thinking blocks, expression tags
  // and NO_REPLY are stripped the way every chat preview strips them, then both
  // sources are cleaned to plain words.
  const current =
    lastPlainLine(chatPreviewText(conversation.liveText)) ??
    lastPlainLine(conversation.latestLine?.text);
  return {
    id: `agent:${conversation.sessionKey}`,
    kind: "agent",
    title,
    agentId: conversation.agentId,
    href: chatPathForSessionKey(conversation.sessionKey),
    phase: "running",
    startedAtMs: conversation.startedAt,
    progress: current ? { current } : undefined,
    messageLoaded: conversation.previewLoaded === true,
    stop: { kind: "agent", sessionKey: conversation.sessionKey },
  };
}

export function queuedRunFromWaiter(
  waiter: TurnQueueWaiter,
  holds?: readonly TurnQueueHold[],
): LiveRun | null {
  if (!waiter.sessionKey || !isDashboardAgentSession(waiter.sessionKey)) return null;
  const activeHold =
    waiter.class === "background" && !waiter.priority && !waiter.operator && holds && holds.length > 0
      ? (holds.find((h) => h.key === "disk-safeguard") ?? holds.find((h) => h.key === "disk-critical") ?? holds[0])
      : undefined;
  if (activeHold) {
    const isDisk = activeHold.key === "disk-critical" || activeHold.key === "disk-safeguard";
    return {
      id: `queued:${waiter.runId ?? waiter.sessionKey}:${waiter.position}`,
      kind: "agent",
      title: "Waiting to start",
      agentId: agentIdFromSessionKey(waiter.sessionKey),
      href: chatPathForSessionKey(waiter.sessionKey),
      phase: "paused",
      phaseLabel: isDisk ? "Paused: disk" : "Paused",
      startedAtMs: waiter.enqueuedAtMs,
      queuePosition: waiter.position,
      progress: { current: activeHold.reason },
    };
  }
  return {
    id: `queued:${waiter.runId ?? waiter.sessionKey}:${waiter.position}`,
    kind: "agent",
    title: "Waiting to start",
    agentId: agentIdFromSessionKey(waiter.sessionKey),
    href: chatPathForSessionKey(waiter.sessionKey),
    phase: "queued",
    startedAtMs: waiter.enqueuedAtMs,
    queuePosition: waiter.position,
  };
}

const PHASE_ORDER: Record<RunPhase, number> = { waiting: 0, running: 1, paused: 2, queued: 3 };

/** Waiting on the operator first, then newest first, the queue last. */
export function compareLiveRuns(a: LiveRun, b: LiveRun): number {
  const phase = PHASE_ORDER[a.phase] - PHASE_ORDER[b.phase];
  if (phase !== 0) return phase;
  if (a.phase === "queued") return (a.queuePosition ?? 0) - (b.queuePosition ?? 0);
  return (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0);
}

function counted(progress: AutomationProgress | undefined): { done: number; total: number; unit: string } | null {
  if (!progress?.total || progress.total <= 0 || progress.done == null) return null;
  return { done: Math.min(progress.done, progress.total), total: progress.total, unit: progress.unit ?? "" };
}

function countText(count: { done: number; total: number; unit: string }): string {
  return `${count.done} / ${count.total}${count.unit ? ` ${count.unit}` : ""}`;
}

export function viewLiveRun(run: LiveRun, nowMs: number): RunView {
  const progress = run.progress;
  const count = counted(progress);
  const detail = progress?.current;

  if (run.phase === "queued") {
    return {
      tone: "queued",
      bar: { shape: "queued" },
      detail: run.queuePosition === 1 ? "Next in line" : run.queuePosition ? `Number ${run.queuePosition} in line` : undefined,
      status: "Queued",
    };
  }

  if (run.phase === "waiting" || run.phase === "paused") {
    const label = run.phaseLabel ?? (run.phase === "paused" ? "Paused" : "Needs you");
    return {
      tone: run.phase,
      bar: count ? { shape: "fill", fraction: count.done / count.total } : { shape: "held" },
      detail,
      status: count ? `${label} · ${count.done} / ${count.total}` : label,
    };
  }

  if (count) {
    return { tone: "running", bar: { shape: "fill", fraction: count.done / count.total }, detail, status: countText(count) };
  }

  const typicalMs = progress?.typicalMs;
  if (typicalMs && typicalMs > 0 && run.startedAtMs != null) {
    const elapsed = Math.max(0, nowMs - run.startedAtMs);
    const lastTime = `Last time ${formatRuntime(typicalMs)}`;
    if (elapsed < typicalMs) {
      const left = Math.max(1000, typicalMs - elapsed);
      return {
        tone: "running",
        bar: { shape: "fill", fraction: elapsed / typicalMs },
        detail: detail ?? lastTime,
        status: `About ${formatRuntime(left)} left`,
      };
    }
    return { tone: "running", bar: { shape: "overrun" }, detail: detail ?? lastTime, status: "Longer than last time" };
  }

  const done = progress?.done;
  return {
    tone: "running",
    bar: { shape: "sweep" },
    detail: detail ?? (run.kind === "agent" && run.messageLoaded ? "No message to show" : undefined),
    status: done && progress?.unit ? `${done} ${progress.unit} done` : "Working",
  };
}

// ---------------------------------------------------------------------------
// The last 24 hours
// ---------------------------------------------------------------------------

function outcomeOf(card: AutomationCard): RunOutcome {
  if (card.cancelled) return "stopped";
  if (card.stateKey === "skipped") return "skipped";
  return card.bucket === "failed" ? "failed" : "done";
}

function finishedRunFromCard(card: AutomationCard): FinishedRun | null {
  if (card.bucket === "active" || card.endedAtMs == null) return null;
  return {
    id: card.id,
    kind: card.kind,
    title: card.title,
    agentId: card.agentIds[0],
    href: card.href,
    outcome: outcomeOf(card),
    endedAtMs: card.endedAtMs,
    durationMs: card.runtimeMs,
    result: card.description,
    progress: card.progress,
  };
}

/**
 * Finished work in the window, newest first. Each scheduled task that ran
 * more than once becomes one row whose bar holds a segment per run, so an
 * hourly schedule does not bury everything else.
 */
export function finishedRunsFromCards(
  cards: AutomationCard[],
  nowMs: number,
  options: { cronHref?: (sourceId: string) => string } = {},
): FinishedRun[] {
  const sinceMs = nowMs - HISTORY_WINDOW_MS;
  const runs: FinishedRun[] = [];
  const cronRuns = new Map<string, Array<{ card: AutomationCard; run: FinishedRun }>>();
  for (const card of cards) {
    const run = finishedRunFromCard(card);
    if (!run || run.endedAtMs < sinceMs) continue;
    if (card.kind === "cron" && card.sourceId) {
      const group = cronRuns.get(card.sourceId) ?? [];
      group.push({ card, run });
      cronRuns.set(card.sourceId, group);
    } else {
      runs.push(run);
    }
  }
  for (const [sourceId, group] of cronRuns) {
    if (group.length === 1) {
      runs.push(group[0].run);
      continue;
    }
    const ordered = [...group].sort((a, b) => a.run.endedAtMs - b.run.endedAtMs);
    const latest = ordered[ordered.length - 1].run;
    const durations = ordered.map(({ run }) => run.durationMs).filter((ms): ms is number => ms != null);
    runs.push({
      ...latest,
      id: `cron-group:${sourceId}`,
      href: options.cronHref?.(sourceId) ?? `/cron/${encodeURIComponent(sourceId)}`,
      outcome: ordered.some(({ run }) => run.outcome === "failed") ? "failed" : "done",
      durationMs: durations.length
        ? Math.round(durations.reduce((sum, ms) => sum + ms, 0) / durations.length)
        : undefined,
      repeats: ordered.map(({ run }) => run.outcome),
    });
  }
  return runs.sort((a, b) => b.endedAtMs - a.endedAtMs);
}

export function viewFinishedRun(run: FinishedRun): RunView {
  if (run.repeats) {
    const failed = run.repeats.filter((outcome) => outcome === "failed").length;
    return {
      tone: failed ? "failed" : "done",
      bar: { shape: "segments", outcomes: run.repeats },
      detail: run.result,
      status: failed ? `${failed} of ${run.repeats.length} failed` : `${run.repeats.length} runs`,
    };
  }
  const count = counted(run.progress);
  const reached = count ? count.done / count.total : 1;
  const suffix = count ? ` · ${count.done} / ${count.total}` : "";
  switch (run.outcome) {
    case "done":
      return { tone: "done", bar: { shape: "fill", fraction: 1 }, detail: run.result, status: "Done" };
    case "failed":
      return { tone: "failed", bar: { shape: "fill", fraction: reached }, detail: run.result, status: `Failed${suffix}` };
    case "stopped":
      return { tone: "stopped", bar: { shape: "fill", fraction: reached }, detail: run.result, status: `Stopped${suffix}` };
    case "skipped":
      return { tone: "skipped", bar: { shape: "fill", fraction: 1 }, detail: run.result, status: "Skipped" };
  }
}

export function historySummary(runs: FinishedRun[]): { total: number; done: number; failed: number; stopped: number } {
  const summary = { total: 0, done: 0, failed: 0, stopped: 0 };
  for (const run of runs) {
    for (const outcome of run.repeats ?? [run.outcome]) {
      summary.total += 1;
      if (outcome === "failed") summary.failed += 1;
      else if (outcome === "stopped") summary.stopped += 1;
      else if (outcome === "done") summary.done += 1;
    }
  }
  return summary;
}
