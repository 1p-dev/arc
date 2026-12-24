import { isStopAbortReason, readAbortReason } from "../agents/abort-reason.js";
import { type HaltedInput, resumedInputsOf } from "../agents/halted-inputs.js";
import type { RunStarter } from "../agents/session-end-notice.js";
import { deliverResumedInputs } from "../agents/session-input/resumed-inputs.js";
import { announceSessionRun } from "../arc-live/session-announce.js";
import { updateSessionStoreEntry, type SessionEntry } from "../config/sessions.js";
import type { AgentEventPayload } from "../infra/agent-events.js";
import { lifecycleEndOf, writeLifecycleTaskEvent } from "../journal/lifecycle-events.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { isTeamExcludedSessionKey, leadKeyOf } from "../sessions/session-lineage.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import type { TeamChatRecord } from "../sessions/team-chat.js";
import {
  isHarnessSession,
  isTeammateSession,
  journalsItsRuns,
  noticeGatewaySessionEnd,
} from "./session-end-notices.js";
import { loadSessionEntry } from "./session-utils.js";
import type { GatewaySessionRow, SessionRunStatus } from "./session-utils.types.js";

type LifecyclePhase = "start" | "end" | "error";

type LifecycleEventLike = Pick<AgentEventPayload, "ts"> & {
  runId?: string;
  data?: {
    phase?: unknown;
    startedAt?: unknown;
    endedAt?: unknown;
    aborted?: unknown;
    stopReason?: unknown;
    abortReason?: unknown;
    cooldownResetAt?: unknown;
  };
};

type LifecycleSessionShape = Pick<
  GatewaySessionRow,
  "updatedAt" | "startedAt" | "endedAt" | "runtimeMs" | "abortedLastRun"
> & {
  status?: SessionRunStatus;
};

type PersistedLifecycleSessionShape = Pick<
  SessionEntry,
  | "updatedAt"
  | "status"
  | "startedAt"
  | "endedAt"
  | "runtimeMs"
  | "abortedLastRun"
  | "haltedAt"
  | "haltedBy"
  | "haltedWakes"
  | "haltedInputs"
  | "waiting"
>;

export type GatewaySessionLifecycleSnapshot = Partial<LifecycleSessionShape>;

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function resolveLifecyclePhase(event: LifecycleEventLike): LifecyclePhase | null {
  const phase = typeof event.data?.phase === "string" ? event.data.phase : "";
  return phase === "start" || phase === "end" || phase === "error" ? phase : null;
}

/**
 * Did a halt recorded on the row cut this run: was the run live when `haltedAt`
 * landed? A run that began after the halt (a callback woke the halted session,
 * and the halt stayed) is its own, and so is an error from before the halt.
 */
function haltCutRun(haltedAt: number | undefined, startedAt: number | undefined, endedAt: number | undefined): boolean {
  return (
    typeof haltedAt === "number" &&
    (startedAt === undefined || startedAt <= haltedAt) &&
    (endedAt === undefined || endedAt >= haltedAt)
  );
}

function readCooldownResetAt(event: LifecycleEventLike, referenceAt?: number): number | undefined {
  const value = event.data?.cooldownResetAt;
  if (!isFiniteTimestamp(value)) {
    return undefined;
  }
  if (referenceAt !== undefined && value <= referenceAt) {
    return undefined;
  }
  return value;
}

/**
 * Whether a session whose run ended with every account cooling waits for the reset (status `waiting`, a durable wake)
 * instead of failing: only one with a lead to tell, a teammate, a subagent or a moved session (`leadKeyOf`), and never
 * a scheduled, flow or api session, which has its own retry (lead's ruling on #1211 review P2-2, 10 Dec 2026).
 */
export function sessionWaitsForReset(
  sessionKey: string,
  entry: Partial<Pick<SessionEntry, "reportsTo" | "spawnedBy" | "parentSessionKey">> | null | undefined,
): boolean {
  if (isTeamExcludedSessionKey(sessionKey)) {
    return false;
  }
  return isSubagentSessionKey(sessionKey) || leadKeyOf(entry ?? null) !== null;
}

