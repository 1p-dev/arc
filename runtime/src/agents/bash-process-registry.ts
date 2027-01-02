import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  consumeOpenCredentialAssignment,
  type KnownCredential,
  knownCredentials,
  longestKnownCredentialLength,
  type OpenRedactedAssignment,
  redactCredentialAssignments,
  redactKnownCredentials,
} from "../infra/exec-output-redaction.js";
import { startPeriodicTask } from "../infra/periodic-tasks.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { cutBesideValues, scrubOrderedValues, storedValueSafeCut } from "../vault/exact-scrub.js";
import { createSessionSlug as createSessionSlugId } from "./session-slug.js";

const DEFAULT_JOB_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MIN_JOB_TTL_MS = 60 * 1000; // 1 minute
const MAX_JOB_TTL_MS = 3 * 60 * 60 * 1000; // 3 hours
/** Maximum time an unread finished command's output is retained for its starting session. */
export const UNREAD_FINISHED_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
/** Grace period after the starting session reads a finished command's output so `process log` paging still works. */
export const POST_READ_FINISHED_GRACE_MS = 5 * 60 * 1000; // 5 minutes
/**
 * Ceilings on finished output held in memory, whatever each run's retention
 * says: the 24 h unread window would otherwise let finished runs pile up
 * without bound. Past a ceiling, read runs go first, then the oldest unread.
 */
export const MAX_FINISHED_SESSIONS = 200;
export const MAX_FINISHED_OUTPUT_CHARS = 20_000_000;
export const MAX_UNREAD_FINISHED_PER_SESSION = 50;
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
  /** Origin of the turn that started this exec run, carried onto its completion wake (`sessions/message-origin.ts`). */
  origin?: MessageOrigin;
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
  /**
   * Stored values, longest first. One that is still arriving is held back, so every buffer holds it whole and a reader
   * can hide it.
   */
  storedValues?: readonly string[];
  /** Keep the output as it was written (`tool-result-mask/as-written.ts`); else what looks like a key is hidden. */
  asWritten?: boolean;
  /** The last of the output with stored values hidden (`shownTail`). */
  shownTail?: string;
  /** Per-stream state for redacting secrets split across streaming output chunks. */
  streamRedaction?: Partial<Record<"stdout" | "stderr", StreamRedactionState>>;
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
  /** The kept head has reached its cap. */
  headFull?: boolean;
  /** How long this session stays pageable once finished; the global TTL if unset. */
  retainMs?: number;
  /**
   * Maximum unread retention for a finished run (defaults to 24 h when a
   * completion callback was registered for its starting session, so the woken
   * chat can still read the output; otherwise the plain TTL applies).
   */
  unreadRetainMs?: number;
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
  /** Session that started this command; only its reads mark the output read. */
  sessionKey?: string;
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
  /** Unread retention ceiling (up to 24 h) while the starting session has not yet read the output. */
  unreadRetainMs?: number;
  /** Timestamp when the starting session first read this finished run's output via process poll/log. */
  outputReadAt?: number;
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
  /** Set when the output was dropped early because a finished-output memory cap was hit. */
  evictedByCap?: "count" | "chars" | "per-session";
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

/**
 * Record that the starting session read a finished run's output (`process poll` or `process log`).
 * Once read by its starter, the output stays available for `POST_READ_FINISHED_GRACE_MS` (5 min)
 * so follow-up `process log` paging still works, never past the 24 h unread ceiling.
 * Reads from another session do not mark the starter's output as read.
 */
export function markFinishedSessionRead(id: string, readerSessionKey?: string, now = Date.now()): boolean {
  const session = finishedSessions.get(id);
  if (!session) {
    return false;
  }
  const ownerKey = session.sessionKey?.trim();
  if (ownerKey) {
    if (!readerSessionKey?.trim() || readerSessionKey.trim() !== ownerKey) {
      return false;
    }
  }
  if (session.outputReadAt === undefined) {
    session.outputReadAt = now;
  }
  return true;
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

const MIN_STREAM_LINE_TAIL = 256;
/** What stands for a stored value in the live view. */
const MASKED = "[masked]";

type StreamRedactionState = {
  /** The end of the output while it may still be completing a stored value. */
  unfinished: string;
  /** What of that end a poll has already shown. */
  shownAhead: string;
  /** Unredacted tail held back when a chunk ended on a short/known-prefix assignment value. */
  held: string;
  /** Already-emitted tail of the current unfinished line on this stream, for split-key recognition. */
  lineTail: string;
  /** True when `lineTail` starts mid-line (after truncating a long line without a newline). */
  lineTailMidLine: boolean;
  /** Open secret-named assignment whose value hit EOF without a terminator. */
  openAssignment: OpenRedactedAssignment | null;
};

function getStreamRedactionState(session: ProcessSession, stream: "stdout" | "stderr"): StreamRedactionState {
  session.streamRedaction ??= {};
  let state = session.streamRedaction[stream];
  if (!state) {
    state = { unfinished: "", shownAhead: "", held: "", lineTail: "", lineTailMidLine: false, openAssignment: null };
    session.streamRedaction[stream] = state;
  }
  return state;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) {
    i += 1;
  }
  return i;
}

