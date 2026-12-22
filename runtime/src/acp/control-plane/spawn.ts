import path from "node:path";
import { findRecordedSessionInputOutcome } from "../../agents/session-input/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore, type SessionEntry } from "../../config/sessions.js";
import { resolveSessionFilePath, resolveSessionTranscriptPathInDir } from "../../config/sessions/paths.js";
import { callGateway } from "../../gateway/call.js";
import { logVerbose } from "../../globals.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { readTranscriptFileSync } from "../../sessions/transcript-file.js";
import { findAnyClientMessageOrIdempotencyKeyInTranscriptTail } from "../../sessions/transcript-idempotency.js";
import { getAcpSessionManager } from "./manager.js";

const log = createSubsystemLogger("acp/spawn");
const CLEANUP_DELETE_TIMEOUT_MS = 30_000;
/**
 * How long after a timed-out sessions.patch the cleanup looks once more for
 * its row: the client gave up, but the server's queued write can still land.
 */
export const LATE_ORPHAN_RECHECK_MS = 30_000;

type LateOrphanRecheck = {
  timer: NodeJS.Timeout;
  run: () => Promise<void>;
};

const pendingLateOrphanRechecks = new Set<LateOrphanRecheck>();

export type AcpSpawnRuntimeCloseHandle = {
  runtime: {
    close: (params: {
      handle: { sessionKey: string; backend: string; runtimeSessionName: string };
      reason: string;
    }) => Promise<void>;
  };
  handle: { sessionKey: string; backend: string; runtimeSessionName: string };
};

function transcriptCandidates(entry: SessionEntry, storePath: string, agentId: string | undefined): Set<string> {
  const candidates = new Set<string>();
  const sessionId = entry.sessionId?.trim();
  if (!sessionId) {
    return candidates;
  }
  const sessionsDir = path.dirname(storePath);
  if (entry.sessionFile?.trim()) {
    try {
      candidates.add(resolveSessionFilePath(sessionId, { sessionFile: entry.sessionFile }, { sessionsDir, agentId }));
    } catch {
      // Fall through to the canonical path inside sessionsDir.
    }
  }
  try {
    candidates.add(resolveSessionTranscriptPathInDir(sessionId, sessionsDir));
  } catch {
    // Ignore invalid ids; no candidate to read.
  }
  return candidates;
}

function hasTranscriptAssistantReply(entry: SessionEntry, storePath: string, agentId: string | undefined): boolean {
  for (const filePath of transcriptCandidates(entry, storePath, agentId)) {
    try {
      const content = readTranscriptFileSync(filePath);
      for (const line of content.split(/\r?\n/)) {
        if (!line.trim()) {
          continue;
        }
        try {
          const parsed = JSON.parse(line) as { type?: unknown; message?: { role?: unknown } };
          if (parsed?.type === "message" && parsed.message?.role === "assistant") {
            return true;
          }
        } catch {
          // Ignore malformed lines.
        }
      }
      return false;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        continue;
      }
      // Fail closed on unexpected transcript read errors: never delete an uncertain session.
      return true;
    }
  }
  return false;
}

function canDeleteOrphanRow(params: {
  entry: SessionEntry | undefined;
  storePath: string;
  agentId: string | undefined;
  sessionCreated: boolean;
  expectedSpawnedBy?: string;
}): params is {
  entry: SessionEntry;
  storePath: string;
  agentId: string | undefined;
  sessionCreated: boolean;
  expectedSpawnedBy?: string;
} {
  const { entry, storePath, agentId, sessionCreated, expectedSpawnedBy } = params;
  if (!entry) {
    return false;
  }
  if (hasTranscriptAssistantReply(entry, storePath, agentId)) {
    return false;
  }
  if (!sessionCreated) {
    // When sessions.patch never confirmed creation (e.g. client timeout vs failIfExists/label clash),
    // only delete a row clearly created by this start: matching spawnedBy, no initialized ACP meta,
    // and no assistant replies in its transcript.
    if (!expectedSpawnedBy || entry.spawnedBy !== expectedSpawnedBy) {
      return false;
    }
    if (entry.acp) {
      return false;
    }
    return true;
  }
  if (expectedSpawnedBy && entry.spawnedBy && entry.spawnedBy !== expectedSpawnedBy) {
    return false;
  }
  return true;
}