/** `sessionWaitsForReset` for a session known by its key alone, its row read only when the key cannot answer. */
export function sessionKeyWaitsForReset(sessionKey: string): boolean {
  if (isTeamExcludedSessionKey(sessionKey)) {
    return false;
  }
  if (isSubagentSessionKey(sessionKey)) {
    return true;
  }
  try {
    return sessionWaitsForReset(sessionKey, loadSessionEntry(sessionKey).entry);
  } catch {
    return false;
  }
}

function resolveTerminalStatus(
  event: LifecycleEventLike,
  cutByHalt: boolean,
  endedAt: number | undefined,
  waitsForReset: boolean,
): SessionRunStatus {
  const phase = resolveLifecyclePhase(event);
  if (phase === "error") {
    // Cutting a run can make it raise, and its error can land after the halt
    // has been recorded. A recorded halt wins over a later error from the run
    // it cut: the row reads as the stop it is, as the abort's own end reads.
    if (cutByHalt) {
      return "killed";
    }
    return waitsForReset && readCooldownResetAt(event, endedAt) !== undefined ? "waiting" : "failed";
  }

  // A stop is a stop whatever the model was doing: stopped in the middle of a
  // tool, its own stop reason is `toolUse`, and the row read "timeout", which a
  // manager reads as a stalled worker to replace. Run 1 on mai found it for a
  // manager's stop, run 5 for the operator's Stop in a worker's chat
  // (2026-11-10). The Stop itself is unchanged: this is only how its end is
  // recorded.
  if (event.data?.aborted === true && isStopAbortReason(readAbortReason(event.data.abortReason))) {
    return "killed";
  }
  const stopReason = typeof event.data?.stopReason === "string" ? event.data.stopReason : "";
  if (stopReason === "aborted") {
    return "killed";
  }

  return event.data?.aborted === true ? "timeout" : "done";
}

function resolveLifecycleStartedAt(
  existingStartedAt: number | undefined,
  event: LifecycleEventLike,
): number | undefined {
  if (isFiniteTimestamp(event.data?.startedAt)) {
    return event.data.startedAt;
  }
  if (isFiniteTimestamp(existingStartedAt)) {
    return existingStartedAt;
  }
  return isFiniteTimestamp(event.ts) ? event.ts : undefined;
}

function resolveLifecycleEndedAt(event: LifecycleEventLike): number | undefined {
  if (isFiniteTimestamp(event.data?.endedAt)) {
    return event.data.endedAt;
  }
  return isFiniteTimestamp(event.ts) ? event.ts : undefined;
}

function resolveRuntimeMs(params: {
  startedAt?: number;
  endedAt?: number;
  existingRuntimeMs?: number;
}): number | undefined {
  const { startedAt, endedAt, existingRuntimeMs } = params;
  if (isFiniteTimestamp(startedAt) && isFiniteTimestamp(endedAt)) {
    return Math.max(0, endedAt - startedAt);
  }
  if (typeof existingRuntimeMs === "number" && Number.isFinite(existingRuntimeMs) && existingRuntimeMs >= 0) {
    return existingRuntimeMs;
  }
  return undefined;
}

