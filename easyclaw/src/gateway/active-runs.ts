/**
 * Active-runs set for gateway-restart detection.
 *
 * A run that is interrupted by a gateway restart (crash, deploy, OOM) otherwise
 * leaves the chat silently hung -- the in-memory run state is gone and nothing
 * tells the user why. This is the cheap, definitive way to surface that as an
 * in-line `gateway-restart` system entry:
 *
 *   - Each gateway process gets a fresh restart GUID at boot.
 *   - On run start we record {sessionKey, runId, instanceId} in a tiny file;
 *     on run end/error we remove it.
 *   - At boot, stale sessions are handed to the gateway-owned durable session
 *     input queue. The interrupted process GUID identifies this restart, and
 *     the queue consumes its continuation atomically on claim, before attempting
 *     it, so the same restart can never be replayed.
 *   - A later restart is a new event and can recover an interrupted continuation.
 *     Consecutive restart count is carried forward so the agent stops rather than
 *     repeating unfinished actions when the gateway appears to be crash-looping.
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
import type {
  DeliverSessionInputParams,
  DeliverSessionInputResult,
  QueuedSessionInput,
  SessionSystemInput,
} from "../agents/session-input/types.js";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import {
  appendSystemEntry,
  appendSystemEntryInSessionLane,
  type AppendSystemEntryParams,
} from "./system-entry.js";

const log = createSubsystemLogger("active-runs");
const GATEWAY_RESTART_RUN_SUFFIX = ":gateway-restart";
const RESTART_LOOP_WARNING_AT = 3;

/** Per-process id, generated once at boot. Entries with a different id are stale. */
const CURRENT_INSTANCE_ID = randomUUID();

type ActiveRun = {
  sessionKey: string;
  runId: string;
  instanceId: string;
  startedAt: number;
  recovery?: "gateway-restart";
  recoveryRootRunId?: string;
  recoveryRestartCount?: number;
};

type GatewayRestartRecoveryMetadata = {
  rootRunId: string;
  restartCount: number;
};

const gatewayRestartRecoveryRuns = new Map<string, GatewayRestartRecoveryMetadata>();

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

function activeRunsPath(): string {
  return path.join(resolveStateDir(), "active-runs.json");
}

function isActiveRun(value: unknown): value is ActiveRun {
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
    (r.recovery === undefined || r.recovery === "gateway-restart") &&
    (r.recoveryRootRunId === undefined ||
      (typeof r.recoveryRootRunId === "string" && r.recoveryRootRunId.length > 0)) &&
    (r.recoveryRestartCount === undefined ||
      (typeof r.recoveryRestartCount === "number" &&
        Number.isInteger(r.recoveryRestartCount) &&
        r.recoveryRestartCount > 0))
  );
}

function isGatewayRestartRecoveryRun(run: ActiveRun): boolean {
  return run.recovery === "gateway-restart";
}