export async function cleanupFailedAcpSpawn(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  shouldDeleteSession: boolean;
  /** True once sessions.patch succeeded; false when patch itself timed out or threw. */
  sessionCreated?: boolean;
  /** Requester session key stamped as spawnedBy on the row this start attempted to create. */
  expectedSpawnedBy?: string;
  deleteTranscript: boolean;
  runtimeCloseHandle?: AcpSpawnRuntimeCloseHandle;
}): Promise<void> {
  if (params.runtimeCloseHandle) {
    await params.runtimeCloseHandle.runtime
      .close({
        handle: params.runtimeCloseHandle.handle,
        reason: "spawn-failed",
      })
      .catch((err) => {
        logVerbose(`acp-spawn: runtime cleanup close failed for ${params.sessionKey}: ${String(err)}`);
      });
  }

  const acpManager = getAcpSessionManager();
  await acpManager
    .closeSession({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      reason: "spawn-failed",
      allowBackendUnavailable: true,
      requireAcpSession: false,
    })
    .catch((err) => {
      logVerbose(`acp-spawn: manager cleanup close failed for ${params.sessionKey}: ${String(err)}`);
    });

  if (!params.shouldDeleteSession) {
    return;
  }

  const sessionCreated = params.sessionCreated ?? true;
  const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  const storePath = resolveStorePath(params.cfg.session?.store, { agentId });

  if (!sessionCreated) {
    // sessions.patch failed or timed out before confirming creation. Verify the store actually
    // holds an uninitialized row created by this start so a refused failIfExists or label clash
    // never deletes an unrelated row.
    const existing = SessionStore.get(storePath, params.sessionKey);
    if (!existing) {
      // Nothing yet, but a timed-out patch may still be queued on the server:
      // look once more later, or its row lands afterwards with no owner.
      scheduleLateOrphanRecheck({
        storePath,
        agentId,
        sessionKey: params.sessionKey,
        expectedSpawnedBy: params.expectedSpawnedBy,
      });
      return;
    }
    if (
      !canDeleteOrphanRow({
        entry: existing,
        storePath,
        agentId,
        sessionCreated: false,
        expectedSpawnedBy: params.expectedSpawnedBy,
      })
    ) {
      return;
    }
  }

  try {
    await callGateway({
      method: "sessions.delete",
      params: {
        key: params.sessionKey,
        internalDeleteKind: "ephemeral",
        deleteTranscript: params.deleteTranscript,
        emitLifecycleHooks: false,
      },
      timeoutMs: CLEANUP_DELETE_TIMEOUT_MS,
    });
  } catch (deleteError) {
    // Best-effort cleanup, but never silent: a surviving row keeps its label
    // reserved and every same-label retry then fails with "label already in
    // use" even though the spawn produced nothing usable.
    logVerbose(`acp-spawn: failed-spawn session delete failed for ${params.sessionKey}: ${String(deleteError)}`);
    const removedLocally = await deleteFailedSpawnRowInProcessFallback({
      storePath,
      agentId,
      sessionKey: params.sessionKey,
      sessionCreated,
      expectedSpawnedBy: params.expectedSpawnedBy,
      why: `sessions.delete failed: ${String(deleteError)}`,
    });
    if (!removedLocally) {
      await releaseFailedSpawnLabelBestEffort(params);
    }
  }
}

/**
 * In-process fallback when gateway sessions.delete fails (e.g. loopback WS congestion):
 * delete the orphan row through SessionStore's own locked CAS delete API so the row and
 * its label reservation do not survive a failed start.
 */
async function deleteFailedSpawnRowInProcessFallback(params: {
  storePath: string;
  agentId: string | undefined;
  sessionKey: string;
  sessionCreated: boolean;
  expectedSpawnedBy?: string;
  /** Why the gateway path was skipped, for the log line. */
  why: string;
  /** Only the locked compare-and-delete on the row's sessionId; never a plain delete. */
  requireSessionId?: boolean;
}): Promise<boolean> {
  try {
    const survivor = SessionStore.get(params.storePath, params.sessionKey);
    // No row means nothing to delete. canDeleteOrphanRow's guard narrows its
    // own params object, not this binding, so check it here too.
    if (
      !survivor ||
      !canDeleteOrphanRow({
        entry: survivor,
        storePath: params.storePath,
        agentId: params.agentId,
        sessionCreated: params.sessionCreated,
        expectedSpawnedBy: params.expectedSpawnedBy,
      })
    ) {
      return false;
    }
    // The stored value, untrimmed: the compare-and-delete matches it exactly.
    const sessionId = survivor.sessionId?.trim() ? survivor.sessionId : undefined;
    if (!sessionId && params.requireSessionId) {
      return false;
    }
    const deleted = sessionId
      ? (await SessionStore.deleteIfSessionId(params.storePath, params.sessionKey, sessionId)) === "deleted"
      : (await SessionStore.delete(params.storePath, [params.sessionKey])) > 0;
    if (deleted) {
      // The store delete removes only the row: unlike sessions.delete it leaves
      // the transcript file and, once the start had created the session, the
      // requester's child-index entry.
      log.warn(
        `acp-spawn: removed orphan session row ${params.sessionKey} via SessionStore fallback (${params.why}); ` +
          `left in place: transcript file${params.sessionCreated ? ", requester child-index entry" : ""}`,
      );
      return true;
    }
    return false;
  } catch (fallbackError) {
    logVerbose(
      `acp-spawn: in-process SessionStore fallback delete failed for ${params.sessionKey}: ${String(fallbackError)}`,
    );
    return false;
  }
}

