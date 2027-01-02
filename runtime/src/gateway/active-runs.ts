/**
 * Active-runs set for gateway-restart detection.
 *
 * A run that is interrupted by a runtime restart (crash, deploy, OOM) otherwise
 * leaves the chat silently hung -- the in-memory run state is gone and nothing
 * tells the user why. This is the cheap, definitive way to surface that as an
 * in-line `gateway-restart` system entry:
 *
 *   - Each runtime start gets a fresh restart GUID, an in-process restart
 *     included.
 *   - On run start we record {sessionKey, runId, instanceId} in a tiny file;
 *     on run end/error we remove it.
 *   - At boot, stale sessions are handed to the runtime-owned durable session
 *     input queue. The interrupted process GUID identifies this restart, and
 *     the queue consumes its continuation atomically on claim, before attempting
 *     it, so the same restart can never be replayed.
 *   - A later restart is a new event and can recover an interrupted continuation.
 *     Consecutive restart count is carried forward so automatic recovery pauses
 *     when the runtime appears to be crash-looping, unless the operator overrides it.
 *   - If the durable handoff fails, the existing pre-dispatch and lifecycle
 *     checks retain the marker and surface the same canonical restart input on
 *     the next run.
 *
 * A clean shutdown that finished its runs leaves no leftover entry, so a
 * graceful deploy with nothing in flight produces no continuation. Writes are
 * atomic (temp + rename); failures remain best-effort and never throw into the
 * live run path.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { makeAbortReason } from "../agents/abort-reason.js";
import { reconcileInterruptedCompactionsForSession } from "../agents/compaction-service.js";
import type {
  DeliverSessionInputParams,
  DeliverSessionInputResult,
  QueuedSessionInput,
  SessionInputRunAuthority,
  SessionSystemInput,
} from "../agents/session-input/types.js";
import {
  hasTrustedOwnerRunAuthority,
  resolveSessionInputRunDispatchId,
  SessionInputTargetNotFoundError,
  sessionInputKeyBeforeLockRetry,
} from "../agents/session-input/types.js";
import { resolveStateDir } from "../config/paths.js";
import { ENGRAM_ADMISSION_REQUIRED_ERROR } from "../engram/admission.js";
import { isEngramAgentId } from "../engram/runtime-policy.js";
import { resolveTranscriptPathForSession } from "../jobs/model/coordination-context.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import type { ChatAbortControllerEntry } from "./chat-abort.js";
import { markResumed, notePause, readPause } from "./restart-pause-store.js";
import { appendSystemEntry, appendSystemEntryInSessionLane, type AppendSystemEntryParams } from "./system-entry.js";

const log = createSubsystemLogger("active-runs");
const GATEWAY_RESTART_RUN_SUFFIX = ":gateway-restart";
/**
 * At this count the recovery turn tells the MODEL to stop. One restart past it
 * the runtime stops starting the turn at all (#776): a turn whose own pre-call
 * work kills the gateway -- a compaction that ran before any model call -- never
 * reaches the model, so the model-facing stop could not act and every boot
 * resumed it again, 43 times on one tenant.
 */
const RESTART_LOOP_WARNING_AT = 3;

/**
 * A turn interrupted longer ago than this is not resumed at boot (#813,
 * operator ruling): after a day the conversation has moved on in the user's
 * head, and the next message continues it instead. The coding harness
 * heartbeat keeps the same limit (`gateway/harness-heartbeat.ts`).
 */
export const RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** This runtime start's id. Entries with a different id are stale. */
let currentInstanceId = randomUUID();

type ActiveRun = {
  sessionKey: string;
  runId: string;
  instanceId: string;
  startedAt: number;
  /** When a stop or restart cut the run short, stamped by the drain. */
  interruptedAt?: number;
  runAuthority?: SessionInputRunAuthority;
  recovery?: "gateway-restart";
  recoveryRootRunId?: string;
  recoveryRestartCount?: number;
  cronJobId?: string;
};

type StoredActiveRun = Omit<ActiveRun, "runAuthority"> & {
  runAuthority?: unknown;
};

type GatewayRestartChainMetadata = {
  rootRunId: string;
  restartCount: number;
};

type GatewayRestartRecoveryRegistration = GatewayRestartChainMetadata & {
  sessionKey: string;
  entry: AppendSystemEntryParams;
  started: boolean;
  superseded: boolean;
  cronJobId?: string;
};

const gatewayRestartRecoveryRuns = new Map<string, GatewayRestartRecoveryRegistration>();
const gatewayRunAuthorityRegistrations = new Map<
  string,
  { sessionKey: string; runAuthority: SessionInputRunAuthority }
>();
const gatewayRestartOperatorTurnSessions = new Set<string>();

/**
 * Start a new runtime instance: called at the top of every gateway start.
 *
 * A full process restart gets a new id anyway, because this module loads
 * afresh. An in-process restart (SIGUSR1 under PLAYER_ONE_NO_RESPAWN, which is how
 * Kubernetes tenants run) did not: the old id made the marker of a turn the
 * restart cut short look current, so no boot sweep resumed it, and the
 * process-local state below outlived the restart it was meant to die with, so
 * an operator message from before the restart superseded the resumed turn
 * (#813). Nothing outside this module reads the id except as a string in
 * `active-runs.json`.
 */
export function beginGatewayInstance(): void {
  currentInstanceId = randomUUID();
  (globalThis as Record<symbol, unknown>)[Symbol.for("player-one.gatewayStartedAtMs")] = Date.now();
  gatewayRestartRecoveryRuns.clear();
  gatewayRunAuthorityRegistrations.clear();
  gatewayRestartOperatorTurnSessions.clear();
}

export type InterruptedRunRecoverySummary = {
  found: number;
  queued: number;
  alreadyOwned: number;
  suppressed: number;
  failed: number;
};

