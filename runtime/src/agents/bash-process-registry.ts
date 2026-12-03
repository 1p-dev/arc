import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  consumeOpenCredentialAssignment,
  knownCredentials,
  longestKnownCredentialLength,
  type OpenRedactedAssignment,
  redactCredentialAssignments,
  redactKnownCredentials,
} from "../infra/exec-output-redaction.js";
import { startPeriodicTask } from "../infra/periodic-tasks.js";
import { createSessionSlug as createSessionSlugId } from "./session-slug.js";

const DEFAULT_JOB_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MIN_JOB_TTL_MS = 60 * 1000; // 1 minute
const MAX_JOB_TTL_MS = 3 * 60 * 60 * 1000; // 3 hours
const DEFAULT_PENDING_OUTPUT_CHARS = 30_000;

function clampTtl(value: number | undefined) {
  if (!value || Number.isNaN(value)) {
    return DEFAULT_JOB_TTL_MS;
  }
  return Math.min(Math.max(value, MIN_JOB_TTL_MS), MAX_JOB_TTL_MS);
}

let jobTtlMs = clampTtl(Number.parseInt(process.env.PI_BASH_JOB_TTL_MS ?? "", 10));

export type ProcessStatus = "running" | "completed" | "failed" | "killed";

export type SessionStdin = {
  write: (data: string, cb?: (err?: Error | null) => void) => void;
  end: () => void;
  // When backed by a real Node stream (child.stdin), this exists; for PTY wrappers it may not.
  destroy?: () => void;
  destroyed?: boolean;
};

/**
 * How a run with no local process is stopped.
 *
 * A command on a paired computer has no pid here and no supervisor record, so
 * `process kill` would have nothing to do. The owner of such a run supplies
 * this, and says in the message what stopping it actually did -- Sidekick
 * ends the whole shell session, which is more than killing one process.
 */
export type RemoteSessionKill = () => Promise<{ ok: boolean; message?: string }>;

/**
 * Why a run ended when the runtime, not the command, decided it: the memory
 * guard, a timeout, a cancel, or a signal from outside.
 *
 * `reason` is the sentence exec already gives a foreground result, without the
 * command's output. A background run is only ever reported through `process`,
 * and without this it could say no more than the signal the tree kill sent
 * (SIGTERM, whoever asked for it).
 */
export type ProcessExitFailure = {
  kind: string;
  reason: string;
};

/**
 * A manager's halt ended this run (`bash-process-halt.ts`): when, and the key
 * of the session that halted the branch ("operator" for the operator's own
 * kill).
 */
export type ProcessHaltEnd = {
  haltedAt: number;
  haltedBy: string;
};

export interface ProcessSession {
  id: string;
  command: string;
  scopeKey?: string;
  /**
   * The chat whose exec started this run, as exec knew its caller. Every run
   * the registry holds records it, whether or not the run reports its exit, so
   * a halt can find the background commands of the sessions it halts. An
   * approved `system.run` on a node host is never registered, so it has none.
   */
  sessionKey?: string;
  notifyOnExit?: boolean;
  notifyOnExitEmptySuccess?: boolean;
  completionCallbackRegistered?: boolean;
  child?: ChildProcessWithoutNullStreams;
  stdin?: SessionStdin;
  pid?: number;
  startedAt: number;
  cwd?: string;
  maxOutputChars: number;
  pendingMaxOutputChars?: number;
  totalOutputChars: number;
  pendingStdout: string[];
  pendingStderr: string[];
  pendingStdoutChars: number;
  pendingStderrChars: number;
  aggregated: string;
  tail: string;
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | number | null;
  /** Set when the runtime classified the exit as a failure it can explain. */
  exitFailure?: ProcessExitFailure;
  exited: boolean;
  truncated: boolean;
  backgrounded: boolean;
  /** Open secret-named `KEY=value` assignment split across streaming chunks, per stream. */
  openRedactedAssignment?: Partial<Record<"stdout" | "stderr", OpenRedactedAssignment>>;
  /**
   * Keep the first characters rather than the last when the cap is reached.
   *
   * A local command streams forever and the interesting part is where it got
   * to, so the tail wins. A run on a Sidekick computer is the other way
   * round: the result already showed the model the head, and `process log`
   * pages forward from there, so dropping the head would page a different
   * output than the one the result described (FULL-ACCESS.md gateway item 4,
   * "head is kept").
   */
  retainHead?: boolean;
  /** How long this session stays pageable once finished; the global TTL if unset. */
  retainMs?: number;
  remoteKill?: RemoteSessionKill;
  /** Where exec's `outputFile` saved this run's stdout, once the file is closed. */
  outputFile?: { path: string; bytes: number };
  /**
   * Set before a halt ends the run: its exit then wakes no one, and an exit
   * the kill caused is recorded as the halt's. Cleared again when a paired
   * computer's kill fails, so the command's real exit still reaches the chat.
   */
  endedByHalt?: ProcessHaltEnd;
}