/**
 * Fallback for a failed ephemeral delete: strip the label from the surviving
 * row so the reservation dies with the failed spawn even when the row itself
 * cannot be removed. Patching label=null on an existing row only deletes the
 * label field; the store row check avoids re-creating a row that a slow
 * server-side delete removed after the client call timed out.
 */
function scheduleLateOrphanRecheck(params: {
  storePath: string;
  agentId: string | undefined;
  sessionKey: string;
  expectedSpawnedBy?: string;
}): void {
  const recheck: LateOrphanRecheck = {
    timer: undefined as unknown as NodeJS.Timeout,
    run: async () => {
      clearTimeout(recheck.timer);
      if (!pendingLateOrphanRechecks.delete(recheck)) {
        return;
      }
      // Same guard as the first look (spawnedBy match, no entry.acp, no
      // assistant reply), then only the locked compare-and-delete.
      await deleteFailedSpawnRowInProcessFallback({
        storePath: params.storePath,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        sessionCreated: false,
        expectedSpawnedBy: params.expectedSpawnedBy,
        why: `row landed after a timed-out sessions.patch`,
        requireSessionId: true,
      });
    },
  };
  // unref: one pending look must never hold the gateway open at shutdown.
  recheck.timer = setTimeout(() => void recheck.run(), LATE_ORPHAN_RECHECK_MS);
  recheck.timer.unref?.();
  pendingLateOrphanRechecks.add(recheck);
}

/**
 * Whether the gateway took a first `agent` dispatch whose answer the client
 * never got: the durable receipt `agent` writes before it answers "accepted"
 * (or the input queue's row for it), then the key in the transcript's tail.
 * "unknown" when the receipt store cannot be read: never a reason to delete,
 * never a reason to say it started.
 */
export async function readFirstDispatchStart(params: {
  storePath: string;
  agentId: string | undefined;
  sessionKey: string;
  idempotencyKey: string;
}): Promise<{ state: "started"; source: "receipt" | "queued" | "transcript" } | { state: "not-started" | "unknown" }> {
  let receiptsRead = true;
  try {
    const outcome = findRecordedSessionInputOutcome(getPlayerOneDb(), params.sessionKey, params.idempotencyKey);
    if (outcome === "processed") {
      return { state: "started", source: "receipt" };
    }
    if (outcome === "queued") {
      return { state: "started", source: "queued" };
    }
  } catch (err) {
    log.warn(`acp-spawn: dispatch receipt read failed for ${params.sessionKey}: ${String(err)}`);
    receiptsRead = false;
  }
  const entry = SessionStore.get(params.storePath, params.sessionKey);
  if (entry) {
    for (const filePath of transcriptCandidates(entry, params.storePath, params.agentId)) {
      if (await findAnyClientMessageOrIdempotencyKeyInTranscriptTail(filePath, [params.idempotencyKey])) {
        return { state: "started", source: "transcript" };
      }
    }
  }
  return { state: receiptsRead ? "not-started" : "unknown" };
}

/**
 * After a first `agent` dispatch that was not confirmed and showed no sign of
 * starting: look once more later, since the gateway may still be about to take
 * it. Only a run that still shows no sign of starting is rolled back, and only
 * through the locked compare-and-delete on the row's sessionId.
 */