type DeliverInterruptedRun = (
  params: DeliverSessionInputParams,
) => DeliverSessionInputResult | Promise<DeliverSessionInputResult>;

type InterruptedRunDelivery = {
  deliver: DeliverInterruptedRun;
  deliverWithRunAuthority: (
    params: DeliverSessionInputParams,
    runAuthority: SessionInputRunAuthority,
  ) => DeliverSessionInputResult | Promise<DeliverSessionInputResult>;
  /**
   * Recovery gave this run up and resumes nothing: its session died with the
   * gateway, and its manager is told (`session-end-notices.ts`).
   */
  gaveUp?: (run: { sessionKey: string; runId: string; interruptedAt: number }) => void;
  /**
   * Whether a one-time scheduled job's own session is this one: its scheduler decides after a restart (it stops a job
   * that had acted and starts one that had not, once), so its cut-off turn is not resumed here as well.
   */
  scheduledJobDecides?: (sessionKey: string) => boolean | Promise<boolean>;
  /** Called only when a cut-off turn is actually resumed (queued or alreadyOwned). */
  onResumed?: (run: { sessionKey: string; runId: string; cronJobId?: string }) => void;
};

function activeRunsPath(): string {
  return path.join(resolveStateDir(), "active-runs.json");
}

function isStoredActiveRun(value: unknown): value is StoredActiveRun {
  if (!value || typeof value !== "object") {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    typeof r.sessionKey === "string" &&
    typeof r.runId === "string" &&
    typeof r.instanceId === "string" &&
    typeof r.startedAt === "number" &&
    Number.isFinite(r.startedAt) &&
    (r.interruptedAt === undefined || (typeof r.interruptedAt === "number" && Number.isFinite(r.interruptedAt))) &&
    (r.recovery === undefined || r.recovery === "gateway-restart") &&
    (r.recoveryRootRunId === undefined ||
      (typeof r.recoveryRootRunId === "string" && r.recoveryRootRunId.length > 0)) &&
    (r.recoveryRestartCount === undefined ||
      (typeof r.recoveryRestartCount === "number" &&
        Number.isInteger(r.recoveryRestartCount) &&
        r.recoveryRestartCount > 0)) &&
    (r.cronJobId === undefined || (typeof r.cronJobId === "string" && r.cronJobId.length > 0))
  );
}

function normalizeActiveRun(value: unknown): ActiveRun | undefined {
  if (!isStoredActiveRun(value)) {
    return undefined;
  }
  return {
    sessionKey: value.sessionKey,
    runId: value.runId,
    instanceId: value.instanceId,
    startedAt: value.startedAt,
    ...(value.interruptedAt !== undefined ? { interruptedAt: value.interruptedAt } : {}),
    ...(value.runAuthority === "owner" ? { runAuthority: value.runAuthority } : {}),
    ...(value.recovery ? { recovery: value.recovery } : {}),
    ...(value.recoveryRootRunId ? { recoveryRootRunId: value.recoveryRootRunId } : {}),
    ...(value.recoveryRestartCount ? { recoveryRestartCount: value.recoveryRestartCount } : {}),
    ...(value.cronJobId ? { cronJobId: value.cronJobId } : {}),
  };
}

function isGatewayRestartRecoveryRun(run: ActiveRun): boolean {
  return run.recovery === "gateway-restart";
}

function gatewayRestartRecoveryMetadata(run: ActiveRun): GatewayRestartChainMetadata {
  return {
    rootRunId: isGatewayRestartRecoveryRun(run) && run.recoveryRootRunId ? run.recoveryRootRunId : run.runId,
    restartCount:
      isGatewayRestartRecoveryRun(run) && run.recoveryRestartCount
        ? run.recoveryRestartCount
        : isGatewayRestartRecoveryRun(run)
          ? 1
          : 0,
  };
}

function gatewayRestartIdempotencyKey(rootRunId: string, restartId: string): string {
  return `${rootRunId}${GATEWAY_RESTART_RUN_SUFFIX}:${restartId}`;
}

/**
 * The key of an interruption notice whose turn the next start will resume. It
 * must differ from the continuation's own key: a system-entry turn whose key is
 * already in the transcript is a duplicate, and a duplicate never calls the
 * model.
 */
function gatewayInterruptionNoticeIdempotencyKey(runId: string, restartId: string): string {
  return `${runId}:gateway-interruption:${restartId}`;
}

function newestRun(runs: ActiveRun[]): ActiveRun {
  return runs.reduce((latest, run) => (run.startedAt >= latest.startedAt ? run : latest));
}