function redactStreamChunk(
  state: StreamRedactionState,
  rawChunk: string,
  credentials: readonly KnownCredential[],
  asWritten: boolean,
  flush = false,
): { emit: string; removedPrior: string } {
  let chunk = redactKnownCredentials(rawChunk, credentials);
  if (state.openAssignment) {
    const continued = consumeOpenCredentialAssignment(chunk, state.openAssignment);
    chunk = continued.text;
    state.openAssignment = continued.openAssignment;
    if (state.openAssignment !== null) {
      state.lineTail = "";
      state.lineTailMidLine = true;
      return { emit: chunk, removedPrior: "" };
    }
    // We resumed mid-line after finishing the open assignment's value.
    state.lineTailMidLine = true;
  }
  const input = state.held + chunk;
  state.held = "";
  if (!input) {
    return { emit: "", removedPrior: "" };
  }

  const prior = state.lineTail;
  const combined = prior + input;
  const knownRedacted = redactKnownCredentials(combined, credentials);
  const assigned = asWritten
    ? { text: knownRedacted, openAssignment: null, deferredTail: "" }
    : redactCredentialAssignments(knownRedacted, {
        deferKnownPrefixes: flush ? undefined : credentials,
        flush,
        startsAtLineStart: !state.lineTailMidLine,
      });
  state.openAssignment = assigned.openAssignment;
  state.held = assigned.deferredTail;

  let emit: string;
  let removedPrior = "";
  if (assigned.text.startsWith(prior)) {
    emit = assigned.text.slice(prior.length);
  } else {
    const keep = commonPrefixLength(prior, assigned.text);
    removedPrior = prior.slice(keep);
    emit = assigned.text.slice(keep);
  }

  if (state.openAssignment !== null) {
    state.lineTail = "";
    state.lineTailMidLine = true;
  } else {
    const maxTail = Math.max(MIN_STREAM_LINE_TAIL, longestKnownCredentialLength(credentials));
    const lastNl = assigned.text.lastIndexOf("\n");
    const lineTail = lastNl >= 0 ? assigned.text.slice(lastNl + 1) : assigned.text;
    const startedAtLine = lastNl >= 0 || !state.lineTailMidLine;
    if (lineTail.length <= maxTail) {
      state.lineTail = lineTail;
      state.lineTailMidLine = !startedAtLine;
    } else {
      let cut = lineTail.length - maxTail;
      // Never start lineTail mid-identifier, or a non-secret name such as
      // `COMPASS` could be truncated into `PASS` on the next chunk.
      if (!asWritten && cut > 0 && /[A-Za-z0-9_.-]/u.test(lineTail[cut - 1])) {
        while (cut < lineTail.length && /[A-Za-z0-9_.-]/u.test(lineTail[cut])) {
          cut += 1;
        }
      }
      state.lineTail = lineTail.slice(cut);
      state.lineTailMidLine = true;
    }
  }

  return { emit, removedPrior };
}

function trimBufferTail(buffer: string[], chars: number): number {
  let remaining = chars;
  let removed = 0;
  while (remaining > 0 && buffer.length > 0) {
    const last = buffer[buffer.length - 1];
    if (last.length <= remaining) {
      buffer.pop();
      remaining -= last.length;
      removed += last.length;
    } else {
      buffer[buffer.length - 1] = last.slice(0, last.length - remaining);
      removed += remaining;
      remaining = 0;
    }
  }
  return removed;
}