export function scheduleUnconfirmedDispatchRecheck(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  idempotencyKey: string;
  expectedSpawnedBy?: string;
  runtimeCloseHandle?: AcpSpawnRuntimeCloseHandle;
}): void {
  const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  const storePath = resolveStorePath(params.cfg.session?.store, { agentId });
  const recheck: LateOrphanRecheck = {
    timer: undefined as unknown as NodeJS.Timeout,
    run: async () => {
      clearTimeout(recheck.timer);
      if (!pendingLateOrphanRechecks.delete(recheck)) {
        return;
      }
      const start = await readFirstDispatchStart({
        storePath,
        agentId,
        sessionKey: params.sessionKey,
        idempotencyKey: params.idempotencyKey,
      });
      const row = SessionStore.get(storePath, params.sessionKey);
      if (
        start.state !== "not-started" ||
        !canDeleteOrphanRow({
          entry: row,
          storePath,
          agentId,
          sessionCreated: true,
          expectedSpawnedBy: params.expectedSpawnedBy,
        })
      ) {
        log.info(
          `acp-spawn: kept ${params.sessionKey} after an unconfirmed first dispatch (${
            start.state === "started"
              ? `started, by ${start.source}`
              : start.state === "unknown"
                ? "start unknown"
                : "row not this start's to remove"
          })`,
        );
        return;
      }
      // The row goes first, and the runtime closes only once it has: a close
      // can take seconds, and a run taken meanwhile must find its session.
      const removed = await deleteFailedSpawnRowInProcessFallback({
        storePath,
        agentId,
        sessionKey: params.sessionKey,
        sessionCreated: true,
        expectedSpawnedBy: params.expectedSpawnedBy,
        why: "first agent dispatch never confirmed and its run never started",
        requireSessionId: true,
      });
      if (!removed) {
        log.info(`acp-spawn: kept ${params.sessionKey} after an unconfirmed first dispatch (row not removed)`);
        return;
      }
      if (params.runtimeCloseHandle) {
        await params.runtimeCloseHandle.runtime
          .close({ handle: params.runtimeCloseHandle.handle, reason: "spawn-failed" })
          .catch((err) => {
            logVerbose(`acp-spawn: runtime cleanup close failed for ${params.sessionKey}: ${String(err)}`);
          });
      }
      // With the row gone, closeSession still tears down a cached runtime and its key files.
      await getAcpSessionManager()
        .closeSession({
          cfg: params.cfg,
          sessionKey: params.sessionKey,
          reason: "spawn-failed",
          allowBackendUnavailable: true,
          requireAcpSession: false,
        })
        .catch((err) => {
          logVerbose(`acp-spawn: manager cleanup close failed for ${params.sessionKey}: ${String(err)}`);
        });
    },
  };
  // unref: one pending look must never hold the gateway open at shutdown.
  recheck.timer = setTimeout(() => void recheck.run(), LATE_ORPHAN_RECHECK_MS);
  recheck.timer.unref?.();
  pendingLateOrphanRechecks.add(recheck);
}

/** The in-process locked delete, for tests: true only when it removed the row. */
export const deleteFailedSpawnRowInProcessFallbackForTests = deleteFailedSpawnRowInProcessFallback;

/** Run every pending late orphan re-check now, in place of its timer. */
export async function runLateOrphanRechecksForTests(): Promise<void> {
  await Promise.all([...pendingLateOrphanRechecks].map((recheck) => recheck.run()));
}

/** Drop every pending late orphan re-check without running it. */
export function clearLateOrphanRechecksForTests(): void {
  for (const recheck of pendingLateOrphanRechecks) {
    clearTimeout(recheck.timer);
  }
  pendingLateOrphanRechecks.clear();
}

/** Pending late orphan re-checks, for tests. */
export function pendingLateOrphanRecheckTimersForTests(): NodeJS.Timeout[] {
  return [...pendingLateOrphanRechecks].map((recheck) => recheck.timer);
}

async function releaseFailedSpawnLabelBestEffort(params: { cfg: PlayerOneConfig; sessionKey: string }): Promise<void> {
  try {
    const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
    const storePath = resolveStorePath(params.cfg.session?.store, { agentId });
    const survivor = SessionStore.get(storePath, params.sessionKey);
    if (!survivor?.label) {
      return;
    }
    await callGateway({
      method: "sessions.patch",
      params: {
        key: params.sessionKey,
        label: null,
      },
      timeoutMs: CLEANUP_DELETE_TIMEOUT_MS,
    });
  } catch (labelError) {
    logVerbose(`acp-spawn: failed-spawn label release failed for ${params.sessionKey}: ${String(labelError)}`);
  }
}
