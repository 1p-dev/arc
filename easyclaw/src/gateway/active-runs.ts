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

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { appendSystemEntry } from "./system-entry.js";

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
function detectInterruptedRun(runs: ActiveRun[], sessionKey: string): ActiveRun[] {
  const stale = runs.filter((r) => r.sessionKey === sessionKey && r.instanceId !== CURRENT_INSTANCE_ID);
  if (stale.length === 0) {
    return runs;
  }
  const marker = stale[0];
  appendSystemEntry({
    sessionKey,
    type: "gateway-restart",
    severity: "warn",
    text:
      "The gateway restarted while this conversation was mid-response. " +
      "The previous run was interrupted -- continuing from here.",
    rollupKey: "gateway-restart",
    data: { runId: marker.runId, interruptedAt: marker.startedAt },
    idempotencyKey: `${marker.runId}:gateway-restart`,
  });
  log.info(`gateway-restart: surfaced interrupted run on ${sessionKey}`);
  return runs.filter((r) => !(r.sessionKey === sessionKey && r.instanceId !== CURRENT_INSTANCE_ID));
}

/**
 * Record a run as in-flight (called on lifecycle start). First lazily surfaces
 * any restart that interrupted a previous run on this same session.
 */
export function markRunActive(params: { sessionKey: string; runId: string }): void {
  if (!params.sessionKey || !params.runId) {
    return;
  }
  try {
    let runs = readActiveRuns().filter((r) => r.runId !== params.runId);
    runs = detectInterruptedRun(runs, params.sessionKey);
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

