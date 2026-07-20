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
 *   - Detection is LAZY (no boot scan): when a session gets its NEXT run, before
 *     recording it we check the small file for a leftover entry on that same
 *     session whose instanceId != the current one. That entry was started by a
 *     process that is now gone -> the previous run was interrupted by a restart,
 *     so we append a gateway-restart system entry to that session and clear it.
 *
 * Zero boot cost; the notice surfaces the moment the user re-engages the session.
 * A clean shutdown that finished its runs leaves no leftover entry, so a graceful
 * deploy with nothing in flight produces no notice; a deploy that DID interrupt a
 * run surfaces it on the session's next turn. Writes are atomic (temp + rename);
 * all operations are best-effort and never throw into the run path.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import {
  appendSystemEntry,
  appendSystemEntryInSessionLane,
  type AppendSystemEntryParams,
} from "./system-entry.js";

const log = createSubsystemLogger("active-runs");

/** Per-process id, generated once at boot. Entries with a different id are stale. */
const CURRENT_INSTANCE_ID = randomUUID();

type ActiveRun = {
  sessionKey: string;
  runId: string;
  instanceId: string;
  startedAt: number;
};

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
    typeof r.instanceId === "string"
  );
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

/**
 * Lazily surface a gateway-restart for this session: if a leftover in-flight
 * entry from a previous process (stale instanceId) exists for `sessionKey`, the
 * previous run was interrupted by a restart -- emit one gateway-restart system
 * entry and drop the stale entries. Returns the runs list with stale entries for
 * this session removed (caller writes it).
 */
function buildGatewayRestartEntry(sessionKey: string, marker: ActiveRun): AppendSystemEntryParams {
  return {
    sessionKey,
    type: "gateway-restart",
    severity: "warn",
    // Addressed to the model as much as the user: the previous reply was cut
    // off mid-run, so the message above this notice may be unanswered or only
    // partially handled. Do NOT tell the model to "continue from here" -- that
    // reads as permission to ignore the dangling message.
    text:
      "The gateway restarted while this conversation was mid-response. " +
      "The reply to the message before this notice may be missing or " +
      "incomplete -- review that message and address anything left unanswered.",
    rollupKey: "gateway-restart",
    data: { runId: marker.runId, interruptedAt: marker.startedAt },
    idempotencyKey: `${marker.runId}:gateway-restart`,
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
  const marker = stale[0];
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
    let runs = readActiveRuns().filter((r) => r.runId !== params.runId);
    runs = detectInterruptedRun(runs, params.sessionKey, "after-active-run");
    runs.push({
      sessionKey: params.sessionKey,
      runId: params.runId,
      instanceId: CURRENT_INSTANCE_ID,
      startedAt: Date.now(),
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
