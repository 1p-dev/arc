/**
 * Whether the agent is working on the operator's reply in an Inbox entry, read from the reply's own run, so the
 * entry's conversation can show the chat's working sign. The run id comes back when the reply is accepted
 * (`operator.replyToRequest`), and on a later read of an entry still being answered (`request.replyTurnRunId`). The
 * gateway broadcasts that run's frames to every client: the `agent` lifecycle start when the run begins (a reply
 * queued behind the agent's other work waits for it), and the `chat` final, aborted or error when it ends.
 *
 * The sign ends on the run's end, never on the reply's row appearing, so a reply the thread fails to show still ends
 * it. A run whose end never comes (a restart that cut it) stops showing at the server's own "no reply yet" point.
 */

/**
 * What the entry shows: the plain working sign ("starting", "running"), or the queued wait ("waiting"). It waits only
 * when another run is known to be ahead on the reply's session (`sessions.active` after the accept): an idle agent's
 * run can take more than the grace to start, and must not read as queued meanwhile.
 */
export type ReplyWork = "starting" | "waiting" | "running";

/**
 * How long an accepted reply with another run ahead of it may go without its own run starting before the entry says
 * it is waiting, so a run ahead that ends at once never flashes the waiting words.
 */
export const REPLY_WAIT_GRACE_MS = 1200;
/** The server's own "no reply yet" point (runtime `INBOX_NO_REPLY_YET_MS`): past it the sign goes by itself. */
export const REPLY_SIGN_CEILING_MS = 10 * 60_000;
/** At most this long, a run's end keeps the sign while the entry reads the reply it brought. */
export const REPLY_END_HOLD_MS = 4000;

type ReplyRun = {
  /** When the reply was sent (accept time, or the server's `replyTurnAt`). */
  since: number;
  started: boolean;
  /** Whether another run was ahead of it on its session when it was accepted: unknown until read, and unknown stays plain. */
  ahead?: boolean;
  /** When its end frame came. The sign stays until the read after it, or the hold runs out. */
  endedAt?: number;
};

export type ReplyRuns = ReadonlyMap<string, ReplyRun>;

export const NO_REPLY_RUNS: ReplyRuns = new Map();

/** A reply run to show. A run already tracked keeps its state. */
export function noteReplyRunWork(runs: ReplyRuns, runId: string, since: number, started = false): ReplyRuns {
  if (!runId || runs.has(runId)) return runs;
  const next = new Map(runs);
  next.set(runId, { since, started });
  return next;
}

export function markReplyRunStarted(runs: ReplyRuns, runId: string): ReplyRuns {
  const run = runs.get(runId);
  if (!run || run.started) return runs;
  const next = new Map(runs);
  next.set(runId, { ...run, started: true });
  return next;
}

/** What the accept's `sessions.active` read said: another run is ahead of this one on its session, or not. */
export function markReplyRunAhead(runs: ReplyRuns, runId: string, ahead: boolean): ReplyRuns {
  const run = runs.get(runId);
  if (!run || run.started || run.ahead === ahead) return runs;
  const next = new Map(runs);
  next.set(runId, { ...run, ahead });
  return next;
}

/**
 * From a `sessions.active` answer (`{ runs: [{ sessionKey, runId, ... }] }`), whether a run other than this reply's is
 * running on its session, or null when the answer has no run list to read.
 */
export function anotherRunAhead(payload: unknown, sessionKey: string, runId: string): boolean | null {
  const runs = record(payload)?.runs;
  if (!Array.isArray(runs)) return null;
  const session = sessionKey.trim().toLowerCase();
  return runs.some((entry) => {
    const run = record(entry);
    if (!run || typeof run.sessionKey !== "string" || typeof run.runId !== "string") return false;
    return run.sessionKey.trim().toLowerCase() === session && run.runId !== runId;
  });
}

export function markReplyRunEnded(runs: ReplyRuns, runId: string, now: number): ReplyRuns {
  const run = runs.get(runId);
  if (!run || run.endedAt !== undefined) return runs;
  const next = new Map(runs);
  next.set(runId, { ...run, started: true, endedAt: now });
  return next;
}

/** A read that began after a run's end has the reply that run brought: the run's sign goes. */
export function dropRunsEndedBefore(runs: ReplyRuns, readStartedAt: number): ReplyRuns {
  let next: Map<string, ReplyRun> | null = null;
  for (const [runId, run] of runs) {
    if (run.endedAt !== undefined && run.endedAt <= readStartedAt) {
      next ??= new Map(runs);
      next.delete(runId);
    }
  }
  return next ?? runs;
}

function isLive(run: ReplyRun, now: number): boolean {
  if (now - run.since >= REPLY_SIGN_CEILING_MS) return false;
  return run.endedAt === undefined || now - run.endedAt < REPLY_END_HOLD_MS;
}

export function replyWorkOf(runs: ReplyRuns, now: number): ReplyWork | null {
  let latestStartedSince = -Infinity;
  for (const run of runs.values()) {
    if (!isLive(run, now)) continue;
    if (run.started && run.since > latestStartedSince) latestStartedSince = run.since;
  }
  let running = false;
  let starting = false;
  for (const run of runs.values()) {
    if (!isLive(run, now)) continue;
    if (run.started) {
      running = true;
    } else if (run.ahead === true && now - run.since >= REPLY_WAIT_GRACE_MS && run.since >= latestStartedSince) {
      return "waiting";
    } else {
      starting = true;
    }
  }
  if (running) return "running";
  return starting ? "starting" : null;
}

/** When `replyWorkOf` next changes with time alone (the grace, the end hold, the ceiling), or null. */
export function nextReplyWorkChangeAt(runs: ReplyRuns, now: number): number | null {
  let next: number | null = null;
  const consider = (at: number) => {
    if (at > now && (next === null || at < next)) next = at;
  };
  for (const run of runs.values()) {
    if (!isLive(run, now)) continue;
    consider(run.since + REPLY_SIGN_CEILING_MS);
    if (run.endedAt !== undefined) consider(run.endedAt + REPLY_END_HOLD_MS);
    else if (!run.started && run.ahead === true) consider(run.since + REPLY_WAIT_GRACE_MS);
  }
  return next;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

/** The run a `chat` frame ends (final, aborted or error), or null. */
export function chatEndedRunId(event: unknown): string | null {
  const e = record(event);
  if (!e || typeof e.runId !== "string") return null;
  return e.state === "final" || e.state === "aborted" || e.state === "error" ? e.runId : null;
}

/** The run a `chat` frame shows working (its streamed text), or null. */
export function chatActiveRunId(event: unknown): string | null {
  const e = record(event);
  if (!e || typeof e.runId !== "string") return null;
  return e.state === "delta" ? e.runId : null;
}

/**
 * What an `agent` frame says about its run: "started" for the lifecycle start or any step it streams, "ended" for the
 * lifecycle end or error (not an attempt that a retry or fallback still owns), else null.
 */
export function agentRunSignal(event: unknown): { runId: string; signal: "started" | "ended" } | null {
  const e = record(event);
  if (!e || typeof e.runId !== "string" || !e.runId) return null;
  const data = record(e.data);
  if (e.stream === "lifecycle") {
    const phase = data?.phase;
    if (phase === "start") return { runId: e.runId, signal: "started" };
    if (phase === "end") return { runId: e.runId, signal: "ended" };
    if (phase === "error" && data?.fallbackPending !== true) return { runId: e.runId, signal: "ended" };
    return null;
  }
  if (e.stream === "assistant" || e.stream === "tool" || e.stream === "thinking") return { runId: e.runId, signal: "started" };
  return null;
}