export interface FinishedSession {
  id: string;
  command: string;
  scopeKey?: string;
  startedAt: number;
  endedAt: number;
  cwd?: string;
  status: ProcessStatus;
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | number | null;
  exitFailure?: ProcessExitFailure;
  aggregated: string;
  tail: string;
  truncated: boolean;
  totalOutputChars: number;
  /** Per-session retention, for runs that do not use the global TTL. */
  retainMs?: number;
}

/**
 * What a session id means after its output has gone.
 *
 * `process log` on a swept id used to answer "No session found", which reads as
 * "that id was never real" and invites the agent to re-run the command. The id
 * was real and the output expired, so the registry remembers that much: enough
 * for one honest sentence, never the output itself.
 */
export type PrunedSession = {
  id: string;
  command: string;
  scopeKey?: string;
  endedAt: number;
  status: ProcessStatus;
  exitCode?: number | null;
  retainMs: number;
};

/** Bounded: a tombstone is a few hundred bytes and the oldest is dropped first. */
const MAX_PRUNED_TOMBSTONES = 500;

const runningSessions = new Map<string, ProcessSession>();
const finishedSessions = new Map<string, FinishedSession>();
const prunedSessions = new Map<string, PrunedSession>();

let sweeper: NodeJS.Timeout | null = null;

function isSessionIdTaken(id: string) {
  return runningSessions.has(id) || finishedSessions.has(id) || prunedSessions.has(id);
}

/**
 * A fresh process id. `isAlsoTaken` adds ids held outside this process's
 * memory: exec passes the exit records a restart kept, so a new command never
 * takes the id, and with it the wake record, of a command from before the
 * restart (review of the background-command halt, finding 11).
 */
export function createSessionSlug(isAlsoTaken?: (id: string) => boolean): string {
  return createSessionSlugId((id) => isSessionIdTaken(id) || (isAlsoTaken?.(id) ?? false));
}

export function addSession(session: ProcessSession) {
  runningSessions.set(session.id, session);
  startSweeper();
}

export function getSession(id: string) {
  return runningSessions.get(id);
}

export function getFinishedSession(id: string) {
  return finishedSessions.get(id);
}

export function getPrunedSession(id: string) {
  return prunedSessions.get(id);
}

export function deleteSession(id: string) {
  runningSessions.delete(id);
  finishedSessions.delete(id);
  // An explicit removal is not an expiry: the agent asked for the id to be
  // gone, so no tombstone is left to contradict it on the next `process log`.
  prunedSessions.delete(id);
}