/** Tag the next lifecycle record for a queue-owned runtime restart turn. */
export function registerGatewayRestartRecoveryRun(item: QueuedSessionInput): (() => void) | undefined {
  const runDispatchId = resolveSessionInputRunDispatchId(item);
  const authorityRegistration = hasTrustedOwnerRunAuthority(item.payload)
    ? {
        sessionKey: item.sessionKey,
        runAuthority: "owner" as const,
      }
    : undefined;
  if (authorityRegistration) {
    gatewayRunAuthorityRegistrations.set(runDispatchId, authorityRegistration);
  }
  const finishAuthorityRegistration = authorityRegistration
    ? () => {
        if (gatewayRunAuthorityRegistrations.get(runDispatchId) === authorityRegistration) {
          gatewayRunAuthorityRegistrations.delete(runDispatchId);
        }
      }
    : undefined;

  const input = item.payload.input;
  const data = input.kind === "system" ? input.data : undefined;
  const interruptedRunId = typeof data?.runId === "string" ? data.runId : undefined;
  const rootRunId = typeof data?.rootRunId === "string" ? data.rootRunId : undefined;
  const restartId = typeof data?.restartId === "string" ? data.restartId : undefined;
  const restartCount =
    typeof data?.restartCount === "number" && Number.isInteger(data.restartCount) && data.restartCount > 0
      ? data.restartCount
      : undefined;
  // The queue's one lock-timeout re-queue carries the same restart under a
  // marked key (#816); it is the same event in the same chain.
  const restartKey = sessionInputKeyBeforeLockRetry(item.idempotencyKey);
  const isCurrentRestartItem =
    rootRunId !== undefined &&
    restartId !== undefined &&
    restartCount !== undefined &&
    restartKey === gatewayRestartIdempotencyKey(rootRunId, restartId);
  const isLegacyRestartItem =
    interruptedRunId !== undefined && restartKey === `${interruptedRunId}${GATEWAY_RESTART_RUN_SUFFIX}`;
  if (
    !item.consumedOnClaim ||
    input.kind !== "system" ||
    input.type !== "gateway-restart" ||
    typeof interruptedRunId !== "string" ||
    (!isCurrentRestartItem && !isLegacyRestartItem)
  ) {
    return finishAuthorityRegistration;
  }
  const chain: GatewayRestartChainMetadata = isCurrentRestartItem
    ? { rootRunId: rootRunId, restartCount: restartCount }
    : { rootRunId: interruptedRunId, restartCount: 1 };
  const cronJobId = typeof data?.cronJobId === "string" && data.cronJobId.length > 0 ? data.cronJobId : undefined;
  const metadata: GatewayRestartRecoveryRegistration = {
    ...chain,
    sessionKey: item.sessionKey,
    ...(cronJobId ? { cronJobId } : {}),
    entry: {
      sessionKey: item.sessionKey,
      type: input.type,
      text: input.text,
      ...(input.severity ? { severity: input.severity } : {}),
      ...(input.rollupKey ? { rollupKey: input.rollupKey } : {}),
      ...(input.modelContextLimit !== undefined ? { modelContextLimit: input.modelContextLimit } : {}),
      ...(input.data ? { data: input.data } : {}),
      idempotencyKey: item.idempotencyKey,
    },
    started: false,
    superseded: gatewayRestartOperatorTurnSessions.has(item.sessionKey),
  };
  gatewayRestartRecoveryRuns.set(runDispatchId, metadata);
  if (metadata.superseded) {
    surfaceGatewayRestartEntry({ entry: metadata.entry, mode: "after-active-run" });
  }
  return () => {
    finishAuthorityRegistration?.();
    if (gatewayRestartRecoveryRuns.get(runDispatchId) === metadata) {
      gatewayRestartRecoveryRuns.delete(runDispatchId);
    }
  };
}

function readActiveRuns(): ActiveRun[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(activeRunsPath(), "utf-8")) as unknown;
    return Array.isArray(parsed)
      ? parsed.flatMap((value) => {
          const run = normalizeActiveRun(value);
          return run ? [run] : [];
        })
      : [];
  } catch {
    return [];
  }
}

export function countActiveAgentsForInstance(
  runs: Array<Pick<ActiveRun, "sessionKey" | "instanceId">>,
  instanceId: string,
): number {
  return new Set(
    runs.filter((run) => run.instanceId === instanceId).map((run) => resolveAgentIdFromSessionKey(run.sessionKey)),
  ).size;
}

/** Number of distinct agents with an in-flight run in this runtime process. */
export function getActiveAgentRunCount(): number {
  return countActiveAgentsForInstance(readActiveRuns(), currentInstanceId);
}