export function deriveGatewaySessionLifecycleSnapshot(params: {
  session?: Partial<LifecycleSessionShape> | null;
  event: LifecycleEventLike;
  /** The halt standing on the session's row (`haltedAt`), if any: an error from the run it cut reads as a stop. */
  haltedAt?: number;
  /** The session may wait for a cooldown reset (`sessionWaitsForReset`); without it a cooling end reads as failed. */
  waitsForReset?: boolean;
}): GatewaySessionLifecycleSnapshot {
  const phase = resolveLifecyclePhase(params.event);
  if (!phase) {
    return {};
  }

  const existing = params.session ?? undefined;
  if (phase === "start") {
    const startedAt = resolveLifecycleStartedAt(existing?.startedAt, params.event);
    const updatedAt = startedAt ?? existing?.updatedAt;
    return {
      updatedAt,
      status: "running",
      startedAt,
      endedAt: undefined,
      runtimeMs: undefined,
      abortedLastRun: false,
    };
  }

  const startedAt = resolveLifecycleStartedAt(existing?.startedAt, params.event);
  const endedAt = resolveLifecycleEndedAt(params.event);
  const updatedAt = endedAt ?? existing?.updatedAt;
  const status = resolveTerminalStatus(
    params.event,
    haltCutRun(params.haltedAt, startedAt, endedAt),
    endedAt,
    params.waitsForReset === true,
  );
  return {
    updatedAt,
    status,
    startedAt,
    endedAt,
    runtimeMs: resolveRuntimeMs({
      startedAt,
      endedAt,
      existingRuntimeMs: existing?.runtimeMs,
    }),
    abortedLastRun: status === "killed",
  };
}

export function derivePersistedSessionLifecyclePatch(params: {
  entry?:
    | (Partial<PersistedLifecycleSessionShape> &
        Partial<Pick<SessionEntry, "reportsTo" | "spawnedBy" | "parentSessionKey">>)
    | null;
  event: LifecycleEventLike;
  /** The session whose message started this run, when one did (`resolveTurnSenderSession`). */
  turnFrom?: string;
  /** That session is itself halted: its message lifts nothing. */
  senderHalted?: boolean;
  /** When that message was queued, for a turn the input queue started: a halt newer than it stands. */
  queuedAt?: number;
  /** The session's canonical key: whether it may wait for a cooldown reset is read from it and its row. */
  sessionKey?: string;
}): Partial<PersistedLifecycleSessionShape> {
  // Only a session with a lead waits for the reset (lead's ruling on review P2-2, 10 Dec): the operator's own chat, a
  // cron or hook session and a contact's chat keep today's failure, so none gets an unasked turn at the reset.
  const waitsForReset = params.sessionKey !== undefined && sessionWaitsForReset(params.sessionKey, params.entry);
  const snapshot = deriveGatewaySessionLifecycleSnapshot({
    session: params.entry ?? undefined,
    event: params.event,
    ...(typeof params.entry?.haltedAt === "number" ? { haltedAt: params.entry.haltedAt } : {}),
    waitsForReset,
  });
  const phase = resolveLifecyclePhase(params.event);
  const endedAt = resolveLifecycleEndedAt(params.event);
  const cooldownResetAt =
    phase === "error" && snapshot.status === "waiting" ? readCooldownResetAt(params.event, endedAt) : undefined;
  return {
    ...snapshot,
    updatedAt: typeof snapshot.updatedAt === "number" ? snapshot.updatedAt : undefined,
    ...(cooldownResetAt !== undefined
      ? {
          waiting: {
            until: cooldownResetAt,
            since: endedAt ?? params.event.ts,
            reason: "all-accounts-resting" as const,
          },
        }
      : { waiting: undefined }),
    ...(phase === "start" &&
    !haltIsNewer(params.entry, params.queuedAt) &&
    liftsHalt({
      entry: params.entry,
      ...(params.turnFrom ? { from: { sessionKey: params.turnFrom } } : {}),
      senderHalted: params.senderHalted === true,
    })
      ? { haltedAt: undefined, haltedBy: undefined, haltedWakes: undefined, haltedInputs: keptForResume(params.entry) }
      : {}),
  };
}

/**
 * What a lifted halt leaves on the row: the messages held after it, until the queue has taken them (A-1125-49,
 * 5d06abdb's P2: kept in memory only, a restart between the lift and their queuing lost them). What the halt itself
 * dropped, from before it, goes with the halt.
 */
function keptForResume(entry: { haltedInputs?: HaltedInput[] } | null | undefined): HaltedInput[] | undefined {
  const kept = resumedInputsOf(entry?.haltedInputs);
  return kept.length > 0 ? kept : undefined;
}