function applyRedactedStreamOutput(
  session: ProcessSession,
  stream: "stdout" | "stderr",
  emit: string,
  removedPrior: string,
) {
  if (!emit && !removedPrior) {
    return;
  }
  session.pendingStdout ??= [];
  session.pendingStderr ??= [];
  session.pendingStdoutChars ??= sumPendingChars(session.pendingStdout);
  session.pendingStderrChars ??= sumPendingChars(session.pendingStderr);
  const buffer = stream === "stdout" ? session.pendingStdout : session.pendingStderr;
  let pendingChars = stream === "stdout" ? session.pendingStdoutChars : session.pendingStderrChars;
  if (removedPrior.length > 0) {
    pendingChars -= trimBufferTail(buffer, removedPrior.length);
  }
  if (emit.length > 0) {
    buffer.push(emit);
    pendingChars += emit.length;
  }
  const pendingCap = Math.min(session.pendingMaxOutputChars ?? DEFAULT_PENDING_OUTPUT_CHARS, session.maxOutputChars);
  if (pendingChars > pendingCap) {
    session.truncated = true;
    pendingChars = capPendingBuffer(buffer, pendingChars, pendingCap, session.storedValues);
  }
  if (stream === "stdout") {
    session.pendingStdoutChars = pendingChars;
  } else {
    session.pendingStderrChars = pendingChars;
  }
  session.totalOutputChars = Math.max(0, session.totalOutputChars - removedPrior.length + emit.length);
  const baseAggregated =
    removedPrior.length > 0 && session.aggregated.endsWith(removedPrior)
      ? session.aggregated.slice(0, -removedPrior.length)
      : session.aggregated;
  const joined = session.headFull ? baseAggregated : baseAggregated + emit;
  const aggregated = session.retainHead
    ? capTextHead(joined, session.maxOutputChars, session.storedValues)
    : trimWithCap(joined, session.maxOutputChars, session.storedValues);
  // A head cut short beside a stored value takes nothing after it.
  session.headFull ||= session.retainHead === true && aggregated.length < joined.length;
  session.truncated = session.truncated || aggregated.length < joined.length;
  session.aggregated = aggregated;
  session.tail = tail(session.aggregated, 2000);
  // Each piece holds its stored values whole, so they are hidden in it once; only a change to earlier output starts over.
  const values = session.storedValues ?? [];
  const before = removedPrior ? "" : (session.shownTail ?? "");
  const piece = tail(removedPrior ? session.aggregated : emit, 2000, values);
  session.shownTail = tail(before + scrubOrderedValues(piece, values, MASKED).text, 2000, [MASKED]);
}

export function flushPendingOutput(session: ProcessSession) {
  flushHeldStreamRedaction(session);
}

function flushHeldStreamRedaction(session: ProcessSession) {
  const streams = session.streamRedaction;
  if (!streams) {
    return;
  }
  const credentials = knownCredentials();
  for (const stream of ["stdout", "stderr"] as const) {
    const state = streams[stream];
    if (!state) {
      continue;
    }
    if (state.openAssignment?.pendingSingleQuote) {
      state.openAssignment = null;
      applyRedactedStreamOutput(session, stream, "'", "");
    }
    if (!state.held && !state.unfinished) {
      continue;
    }
    const rest = state.unfinished;
    state.unfinished = "";
    const { emit, removedPrior } = redactStreamChunk(state, rest, credentials, session.asWritten === true, true);
    applyRedactedStreamOutput(session, stream, emit, removedPrior);
  }
}

export function appendOutput(session: ProcessSession, stream: "stdout" | "stderr", rawChunk: string) {
  // A credential the gateway holds never reaches a transcript through a
  // command's output (infra/exec-output-redaction.ts): each stream redacts
  // known values and secret-named `KEY=value` assignments before either
  // pending poll buffers or `aggregated` take them, handling splits across
  // chunks without cross-contaminating stdout and stderr.
  const credentials = knownCredentials();
  const state = getStreamRedactionState(session, stream);
  const arrived = state.unfinished + rawChunk;
  const cut = storedValueSafeCut(arrived, session.storedValues ?? []);
  state.unfinished = arrived.slice(cut);
  const { emit, removedPrior } = redactStreamChunk(
    state,
    arrived.slice(0, cut),
    credentials,
    session.asWritten === true,
  );
  applyRedactedStreamOutput(session, stream, emit, removedPrior);
}

/** From this many characters on, the start of a stored value is taken for the value itself and not shown. */
const VALUE_START_CHARS = 8;

/** The end of a running command's output that waits in `unfinished`, where it is short: a prompt has to be readable. */
function waitingEnd(session: ProcessSession, stream: "stdout" | "stderr"): string {
  const end = session.streamRedaction?.[stream]?.unfinished ?? "";
  return end.length < VALUE_START_CHARS ? end : "";
}