function gatewayRestartRecoveryMetadata(run: ActiveRun): GatewayRestartRecoveryMetadata {
  return {
    rootRunId:
      isGatewayRestartRecoveryRun(run) && run.recoveryRootRunId ? run.recoveryRootRunId : run.runId,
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

function newestRun(runs: ActiveRun[]): ActiveRun {
  return runs.reduce((latest, run) => (run.startedAt >= latest.startedAt ? run : latest));
}

/** Tag the next lifecycle record for a queue-owned gateway restart turn. */
export function registerGatewayRestartRecoveryRun(
  item: QueuedSessionInput,
): (() => void) | undefined {
  const input = item.payload.input;
  const data = input.kind === "system" ? input.data : undefined;
  const interruptedRunId = typeof data?.runId === "string" ? data.runId : undefined;
  const rootRunId = typeof data?.rootRunId === "string" ? data.rootRunId : undefined;
  const restartId = typeof data?.restartId === "string" ? data.restartId : undefined;
  const restartCount =
    typeof data?.restartCount === "number" &&
    Number.isInteger(data.restartCount) &&
    data.restartCount > 0
      ? data.restartCount
      : undefined;
  const isCurrentRestartItem =
    rootRunId !== undefined &&
    restartId !== undefined &&
    restartCount !== undefined &&
    item.idempotencyKey === gatewayRestartIdempotencyKey(rootRunId, restartId);
  const isLegacyRestartItem =
    interruptedRunId !== undefined &&
    item.idempotencyKey === `${interruptedRunId}${GATEWAY_RESTART_RUN_SUFFIX}`;
  if (
    !item.consumedOnClaim ||
    input.kind !== "system" ||
    input.type !== "gateway-restart" ||
    typeof interruptedRunId !== "string" ||
    (!isCurrentRestartItem && !isLegacyRestartItem)
  ) {
    return undefined;
  }
  const metadata: GatewayRestartRecoveryMetadata = isCurrentRestartItem
    ? { rootRunId: rootRunId!, restartCount: restartCount! }
    : { rootRunId: interruptedRunId, restartCount: 1 };
  gatewayRestartRecoveryRuns.set(item.idempotencyKey, metadata);
  return () => {
    if (gatewayRestartRecoveryRuns.get(item.idempotencyKey) === metadata) {
      gatewayRestartRecoveryRuns.delete(item.idempotencyKey);
    }
  };
}

function readActiveRuns(): ActiveRun[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(activeRunsPath(), "utf-8")) as unknown;
    return Array.isArray(parsed) ? parsed.filter(isActiveRun) : [];
  } catch {
    return [];
  }
}

export function countActiveAgentsForInstance(
  runs: Array<Pick<ActiveRun, "sessionKey" | "instanceId">>,
  instanceId: string,
): number {
  return new Set(
    runs
      .filter((run) => run.instanceId === instanceId)
      .map((run) => resolveAgentIdFromSessionKey(run.sessionKey)),
  ).size;
}