/** Sessions whose held messages wait for the operator's resuming message to be dispatched (`deliverHeldAfter`). */
const resumeGated = new Set<string>();

/**
 * Queue the messages a resumed session holds from its halt, and take each off its row once the queue has it. Its
 * keys make a second queuing of the same message harmless, so a crash between the two writes repeats nothing. Called
 * where a halt lifts, and at every run start of a session that is not halted, which delivers any a restart left.
 */
export async function drainResumedInputs(sessionKey: string): Promise<void> {
  if (resumeGated.has(sessionKey)) {
    return;
  }
  const loaded = loadSessionEntry(sessionKey);
  const entry = loaded.entry;
  if (!entry || typeof entry.haltedAt === "number") {
    return;
  }
  const pending = resumedInputsOf(entry.haltedInputs);
  if (pending.length === 0) {
    return;
  }
  const queued = new Set(await deliverResumedInputs({ sessionKey: loaded.canonicalKey, held: pending }));
  if (queued.size === 0) {
    return;
  }
  await updateSessionStoreEntry({
    storePath: loaded.storePath,
    sessionKey: loaded.canonicalKey,
    update: async (current) => {
      // Halted again since: what it holds now is the new halt's.
      if (typeof current.haltedAt === "number") {
        return null;
      }
      const left = (current.haltedInputs ?? []).filter((item) => !queued.has(item.idempotencyKey));
      return { haltedInputs: left.length > 0 ? left : undefined };
    },
  });
}

/**
 * Who lifts a halt: the sender of an input, or the job resume that revives a
 * cancelled worker (`jobs/lifecycle/resume.ts`), which sends the worker no
 * message: it writes it a notice that starts no turn.
 */
export type HaltLiftSender = { operator: true } | { sessionKey: string } | { jobResume: true };

/**
 * Does an input from `from` lift the session's halt? The operator's own
 * message does. A session's message does when that session is the halted
 * session's own manager and is not itself halted: a halted manager woken by a
 * callback is still halted, and its notice told it to do nothing more (arc
 * lane F review, re-check 2). A timer, a callback, the stopper above or anyone
 * else leaves the halt in place, as the stop notice says.
 *
 * A job resume lifts the halt of each worker it revives: a hard
 * `worker_cancel` halts the worker it stops, and the resume reverses that
 * cancellation, whoever asks for it.
 */
export function liftsHalt(params: {
  entry?: Partial<Pick<SessionEntry, "haltedAt" | "reportsTo" | "spawnedBy" | "parentSessionKey">> | null;
  from?: HaltLiftSender;
  senderHalted: boolean;
}): boolean {
  const { entry, from } = params;
  if (typeof entry?.haltedAt !== "number" || !from) {
    return false;
  }
  if ("operator" in from || "jobResume" in from) {
    return true;
  }
  if (params.senderHalted) {
    return false;
  }
  const manager = leadKeyOf(entry);
  return manager !== null && manager === from.sessionKey;
}

/**
 * Did the halt on the row land after the message was queued? Such a halt was given knowing nothing of the message, so
 * the message does not lift it, whoever sent it. Asked where the row is written, since a halt can land at any moment
 * before that. A message whose time is not known is judged by its sender alone (`liftsHalt`).
 */
function haltIsNewer(entry: Pick<SessionEntry, "haltedAt"> | null | undefined, queuedAt: number | undefined): boolean {
  return queuedAt !== undefined && typeof entry?.haltedAt === "number" && queuedAt < entry.haltedAt;
}

/**
 * The session whose message an input is, from what the input carries: a
 * teammate message's record, else an input provenance that names another
 * local session (a manager's `oc_subagents` steer or send, `agent_step`, a
 * spawn's first message). A turn with neither, a timer or a callback, has no
 * sender session.
 */
