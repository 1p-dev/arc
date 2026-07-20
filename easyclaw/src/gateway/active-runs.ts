/**
 * Active-runs set for gateway-restart detection.
 *
 * A run that is interrupted by a gateway restart (crash, deploy, OOM) otherwise
 * leaves the chat silently hung -- the in-memory run state is gone and nothing
 * tells the user why. This is the cheap, definitive way to surface that as an
 * in-line `gateway-restart` system entry:
 *
 *   - Each gateway process gets a fresh INSTANCE_ID at boot.
 *   - On run start we record {sessionKey, runId, instanceId} in a tiny file;
 *     on run end/error we remove it.
 *   - At boot, stale sessions are handed to the gateway-owned durable session
 *     input queue. That queue consumes one idempotent continuation atomically
 *     on claim, before attempting it, so crash loops cannot replay it.
 *   - A continuation run is never itself recovered after another restart.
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

/** Per-process id, generated once at boot. Entries with a different id are stale. */
const CURRENT_INSTANCE_ID = randomUUID();

type ActiveRun = {
  sessionKey: string;
  runId: string;
  instanceId: string;
  startedAt: number;
  recovery?: "gateway-restart";
};

const gatewayRestartRecoveryRunIds = new Set<string>();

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
    (r.recovery === undefined || r.recovery === "gateway-restart")
  );
}

function isGatewayRestartRecoveryRun(run: ActiveRun): boolean {
  return run.recovery === "gateway-restart";
}

/** Tag the next lifecycle record for a queue-owned gateway restart turn. */
export function registerGatewayRestartRecoveryRun(
  item: QueuedSessionInput,
): (() => void) | undefined {
  const input = item.payload.input;
  const interruptedRunId = input.kind === "system" ? input.data?.runId : undefined;
  if (
    !item.consumedOnClaim ||
    input.kind !== "system" ||
    input.type !== "gateway-restart" ||
    typeof interruptedRunId !== "string" ||
    item.idempotencyKey !== `${interruptedRunId}${GATEWAY_RESTART_RUN_SUFFIX}`
  ) {
    return undefined;
  }
  gatewayRestartRecoveryRunIds.add(item.idempotencyKey);
  return () => gatewayRestartRecoveryRunIds.delete(item.idempotencyKey);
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
function buildGatewayRestartInput(marker: ActiveRun): {
  idempotencyKey: string;
  input: SessionSystemInput;
  consumeOnClaim: true;
} {
  return {
    idempotencyKey: `${marker.runId}${GATEWAY_RESTART_RUN_SUFFIX}`,
    consumeOnClaim: true,
    input: {
      kind: "system",
      type: "gateway-restart",
      severity: "warn",
      // Model-facing recovery guidance. The UI deliberately replaces this with
      // concise operator copy in the typed gateway-restart notice card.
      text:
        "The gateway restarted while this conversation was mid-response. " +
        "Resume the interrupted task from where it left off. Before acting, review " +
        "the message before this notice, inspect the conversation, and verify the " +
        "state of any files, tool calls, or external actions that may have been " +
        "interrupted or completed. Check for any issues, avoid repeating completed " +
        "actions, and continue the unfinished work.",
      rollupKey: "gateway-restart",
      data: { runId: marker.runId, interruptedAt: marker.startedAt },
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
  const marker = stale.find((run) => !isGatewayRestartRecoveryRun(run));
  if (marker) {
    surfaceInterruptedRunNotice({
      sessionKey,
      marker,
      mode,
    });
  } else {
    log.info(`gateway-restart: suppressed recursive recovery on ${sessionKey}`);
  }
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
    const marker = sessionRuns.find((run) => !isGatewayRestartRecoveryRun(run));
    if (!marker) {
      settledSessions.add(sessionKey);
      summary.suppressed += 1;
      log.info(`gateway-restart: suppressed recursive recovery on ${sessionKey}`);
      continue;
    }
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
    const isRecovery = gatewayRestartRecoveryRunIds.has(params.runId);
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
      ...(isRecovery ? { recovery: "gateway-restart" as const } : {}),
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
  gatewayRestartRecoveryRunIds.delete(params.runId);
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
