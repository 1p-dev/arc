import { readJobOriginForSession } from "../jobs/store/job-origin.js";
import {
  type InputProvenance,
  isHarnessSessionReport,
  readHttpApiSourceChannel,
} from "../sessions/input-provenance.js";
import {
  type MessageOrigin,
  moreOutsideOrigin,
  resolveTurnOrigin,
  type TurnOrigin,
} from "../sessions/message-origin.js";
import { isSubagentSessionKey } from "../sessions/session-key-utils.js";
import {
  noticeOriginForSession,
  readSessionCreatorOrigin,
  readSessionLastTurnOrigin,
  readSessionOrigin,
} from "../sessions/session-origin.js";
import { mergeScheduledJobs, scheduledJobOfEventContext, scheduledJobsStamp } from "../sessions/turn-scheduled-jobs.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../utils/message-channel.js";
import { readSessionLastTurn } from "./pi-embedded-runner/run/session-last-turn.js";

/**
 * A turn's origin (`sessions/message-origin.ts`), read once when its run
 * starts and held for the run, so every rule that asks where the turn came
 * from (inside or outside, the operator's devices) reads one answer, and
 * every message the turn sends another session carries it.
 */

/** What a run knows that its turn's origin is read from. */
export type TurnOriginRun = {
  sessionKey?: string;
  inputProvenance?: InputProvenance;
  inputSystemEntry?: unknown;
  inputSystemEntries?: readonly unknown[];
  /** The stamp a door with no provenance gives its message (a webhook's). */
  messageOrigin?: MessageOrigin;
  trigger?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: string;
  telephonyTurn?: boolean;
  messageChannel?: string;
  messageProvider?: string;
  /** The scheduled job whose run this is, by id: set by the scheduler's run, never by a hook's (`cron/isolated-agent/run.ts`). */
  scheduledJob?: string;
};

/** The channel is an external messaging channel: not the dashboard and not internal. */
function isExternalMessagingChannel(channel: string | undefined): boolean {
  const normalized = channel ? normalizeMessageChannel(channel) : undefined;
  return Boolean(normalized && isDeliverableMessageChannel(normalized));
}

/** A turn's origin, and the origin of the message that starts it when that message has its own. */
export type ReadTurnOrigin = TurnOrigin & { messageOrigin?: MessageOrigin };

/** Reads the session's row and its job, then decides. A store that will not read leaves the turn outside. */
export function readTurnOrigin(run: TurnOriginRun): ReadTurnOrigin {
  const sessionKey = run.sessionKey?.trim();
  let sessionOrigin: MessageOrigin | undefined;
  let jobOrigin: MessageOrigin | undefined;
  let unreadable = false;
  if (sessionKey) {
    try {
      sessionOrigin = readSessionOrigin(sessionKey);
      jobOrigin = isSubagentSessionKey(sessionKey) ? readJobOriginForSession(sessionKey) : undefined;
    } catch {
      unreadable = true;
    }
  }
  const provenance = run.inputProvenance;
  // A harness session's report is from another session too, as the same harness's `teammate` send is.
  const fromAnotherSession = provenance?.kind === "inter_session" || isHarnessSessionReport(provenance);
  const systemEntry =
    provenance?.kind === "internal_system" ||
    (!provenance && (run.inputSystemEntry !== undefined || (run.inputSystemEntries?.length ?? 0) > 0));
  const stamped = provenance?.origin ?? run.messageOrigin;
  // A system entry with no stamp: a callback an earlier turn scheduled is
  // outside; any other continues the session's last turn.
  const scheduledEntry = systemEntry && stamped === undefined && isScheduledEntry(run);
  const lastTurnOrigin =
    systemEntry && stamped === undefined && !scheduledEntry && sessionKey && !unreadable
      ? readLastTurnOrigin(sessionKey)
      : undefined;
  const entry = {
    provenanceKind: provenance?.kind,
    httpApi: Boolean(readHttpApiSourceChannel(provenance)),
    trigger: run.trigger,
    senderIsOwner: run.senderIsOwner,
    ownerAuthoritySource: run.ownerAuthoritySource,
    telephonyTurn: run.telephonyTurn,
    externalChannel: isExternalMessagingChannel(run.messageChannel ?? run.messageProvider),
  };
  const turn = resolveTurnOrigin({
    sessionOrigin,
    jobOrigin,
    unreadable,
    messageOrigin: stamped,
    fromAnotherSession,
    systemEntry,
    scheduledEntry,
    lastTurnOrigin,
    entry,
  });
  // The message's own origin: its stamp, else, for a message entering here,
  // what its door says, and for the runtime's own entry what it continues. A
  // message from another session without one has none, and neither has a
  // scheduled callback without one.
  const messageOrigin =
    stamped ??
    (fromAnotherSession || unreadable
      ? undefined
      : resolveTurnOrigin({
          sessionOrigin: sessionOrigin === "operator" ? sessionOrigin : undefined,
          messageOrigin: undefined,
          fromAnotherSession,
          systemEntry,
          scheduledEntry,
          lastTurnOrigin,
          entry,
        }).origin);
  // The scheduled jobs it descends from: its own run's, a timer's whose callback it is, and those the message it takes
  // was sent on behalf of (`sessions/turn-scheduled-jobs.ts`).
  const scheduledJobs = mergeScheduledJobs(
    run.scheduledJob ? [run.scheduledJob] : undefined,
    provenance?.scheduledJobs,
    timerJobsOf(run),
  );
  return { ...turn, ...scheduledJobsStamp(scheduledJobs), ...(messageOrigin ? { messageOrigin } : {}) };
}