export function resolveTurnSenderSession(input?: {
  teamChat?: { record?: Partial<Pick<TeamChatRecord, "direction" | "fromSessionKey">> };
  inputProvenance?: Pick<InputProvenance, "kind" | "sourceSessionKey">;
}): string | undefined {
  const record = input?.teamChat?.record;
  if (record?.direction === "incoming" && record.fromSessionKey?.trim()) {
    return record.fromSessionKey.trim();
  }
  const provenance = input?.inputProvenance;
  return provenance?.kind === "inter_session" ? provenance.sourceSessionKey?.trim() || undefined : undefined;
}

/**
 * The session below whose news a system entry is: a session-end line names the
 * session that ended, and a harness's progress (`acp-progress`) its child.
 */
function childOfSystemEntry(entry: Pick<InputSystemEntry, "type" | "data"> | undefined): string | undefined {
  const child = entry?.type === "session-end" ? entry.data?.sessionKey : entry?.data?.childSessionKey;
  return typeof child === "string" && child.trim() ? child.trim() : undefined;
}

/**
 * Who started a run, from what its input carried: someone outside the tree
 * speaking in that chat (the operator's own message, a contact, an app on the
 * API, another installation's agent), else the session whose message it was,
 * else the session below whose news started it. A timer, a callback and a
 * restart's resume have none. A manager's turn on news of a session below it
 * is that session's, as a turn its message starts is: told as the manager's own
 * work, a worker's end woke the manager, and the manager's reply to it woke
 * the one above, and so up the tree (the dev host, 2026-11-17).
 */
export function resolveRunStarter(
  input?: Parameters<typeof resolveTurnSenderSession>[0] & {
    inputProvenance?: Pick<InputProvenance, "kind">;
    inputSystemEntry?: Pick<InputSystemEntry, "type" | "data">;
  },
): RunStarter | undefined {
  const kind = input?.inputProvenance?.kind;
  if (kind === "external_user" || kind === "remote_peer") {
    return { outside: true };
  }
  const sessionKey = resolveTurnSenderSession(input) ?? childOfSystemEntry(input?.inputSystemEntry);
  return sessionKey ? { sessionKey } : undefined;
}

/** Is a halt standing on this session's row (`haltedAt`), whoever put it there? */
export function isSessionHalted(sessionKey: string): boolean {
  return typeof loadSessionEntry(sessionKey).entry?.haltedAt === "number";
}

/**
 * The halt standing on a session's row, with the start of the run the row last
 * recorded, for the live reading of an error that may be from the run the halt
 * cut. Nothing when the row has no halt or cannot be read.
 */