/** A running command's whole output for a reader, its waiting ends included. */
export function readableOutput(session: ProcessSession): string {
  return session.aggregated + waitingEnds(session);
}

function waitingEnds(session: ProcessSession): string {
  return waitingEnd(session, "stdout") + waitingEnd(session, "stderr");
}

/** One poll of a stream: what came since the last one, and the waiting end, which the next poll doesn't repeat. */
function drainStream(session: ProcessSession, stream: "stdout" | "stderr"): string {
  const state = getStreamRedactionState(session, stream);
  let text = (stream === "stdout" ? session.pendingStdout : session.pendingStderr).join("");
  const repeated = Math.min(state.shownAhead.length, text.length);
  const valueStartsInIt = (session.storedValues ?? []).some((value) => {
    const at = repeated > 0 ? text.indexOf(value) : -1;
    return at !== -1 && at < repeated;
  });
  // A stored value that turned out to start there goes out whole, so the reader's check finds it.
  if (repeated > 0 && !valueStartsInIt && state.shownAhead.startsWith(text.slice(0, repeated))) {
    text = text.slice(repeated);
  }
  state.shownAhead = state.shownAhead.slice(repeated);
  const end = waitingEnd(session, stream);
  if (end.startsWith(state.shownAhead)) {
    text += end.slice(state.shownAhead.length);
    state.shownAhead = end;
  }
  return text;
}

export function drainSession(session: ProcessSession) {
  const stdout = drainStream(session, "stdout");
  const stderr = drainStream(session, "stderr");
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
  flushHeldStreamRedaction(session);
  session.exited = true;
  session.exitCode = exitCode;
  session.exitSignal = exitSignal;
  // Only ever set, never cleared: `process poll` marks an exited session again
  // from its code and signal alone, and must not erase the reason exec gave.
  if (exitFailure) {
    session.exitFailure = exitFailure;
  }
  session.tail = tail(session.aggregated, 2000, session.storedValues);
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
  // Only a run whose exit wakes its starter keeps output unread for 24 h: the
  // woken chat is told to read it. Every other run keeps the plain TTL.
  const unreadRetainMs =
    session.unreadRetainMs ??
    (session.completionCallbackRegistered && session.sessionKey?.trim() ? UNREAD_FINISHED_TTL_MS : undefined);
  finishedSessions.set(session.id, {
    id: session.id,
    command: session.command,
    scopeKey: session.scopeKey,
    ...(session.sessionKey?.trim() ? { sessionKey: session.sessionKey.trim() } : {}),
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
    ...(unreadRetainMs !== undefined ? { unreadRetainMs } : {}),
  });
  enforceFinishedCaps(session.sessionKey?.trim());
}

function finishedOutputChars(session: FinishedSession): number {
  return session.aggregated.length + session.tail.length;
}

function isUnreadFinished(session: FinishedSession): boolean {
  return session.outputReadAt === undefined;
}

/**
 * Oldest-first eviction candidate: read runs before unread ones, then by
 * when they were read or ended. `only` narrows to one starter's unread runs.
 */
function pickFinishedToEvict(only?: (session: FinishedSession) => boolean): FinishedSession | undefined {
  let best: FinishedSession | undefined;
  for (const session of finishedSessions.values()) {
    if (only && !only(session)) {
      continue;
    }
    if (!best) {
      best = session;
      continue;
    }
    const bestRead = !isUnreadFinished(best);
    const read = !isUnreadFinished(session);
    if (read !== bestRead) {
      if (read) {
        best = session;
      }
      continue;
    }
    const at = read ? (session.outputReadAt ?? session.endedAt) : session.endedAt;
    const bestAt = bestRead ? (best.outputReadAt ?? best.endedAt) : best.endedAt;
    if (at < bestAt) {
      best = session;
    }
  }
  return best;
}

function evictFinished(session: FinishedSession, reason: NonNullable<PrunedSession["evictedByCap"]>, now: number) {
  finishedSessions.delete(session.id);
  recordPrunedSession(session, Math.max(0, now - session.endedAt), reason);
}

/**
 * Hold finished output under its ceilings. Expired runs go first (with the
 * ordinary expiry tombstone), then read runs, then the oldest unread. The map
 * never exceeds MAX_FINISHED_SESSIONS + 1 entries, so each pass is bounded.
 */
