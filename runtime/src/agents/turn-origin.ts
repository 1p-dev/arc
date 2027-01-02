import { resolveA2aHostedTurn } from "../a2a/conversation/hosted-turn.js";
import { channelCanAnswerAsOperator } from "../channels/operator/inbound-authority.js";
import { noteOperatorWordInRun } from "../channels/operator/operator-answer-run-gate.js";
import { loadConfig } from "../config/config.js";
import {
  readJobOrigin,
  readJobOriginForSession,
  readJobScheduledJobs,
  readJobScheduledJobsForSession,
} from "../jobs/store/job-origin.js";
import {
  readJobOwnerAuthorityWithheld,
  readJobOwnerAuthorityWithheldForSessionIfStoreOpen,
} from "../jobs/store/job-owner-authority.js";
import { normalizeMainKey } from "../routing/session-key.js";
import { externalDirectChatOf } from "../sessions/external-direct-chat.js";
import {
  type InputProvenance,
  isHarnessSessionReport,
  isOtherAgentsMessage,
  isReceivedSessionMessage,
  ownScheduledJobsOfRun,
  readHttpApiSourceChannel,
} from "../sessions/input-provenance.js";
import {
  isOwnerAuthorityWithheldSystemInput,
  isSelfOriginatingSystemEntry,
  type MessageOrigin,
  moreOutsideOrigin,
  resolveTurnOrigin,
  type TurnOrigin,
  type TurnOriginUnverifiedReason,
  turnProvenanceStamp,
} from "../sessions/message-origin.js";
import { FLOW_SOURCE_CHANNEL } from "../sessions/remote-author.js";
import {
  deriveSessionChatType,
  isA2aSessionKeyShape,
  isAcpSessionKey,
  isCronSessionKey,
  isFlowdownSessionKey,
  isSubagentSessionKey,
  isVoiceCallExtensionSessionKey,
  isVoiceSessionKey,
  parseAgentSessionKey,
} from "../sessions/session-key-utils.js";
import {
  readSessionAgentCreated,
  readSessionCreatorOrigin,
  readSessionPreTurnStartLastTurn,
  readSessionLastTurnOrigin,
  readSessionLastTurnRecorded,
  readSessionLastTurnScheduledJobs,
  readSessionNoticeOrigin,
  readSessionOrigin,
  readSessionScheduledJobs,
  readSessionStartedBy,
} from "../sessions/session-origin.js";
import {
  mergeScheduledJobsCarriers,
  type ScheduledJobMakers,
  type ScheduledJobsCarrier,
  type ScheduledJobsStamp,
  scheduledJobOfEventContext,
  scheduledJobsStamp,
  timerCallbackScheduledJobs,
} from "../sessions/turn-scheduled-jobs.js";
import * as turnStartTranscript from "../sessions/turn-start-transcript.js";
import type { TurnStartTranscriptCheck } from "../sessions/turn-start-transcript.js";
import type { TurnUseContext } from "../sessions/turn-use-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../utils/message-channel.js";
import { isLiveTelephonyVoiceSession, readLiveVoiceSessionOrigin } from "../voice/live-session-origin.js";
import { readSessionLastTurn } from "./pi-embedded-runner/run/session-last-turn.js";
import { resolveAgentLocalResourcePrincipal } from "./policy/local-resource-principal.js";
import { isContactsChat, withSessionPassOnMark } from "./tools/policy/inside-session.js";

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
  /** Producer-stamped webhook endpoint ID (`whk_...`) or `hooks.mappings` ID for a hook ingress run (T-1210). */
  hookSourceId?: string;
  trigger?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: string;
  telephonyTurn?: boolean;
  messageChannel?: string;
  messageProvider?: string;
  /** The scheduled jobs whose run this is, by id: set by the scheduler's run, never by a hook's (`cron/isolated-agent/run.ts`). */
  scheduledJobs?: readonly string[];
  /** And their maker stamps, the job's own taken as it fired (`cron/scheduled-lineage.ts`). */
  scheduledJobMakers?: ScheduledJobMakers;
  /** Owner authority withheld for this run (e.g. scheduled job set from a harness-notice turn). */
  ownerAuthorityWithheld?: boolean;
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
  let sessionJobs: ScheduledJobsCarrier | undefined;
  let jobOrigin: MessageOrigin | undefined;
  let jobJobs: ScheduledJobsCarrier | undefined;
  let jobOwnerAuthorityWithheld = false;
  let unreadable = false;
  if (sessionKey) {
    try {
      sessionOrigin = readSessionOrigin(sessionKey);
      // The jobs the session was started with: every turn of a helper a scheduled turn started carries them (G1).
      sessionJobs = readSessionScheduledJobs(sessionKey);
      jobOrigin = isSubagentSessionKey(sessionKey) ? readJobOriginForSession(sessionKey) : undefined;
      // And those of the turn that created the job it works for, whoever runs the job later.
      jobJobs = isSubagentSessionKey(sessionKey) ? readJobScheduledJobsForSession(sessionKey) : undefined;
      jobOwnerAuthorityWithheld = isSubagentSessionKey(sessionKey)
        ? readJobOwnerAuthorityWithheldForSessionIfStoreOpen(sessionKey)
        : false;
    } catch {
      unreadable = true;
    }
  }
  const provenance = run.inputProvenance;
  const acpProgressNotice =
    (provenance?.kind === "internal_system" && provenance.sourceTool === "acp-progress") ||
    [run.inputSystemEntry, ...(run.inputSystemEntries ?? [])].some(
      (item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "acp-progress",
    );
  // A harness session's report and any waking `acp-progress` notice are passed on from another session, never the
  // operator's own turn, so `passedOn` stays true even when stamped with an inside origin.
  const fromAnotherSession =
    provenance?.kind === "inter_session" || isHarnessSessionReport(provenance) || acpProgressNotice;
  const systemEntry =
    provenance?.kind === "internal_system" ||
    (!provenance && (run.inputSystemEntry !== undefined || (run.inputSystemEntries?.length ?? 0) > 0));
  const stamped = provenance?.origin ?? run.messageOrigin;
  // A system entry with no stamp: a callback an earlier turn scheduled is
  // outside; any other continues the session's last turn.
  const scheduledEntry = systemEntry && stamped === undefined && isScheduledEntry(run);
  const hasExplicitInputSystemEntry = run.inputSystemEntry !== undefined || (run.inputSystemEntries?.length ?? 0) > 0;
  // Turnless steps (heartbeat, exec-event, maintenance, internal_system with no turn of their own) take the session's
  // own origin (narrowed by jobOrigin), not lastTurnOrigin and never doorDefault (Design Gate items 2 & 13).
  const turnlessSessionStep =
    !scheduledEntry &&
    stamped === undefined &&
    !fromAnotherSession &&
    (run.trigger === "heartbeat" ||
      run.messageProvider === "exec-event" ||
      (provenance?.kind === "internal_system" && !hasExplicitInputSystemEntry));
  let effectiveSessionOrigin = sessionOrigin;
  if (effectiveSessionOrigin === undefined && jobOrigin !== undefined) {
    effectiveSessionOrigin = jobOrigin;
  }
  if (turnlessSessionStep && effectiveSessionOrigin === undefined && sessionKey && !unreadable) {
    try {
      const isSentryRun = run.trigger === "heartbeat" || run.messageProvider === "exec-event";
      if (
        isUnrecordedOperatorDashboardSession(sessionKey) ||
        (isSentryRun && isUnrecordedOperatorIsolatedSentrySession(sessionKey))
      ) {
        effectiveSessionOrigin = "operator";
      }
    } catch {
      unreadable = true;
    }
  }
  const lastTurn =
    systemEntry && !turnlessSessionStep && stamped === undefined && !scheduledEntry && sessionKey && !unreadable
      ? readLastTurnStamp(sessionKey)
      : undefined;
  const lastTurnOrigin = lastTurn?.origin;
  const lastTurnRecorded = lastTurn?.recorded === true;
  // A helper, a teammate's session, a coding harness, or any session an agent created under a key it named: its door
  // is not the operator's. Read from the row; a store that will not read counts as agent-created.
  const agentStartedSession = Boolean(sessionKey && readAgentCreated(sessionKey));
  const entry = {
    provenanceKind: provenance?.kind,
    httpApi: Boolean(readHttpApiSourceChannel(provenance)),
    trigger: run.trigger,
    senderIsOwner: run.senderIsOwner,
    ownerAuthoritySource: run.ownerAuthoritySource,
    telephonyTurn: run.telephonyTurn,
    externalChannel: isExternalMessagingChannel(run.messageChannel ?? run.messageProvider),
    ...(sessionKey ? { chatType: deriveSessionChatType(sessionKey) } : {}),
  };
  const turn = resolveTurnOrigin({
    sessionOrigin: effectiveSessionOrigin,
    jobOrigin,
    unreadable,
    messageOrigin: stamped,
    fromAnotherSession,
    systemEntry,
    scheduledEntry,
    turnlessSessionStep,
    lastTurnOrigin,
    lastTurnRecorded,
    agentStartedSession,
    entry,
  });
  // The message's own origin: its stamp, else, for a message entering here,
  // what its door says, and for the runtime's own entry what it continues. A
  // message from another session without one has none, and neither has a
  // scheduled callback without one.
  const doorOrigin =
    stamped !== undefined || fromAnotherSession || unreadable
      ? undefined
      : resolveTurnOrigin({
          sessionOrigin: effectiveSessionOrigin === "operator" ? effectiveSessionOrigin : undefined,
          messageOrigin: undefined,
          fromAnotherSession,
          systemEntry,
          scheduledEntry,
          turnlessSessionStep,
          lastTurnOrigin,
          lastTurnRecorded,
          agentStartedSession,
          entry,
        });
  // An origin only a chat's door gave (`doorDefault`) is never recorded as the message's: the run would stamp it, and
  // the session's record of its latest turn would read it later as a plain, recorded operator turn (the #208 second
  // look, item 9). Recorded as none, the next entry that continues it is outside.
  const messageOrigin = stamped ?? (doorOrigin?.doorDefault ? undefined : doorOrigin?.origin);
  // The scheduled jobs it descends from, each with its maker stamp: its own run's, a timer's whose callback it is, and
  // those the message it takes was sent on behalf of (`sessions/turn-scheduled-jobs.ts`).
  // An entry that continues the session's last turn (a lock's grant, a restart's resume) carries that turn's jobs, as
  // it carries its origin; the session's own jobs, and those of the job it works for, come with every turn.
  //
  // A message another session sent carries its sender's jobs: they judge this turn, and go no further (A-1125-28,
  // the Arc lead's ruling on Frank's rule of 24 Nov). They are kept apart as `receivedScheduledJobs`, which
  // `scheduledJobsStamp` leaves out of everything this turn sends, starts or records, so a job's mark goes one hop.
  const received = isReceivedSessionMessage(provenance);
  const own = mergeScheduledJobsCarriers(
    run,
    received ? undefined : provenance,
    ...timerJobsOf(run),
    lastTurn,
    sessionJobs,
    jobJobs,
  );
  const scheduledJobs = received ? mergeScheduledJobsCarriers(own, provenance) : own;
  const ownIds = new Set((own.scheduledJobs ?? []).map((id) => id.toLowerCase()));
  const receivedOnly = (scheduledJobs.scheduledJobs ?? []).filter((id) => !ownIds.has(id.toLowerCase()));
  // A store that would not read: the inside rule refuses the turn outright (`agents/tools/policy/operator-devices.ts`).
  const unreadableMark = unreadable === true ? { unreadable: true as const } : {};
  const unverifiedMark =
    turn.origin === undefined && !unreadable && lastTurn?.unverifiedReason
      ? { unverifiedReason: lastTurn.unverifiedReason }
      : {};
  // Narrow by recorded scheduledJobMakers: an explicitly outside makerSessionKey on any carried scheduled job
  // keeps the turn outside even if an earlier stamp carried operator (Design Gate item 4).
  const narrowedTurn = narrowTurnByScheduledJobMakers(turn, scheduledJobs.scheduledJobMakers);
  const hookSourceId =
    narrowedTurn.origin === "hook" && !unreadable && typeof run.hookSourceId === "string" && run.hookSourceId.trim()
      ? run.hookSourceId.trim()
      : undefined;
  const ownerAuthorityWithheld =
    run.ownerAuthorityWithheld === true ||
    jobOwnerAuthorityWithheld ||
    isOwnerAuthorityWithheldSystemInput({
      inputProvenance: provenance,
      inputSystemEntry: run.inputSystemEntry,
      inputSystemEntries: run.inputSystemEntries,
    });
  return {
    ...narrowedTurn,
    ...scheduledJobs,
    ...(isOtherAgentsMessage(provenance, sessionKey) ? { fromOtherAgent: true as const } : {}),
    ...(receivedOnly.length > 0 ? { receivedScheduledJobs: receivedOnly } : {}),
    ...unreadableMark,
    ...unverifiedMark,
    ...(ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
    ...(hookSourceId ? { hookSourceId } : {}),
    ...(messageOrigin ? { messageOrigin } : {}),
  };
}

export function narrowTurnByScheduledJobMakers(turn: TurnOrigin, makers: ScheduledJobMakers | undefined): TurnOrigin {
  if (!makers || turn.origin !== "operator") {
    return turn;
  }
  for (const stamp of Object.values(makers)) {
    const makerSession = stamp?.makerSessionKey?.trim();
    if (!makerSession) {
      continue;
    }
    const makerOrigin = readSourceSessionOrigin(makerSession);
    if (makerOrigin !== undefined && makerOrigin !== "operator") {
      return {
        ...turn,
        origin: moreOutsideOrigin(turn.origin, makerOrigin) ?? "cron",
        passedOn: true,
      };
    }
    const chatType = deriveSessionChatType(makerSession);
    if (isA2aSessionKeyShape(makerSession) || chatType === "group" || chatType === "channel") {
      const outside: MessageOrigin = isA2aSessionKeyShape(makerSession) ? "remote" : "group";
      return { ...turn, origin: moreOutsideOrigin(turn.origin, outside) ?? "cron", passedOn: true };
    }
  }
  return turn;
}

/**
 * The timers whose callbacks start this turn, by their ids, and the jobs the
 * turns that set them descend from, with their maker stamps
 * (`cron/service/timer.ts` puts them in each entry's data).
 */
function timerJobsOf(run: TurnOriginRun): ScheduledJobsStamp[] {
  const carriers: ScheduledJobsStamp[] = [];
  for (const entry of [run.inputSystemEntry, ...(run.inputSystemEntries ?? [])]) {
    if (typeof entry !== "object" || entry === null || (entry as { type?: unknown }).type !== "timer-callback") {
      continue;
    }
    carriers.push(timerCallbackScheduledJobs((entry as { data?: unknown }).data));
  }
  return carriers;
}

/** The provenance tool a heartbeat a scheduled job woke carries (`infra/sentry-runner.ts`). */
export const SCHEDULED_EVENT_SOURCE_TOOL = "scheduled-event";

/**
 * Pure. The provenance of a heartbeat scheduled jobs' events start: the
 * runtime's own entry, marked as scheduled, carrying the most outside of the
 * events' origins, and none when any event has none (so it is outside).
 */
export function scheduledEventProvenance(
  events: readonly ({
    origin?: MessageOrigin;
    contextKey?: string | null;
  } & ScheduledJobsCarrier)[],
): InputProvenance {
  let origin: MessageOrigin | undefined = events[0]?.origin;
  for (const event of events) {
    origin = event.origin === undefined || origin === undefined ? undefined : moreOutsideOrigin(origin, event.origin);
  }
  // The jobs whose events these are, with their maker stamps, so the turn they start carries them.
  const jobs = mergeScheduledJobsCarriers(
    ...events.map((event) =>
      mergeScheduledJobsCarriers({ scheduledJobs: [scheduledJobOfEventContext(event.contextKey) ?? ""] }, event),
    ),
  );
  return {
    kind: "internal_system",
    sourceTool: SCHEDULED_EVENT_SOURCE_TOOL,
    ...(origin ? { origin } : {}),
    ...jobs,
  };
}

/** The provenance tool a job's notice to the chat it reports to carries (`jobNoticeProvenance`). */
export const JOB_NOTICE_SOURCE_TOOL = "job-notice";

/**
 * What a job's notice to a session carries (an attention bubble, a coordinator that never started, a coordinator's
 * question): the runtime's own entry, with the more outside of the origin the job records and the session's own
 * (`noticeTurnForSession`), and the scheduled jobs both descend from. None when either shows none, or the job's record
 * will not read, so the notice is outside: a job an outside turn created never starts an inside turn in the chat it
 * reports to (T-inside-rule, item 2). It continues no turn of the session (`isScheduledEntry`).
 */
export function jobNoticeProvenance(jobId: string, sessionKey: string): InputProvenance {
  const session = noticeTurnForSession(sessionKey);
  let jobOrigin: MessageOrigin | undefined;
  let jobJobs: ScheduledJobsStamp | undefined;
  let jobOwnerAuthorityWithheld = false;
  try {
    jobOrigin = readJobOrigin(jobId);
    jobJobs = readJobScheduledJobs(jobId);
    jobOwnerAuthorityWithheld = readJobOwnerAuthorityWithheld(jobId);
  } catch {
    jobOrigin = undefined;
    jobOwnerAuthorityWithheld = true;
  }
  return {
    kind: "internal_system",
    sourceTool: JOB_NOTICE_SOURCE_TOOL,
    // `moreOutsideOrigin` ranks none as the most outside, so either side's none is the notice's.
    ...turnProvenanceStamp({
      origin: moreOutsideOrigin(jobOrigin, session.origin),
      passedOn: true,
      ...(jobOwnerAuthorityWithheld || session.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
      ...mergeScheduledJobsCarriers(session, jobJobs),
    }),
  };
}

/**
 * A timer's callback, or a heartbeat a scheduled job woke: an entry an earlier turn scheduled to fire later. And a
 * flow's step injected into the session (`flowInputProvenance`, `sourceChannel: "flow"`), and a job's notice
 * (`jobNoticeProvenance`): it continues no turn of this session, so with no stamp of its own it is outside, never the
 * session's last turn's (T-inside-rule).
 */
function isScheduledEntry(run: TurnOriginRun): boolean {
  if (run.inputProvenance?.kind === "internal_system" && run.inputProvenance.sourceChannel === FLOW_SOURCE_CHANNEL) {
    return true;
  }
  if (
    run.inputProvenance?.kind === "internal_system" &&
    (run.inputProvenance.sourceTool === SCHEDULED_EVENT_SOURCE_TOOL ||
      run.inputProvenance.sourceTool === JOB_NOTICE_SOURCE_TOOL)
  ) {
    return true;
  }
  const entries = [run.inputSystemEntry, ...(run.inputSystemEntries ?? [])];
  return entries.some(isSelfOriginatingSystemEntry);
}

function checkTurnStartLatest(sessionKey: string): TurnStartTranscriptCheck {
  let readCheck: typeof turnStartTranscript.readSessionTurnStartCheck | undefined;
  try {
    readCheck =
      typeof turnStartTranscript.readSessionTurnStartCheck === "function"
        ? turnStartTranscript.readSessionTurnStartCheck
        : undefined;
  } catch {
    readCheck = undefined;
  }
  if (readCheck) {
    return readCheck(sessionKey);
  }
  return turnStartTranscript.readSessionTurnStartIsLatest(sessionKey)
    ? { status: "matched" }
    : { status: "mismatched" };
}

function unverifiedReasonForCheck(
  status: Exclude<TurnStartTranscriptCheck["status"], "matched">,
): TurnOriginUnverifiedReason {
  switch (status) {
    case "scan-cap-exceeded":
      return "turn-start-scan-cap";
    case "unreadable":
      return "unreadable-transcript";
    case "mismatched":
      return "turn-start-mismatch";
    case "missing":
      return "no-turn-start";
  }
}

/**
 * The origin of the session's last turn: the one this process last ran,
 * else the one its row records; and whether it has a last turn on record at
 * all, with an origin or without one. A row that will not read counts as a
 * turn on record with no origin, so the entry after it is outside.
 */
function readLastTurnStamp(sessionKey: string): {
  origin?: MessageOrigin;
  recorded: boolean;
  unverifiedReason?: TurnOriginUnverifiedReason;
  /** True only when the row/transcript predates turn-start markers (legacy `lastTurn` fallback). */
  predatesTurnStarts?: true;
} & ScheduledJobsStamp {
  const last = readSessionLastTurn([sessionKey]);
  // The turn this process last ran is the session's latest, and its origin is final: none when it had none. The row
  // is never read then, since it may still hold an earlier turn (PR #205 round 2).
  if (last) {
    return {
      ...turnProvenanceStamp({
        origin: last.inputProvenance?.origin ?? last.messageOrigin,
        passedOn: false,
        // Its own jobs only: never those a message it took carried (A-1125-28).
        ...ownScheduledJobsOfRun(last),
      }),
      recorded: true,
    };
  }
  try {
    // After a restart, the row's record of the latest turn's start (`readSessionLastTurnOrigin`).
    const origin = readSessionLastTurnOrigin(sessionKey);
    const recorded = origin !== undefined || readSessionLastTurnRecorded(sessionKey);
    // And only when the transcript's latest turn is that start's: the same turn-start id on both
    // (`sessions/turn-start-transcript.ts`). A start write that failed leaves an earlier turn's id on the row, so the
    // entry is outside.
    if (recorded) {
      const check = checkTurnStartLatest(sessionKey);
      if (check.status !== "matched") {
        // A session no build that writes turn starts has run a turn in (the rows a roll onto #208 finds): its latest
        // turn is the one its row's `lastTurn` records, as before turn starts existed. Never when a turn start is on
        // the row or stamped in the transcript, or when the scan cap was exceeded: then the entry is outside.
        if (
          check.status !== "scan-cap-exceeded" &&
          typeof turnStartTranscript.readSessionPredatesTurnStarts === "function" &&
          turnStartTranscript.readSessionPredatesTurnStarts(sessionKey)
        ) {
          const ended = readSessionPreTurnStartLastTurn(sessionKey);
          return {
            ...turnProvenanceStamp({ ...ended, passedOn: false }),
            recorded: true,
            predatesTurnStarts: true as const,
          };
        }
        return { recorded: true, unverifiedReason: unverifiedReasonForCheck(check.status) };
      }
    }
    return {
      ...turnProvenanceStamp({
        origin,
        passedOn: false,
        ...readSessionLastTurnScheduledJobs(sessionKey),
      }),
      recorded,
    };
  } catch {
    return { recorded: true, unverifiedReason: "unreadable-transcript" };
  }
}

/** Whether an agent created the session (`readSessionAgentCreated`); a store that will not read says yes. */
function readAgentCreated(sessionKey: string): boolean {
  if (isSubagentSessionKey(sessionKey) || isAcpSessionKey(sessionKey)) {
    return true;
  }
  try {
    return readSessionAgentCreated(sessionKey);
  } catch {
    return true;
  }
}

type HeldTurnOrigin = {
  origin: TurnOrigin;
  holds: number;
  sessionKey?: string;
  useContext?: TurnUseContext;
  /** Server-resolved owner authority for this live run (`resolveSessionOwnerAuthority`, T-1212). */
  senderIsOwner?: boolean;
  /** The owner's own turn in a chat another instance opened (`isHostedOwnerTurnOfRun`). */
  hostedOwnerTurn?: boolean;
};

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
export function holdRunTurnOrigin(
  runId: string | undefined,
  origin: TurnOrigin,
  sessionKey?: string,
  /** The turn's context for the accounts it may use (`sessions/turn-use-context.ts`), read with its origin. */
  useContext?: TurnUseContext,
  opts?: { senderIsOwner?: boolean; hostedOwnerTurn?: boolean },
): () => void {
  const id = runId?.trim();
  if (!id) {
    return () => {};
  }
  const session = sessionKey?.trim();
  const held = heldTurnOrigins.get(id);
  if (held) {
    held.holds += 1;
  } else {
    heldTurnOrigins.set(id, {
      origin: { ...origin },
      holds: 1,
      ...(session ? { sessionKey: session } : {}),
      ...(useContext ? { useContext: { ...useContext } } : {}),
      ...(opts?.senderIsOwner === true ? { senderIsOwner: true } : {}),
      ...(opts?.hostedOwnerTurn === true ? { hostedOwnerTurn: true } : {}),
    });
  }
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

/** Marks a held run's turn as started by another agent's message (`TurnOrigin.fromOtherAgent`). */
export function markRunFromOtherAgent(runId: string): void {
  const held = heldTurnOrigins.get(runId.trim());
  if (held) {
    held.origin.fromOtherAgent = true;
  }
}

/**
 * Called as the operator's own word is on its way into a run's turn (a message sent, a question asked); the function
 * it returns, called once the turn has read it, records that. It holds the turn, not its run id, so it records nothing
 * once that turn has ended, also when a later turn runs under the same id.
 */
export function operatorJoinsRun(runId = ""): () => void {
  const held = heldTurnOrigins.get(runId.trim());
  return () => void (held && heldTurnOrigins.get(runId.trim()) === held && noteOperatorWordInRun(runId));
}

/**
 * The origin a run holds while it runs, or undefined when this process holds none for it: what a steer into that run
 * would join (`agents/pi-embedded-runner/runs.ts`, `steerEmbeddedPiMessages`).
 */
export function readHeldRunTurnOrigin(runId: string | undefined): TurnOrigin | undefined {
  const id = runId?.trim();
  const held = id ? heldTurnOrigins.get(id) : undefined;
  return held ? { ...held.origin } : undefined;
}

/**
 * The context a run's turn holds for the accounts it may use (`holdRunTurnOrigin`), or undefined when this process
 * holds none for it: a caller then reads the turn itself, or judges it unknown.
 */
export function readHeldRunTurnUseContext(runId: string | undefined): TurnUseContext | undefined {
  const id = runId?.trim();
  const held = id ? heldTurnOrigins.get(id)?.useContext : undefined;
  return held ? { ...held } : undefined;
}

/**
 * The context held by the run a session is on now (its latest, while it still runs), or undefined when none is held.
 * It is the run's own, as it was read at its start: unlike the ambient scope (`currentTurnUseScope`), it is never
 * joined with the scope of a turn that happened to launch the run.
 */
export function readHeldTurnUseContextOfSession(sessionKey: string | undefined): TurnUseContext | undefined {
  const session = sessionKey?.trim();
  const runId = session ? latestRunOfSession.get(session) : undefined;
  return isHeldRunOfSession(runId, session) ? readHeldRunTurnUseContext(runId) : undefined;
}

/**
 * Whether `runId` is a run this process holds as a turn of `sessionKey`: a caller that names a run must name one of
 * its own session's (T-inside-rule, item 7). A re-entered hold keeps its first session.
 */
export function isHeldRunOfSession(runId: string | undefined, sessionKey: string | undefined): boolean {
  const id = runId?.trim();
  const session = sessionKey?.trim();
  const held = id ? heldTurnOrigins.get(id) : undefined;
  return Boolean(held && session && held.sessionKey === session);
}

/**
 * Whether `runId` is a live run held for `sessionKey` whose server-resolved owner authority
 * (`resolveSessionOwnerAuthority`) is `true` (T-1212). Fails closed for unknown runs, mismatched
 * sessions, or runs held without `senderIsOwner: true`.
 */
export function isHeldRunOwnerTurn(runId: string | undefined, sessionKey: string | undefined): boolean {
  const id = runId?.trim();
  const session = sessionKey?.trim();
  const held = id ? heldTurnOrigins.get(id) : undefined;
  return Boolean(held && session && held.sessionKey === session && held.senderIsOwner === true);
}

/**
 * Whether `runId` is a live run of `sessionKey` held as the owner's own turn in a chat another instance opened
 * (`isHostedOwnerTurnOfRun`). False for an unknown run, another session's run and a run held without the mark.
 */
export function isHeldHostedOwnerTurn(runId: string | undefined, sessionKey: string | undefined): boolean {
  const id = runId?.trim();
  return isHeldRunOfSession(id, sessionKey) && heldTurnOrigins.get(id ?? "")?.hostedOwnerTurn === true;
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
  return reportTurnFor(params).origin;
}

/**
 * What a runtime notice to a session carries, or a send made outside a known turn (a restart's resume, a job's resume,
 * a task-resume nudge, a cancel): the more outside of the session's own origin (`noticeOriginForSession`) and its
 * latest turn's, as this process last ran it or, after a restart, as its row's start records it when that start is
 * the transcript's latest turn (`readLastTurnStamp`, the turn-id check). A latest turn with no origin, or one the row
 * cannot show, gives none (T-inside-rule, item 14): an operator-made helper whose latest turn a contact's chain
 * started resumes outside. The jobs it was started with (`readSessionScheduledJobs`) ride with it, paired so a hop
 * never copies one without the other. No jobs when the store will not read.
 */
export function noticeTurnForSession(sessionKey: string | undefined): TurnOrigin {
  const key = sessionKey?.trim();
  let scheduledJobs: ScheduledJobsCarrier | undefined;
  try {
    scheduledJobs = key ? readSessionScheduledJobs(key) : undefined;
  } catch {
    scheduledJobs = undefined;
  }
  return {
    ...turnProvenanceStamp({ origin: noticeOriginFor(key), passedOn: true, ...scheduledJobs }),
    passedOn: true,
  };
}

/**
 * What a session's own record says of the work it does, for a notice or a report on it: an origin (the more outside of
 * its row's and its latest turn's), outside (its latest turn had none, or its records will not read), or nothing at all
 * (it records neither). The one reader of it: `noticeOriginFor` and `reportTurnFor` both take it.
 */
type SessionRecordStamp =
  | { kind: "origin"; origin: MessageOrigin }
  | { kind: "outside"; unreadable?: true }
  | { kind: "silent" };

function sessionRecordStamp(sessionKey: string): SessionRecordStamp {
  let sessionOrigin: MessageOrigin | undefined;
  let jobFallbackOnly = false;
  try {
    const rowOrigin = readSessionNoticeOrigin(sessionKey);
    // Coordinator/worker sessions created before origin stamping carry no row
    // `messageOrigin`. Fall back to the job's recorded origin only when the
    // session row has none; a recorded outside session origin (or outside job
    // origin) still wins via `moreOutsideOrigin`.
    const jobOrigin = isSubagentSessionKey(sessionKey) ? readJobOriginForSession(sessionKey) : undefined;
    sessionOrigin =
      rowOrigin === undefined || jobOrigin === undefined
        ? (rowOrigin ?? jobOrigin)
        : moreOutsideOrigin(rowOrigin, jobOrigin);
    jobFallbackOnly = rowOrigin === undefined && jobOrigin !== undefined;
  } catch {
    return { kind: "outside", unreadable: true };
  }
  const latest = readLastTurnStamp(sessionKey);
  if (!latest.recorded) {
    return sessionOrigin === undefined ? { kind: "silent" } : { kind: "origin", origin: sessionOrigin };
  }
  if (latest.origin === undefined) {
    // A pre-origin coordinator/worker session whose row has no origin and whose
    // transcript predates turn-start markers has no origin on its legacy `lastTurn`
    // either; fall back to the job's recorded origin. Any post-origin turn (in-process
    // or turn-start) with no origin still fails closed as outside.
    if (jobFallbackOnly && latest.predatesTurnStarts === true && sessionOrigin !== undefined) {
      return { kind: "origin", origin: sessionOrigin };
    }
    return { kind: "outside" };
  }
  const origin = sessionOrigin === undefined ? latest.origin : moreOutsideOrigin(sessionOrigin, latest.origin);
  return origin === undefined ? { kind: "outside" } : { kind: "origin", origin };
}

/** The origin a runtime notice to a session carries (`noticeTurnForSession`); none when its record shows none. */
export function noticeOriginFor(sessionKey: string | undefined): MessageOrigin | undefined {
  const key = sessionKey?.trim();
  if (!key) {
    return undefined;
  }
  const stamp = sessionRecordStamp(key);
  return stamp.kind === "origin" ? stamp.origin : undefined;
}

/**
 * What a report on a session's work carries, paired: the origin above, and the
 * scheduled jobs the reporting run and the session descend from, so a hop that
 * stamps a report never copies the one without the other (the review of lane
 * G, G3).
 */
export function reportTurnFor(params: { runId?: string; sessionKey?: string }): TurnOrigin {
  const key = params.sessionKey?.trim();
  const session = noticeTurnForSession(key);
  const stamp: SessionRecordStamp = key ? sessionRecordStamp(key) : { kind: "silent" };
  const id = params.runId?.trim() || (key ? latestRunOfSession.get(key) : undefined);
  const run = id ? (heldTurnOrigins.get(id)?.origin ?? endedTurnOrigins.get(id)) : undefined;
  // A session that records nothing reports as its run; one whose record shows no origin, or will not read, reports as
  // outside, whatever its run held (the #176 re-check: never the run's alone when the session says otherwise).
  const origin =
    stamp.kind === "outside"
      ? undefined
      : stamp.kind === "silent"
        ? run?.origin
        : run
          ? moreOutsideOrigin(run.origin, stamp.origin)
          : stamp.origin;
  return {
    ...turnProvenanceStamp({
      // The run's own marks ride with it, so a turn the inside rule refused is never passed on as inside.
      ...(run?.unreadable ? { unreadable: true as const } : {}),
      ...(run?.doorDefault ? { doorDefault: true as const } : {}),
      ...(run?.sessionRefused ? { sessionRefused: true as const } : {}),
      ...(run?.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
      origin,
      passedOn: true,
      // The run's own jobs only: never those it received in a message (A-1125-28, the review of #282).
      ...mergeScheduledJobsCarriers(scheduledJobsStamp(run), session),
    }),
    passedOn: true,
    ...(stamp.kind === "outside" && stamp.unreadable ? { unreadable: true as const } : {}),
  };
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

type ReceiverSessionCeiling =
  | { kind: "unreadable"; jobs: ScheduledJobsStamp }
  | { kind: "outside"; jobs: ScheduledJobsStamp }
  | { kind: "origin"; origin: MessageOrigin | undefined; jobs: ScheduledJobsStamp };

/** Reserved non-main session prefixes that never count as an operator main/dashboard key. */
export const RESERVED_NON_MAIN_SESSION_PREFIXES = [
  "software:",
  "hook:",
  "openai:",
  "openai-user:",
  "share:",
  "widget:",
  "email:",
] as const;

/** True only for the operator's own dashboard webchat key shapes (`main`, configured `mainKey`, `aa:*`, `dashboard:*`, `webchat:*`). */
function isOperatorDashboardWebchatKey(sessionKey: string, mainKey: string): boolean {
  const rest = parseAgentSessionKey(sessionKey)?.rest?.toLowerCase();
  if (!rest) {
    return false;
  }
  if (rest === "main" || rest.startsWith("aa:") || rest.startsWith("dashboard:") || rest.startsWith("webchat:")) {
    return true;
  }
  if (rest !== mainKey) {
    return false;
  }
  // A custom `session.mainKey` must never collide with a reserved, external, channel, or non-dashboard key shape.
  return (
    deriveSessionChatType(sessionKey) === "unknown" &&
    externalDirectChatOf(sessionKey) === undefined &&
    !isContactsChat(sessionKey) &&
    !isA2aSessionKeyShape(sessionKey) &&
    !isSubagentSessionKey(sessionKey) &&
    !isAcpSessionKey(sessionKey) &&
    !isCronSessionKey(sessionKey) &&
    !isVoiceSessionKey(sessionKey) &&
    !isVoiceCallExtensionSessionKey(sessionKey) &&
    !isFlowdownSessionKey(sessionKey) &&
    !RESERVED_NON_MAIN_SESSION_PREFIXES.some((prefix) => rest.startsWith(prefix))
  );
}

/**
 * True only when `sessionKey` is an external channel's direct chat (`externalDirectChatOf`) on a channel that may
 * carry operator authority (`channelCanAnswerAsOperator`, excluding email/IRC) and whose peer is positively verified
 * on that channel's owner list (`!isContactsChat`). Fails closed whenever `channelChatOwnerCheck` is unregistered or
 * returns false.
 */
function isVerifiedOperatorChannelDm(sessionKey: string): boolean {
  const chat = externalDirectChatOf(sessionKey);
  if (!chat || !channelCanAnswerAsOperator(chat.channel)) {
    return false;
  }
  return !isContactsChat(sessionKey);
}

/**
 * Whether an unrecorded session row belongs to the operator's own dashboard webchat (`main`, `aa:*`, `dashboard:*`,
 * `webchat:*`), or — when explicitly opted in by the caller — a verified non-telephony `:voice:` chat or a verified
 * operator channel DM, of a local, non-hosted, non-shared, non-agent-created, non-external-starter session (Design
 * Gate item 13). On an install with `session.dmScope === "main"`, contacts share `agent:<id>:main`, so unrecorded
 * `main` is outside. Any row recording `startedBy` (such as an MCP API key's `mcp:<keyId>` chat created through
 * `sessions.create` or a software caller's `software:<actor>` chat) is excluded.
 */
export function isUnrecordedOperatorDashboardSession(
  sessionKey: string,
  options?: { allowVoiceKey?: boolean; allowOperatorChannelDm?: boolean },
): boolean {
  const cfg = loadConfig();
  const mainKey = normalizeMainKey(cfg?.session?.mainKey);
  const allowedKeyShape =
    isOperatorDashboardWebchatKey(sessionKey, mainKey) ||
    (options?.allowVoiceKey === true && isVoiceSessionKey(sessionKey)) ||
    (options?.allowOperatorChannelDm === true && isVerifiedOperatorChannelDm(sessionKey));
  if (!allowedKeyShape) {
    return false;
  }
  if (isA2aSessionKeyShape(sessionKey) || resolveA2aHostedTurn(sessionKey)) {
    return false;
  }
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed?.agentId) {
    return false;
  }
  if (resolveAgentLocalResourcePrincipal(parsed.agentId, { sessionKey }) !== "local") {
    return false;
  }
  const rest = parsed.rest.toLowerCase();
  if ((rest === "main" || rest === mainKey) && cfg?.session?.dmScope === "main") {
    return false;
  }
  if (readSessionStartedBy(sessionKey)) {
    return false;
  }
  return !readAgentCreated(sessionKey);
}

const ISOLATED_SENTRY_SUFFIX = ":sentry";

/**
 * Whether an unrecorded isolated sentry row (`<parent>:sentry`, created when `sentry.isolatedSession`
 * is enabled) belongs to an operator dashboard parent session whose own row records no outside origin.
 * Fails closed when the isolated row is hosted or carries `startedBy`/`agentCreated`, when the parent
 * is not an operator dashboard session, or when the parent records an outside origin.
 */
function isUnrecordedOperatorIsolatedSentrySession(sessionKey: string): boolean {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed?.agentId || !parsed.rest.toLowerCase().endsWith(ISOLATED_SENTRY_SUFFIX)) {
    return false;
  }
  if (isA2aSessionKeyShape(sessionKey) || resolveA2aHostedTurn(sessionKey)) {
    return false;
  }
  if (readSessionStartedBy(sessionKey) || readAgentCreated(sessionKey)) {
    return false;
  }
  const parentKey = sessionKey.slice(0, -ISOLATED_SENTRY_SUFFIX.length);
  if (!parentKey || !isUnrecordedOperatorDashboardSession(parentKey)) {
    return false;
  }
  const parentOrigin = readSessionOrigin(parentKey);
  return parentOrigin === undefined || parentOrigin === "operator";
}

/**
 * The widest origin a runtime notice delivered to `sessionKey` may carry based on that session's own immutable record
 * (row origin, job origin, hosted/group/voice/cron/external-channel key, and whether an agent created it without
 * recording an origin), without reading its mutable `lastTurn`. Throws are caught and fail closed (`unreadable`).
 */
function receiverSessionCeiling(sessionKey: string, options?: { allowLiveVoiceKey?: boolean }): ReceiverSessionCeiling {
  const key = sessionKey.trim();
  if (!key) {
    return { kind: "outside", jobs: {} };
  }
  try {
    let rowOrigin = readSessionNoticeOrigin(key);
    if (isA2aSessionKeyShape(key)) {
      rowOrigin = rowOrigin === undefined ? "remote" : moreOutsideOrigin(rowOrigin, "remote");
    }
    const chatType = deriveSessionChatType(key);
    if (chatType === "group" || chatType === "channel") {
      rowOrigin = rowOrigin === undefined ? "group" : moreOutsideOrigin(rowOrigin, "group");
    }
    let allowBrowserVoiceKey = options?.allowLiveVoiceKey === true;
    if (!options?.allowLiveVoiceKey && isVoiceSessionKey(key)) {
      const liveVoice = readLiveVoiceSessionOrigin(key);
      if (liveVoice && isLiveTelephonyVoiceSession(liveVoice)) {
        rowOrigin = rowOrigin === undefined ? "phone" : moreOutsideOrigin(rowOrigin, "phone");
      } else if (liveVoice) {
        const starter: MessageOrigin = liveVoice.startedByOrigin ?? "api";
        if (starter === "operator") {
          allowBrowserVoiceKey = true;
        } else {
          rowOrigin = rowOrigin === undefined ? starter : moreOutsideOrigin(rowOrigin, starter);
        }
      } else if (rowOrigin !== "operator") {
        // Without a live non-telephony call or a recorded "operator" row origin, a `:voice:` row fails closed to
        // "phone" so ended or pre-existing telephone calls stay outside.
        rowOrigin = rowOrigin === undefined ? "phone" : moreOutsideOrigin(rowOrigin, "phone");
      }
    }
    const jobOrigin = isSubagentSessionKey(key) ? readJobOriginForSession(key) : undefined;
    const jobs = mergeScheduledJobsCarriers(
      readSessionScheduledJobs(key),
      isSubagentSessionKey(key) ? readJobScheduledJobsForSession(key) : undefined,
    );
    if (rowOrigin === undefined && jobOrigin === undefined) {
      // Only a non-agent, non-shared, local, non-hosted operator dashboard webchat (`main`, `aa:*`, `dashboard:*`,
      // `webchat:*`), a verified operator channel DM (`externalDirectChatOf` + `channelChatOwnerCheck`), or a
      // verified non-telephony `:voice:` chat may have no row `messageOrigin`. Any other unrecorded chat fails closed
      // as outside.
      if (
        !isUnrecordedOperatorDashboardSession(key, {
          allowVoiceKey: allowBrowserVoiceKey,
          allowOperatorChannelDm: true,
        })
      ) {
        return { kind: "outside", jobs };
      }
    }
    const origin =
      rowOrigin === undefined || jobOrigin === undefined
        ? (rowOrigin ?? jobOrigin)
        : moreOutsideOrigin(rowOrigin, jobOrigin);
    return { kind: "origin", origin, jobs };
  } catch {
    return { kind: "unreadable", jobs: {} };
  }
}

/**
 * The turn held for a live Fast voice `ask_agent` request in `sessionKey`, given the call's own
 * authenticated origin (`voiceAskOrigin`): shares `receiverSessionCeiling` (allowing a live
 * non-telephony `:voice:` key while telephony is already `"phone"` in `callOrigin`) plus
 * `withSessionPassOnMark`, without reading mutable `lastTurn`. Fails closed on any store error.
 */
export function voiceCallSessionTurn(sessionKey: string, callOrigin: MessageOrigin): TurnOrigin {
  const receiver = receiverSessionCeiling(sessionKey, { allowLiveVoiceKey: true });
  if (receiver.kind === "unreadable") {
    return { passedOn: true, unreadable: true };
  }
  if (receiver.kind !== "origin") {
    return {
      ...turnProvenanceStamp({
        origin: callOrigin === "operator" ? undefined : callOrigin,
        passedOn: true,
        ...receiver.jobs,
      }),
      passedOn: true,
    };
  }
  const origin = narrowOriginWithReceiver(callOrigin, receiver);
  return withSessionPassOnMark(
    {
      ...turnProvenanceStamp({
        origin,
        passedOn: true,
        ...receiver.jobs,
      }),
      passedOn: true,
    },
    sessionKey,
  );
}

/**
 * The origin stamped onto a job's completion or cancellation callback (`job-completion`, `job-cancelled`,
 * `job-cancelled-stop`): the job's own recorded origin narrowed by the receiving session's immutable ceiling.
 * Fails closed (`undefined`, outside) when either side is absent or unreadable (Design Gate item 3).
 */
export function jobCallbackTurnOrigin(jobId: string, targetSessionKey: string): MessageOrigin | undefined {
  let jobOrigin: MessageOrigin | undefined;
  try {
    jobOrigin = readJobOrigin(jobId);
  } catch {
    return undefined;
  }
  const receiver = receiverSessionCeiling(targetSessionKey);
  return narrowOriginWithReceiver(jobOrigin, receiver);
}

function narrowOriginWithReceiver(
  sourceOrigin: MessageOrigin | undefined,
  receiver: ReceiverSessionCeiling,
): MessageOrigin | undefined {
  if (sourceOrigin === undefined || receiver.kind !== "origin") {
    return undefined;
  }
  return receiver.origin === undefined ? sourceOrigin : moreOutsideOrigin(sourceOrigin, receiver.origin);
}

/**
 * What a session-end notice (worker died/ended/stopped) to `leadSessionKey` carries: the more-outside origin and
 * merged scheduled jobs of the ended child session (`reportTurnFor`) and the receiving lead's own immutable session
 * record (`receiverSessionCeiling`). Never more inside than either, and never inherits an unrelated prior turn on the
 * lead. Fails closed when either side is unreadable or unstamped.
 */
export function sessionEndNoticeTurn(params: {
  childSessionKey: string;
  leadSessionKey: string;
  runId?: string;
}): TurnOrigin {
  const child = reportTurnFor({
    sessionKey: params.childSessionKey,
    ...(params.runId ? { runId: params.runId } : {}),
  });
  const receiver = receiverSessionCeiling(params.leadSessionKey);
  const unreadable = child.unreadable === true || receiver.kind === "unreadable";
  const origin = unreadable ? undefined : narrowOriginWithReceiver(child.origin, receiver);
  const jobs = mergeScheduledJobsCarriers(scheduledJobsStamp(child), receiver.jobs);
  return {
    ...turnProvenanceStamp({
      ...(unreadable ? { unreadable: true as const } : {}),
      origin,
      passedOn: true,
      ...jobs,
    }),
    passedOn: true,
    ...(unreadable ? { unreadable: true as const } : {}),
  };
}

/**
 * Narrows a notice's recorded creator origin and scheduled jobs against the receiving session's own immutable ceiling
 * (`receiverSessionCeiling`), so a delivered notice (such as a run-notice result or expiry) is never more inside than
 * either its creator turn or the receiver session. Fails closed when the creator had no origin or the receiver cannot
 * be verified.
 */
export function narrowNoticeOriginForSession(params: {
  sessionKey: string;
  origin?: MessageOrigin;
  scheduledJobs?: readonly string[];
  scheduledJobMakers?: ScheduledJobMakers;
}): { origin?: MessageOrigin } & ScheduledJobsStamp {
  const receiver = receiverSessionCeiling(params.sessionKey);
  const unreadable = receiver.kind === "unreadable";
  const origin = unreadable ? undefined : narrowOriginWithReceiver(params.origin, receiver);
  const jobs = mergeScheduledJobsCarriers(
    {
      ...(params.scheduledJobs?.length ? { scheduledJobs: params.scheduledJobs } : {}),
      ...(params.scheduledJobMakers ? { scheduledJobMakers: params.scheduledJobMakers } : {}),
    },
    receiver.jobs,
  );
  return turnProvenanceStamp({
    ...(unreadable ? { unreadable: true as const } : {}),
    origin,
    passedOn: true,
    ...jobs,
  });
}

/**
 * The origin and scheduled-job lineage a runtime-authored notice (such as `open-wait`, `stale-wait`, or a pre-roll
 * `journal-wait` time wake) carries into `sessionKey`, derived from the immutable session ceiling AND latest turn
 * stamp (`readLastTurnStamp`) of `sessionKey` and every session in `sourceSessionKeys`, and narrowed by `runId` when
 * given (e.g. an ended run for `open-wait`). Never widens an outside session, a session whose latest turn was outside
 * or unstamped, or an unrecorded non-dashboard session; fails closed (no origin) if any side is outside or unreadable.
 */
export function runtimeNoticeOriginForSession(params: {
  sessionKey: string;
  sourceSessionKeys?: readonly string[];
  runId?: string;
}): { origin?: MessageOrigin } & ScheduledJobsStamp {
  const keys = [params.sessionKey, ...(params.sourceSessionKeys ?? [])]
    .map((key) => key.trim())
    .filter((key, index, list) => key.length > 0 && list.indexOf(key) === index);
  if (keys.length === 0) {
    return {};
  }
  let origin: MessageOrigin | undefined;
  let unreadable = false;
  let outside = false;
  const jobCarriers: ScheduledJobsStamp[] = [];
  for (const key of keys) {
    const ceiling = receiverSessionCeiling(key);
    jobCarriers.push(ceiling.jobs);
    if (ceiling.kind === "unreadable") {
      unreadable = true;
      continue;
    }
    if (ceiling.kind !== "origin") {
      outside = true;
      continue;
    }
    let resolved: MessageOrigin = ceiling.origin ?? "operator";
    const latest = readLastTurnStamp(key);
    jobCarriers.push(latest);
    if (latest.recorded) {
      if (latest.origin === undefined) {
        outside = true;
        continue;
      }
      resolved = moreOutsideOrigin(resolved, latest.origin) ?? latest.origin;
    }
    origin = origin === undefined ? resolved : moreOutsideOrigin(origin, resolved);
  }
  const runId = params.runId?.trim();
  if (runId) {
    const run = heldTurnOrigins.get(runId)?.origin ?? endedTurnOrigins.get(runId);
    if (run) {
      jobCarriers.push(scheduledJobsStamp(run));
      if (run.unreadable) {
        unreadable = true;
      }
      const runOrigin = turnProvenanceStamp(run).origin;
      if (runOrigin === undefined) {
        outside = true;
      } else {
        origin = origin === undefined ? runOrigin : moreOutsideOrigin(origin, runOrigin);
      }
    }
  }
  const jobs = mergeScheduledJobsCarriers(...jobCarriers);
  return turnProvenanceStamp({
    ...(unreadable ? { unreadable: true as const } : {}),
    origin: unreadable || outside ? undefined : origin,
    passedOn: true,
    ...jobs,
  });
}

export function resetRunTurnOriginsForTest(): void {
  heldTurnOrigins.clear();
  endedTurnOrigins.clear();
  latestRunOfSession.clear();
}