export function readSessionHalt(sessionKey: string): { haltedAt: number; startedAt?: number } | undefined {
  try {
    const entry = loadSessionEntry(sessionKey).entry;
    return typeof entry?.haltedAt === "number" ? { haltedAt: entry.haltedAt, startedAt: entry.startedAt } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Lift a session's halt for an input before, or without, the start of its
 * turn: the operator's own message, taken at `chat.send`'s door, a queued
 * message just before its turn is dispatched (`session-input/gateway.ts`), and
 * a manager's message steered into a turn already running. A turn started any
 * other way is lifted by its lifecycle start instead (`turnFrom` above). A job
 * resume comes here too, for each worker it revives.
 */
export async function liftSessionHalt(params: {
  sessionKey: string;
  from: HaltLiftSender;
  /** When the message was queued, if it was: a halt newer than it stands. */
  queuedAt?: number;
  /**
   * Queue what others wrote while it was halted only once this settles: the operator's message is dispatched at
   * `chat.send`'s door, outside the queue, and the held messages must come after it (A-1125-49).
   */
  deliverHeldAfter?: Promise<unknown>;
}): Promise<boolean> {
  const loaded = loadSessionEntry(params.sessionKey);
  if (typeof loaded.entry?.haltedAt !== "number") {
    return false;
  }
  const senderHalted = "sessionKey" in params.from && isSessionHalted(params.from.sessionKey);
  let lifted = false;
  // Set before the first wait, so the resuming message's own run start, which drains too, does not run ahead of it.
  const gated = params.deliverHeldAfter !== undefined;
  if (gated) {
    resumeGated.add(loaded.canonicalKey);
  }
  try {
    await updateSessionStoreEntry({
      storePath: loaded.storePath,
      sessionKey: loaded.canonicalKey,
      update: async (entry) => {
        lifted = !haltIsNewer(entry, params.queuedAt) && liftsHalt({ entry, from: params.from, senderHalted });
        return lifted
          ? {
              haltedAt: undefined,
              haltedBy: undefined,
              haltedWakes: undefined,
              haltedInputs: keptForResume(entry),
            }
          : null;
      },
    });
    if (lifted) {
      // What others wrote while it was halted, queued behind what resumed it (A-1125-49). Durable on the row till then.
      await params.deliverHeldAfter?.catch(() => undefined);
    }
  } finally {
    if (gated) {
      resumeGated.delete(loaded.canonicalKey);
    }
  }
  if (lifted) {
    await drainResumedInputs(loaded.canonicalKey);
  }
  return lifted;
}

export async function persistGatewaySessionLifecycleEvent(params: {
  sessionKey: string;
  event: LifecycleEventLike;
  turnFrom?: string;
  /** When the message that started the run was queued, if the input queue started it. */
  queuedAt?: number;
  /** Who started the run that ended (`resolveRunStarter`), read at its end. */
  startedBy?: RunStarter;
}): Promise<void> {
  const phase = resolveLifecyclePhase(params.event);
  if (!phase) {
    return;
  }

  const sessionEntry = loadSessionEntry(params.sessionKey);
  if (!sessionEntry.entry) {
    return;
  }
  // Read only when the message could lift a halt.
  const senderHalted =
    params.turnFrom !== undefined &&
    typeof sessionEntry.entry.haltedAt === "number" &&
    isSessionHalted(params.turnFrom);

  let persistedPatch: Partial<PersistedLifecycleSessionShape> | undefined;
  await updateSessionStoreEntry({
    storePath: sessionEntry.storePath,
    sessionKey: sessionEntry.canonicalKey,
    update: async (entry) => {
      persistedPatch = derivePersistedSessionLifecyclePatch({
        entry,
        sessionKey: sessionEntry.canonicalKey,
        event: params.event,
        ...(params.turnFrom ? { turnFrom: params.turnFrom } : {}),
        ...(params.queuedAt !== undefined ? { queuedAt: params.queuedAt } : {}),
        senderHalted,
      });
      return persistedPatch;
    },
  });
  // Arm or clear the durable cooldown-reset wake when a session enters or leaves `waiting` (T-1210).
  if (persistedPatch?.waiting) {
    try {
      const { scheduleSessionCooldownWake } = await import("./session-cooldown-wake.runtime.js");
      scheduleSessionCooldownWake({
        sessionKey: sessionEntry.canonicalKey,
        until: persistedPatch.waiting.until,
        since: persistedPatch.waiting.since,
      });
    } catch {
      // Best-effort durable wake scheduling; never fail lifecycle persistence.
    }
  } else if (sessionEntry.entry.waiting) {
    try {
      const { cancelSessionCooldownWake } = await import("./session-cooldown-wake.runtime.js");
      cancelSessionCooldownWake(sessionEntry.canonicalKey);
    } catch {
      // Best-effort wake cleanup.
    }
  }
  // The messages held while it was halted, when this run's start lifted the halt, or ones a restart left on the row
  // after an earlier lift (A-1125-49). Read again only when the row held some.
  if (resolveLifecyclePhase(params.event) === "start" && resumedInputsOf(sessionEntry.entry.haltedInputs).length > 0) {
    await drainResumedInputs(sessionEntry.canonicalKey);
  }
  const teammate = isTeammateSession(sessionEntry.canonicalKey, sessionEntry.entry);
  // A page showing the arc live sees the run start or end (`arc-live/session-announce.ts`).
  announceSessionRun({ sessionKey: sessionEntry.canonicalKey, entry: sessionEntry.entry, teammate });
  // A teammate's task in and out, and a started harness's, on the journal's record without its tokens
  // (`journal/lifecycle-events.ts`; a failure there never reaches the run).
  await writeLifecycleTaskEvent({
    sessionKey: sessionEntry.canonicalKey,
    entry: sessionEntry.entry,
    event: params.event,
    teammate: journalsItsRuns(sessionEntry.canonicalKey, sessionEntry.entry),
  });
  // And its manager told that it ended, was stopped or died, from the row as
  // it was at the run's end, with the run's own start, which says which run it
  // reported in: a short run's end can be persisted before its start
  // (`gateway/session-end-notices.ts`; it never throws either). A coding
  // harness's run is told too, and only its dying is news there: the end of a
  // turn is the harness's own word, so its end is left to that.
  const endOf = lifecycleEndOf(params.event);
  // A cooling end the row did not record as a wait (a session with no lead) is the failure it was before T-1210.
  const lifecycleEnd: typeof endOf =
    endOf?.outcome === "waiting" && !persistedPatch?.waiting && persistedPatch?.status !== "killed"
      ? (() => {
          const untilIso = Number.isFinite(endOf.waitingUntil) ? new Date(endOf.waitingUntil).toISOString() : undefined;
          return {
            outcome: "died" as const,
            died: "run-failed" as const,
            ...(untilIso ? { detail: `every eligible account is cooling until ${untilIso}` } : {}),
            ...(Number.isFinite(endOf.waitingUntil) ? { cooldownUntil: endOf.waitingUntil } : {}),
          };
        })()
      : endOf;
  const ended = teammate || isHarnessSession(sessionEntry.canonicalKey, sessionEntry.entry) ? lifecycleEnd : null;
  if (ended && !(ended.outcome === "waiting" && persistedPatch?.status === "killed")) {
    const startedAt = resolveLifecycleStartedAt(sessionEntry.entry.startedAt, params.event);
    const updatedRow = {
      ...sessionEntry.entry,
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(persistedPatch?.waiting !== undefined ? { waiting: persistedPatch.waiting } : {}),
    };
    await noticeGatewaySessionEnd({
      sessionKey: sessionEntry.canonicalKey,
      ...ended,
      at: resolveLifecycleEndedAt(params.event) ?? Date.now(),
      ...(params.event.runId ? { runId: params.event.runId } : {}),
      ...(params.startedBy ? { startedBy: params.startedBy } : {}),
      row: updatedRow,
    });
    // And its open waits that nothing will wake turned back to it, or told to its manager when it was asked before
    // (`gateway/open-wait-check.ts`): only a clean end, and only a session whose runs the journal records. A stop is
    // someone's decision, and a death is told above.
    if (ended.outcome === "ended" && journalsItsRuns(sessionEntry.canonicalKey, sessionEntry.entry)) {
      const { checkOpenWaitsAtRunEnd } = await import("./open-wait-check.runtime.js");
      await checkOpenWaitsAtRunEnd({
        sessionKey: sessionEntry.canonicalKey,
        row: sessionEntry.entry,
        ...(startedAt === undefined ? {} : { runStartedAt: startedAt }),
        ...(params.event.runId ? { runId: params.event.runId } : {}),
      });
      const { checkWorkerOverloadAtRunEnd } = await import("./worker-overload-check.runtime.js");
      await checkWorkerOverloadAtRunEnd({
        sessionKey: sessionEntry.canonicalKey,
        row: sessionEntry.entry,
      });
    }
    // An own-process harness whose turn ended cleanly with no open wait ends its adapter process promptly
    // (`acp.runtime.doneProcessIdleSeconds`, T-1213 Part 2), freeing its machine seat while staying resumable.
    if (ended.outcome === "ended" && isHarnessSession(sessionEntry.canonicalKey, sessionEntry.entry)) {
      const { maybeMarkHarnessDoneAtRunEnd } = await import("./harness-done-reap.runtime.js");
      await maybeMarkHarnessDoneAtRunEnd({
        sessionKey: sessionEntry.canonicalKey,
        row: sessionEntry.entry,
      });
    }
  }
}