function enforceFinishedCaps(starterKey: string | undefined, now = Date.now()) {
  pruneFinishedSessions(now);
  if (starterKey) {
    const ownUnread = (session: FinishedSession) => session.sessionKey === starterKey && isUnreadFinished(session);
    let unread = 0;
    for (const session of finishedSessions.values()) {
      if (ownUnread(session)) {
        unread += 1;
      }
    }
    while (unread > MAX_UNREAD_FINISHED_PER_SESSION) {
      const victim = pickFinishedToEvict(ownUnread);
      if (!victim) {
        break;
      }
      evictFinished(victim, "per-session", now);
      unread -= 1;
    }
  }
  while (finishedSessions.size > MAX_FINISHED_SESSIONS) {
    const victim = pickFinishedToEvict();
    if (!victim) {
      break;
    }
    evictFinished(victim, "count", now);
  }
  let chars = 0;
  for (const session of finishedSessions.values()) {
    chars += finishedOutputChars(session);
  }
  while (chars > MAX_FINISHED_OUTPUT_CHARS) {
    const victim = pickFinishedToEvict();
    if (!victim) {
      break;
    }
    chars -= finishedOutputChars(victim);
    evictFinished(victim, "chars", now);
  }
}

/** The last of a running command's output with stored values hidden, for a reader no later check covers. */
export function shownTail(session: ProcessSession): string {
  return tail((session.shownTail ?? "") + waitingEnds(session), 2000, [MASKED]);
}

/** The last `max` characters, or fewer where a stored value of `values` would be cut. */
export function tail(text: string, max = 2000, values: readonly string[] = []) {
  if (text.length <= max) {
    return text;
  }
  return text.slice(cutBesideValues(text, text.length - max, values, "on"));
}

function sumPendingChars(buffer: string[]) {
  let total = 0;
  for (const chunk of buffer) {
    total += chunk.length;
  }
  return total;
}

function capPendingBuffer(buffer: string[], pendingChars: number, cap: number, values?: readonly string[]) {
  if (pendingChars <= cap) {
    return pendingChars;
  }
  const last = buffer.at(-1);
  if (last && last.length >= cap) {
    buffer.length = 0;
    buffer.push(tail(last, cap, values));
    return buffer[0].length;
  }
  while (buffer.length && pendingChars - buffer[0].length >= cap) {
    pendingChars -= buffer[0].length;
    buffer.shift();
  }
  if (buffer.length && pendingChars > cap) {
    const rest = pendingChars - buffer[0].length;
    buffer[0] = tail(buffer[0], cap - rest, values);
    pendingChars = rest + buffer[0].length;
  }
  return pendingChars;
}

export function trimWithCap(text: string, max: number, values?: readonly string[]) {
  return tail(text, max, values);
}

/** The counterpart of `trimWithCap` for sessions that keep the start. */
export function capTextHead(text: string, max: number, values: readonly string[] = []) {
  if (text.length <= max) {
    return text;
  }
  return text.slice(0, cutBesideValues(text, max, values, "back"));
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

function resolveFinishedExpiryAt(session: FinishedSession): { expiryAt: number; effectiveRetainMs: number } {
  const baseRetainMs = resolveSessionRetainMs(session);
  if (session.unreadRetainMs !== undefined) {
    const hardRetainMs = Math.max(baseRetainMs, session.unreadRetainMs);
    const hardExpiryAt = session.endedAt + hardRetainMs;
    const expiryAt =
      session.outputReadAt !== undefined
        ? Math.min(hardExpiryAt, session.outputReadAt + POST_READ_FINISHED_GRACE_MS)
        : hardExpiryAt;
    return {
      expiryAt,
      effectiveRetainMs: Math.max(0, expiryAt - session.endedAt),
    };
  }
  return {
    expiryAt: session.endedAt + baseRetainMs,
    effectiveRetainMs: baseRetainMs,
  };
}

function pruneFinishedSessions(now = Date.now()) {
  for (const [id, session] of finishedSessions.entries()) {
    const { expiryAt, effectiveRetainMs } = resolveFinishedExpiryAt(session);
    if (expiryAt >= now) {
      continue;
    }
    finishedSessions.delete(id);
    recordPrunedSession(session, effectiveRetainMs);
  }
}

function recordPrunedSession(session: FinishedSession, retainMs: number, evictedByCap?: PrunedSession["evictedByCap"]) {
  prunedSessions.set(session.id, {
    id: session.id,
    command: session.command,
    scopeKey: session.scopeKey,
    endedAt: session.endedAt,
    status: session.status,
    exitCode: session.exitCode,
    retainMs,
    ...(evictedByCap ? { evictedByCap } : {}),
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