export function appendOutput(session: ProcessSession, stream: "stdout" | "stderr", rawChunk: string) {
  // A credential the gateway holds never reaches a transcript through a
  // command's output (infra/exec-output-redaction.ts): the chunk is redacted
  // before any buffer takes it, secret-named `KEY=value` assignments are
  // redacted even when their values are not in `process.env`, and the joined
  // output is re-checked over the window where a value or key could straddle
  // two chunks.
  const credentials = knownCredentials();
  let chunk = redactKnownCredentials(rawChunk, credentials);
  const open = session.openRedactedAssignment?.[stream];
  if (open) {
    const continued = consumeOpenCredentialAssignment(chunk, open);
    chunk = continued.text;
    if (continued.openAssignment) {
      session.openRedactedAssignment = { ...session.openRedactedAssignment, [stream]: continued.openAssignment };
    } else if (session.openRedactedAssignment) {
      delete session.openRedactedAssignment[stream];
    }
  }
  const assigned = redactCredentialAssignments(chunk, { deferKnownPrefixes: credentials });
  chunk = assigned.text;
  if (assigned.openAssignment) {
    session.openRedactedAssignment = { ...session.openRedactedAssignment, [stream]: assigned.openAssignment };
  }
  session.pendingStdout ??= [];
  session.pendingStderr ??= [];
  session.pendingStdoutChars ??= sumPendingChars(session.pendingStdout);
  session.pendingStderrChars ??= sumPendingChars(session.pendingStderr);
  const buffer = stream === "stdout" ? session.pendingStdout : session.pendingStderr;
  const bufferChars = stream === "stdout" ? session.pendingStdoutChars : session.pendingStderrChars;
  const pendingCap = Math.min(session.pendingMaxOutputChars ?? DEFAULT_PENDING_OUTPUT_CHARS, session.maxOutputChars);
  buffer.push(chunk);
  let pendingChars = bufferChars + chunk.length;
  if (pendingChars > pendingCap) {
    session.truncated = true;
    pendingChars = capPendingBuffer(buffer, pendingChars, pendingCap);
  }
  if (stream === "stdout") {
    session.pendingStdoutChars = pendingChars;
  } else {
    session.pendingStderrChars = pendingChars;
  }
  session.totalOutputChars += chunk.length;
  const joined = redactStraddlingCredentials(session.aggregated, chunk);
  const aggregated = session.retainHead
    ? capTextHead(joined, session.maxOutputChars)
    : trimWithCap(joined, session.maxOutputChars);
  session.truncated = session.truncated || aggregated.length < session.aggregated.length + chunk.length;
  session.aggregated = aggregated;
  session.tail = tail(session.aggregated, 2000);
}

const MAX_ASSIGNMENT_STRADDLE_WINDOW = 256;

/**
 * `previous + chunk`, with a credential value or secret-named assignment that
 * straddles the boundary redacted too. Only the tail of `previous` that could
 * hold the start of one is re-checked, so the cost stays with the chunk, not
 * the whole output.
 */
function redactStraddlingCredentials(previous: string, chunk: string): string {
  if (previous.length === 0) {
    return chunk;
  }
  const credentials = knownCredentials();
  const knownReach = Math.max(0, longestKnownCredentialLength(credentials) - 1);
  const lastNewline = previous.lastIndexOf("\n");
  const lineTailStart = Math.max(lastNewline + 1, previous.length - MAX_ASSIGNMENT_STRADDLE_WINDOW);
  const knownCut = knownReach > 0 ? Math.max(0, previous.length - knownReach) : previous.length;
  const cut = Math.min(knownCut, lineTailStart);
  const combined = previous.slice(cut) + chunk;
  const knownRedacted = redactKnownCredentials(combined, credentials);
  const assignmentRedacted = redactCredentialAssignments(knownRedacted, { deferKnownPrefixes: credentials }).text;
  return previous.slice(0, cut) + assignmentRedacted;
}

export function drainSession(session: ProcessSession) {
  const stdout = session.pendingStdout.join("");
  const stderr = session.pendingStderr.join("");
  session.pendingStdout = [];
  session.pendingStderr = [];
  session.pendingStdoutChars = 0;
  session.pendingStderrChars = 0;
  return { stdout, stderr };
}