/** The timers whose callbacks start this turn, by their ids (`cron/service/timer.ts` puts each in its entry's data). */
function timerJobsOf(run: TurnOriginRun): string[] | undefined {
  const ids: string[] = [];
  for (const entry of [run.inputSystemEntry, ...(run.inputSystemEntries ?? [])]) {
    if (typeof entry !== "object" || entry === null || (entry as { type?: unknown }).type !== "timer-callback") {
      continue;
    }
    const timerId = (entry as { data?: { timerId?: unknown } }).data?.timerId;
    if (typeof timerId === "string") {
      ids.push(timerId);
    }
  }
  return ids;
}

/** The provenance tool a heartbeat a scheduled job woke carries (`infra/sentry-runner.ts`). */
export const SCHEDULED_EVENT_SOURCE_TOOL = "scheduled-event";

/**
 * Pure. The provenance of a heartbeat scheduled jobs' events start: the
 * runtime's own entry, marked as scheduled, carrying the most outside of the
 * events' origins, and none when any event has none (so it is outside).
 */
export function scheduledEventProvenance(
  events: readonly { origin?: MessageOrigin; contextKey?: string | null }[],
): InputProvenance {
  let origin: MessageOrigin | undefined = events[0]?.origin;
  for (const event of events) {
    origin = event.origin === undefined || origin === undefined ? undefined : moreOutsideOrigin(origin, event.origin);
  }
  // The jobs whose events these are, so the turn they start carries them.
  const jobs = events.flatMap((event) => scheduledJobOfEventContext(event.contextKey) ?? []);
  return {
    kind: "internal_system",
    sourceTool: SCHEDULED_EVENT_SOURCE_TOOL,
    ...(origin ? { origin } : {}),
    ...scheduledJobsStamp(jobs),
  };
}

/** A timer's callback, or a heartbeat a scheduled job woke: an entry an earlier turn scheduled to fire later. */
function isScheduledEntry(run: TurnOriginRun): boolean {
  if (
    run.inputProvenance?.kind === "internal_system" &&
    run.inputProvenance.sourceTool === SCHEDULED_EVENT_SOURCE_TOOL
  ) {
    return true;
  }
  const entries = [run.inputSystemEntry, ...(run.inputSystemEntries ?? [])];
  return entries.some(
    (entry) => typeof entry === "object" && entry !== null && (entry as { type?: unknown }).type === "timer-callback",
  );
}

/**
 * The origin of the session's last turn: the one this process last ran,
 * else the one its row records. A row that will not read gives none, since
 * the session's own record was read just before.
 */
function readLastTurnOrigin(sessionKey: string): MessageOrigin | undefined {
  const last = readSessionLastTurn([sessionKey]);
  const inMemory = last ? (last.inputProvenance?.origin ?? last.messageOrigin) : undefined;
  if (inMemory) {
    return inMemory;
  }
  try {
    return readSessionLastTurnOrigin(sessionKey);
  } catch {
    return undefined;
  }
}