function writeActiveRuns(runs: ActiveRun[]): void {
  const p = activeRunsPath();
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(runs), { encoding: "utf-8", mode: 0o600 });
    fs.renameSync(tmp, p);
  } catch (err) {
    log.warn(`failed to write active-runs: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** One canonical model-facing input for both automatic and lazy recovery. */
function buildGatewayRestartText(
  restartCount: number,
  interruptedBy?: GatewayInterruptionCause,
  resumeExpired?: boolean,
  loopedAfterRelease?: boolean,
): string {
  if (resumeExpired) {
    return (
      "This conversation was cut short mid-response, and the instance did not come back until " +
      "more than 24 hours later, so the runtime did not resume it automatically. Do NOT resume " +
      "the unfinished work on your own: wait for the user's next instruction. Before acting on " +
      "it, verify the state of any files, tool calls, or external actions that may have been " +
      "interrupted part-way."
    );
  }
  // A deliberate stop is not a recovery: nothing is resuming this turn until
  // the instance is running again, so telling the model to "resume from where
  // it left off" would have it act on a continuation that never comes (#546).
  if (interruptedBy === "stop") {
    return (
      "The instance was stopped while this conversation was mid-response, so the turn was " +
      "cut short. This is not a fault of the request or the model. Do NOT assume the " +
      "unfinished work continued: before acting, review the message before this notice and " +
      "verify the state of any files, tool calls, or external actions that may have been " +
      "interrupted part-way. Anything already sent to the user is in the conversation above " +
      "-- do not repeat it verbatim. Do not resume on the strength of this notice alone: if a " +
      "restart notice follows it, the instance is running again and you continue as that " +
      "notice says; otherwise wait for the user's next instruction."
    );
  }
  if (restartCount >= RESTART_LOOP_WARNING_AT) {
    return (
      `The gateway has restarted ${restartCount} times while this conversation was ` +
      "recovering from the same interrupted response. Treat this as a potential restart " +
      "loop. Unless the operator has explicitly instructed you to continue despite the " +
      // A second loop after a release is the operator's alone: no release notice can arrive, so none is named.
      (loopedAfterRelease
        ? "repeated restarts, "
        : "repeated restarts, or a gateway-restart-released notice from Arc says your lead or " +
          "the operator's chat released you, ") +
      "do not resume or repeat the unfinished actions. " +
      "Tell the operator that repeated gateway restarts prevented safe automatic " +
      "continuation, then stop and wait for a fresh instruction. An explicit operator " +
      "instruction to continue overrides this automatic safeguard." +
      (loopedAfterRelease
        ? " You were released once already and this is a second loop: only the operator can release you now."
        : "")
    );
  }
  if (restartCount === 2) {
    return (
      "The gateway restarted again while this conversation was recovering from an " +
      "interrupted response. This is only the second recovery event, and the automatic stop " +
      "threshold has not been reached. Resume the interrupted task from where it left off. " +
      "Before acting, inspect the conversation and verify the state of any files, tool calls, " +
      "or external actions that may have been interrupted or completed. Avoid repeating " +
      "completed actions."
    );
  }
  return (
    "The gateway restarted while this conversation was mid-response. " +
    "Resume the interrupted task from where it left off. Before acting, review " +
    "the message before this notice, inspect the conversation, and verify the " +
    "state of any files, tool calls, or external actions that may have been " +
    "interrupted or completed. Check for any issues, avoid repeating completed " +
    "actions, and continue the unfinished work."
  );
}

/**
 * How the instance ended the turn. A restart is coming back on its own; a stop
 * may not be until a human acts, and the two deserve different things said to
 * the user (#546). Absent on entries written before this existed and on the
 * boot-recovery path, where the answer is always "restart" by construction.
 */
export type GatewayInterruptionCause = "stop" | "restart";

export type GatewayInterruptionFacts = {
  runId: string;
  interruptedAt: number;
  restartId: string;
  restartCount: number;
  rootRunId: string;
  interruptedBy?: GatewayInterruptionCause;
  /**
   * Boot recovery reached its limit and started no turn: the notice is all the
   * session gets until someone sends a message (#776). The UI says so instead
   * of claiming the agent is already aware.
   */
  recoveryStopped?: boolean;
  /**
   * The session was released from an earlier restart-loop pause within a day, so
   * this pause is its second: only the operator can release it (A-1125-32).
   */
  loopedAfterRelease?: boolean;
  /**
   * Boot recovery found the turn interrupted more than a day earlier and
   * started no turn (#813). The UI says it was not resumed.
   */
  resumeExpired?: boolean;
  /**
   * Characters of the answer the caller already RECEIVED, not the count
   * generated: the point is what the user can already see, so the agent does
   * not repeat it verbatim on the next turn.
   */
  deliveredChars?: number;
  cronJobId?: string;
};

/**
 * The one builder for this entry. Two triggers reach it -- the boot recovery
 * sweep and the abort path that knows a stop cut a turn short -- and they must
 * produce the same shape under the same idempotency key, so a marker surviving
 * a crash dedupes against an entry already written instead of carding the
 * session twice (the drift {9a2} named on #524/#529). The one exception is a
 * stop notice whose turn the next boot resumes: see
 * {@link noteGatewayInterruptedRun}.
 */
export function buildGatewayInterruptionInput(facts: GatewayInterruptionFacts): {
  idempotencyKey: string;
  input: SessionSystemInput;
  consumeOnClaim: true;
} {
  return {
    idempotencyKey: gatewayRestartIdempotencyKey(facts.rootRunId, facts.restartId),
    consumeOnClaim: true,
    input: {
      kind: "system",
      type: "gateway-restart",
      severity: "warn",
      // Model-facing recovery guidance. The UI deliberately replaces this with
      // concise operator copy in the typed gateway-restart notice card.
      text: buildGatewayRestartText(
        facts.restartCount,
        facts.interruptedBy,
        facts.resumeExpired,
        facts.loopedAfterRelease,
      ),
      rollupKey: "gateway-restart",
      data: {
        runId: facts.runId,
        interruptedAt: facts.interruptedAt,
        restartId: facts.restartId,
        restartCount: facts.restartCount,
        rootRunId: facts.rootRunId,
        ...(facts.interruptedBy ? { interruptedBy: facts.interruptedBy } : {}),
        ...(facts.recoveryStopped ? { recoveryStopped: true } : {}),
        // The card says whether a lead can still release the session: not after a second loop.
        ...(facts.loopedAfterRelease ? { loopedAfterRelease: true } : {}),
        ...(facts.resumeExpired ? { resumeExpired: true } : {}),
        ...(facts.deliveredChars !== undefined ? { deliveredChars: facts.deliveredChars } : {}),
        ...(facts.cronJobId ? { cronJobId: facts.cronJobId } : {}),
      },
    },
  };
}

/**
 * When the run was cut short. The drain stamps it; a crash leaves only the
 * run's start, which is earlier, so an age measured from it errs towards not
 * resuming.
 */
function markerInterruptedAt(marker: ActiveRun): number {
  return marker.interruptedAt ?? marker.startedAt;
}

/**
 * Notes that the safeguard pauses the session at this restart, from the third
 * consecutive one on, so its lead or the operator's chat can release it
 * (`restart-release.ts`). Idempotent for one recovery chain.
 */
function notePauseIfLooping(marker: ActiveRun): void {
  const chain = gatewayRestartRecoveryMetadata(marker);
  if (chain.restartCount + 1 >= RESTART_LOOP_WARNING_AT) {
    notePause({ sessionKey: marker.sessionKey, restartCount: chain.restartCount + 1, rootRunId: chain.rootRunId });
  }
}

type GatewayRestartEntryOptions = { recoveryStopped?: boolean; resumeExpired?: boolean };

function buildGatewayRestartInput(
  marker: ActiveRun,
  options?: GatewayRestartEntryOptions,
): {
  idempotencyKey: string;
  input: SessionSystemInput;
  consumeOnClaim: true;
} {
  const previousRecovery = gatewayRestartRecoveryMetadata(marker);
  const restartCount = previousRecovery.restartCount + 1;
  return buildGatewayInterruptionInput({
    runId: marker.runId,
    interruptedAt: markerInterruptedAt(marker),
    restartId: marker.instanceId,
    restartCount,
    rootRunId: previousRecovery.rootRunId,
    // The pause was noted first (`notePauseIfLooping`): it says whether a release came within a day before it.
    ...(restartCount >= RESTART_LOOP_WARNING_AT && readPause(marker.sessionKey)?.operatorOnly
      ? { loopedAfterRelease: true }
      : {}),
    ...(options?.recoveryStopped ? { recoveryStopped: true } : {}),
    ...(options?.resumeExpired ? { resumeExpired: true } : {}),
    ...(marker.cronJobId && restartCount < RESTART_LOOP_WARNING_AT ? { cronJobId: marker.cronJobId } : {}),
  });
}

function buildGatewayRestartEntry(
  sessionKey: string,
  marker: ActiveRun,
  options?: GatewayRestartEntryOptions,
): AppendSystemEntryParams {
  const recovery = buildGatewayRestartInput(marker, options);
  return {
    sessionKey,
    type: recovery.input.type,
    text: recovery.input.text,
    ...(recovery.input.severity ? { severity: recovery.input.severity } : {}),
    ...(recovery.input.rollupKey ? { rollupKey: recovery.input.rollupKey } : {}),
    ...(recovery.input.data ? { data: recovery.input.data } : {}),
    idempotencyKey: recovery.idempotencyKey,
  };
}

/**
 * Record that a stop or restart cut this turn short, from the abort side.
 *
 * The boot sweep cannot serve this case: a `systemctl stop` may never boot
 * again, so an interruption with no next boot would go unrecorded, and
 * `deliveredChars` is unknowable from a stale marker anyway. Both triggers
 * build through {@link buildGatewayInterruptionInput}. For a caller that will
 * not be resumed they share one idempotency key, so a marker that survives and
 * is swept later dedupes against this entry rather than carding the session
 * twice; a turn the next start resumes gets its own key, below.
 *
 * Best-effort by construction: the caller has already been answered, and a
 * transcript write must never turn a served response into a failure.
 *
 * `resumeAtNextBoot` is for a chat turn, which the runtime owes a continuation
 * when it comes back: the marker stays, stamped with the time of the
 * interruption, and the next start's boot sweep resumes the turn. Every start
 * has a new instance id, an in-process restart included
 * ({@link beginGatewayInstance}), so the sweep always sees the marker as stale.
 */
export function noteGatewayInterruptedRun(params: {
  sessionKey: string;
  runId: string;
  interruptedBy: GatewayInterruptionCause;
  deliveredChars: number;
  interruptedAt?: number;
  resumeAtNextBoot?: boolean;
}): void {
  // The notice records what happened; the marker is what brings the turn back.
  // mai, 2026-09-24: every deploy is a SIGTERM, so the drain read it as a stop,
  // aborted the chat's turn after its 15 s wait and wrote this notice within
  // milliseconds. Clearing the marker there left the boot 18 s later nothing to
  // resume, on every stop since the stop learned to wait (#813).
  const resumeAtNextBoot = params.resumeAtNextBoot === true;
  const interruptedAt = params.interruptedAt ?? Date.now();
  if (resumeAtNextBoot) {
    stampRunInterrupted({ runId: params.runId, interruptedAt });
  }
  try {
    const built = buildGatewayInterruptionInput({
      runId: params.runId,
      interruptedAt,
      restartId: currentInstanceId,
      // Not a resumed run: this turn is the root of its own chain, and the
      // rootRunId must be present or the idempotency key collapses to one
      // shared by every session the same stop interrupted.
      restartCount: 1,
      rootRunId: params.runId,
      interruptedBy: params.interruptedBy,
      deliveredChars: params.deliveredChars,
    });
    surfaceGatewayRestartEntry({
      entry: {
        sessionKey: params.sessionKey,
        type: built.input.type,
        text: built.input.text,
        ...(built.input.severity ? { severity: built.input.severity } : {}),
        ...(built.input.rollupKey ? { rollupKey: built.input.rollupKey } : {}),
        ...(built.input.data ? { data: built.input.data } : {}),
        idempotencyKey: resumeAtNextBoot
          ? gatewayInterruptionNoticeIdempotencyKey(params.runId, currentInstanceId)
          : built.idempotencyKey,
      },
      mode: "after-active-run",
      allowWhileDraining: true,
      // The marker outlives the run on purpose. This notice is queued on the
      // very lane the shutdown is draining, and on a pod roll the process can
      // be gone before it runs (tenant-1a2b3c4e, 2026-09-10: a helper aborted at
      // 19:43:47Z, no notice in its transcript, no marker at the next boot,
      // and it never resumed). A turn the next start resumes keeps its marker
      // even once the notice lands; any other caller's marker is cleared then,
      // because nothing will resume it.
      ...(resumeAtNextBoot ? {} : { onSurfaced: () => markRunEnded({ runId: params.runId }) }),
    });
  } catch (error) {
    logRestartNoticeFailure(params.sessionKey, error instanceof Error ? error.message : String(error));
  }
}

function logRestartNoticeFailure(sessionKey: string, error: string | undefined): void {
  log.warn(`gateway-restart: failed to surface interrupted run on ${sessionKey}: ${error ?? "unknown error"}`);
}

function surfaceGatewayRestartEntry(params: {
  entry: AppendSystemEntryParams;
  mode: "before-dispatch" | "after-active-run";
  /**
   * For the notice that exists BECAUSE the runtime is draining. Without it the
   * lane enqueue is rejected by the very shutdown it is reporting -- measured
   * live on mai: "queued interrupted run notice" immediately followed by
   * "failed to surface interrupted run: Runtime is draining for restart".
   */
  allowWhileDraining?: boolean;
  /** Runs once the notice is durably in the transcript, and never otherwise. */
  onSurfaced?: () => void;
}): void {
  const entry = params.entry;
  if (params.mode === "before-dispatch") {
    const result = appendSystemEntry(entry);
    if (!result.ok) {
      logRestartNoticeFailure(entry.sessionKey, result.error);
      return;
    }
    log.info(`gateway-restart: surfaced interrupted run on ${entry.sessionKey}`);
    params.onSurfaced?.();
    return;
  }

  // The lifecycle fallback fires after the embedded runner has opened its own
  // SessionManager. Opening the transcript here with a second writer can create
  // a second session header or fork the parent chain. Queue behind that run so
  // it fully releases transcript ownership before the notice is appended.
  // Only the drain-reporting caller passes options: the boot path's call stays
  // one-argument so its behaviour, and its shape on the wire to the lane, are
  // untouched by this.
  const appended = params.allowWhileDraining
    ? appendSystemEntryInSessionLane(entry, { allowWhileDraining: true })
    : appendSystemEntryInSessionLane(entry);
  void appended
    .then((result) => {
      if (!result.ok) {
        logRestartNoticeFailure(entry.sessionKey, result.error);
        return;
      }
      log.info(`gateway-restart: surfaced interrupted run on ${entry.sessionKey}`);
      params.onSurfaced?.();
    })
    .catch((error: unknown) => {
      logRestartNoticeFailure(entry.sessionKey, error instanceof Error ? error.message : String(error));
    });
  log.info(`gateway-restart: queued interrupted run notice on ${entry.sessionKey}`);
}

function surfaceInterruptedRunNotice(params: {
  sessionKey: string;
  marker: ActiveRun;
  mode: "before-dispatch" | "after-active-run";
}): void {
  notePauseIfLooping(params.marker);
  surfaceGatewayRestartEntry({
    entry: buildGatewayRestartEntry(params.sessionKey, params.marker),
    mode: params.mode,
  });
}

function detectInterruptedRun(
  runs: ActiveRun[],
  sessionKey: string,
  mode: "before-dispatch" | "after-active-run",
): ActiveRun[] {
  const stale = runs.filter((r) => r.sessionKey === sessionKey && r.instanceId !== currentInstanceId);
  if (stale.length === 0) {
    return runs;
  }
  const marker = newestRun(stale);
  surfaceInterruptedRunNotice({
    sessionKey,
    marker,
    mode,
  });
  return runs.filter((r) => !(r.sessionKey === sessionKey && r.instanceId !== currentInstanceId));
}

/**
 * Surface any restart-interrupted run for this session BEFORE its next run is
 * dispatched. Call this from the inbound handler (chat.send) while nothing else
 * holds the transcript: the embedded runner opens its own SessionManager when
 * the run starts, and an entry appended after that load attaches to a stale
 * leaf -- the transcript forks and the notice is invisible to the model (it
 * still shows in file-order readers, which is how the bug hid). Appending here,
 * pre-dispatch, puts the notice on the leaf path so the run's user message
 * parents onto it.
 */
export function surfaceInterruptedRun(sessionKey: string): void {
  if (!sessionKey) {
    return;
  }
  try {
    const runs = readActiveRuns();
    const next = detectInterruptedRun(runs, sessionKey, "before-dispatch");
    if (next.length !== runs.length) {
      writeActiveRuns(next);
    }
  } catch {
    // best-effort
  }
}

/**
 * Admit an operator-authored turn ahead of any automatic restart continuation.
 * The restart notice is still persisted, but the queued recovery becomes a
 * no-op so it cannot run after the newer instruction.
 */
export function prepareGatewayRestartRecoveryForOperatorTurn(params: {
  sessionKey: string;
  chatAbortControllers: Map<string, ChatAbortControllerEntry>;
}): void {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return;
  }

  gatewayRestartOperatorTurnSessions.add(sessionKey);
  surfaceInterruptedRun(sessionKey);
  // The operator is typing in the chat: that ends a restart-loop pause, so nothing is left to release
  // (`restart-release.ts`). Only an operator turn does: a timer, a lock wake or a teammate's ping starts a run on the
  // paused session too, and must not lock its lead out of releasing it.
  markResumed(sessionKey);
  const sessionHasActiveRun = [...params.chatAbortControllers.values()].some(
    (active) => active.sessionKey === sessionKey,
  );

  for (const [runId, recovery] of gatewayRestartRecoveryRuns) {
    if (recovery.sessionKey !== sessionKey) {
      continue;
    }
    recovery.superseded = true;
    surfaceGatewayRestartEntry({
      entry: recovery.entry,
      mode: recovery.started || sessionHasActiveRun ? "after-active-run" : "before-dispatch",
    });
    const active = params.chatAbortControllers.get(runId);
    if (active && !active.controller.signal.aborted) {
      active.controller.abort(makeAbortReason("superseded", "gateway restart recovery replaced by operator turn"));
      log.info(`gateway-restart: operator turn superseded automatic recovery on ${sessionKey}`);
    }
  }
}

/** Checked at the agent dispatch boundary after its abort controller is registered. */
export function isGatewayRestartRecoveryRunSuperseded(runId: string): boolean {
  return gatewayRestartRecoveryRuns.get(runId)?.superseded === true;
}

/**
 * Close any compaction episode this session was left mid-way through.
 *
 * Best-effort by design: a transcript this process cannot resolve or read is a
 * reason to leave the episode alone, never a reason to fail boot recovery.
 */
function repairInterruptedCompactions(sessionKey: string): void {
  try {
    const transcriptPath = resolveTranscriptPathForSession(sessionKey);
    if (!transcriptPath) {
      return;
    }
    const written = reconcileInterruptedCompactionsForSession({ sessionKey, transcriptPath });
    if (written > 0) {
      log.info(`gateway-restart: closed ${written} interrupted compaction episode(s) for ${sessionKey}`);
    }
  } catch (error) {
    log.warn(
      `gateway-restart: failed to reconcile compaction episodes for ${sessionKey}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/** The question store is loaded only for a start that finds a cut-off turn. Never throws. */
async function noticeQuestionsStillOpen(sessionKey: string, runId: string): Promise<void> {
  try {
    const { noticeQuestionsOpenAfterRestart } = await import("./question-open-after-restart.js");
    noticeQuestionsOpenAfterRestart({ sessionKey, runId, transcriptPath: resolveTranscriptPathForSession(sessionKey) });
  } catch (error) {
    log.warn(`gateway-restart: could not look for open questions on ${sessionKey}: ${String(error)}`);
  }
}

/**
 * Queue one automatic continuation for every session left active by an older
 * runtime process. Restart continuations are consumed atomically when claimed
 * and are never retried. Only remove the file marker after the queue accepts
 * responsibility; otherwise the existing lazy next-turn notice remains
 * available as fallback. Queue-first ordering plus the stable idempotency key
 * covers the cross-store crash window before the JSON marker is removed.
 */
export async function recoverInterruptedRuns(delivery: InterruptedRunDelivery): Promise<InterruptedRunRecoverySummary> {
  const runs = readActiveRuns();
  const staleBySession = new Map<string, ActiveRun[]>();
  for (const run of runs) {
    if (run.instanceId === currentInstanceId) {
      continue;
    }
    const sessionRuns = staleBySession.get(run.sessionKey) ?? [];
    sessionRuns.push(run);
    staleBySession.set(run.sessionKey, sessionRuns);
  }

  const summary: InterruptedRunRecoverySummary = {
    found: staleBySession.size,
    queued: 0,
    alreadyOwned: 0,
    suppressed: 0,
    failed: 0,
  };
  const settledSessions = new Set<string>();

  for (const [sessionKey, sessionRuns] of staleBySession) {
    // A compaction cannot outlive the process that ran it. An episode whose last
    // durable edge is `requested` or `running` after a boot is never going to be
    // written again, and every client derives the compaction phase from those
    // entries, so left alone it reads as "compacting" forever. Closed here, next
    // to the run-marker repair and over exactly the sessions that repair already
    // walks -- a session with no stale marker had no run to interrupt.
    repairInterruptedCompactions(sessionKey);
    // The Engram coordinator owns restart recovery for its sessions: boot-time
    // lease recovery faults or re-queues every interrupted run, and the input
    // admission guard refuses un-admitted continuations by design. Replaying a
    // marker here would be refused forever, so settle and discard it instead.
    if (isEngramAgentId(resolveAgentIdFromSessionKey(sessionKey))) {
      settledSessions.add(sessionKey);
      summary.suppressed += 1;
      log.info(`gateway-restart: discarded marker for coordinator-owned Engram session ${sessionKey}`);
      continue;
    }
    let jobDecides = false;
    try {
      jobDecides = (await delivery.scheduledJobDecides?.(sessionKey)) === true;
    } catch {
      jobDecides = false;
    }
    if (jobDecides) {
      settledSessions.add(sessionKey);
      summary.suppressed += 1;
      log.info(`gateway-restart: left ${sessionKey} to its one-time job's scheduler`);
      continue;
    }
    const marker = newestRun(sessionRuns);
    const chain = gatewayRestartRecoveryMetadata(marker);
    // Before the continuation is queued, so the line stands above the resumed turn.
    await noticeQuestionsStillOpen(sessionKey, marker.runId);
    // Both stops below record the interruption and start nothing. Nothing is
    // lost: the transcript is untouched and the next message continues from
    // the notice. Written before-dispatch because nothing holds the transcript
    // at boot; the marker stays for the next boot if the notice does not land.
    const settleWithoutResuming = (options: GatewayRestartEntryOptions, logLine: string): void => {
      let surfaced = false;
      surfaceGatewayRestartEntry({
        entry: buildGatewayRestartEntry(sessionKey, marker, options),
        mode: "before-dispatch",
        onSurfaced: () => {
          surfaced = true;
        },
      });
      if (!surfaced) {
        summary.failed += 1;
        return;
      }
      settledSessions.add(sessionKey);
      summary.suppressed += 1;
      log.warn(`${logLine}; the notice is in its transcript and the next message continues it`);
      delivery.gaveUp?.({ sessionKey, runId: marker.runId, interruptedAt: markerInterruptedAt(marker) });
    };
    const ageMs = Date.now() - markerInterruptedAt(marker);
    if (ageMs > RESUME_MAX_AGE_MS) {
      settleWithoutResuming(
        { resumeExpired: true },
        `gateway-restart: did not resume ${sessionKey}: it was interrupted ${Math.round(ageMs / 3_600_000)} h ` +
          "before this boot, past the 24 h limit",
      );
      continue;
    }
    notePauseIfLooping(marker);
    if (chain.restartCount + 1 > RESTART_LOOP_WARNING_AT) {
      // The model already had its count-3 turn telling it to stop, and the
      // gateway died under that turn too. Resuming again would hand boot back
      // to whatever keeps killing it.
      settleWithoutResuming(
        { recoveryStopped: true },
        `gateway-restart: stopped resuming ${sessionKey} automatically after ${chain.restartCount + 1} ` +
          `consecutive restarts in one recovery chain (root ${chain.rootRunId})`,
      );
      continue;
    }
    const recovery = buildGatewayRestartInput(marker);
    try {
      const params = {
        sessionKey,
        idempotencyKey: recovery.idempotencyKey,
        input: recovery.input,
        consumeOnClaim: recovery.consumeOnClaim,
      };
      const result =
        marker.runAuthority === "owner"
          ? await delivery.deliverWithRunAuthority(params, marker.runAuthority)
          : await delivery.deliver(params);
      if (result.status === "dropped") {
        summary.failed += 1;
        log.warn(
          `gateway-restart: durable continuation was previously dropped for ${sessionKey}; retaining lazy fallback`,
        );
        continue;
      }
      settledSessions.add(sessionKey);
      if (result.status === "queued") {
        summary.queued += 1;
      } else {
        summary.alreadyOwned += 1;
      }
      if (result.status === "queued" || result.status === "duplicate") {
        const nextRestartCount = chain.restartCount + 1;
        delivery.onResumed?.({
          sessionKey,
          runId: marker.runId,
          ...(marker.cronJobId && nextRestartCount < RESTART_LOOP_WARNING_AT ? { cronJobId: marker.cronJobId } : {}),
        });
      }
    } catch (error) {
      if (error instanceof SessionInputTargetNotFoundError) {
        settledSessions.add(sessionKey);
        summary.suppressed += 1;
        log.info(`gateway-restart: discarded stale marker for missing chat ${sessionKey}`);
        continue;
      }
      // Backstop for markers the agent-id check above did not classify: an
      // admission refusal is permanent for a restart replay (the coordinator's
      // in-memory admission died with the old process), so retrying the same
      // continuation on every boot can never succeed. Settle it.
      if (error instanceof Error && error.message === ENGRAM_ADMISSION_REQUIRED_ERROR) {
        settledSessions.add(sessionKey);
        summary.suppressed += 1;
        log.info(`gateway-restart: discarded marker refused by Engram admission for ${sessionKey}`);
        continue;
      }
      summary.failed += 1;
      log.warn(
        `gateway-restart: failed to queue continuation for ${sessionKey}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  if (settledSessions.size > 0) {
    writeActiveRuns(runs.filter((run) => run.instanceId === currentInstanceId || !settledSessions.has(run.sessionKey)));
  }
  return summary;
}

/**
 * Record a run as in-flight (called on lifecycle start). Also surfaces any
 * restart-interrupted run as a fallback for surfaces that do not go through
 * chat.send. At this point the runner already owns the transcript, so the
 * fallback queues its notice behind the active session lane. The webchat path
 * surfaces it before dispatch, which clears the stale entry and makes this
 * fallback a no-op.
 */
export function markRunActive(params: { sessionKey: string; runId: string; cronJobId?: string }): void {
  if (!params.sessionKey || !params.runId) {
    return;
  }
  try {
    const recovery = gatewayRestartRecoveryRuns.get(params.runId);
    const authorityRegistration = gatewayRunAuthorityRegistrations.get(params.runId);
    const runAuthority =
      authorityRegistration?.sessionKey === params.sessionKey ? authorityRegistration.runAuthority : undefined;
    if (recovery) {
      recovery.started = true;
    }
    const isRecovery = recovery !== undefined;
    let runs = readActiveRuns().filter((r) => r.runId !== params.runId);
    runs = isRecovery
      ? runs.filter((run) => run.sessionKey !== params.sessionKey || run.instanceId === currentInstanceId)
      : detectInterruptedRun(runs, params.sessionKey, "after-active-run");
    const cronJobId = params.cronJobId ?? recovery?.cronJobId;
    runs.push({
      sessionKey: params.sessionKey,
      runId: params.runId,
      instanceId: currentInstanceId,
      startedAt: Date.now(),
      ...(runAuthority ? { runAuthority } : {}),
      ...(cronJobId ? { cronJobId } : {}),
      ...(recovery
        ? {
            recovery: "gateway-restart" as const,
            recoveryRootRunId: recovery.rootRunId,
            recoveryRestartCount: recovery.restartCount,
          }
        : {}),
    });
    writeActiveRuns(runs);
  } catch {
    // best-effort
  }
}

/** Remove a run from the in-flight set (called on lifecycle end/error/abort). */
export function markRunEnded(params: { runId: string }): void {
  if (!params.runId) {
    return;
  }
  gatewayRestartRecoveryRuns.delete(params.runId);
  gatewayRunAuthorityRegistrations.delete(params.runId);
  try {
    const runs = readActiveRuns();
    const next = runs.filter((r) => r.runId !== params.runId);
    if (next.length !== runs.length) {
      writeActiveRuns(next);
    }
  } catch {
    // best-effort
  }
}

/** What the gateway's run markers say about one session (#577). */
export type SessionRunRecord =
  | { state: "running"; startedAt: number }
  | { state: "interrupted"; interruptedAt: number };

/**
 * The gateway's own record of the run on a session, for a caller that would
 * otherwise infer it from the transcript's age (#577).
 *
 * `running`: this process has a run in flight on the session (marked at
 * lifecycle start, cleared synchronously at its end, #549). `interrupted`: a
 * stop or restart cut the run short, stamped by the drain or left behind by an
 * earlier instance, and nothing has resumed it yet. Null when there is no
 * marker: no run in flight that this gateway knows of.
 */
export function readSessionRunRecord(sessionKey: string): SessionRunRecord | null {
  const wanted = sessionKey.trim().toLowerCase();
  const markers = readActiveRuns().filter((run) => run.sessionKey.trim().toLowerCase() === wanted);
  if (markers.length === 0) {
    return null;
  }
  const live = markers.find((run) => run.instanceId === currentInstanceId && run.interruptedAt === undefined);
  if (live) {
    return { state: "running", startedAt: live.startedAt };
  }
  return { state: "interrupted", interruptedAt: markerInterruptedAt(newestRun(markers)) };
}

/** Record on a run's marker when a stop or restart cut it short. */
function stampRunInterrupted(params: { runId: string; interruptedAt: number }): void {
  try {
    const runs = readActiveRuns();
    if (!runs.some((run) => run.runId === params.runId)) {
      return;
    }
    writeActiveRuns(
      runs.map((run) => (run.runId === params.runId ? { ...run, interruptedAt: params.interruptedAt } : run)),
    );
  } catch {
    // best-effort
  }
}