/** Did a kill end this run: a cancel, a signal, or a caller that says killed? */
function isEndedByKill(
  status: ProcessStatus,
  exitSignal: NodeJS.Signals | number | null,
  exitFailure: ProcessExitFailure | undefined,
): boolean {
  return (
    status === "killed" || (exitSignal !== null && exitSignal !== undefined) || exitFailure?.kind === "manual-cancel"
  );
}

/** What a run a halt ended is recorded as, whatever its exit looked like. */
export function describeHaltEnd(halt: ProcessHaltEnd): ProcessExitFailure {
  const by = halt.haltedBy === "operator" ? "the operator" : halt.haltedBy;
  return {
    kind: "branch-halt",
    reason: `Ended when its session was halted by ${by} at ${new Date(halt.haltedAt).toISOString()}.`,
  };
}

export function markExited(
  session: ProcessSession,
  exitCode: number | null,
  exitSignal: NodeJS.Signals | number | null,
  status: ProcessStatus,
  exitFailure?: ProcessExitFailure,
) {
  // A run the halt already recorded keeps that record: a paired computer
  // reports the end its kill caused after the kill answered (re-check of the
  // background-command halt, N6).
  if (session.exited && session.exitFailure?.kind === "branch-halt") {
    return;
  }
  // A run a halt ended is recorded as ended by the halt, not as the cancel or
  // the signal the kill looked like from inside (bash-process-halt.ts). A run
  // that finished by itself as the halt landed keeps its own exit.
  if (session.endedByHalt && isEndedByKill(status, exitSignal, exitFailure)) {
    status = "killed";
    exitFailure = describeHaltEnd(session.endedByHalt);
  }
  session.exited = true;
  session.exitCode = exitCode;
  session.exitSignal = exitSignal;
  // Only ever set, never cleared: `process poll` marks an exited session again
  // from its code and signal alone, and must not erase the reason exec gave.
  if (exitFailure) {
    session.exitFailure = exitFailure;
  }
  session.tail = tail(session.aggregated, 2000);
  moveToFinished(session, status);
}

export function markBackgrounded(session: ProcessSession) {
  session.backgrounded = true;
}

function moveToFinished(session: ProcessSession, status: ProcessStatus) {
  runningSessions.delete(session.id);

  // Clean up child process stdio streams to prevent FD leaks
  if (session.child) {
    // Destroy stdio streams to release file descriptors
    session.child.stdin?.destroy?.();
    session.child.stdout?.destroy?.();
    session.child.stderr?.destroy?.();

    // Remove all event listeners to prevent memory leaks
    session.child.removeAllListeners();

    // Clear the reference
    delete session.child;
  }

  // Clean up stdin wrapper - call destroy if available, otherwise just remove reference
  if (session.stdin) {
    // Try to call destroy/end method if exists
    if (typeof session.stdin.destroy === "function") {
      session.stdin.destroy();
    } else if (typeof session.stdin.end === "function") {
      session.stdin.end();
    }
    // Only set flag if writable
    try {
      (session.stdin as { destroyed?: boolean }).destroyed = true;
    } catch {
      // Ignore if read-only
    }
    delete session.stdin;
  }

  delete session.remoteKill;

  if (!session.backgrounded) {
    return;
  }
  finishedSessions.set(session.id, {
    id: session.id,
    command: session.command,
    scopeKey: session.scopeKey,
    startedAt: session.startedAt,
    endedAt: Date.now(),
    cwd: session.cwd,
    status,
    exitCode: session.exitCode,
    exitSignal: session.exitSignal,
    exitFailure: session.exitFailure,
    aggregated: session.aggregated,
    tail: session.tail,
    truncated: session.truncated,
    totalOutputChars: session.totalOutputChars,
    retainMs: session.retainMs,
  });
}