type HeldTurnOrigin = { origin: TurnOrigin; holds: number };

const heldTurnOrigins = resolveGlobalSingleton(Symbol.for("player-one.turnOrigins"), () => ({
  byRunId: new Map<string, HeldTurnOrigin>(),
})).byRunId;

/**
 * Holds a run's turn origin for as long as the run lasts; the returned
 * function lets it go. Set once: a run already holding one keeps it, so
 * nothing later in the run, a retry under the same run id included, can
 * change where the turn came from. The session the run is a turn of, when
 * named, remembers it as its latest run, for a report on the session's work
 * that names no run (`reportOriginFor`).
 */
export function holdRunTurnOrigin(runId: string | undefined, origin: TurnOrigin, sessionKey?: string): () => void {
  const id = runId?.trim();
  if (!id) {
    return () => {};
  }
  const held = heldTurnOrigins.get(id);
  if (held) {
    held.holds += 1;
  } else {
    heldTurnOrigins.set(id, { origin: { ...origin }, holds: 1 });
  }
  const session = sessionKey?.trim();
  if (session) {
    rememberBounded(latestRunOfSession, session, id);
  }
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const current = heldTurnOrigins.get(id);
    if (!current) {
      return;
    }
    current.holds -= 1;
    if (current.holds <= 0) {
      heldTurnOrigins.delete(id);
      rememberEndedRunOrigin(id, current.origin);
    }
  };
}

/**
 * The origin of the turn a run is executing. A run this process does not hold
 * (an unknown id, a tool built without its run) is an unstamped turn: outside.
 */
export function readRunTurnOrigin(runId: string | undefined): TurnOrigin {
  const id = runId?.trim();
  const held = id ? heldTurnOrigins.get(id) : undefined;
  return held ? { ...held.origin } : { passedOn: true };
}

/** Ended runs whose origin a report on them still needs, and each session's latest run: the newest, bounded. */
const REPORT_MEMORY_LIMIT = 4096;

const reportMemory = resolveGlobalSingleton(Symbol.for("player-one.turnOriginReports"), () => ({
  endedByRunId: new Map<string, TurnOrigin>(),
  latestRunBySession: new Map<string, string>(),
}));
const endedTurnOrigins = reportMemory.endedByRunId;
const latestRunOfSession = reportMemory.latestRunBySession;

function rememberBounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > REPORT_MEMORY_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
}

function rememberEndedRunOrigin(runId: string, origin: TurnOrigin): void {
  rememberBounded(endedTurnOrigins, runId, { ...origin });
}

/**
 * The origin a report on a session's work carries: an announce back, a wake,
 * a reminder, a recovery. It is the more outside of the origin the reporting
 * run held (still running, or ended in this process) and the session's own;
 * the run's alone for a session that records none. The reporting run is the
 * one named, else the session's latest. With no run this process knows of,
 * it is the session's own.
 */
export function reportOriginFor(params: { runId?: string; sessionKey?: string }): MessageOrigin | undefined {
  const sessionOrigin = noticeOriginForSession(params.sessionKey);
  const id = params.runId?.trim() || (params.sessionKey ? latestRunOfSession.get(params.sessionKey.trim()) : undefined);
  const run = id ? (heldTurnOrigins.get(id)?.origin ?? endedTurnOrigins.get(id)) : undefined;
  if (!run) {
    return sessionOrigin;
  }
  return sessionOrigin === undefined ? run.origin : moreOutsideOrigin(run.origin, sessionOrigin);
}

/**
 * The origin a session's own record gives the work it created (a message it
 * queued, a timer or job it set): the more outside of its row's
 * (`creatorOriginOfSessionRow`) and its job's. None for a session that shows
 * neither, and none when they will not read.
 */
export function readSourceSessionOrigin(sessionKey: string): MessageOrigin | undefined {
  try {
    const session = readSessionCreatorOrigin(sessionKey);
    const job = isSubagentSessionKey(sessionKey) ? readJobOriginForSession(sessionKey) : undefined;
    if (session === undefined || job === undefined) {
      return session ?? job;
    }
    return moreOutsideOrigin(session, job);
  } catch {
    return undefined;
  }
}

export function resetRunTurnOriginsForTest(): void {
  heldTurnOrigins.clear();
  endedTurnOrigins.clear();
  latestRunOfSession.clear();
}