/** Number of distinct agents with an in-flight run in this gateway process. */
export function getActiveAgentRunCount(): number {
  return countActiveAgentsForInstance(readActiveRuns(), CURRENT_INSTANCE_ID);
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
function buildGatewayRestartText(restartCount: number): string {
  if (restartCount >= RESTART_LOOP_WARNING_AT) {
    return (
      `The gateway has restarted ${restartCount} times while this conversation was ` +
      "recovering from the same interrupted response. Treat this as a restart loop. " +
      "Do not resume or repeat the unfinished actions. Tell the operator that repeated " +
      "gateway restarts prevented safe automatic continuation, then stop and wait for " +
      "a fresh instruction."
    );
  }
  if (restartCount === 2) {
    return (
      "The gateway restarted again while this conversation was recovering from an " +
      "interrupted response. Resume the interrupted task from where it left off. Before " +
      "acting, inspect the conversation and verify the state of any files, tool calls, " +
      "or external actions that may have been interrupted or completed. Avoid repeating " +
      "completed actions. If another restart makes this appear to be a loop, stop rather " +
      "than repeatedly retrying the same work."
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

function buildGatewayRestartInput(marker: ActiveRun): {
  idempotencyKey: string;
  input: SessionSystemInput;
  consumeOnClaim: true;
} {
  const previousRecovery = gatewayRestartRecoveryMetadata(marker);
  const restartId = marker.instanceId;
  const restartCount = previousRecovery.restartCount + 1;
  return {
    idempotencyKey: gatewayRestartIdempotencyKey(previousRecovery.rootRunId, restartId),
    consumeOnClaim: true,
    input: {
      kind: "system",
      type: "gateway-restart",
      severity: "warn",
      // Model-facing recovery guidance. The UI deliberately replaces this with
      // concise operator copy in the typed gateway-restart notice card.
      text: buildGatewayRestartText(restartCount),
      rollupKey: "gateway-restart",
      data: {
        runId: marker.runId,
        interruptedAt: marker.startedAt,
        restartId,
        restartCount,
        rootRunId: previousRecovery.rootRunId,
      },
    },
  };
}

function buildGatewayRestartEntry(sessionKey: string, marker: ActiveRun): AppendSystemEntryParams {
  const recovery = buildGatewayRestartInput(marker);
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

function logRestartNoticeFailure(sessionKey: string, error: string | undefined): void {
  log.warn(
    `gateway-restart: failed to surface interrupted run on ${sessionKey}: ${error ?? "unknown error"}`,
  );
}

function surfaceInterruptedRunNotice(params: {
  sessionKey: string;
  marker: ActiveRun;
  mode: "before-dispatch" | "after-active-run";
}): void {
  const entry = buildGatewayRestartEntry(params.sessionKey, params.marker);
  if (params.mode === "before-dispatch") {
    const result = appendSystemEntry(entry);
    if (!result.ok) {
      logRestartNoticeFailure(params.sessionKey, result.error);
      return;
    }
    log.info(`gateway-restart: surfaced interrupted run on ${params.sessionKey}`);
    return;
  }

  // The lifecycle fallback fires after the embedded runner has opened its own
  // SessionManager. Opening the transcript here with a second writer can create
  // a second session header or fork the parent chain. Queue behind that run so
  // it fully releases transcript ownership before the notice is appended.
  void appendSystemEntryInSessionLane(entry)
    .then((result) => {
      if (!result.ok) {
        logRestartNoticeFailure(params.sessionKey, result.error);
        return;
      }
      log.info(`gateway-restart: surfaced interrupted run on ${params.sessionKey}`);
    })
    .catch((error: unknown) => {
      logRestartNoticeFailure(
        params.sessionKey,
        error instanceof Error ? error.message : String(error),
      );
    });
  log.info(`gateway-restart: queued interrupted run notice on ${params.sessionKey}`);
}

function detectInterruptedRun(
  runs: ActiveRun[],
  sessionKey: string,
  mode: "before-dispatch" | "after-active-run",
): ActiveRun[] {
  const stale = runs.filter(
    (r) => r.sessionKey === sessionKey && r.instanceId !== CURRENT_INSTANCE_ID,
  );
  if (stale.length === 0) {
    return runs;
  }
  const marker = newestRun(stale);
  surfaceInterruptedRunNotice({
    sessionKey,
    marker,
    mode,
  });
  return runs.filter((r) => !(r.sessionKey === sessionKey && r.instanceId !== CURRENT_INSTANCE_ID));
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
 * Queue one automatic continuation for every session left active by an older
 * gateway process. Restart continuations are consumed atomically when claimed
 * and are never retried. Only remove the file marker after the queue accepts
 * responsibility; otherwise the existing lazy next-turn notice remains
 * available as fallback. Queue-first ordering plus the stable idempotency key
 * covers the cross-store crash window before the JSON marker is removed.
 */
export async function recoverInterruptedRuns(
  deliver: DeliverInterruptedRun,
): Promise<InterruptedRunRecoverySummary> {
  const runs = readActiveRuns();
  const staleBySession = new Map<string, ActiveRun[]>();
  for (const run of runs) {
    if (run.instanceId === CURRENT_INSTANCE_ID) {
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
    const marker = newestRun(sessionRuns);
    const recovery = buildGatewayRestartInput(marker);
    try {
      const result = await deliver({
        sessionKey,
        idempotencyKey: recovery.idempotencyKey,
        input: recovery.input,
        consumeOnClaim: recovery.consumeOnClaim,
      });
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
    } catch (error) {
      summary.failed += 1;
      log.warn(
        `gateway-restart: failed to queue continuation for ${sessionKey}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  if (settledSessions.size > 0) {
    writeActiveRuns(
      runs.filter(
        (run) => run.instanceId === CURRENT_INSTANCE_ID || !settledSessions.has(run.sessionKey),
      ),
    );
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
export function markRunActive(params: { sessionKey: string; runId: string }): void {
  if (!params.sessionKey || !params.runId) {
    return;
  }
  try {
    const recovery = gatewayRestartRecoveryRuns.get(params.runId);
    const isRecovery = recovery !== undefined;
    let runs = readActiveRuns().filter((r) => r.runId !== params.runId);
    runs = isRecovery
      ? runs.filter(
          (run) => run.sessionKey !== params.sessionKey || run.instanceId === CURRENT_INSTANCE_ID,
        )
      : detectInterruptedRun(runs, params.sessionKey, "after-active-run");
    runs.push({
      sessionKey: params.sessionKey,
      runId: params.runId,
      instanceId: CURRENT_INSTANCE_ID,
      startedAt: Date.now(),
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