export function tail(text: string, max = 2000) {
  if (text.length <= max) {
    return text;
  }
  return text.slice(text.length - max);
}

function sumPendingChars(buffer: string[]) {
  let total = 0;
  for (const chunk of buffer) {
    total += chunk.length;
  }
  return total;
}

function capPendingBuffer(buffer: string[], pendingChars: number, cap: number) {
  if (pendingChars <= cap) {
    return pendingChars;
  }
  const last = buffer.at(-1);
  if (last && last.length >= cap) {
    buffer.length = 0;
    buffer.push(last.slice(last.length - cap));
    return cap;
  }
  while (buffer.length && pendingChars - buffer[0].length >= cap) {
    pendingChars -= buffer[0].length;
    buffer.shift();
  }
  if (buffer.length && pendingChars > cap) {
    const overflow = pendingChars - cap;
    buffer[0] = buffer[0].slice(overflow);
    pendingChars = cap;
  }
  return pendingChars;
}

export function trimWithCap(text: string, max: number) {
  if (text.length <= max) {
    return text;
  }
  return text.slice(text.length - max);
}

/** The counterpart of `trimWithCap` for sessions that keep the start. */
export function capTextHead(text: string, max: number) {
  if (text.length <= max) {
    return text;
  }
  return text.slice(0, max);
}

export function listRunningSessions() {
  return Array.from(runningSessions.values()).filter((s) => s.backgrounded);
}

export function listFinishedSessions() {
  return Array.from(finishedSessions.values());
}

export function clearFinished() {
  for (const session of finishedSessions.values()) {
    prunedSessions.delete(session.id);
  }
  finishedSessions.clear();
}

export function resetProcessRegistryForTests() {
  runningSessions.clear();
  finishedSessions.clear();
  prunedSessions.clear();
  stopSweeper();
}

export function setJobTtlMs(value?: number) {
  if (value === undefined || Number.isNaN(value)) {
    return;
  }
  jobTtlMs = clampTtl(value);
  stopSweeper();
  startSweeper();
}

/** How long a session stays pageable once it has finished. */
export function resolveSessionRetainMs(session: { retainMs?: number }): number {
  return session.retainMs ?? jobTtlMs;
}

function pruneFinishedSessions(now = Date.now()) {
  for (const [id, session] of finishedSessions.entries()) {
    const retainMs = resolveSessionRetainMs(session);
    if (session.endedAt >= now - retainMs) {
      continue;
    }
    finishedSessions.delete(id);
    recordPrunedSession(session, retainMs);
  }
}

function recordPrunedSession(session: FinishedSession, retainMs: number) {
  prunedSessions.set(session.id, {
    id: session.id,
    command: session.command,
    scopeKey: session.scopeKey,
    endedAt: session.endedAt,
    status: session.status,
    exitCode: session.exitCode,
    retainMs,
  });
  while (prunedSessions.size > MAX_PRUNED_TOMBSTONES) {
    const oldest = prunedSessions.keys().next();
    if (oldest.done) {
      return;
    }
    prunedSessions.delete(oldest.value);
  }
}

/** Run the expiry sweep now. Tests drive time; the sweeper is on an interval. */
export function pruneFinishedSessionsForTests(now?: number) {
  pruneFinishedSessions(now);
}

function startSweeper() {
  if (sweeper) {
    return;
  }
  // Through the periodic seam. `pruneFinishedSessions` is synchronous, so the
  // prefix charged to `timer:bash-session-prune` is the whole tick -- and this
  // period floors at 30s, the cadence 0.3.213 blocked on.
  sweeper = startPeriodicTask({
    name: "bash-session-prune",
    intervalMs: Math.max(30_000, jobTtlMs / 6),
    run: () => pruneFinishedSessions(),
    unref: true,
  });
}

function stopSweeper() {
  if (!sweeper) {
    return;
  }
  clearInterval(sweeper);
  sweeper = null;
}
