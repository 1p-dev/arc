import path from "node:path";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore, type SessionEntry } from "../../config/sessions.js";
import { resolveSessionFilePath, resolveSessionTranscriptPathInDir } from "../../config/sessions/paths.js";
import { callGateway } from "../../gateway/call.js";
import { logVerbose } from "../../globals.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { readTranscriptFileSync } from "../../sessions/transcript-file.js";
import { getAcpSessionManager } from "./manager.js";

const log = createSubsystemLogger("acp/spawn");
const CLEANUP_DELETE_TIMEOUT_MS = 30_000;

export type AcpSpawnRuntimeCloseHandle = {
  runtime: {
    close: (params: {
      handle: { sessionKey: string; backend: string; runtimeSessionName: string };
      reason: string;
    }) => Promise<void>;
  };
  handle: { sessionKey: string; backend: string; runtimeSessionName: string };
};

function hasTranscriptAssistantReply(entry: SessionEntry, storePath: string, agentId: string | undefined): boolean {
  const sessionId = entry.sessionId?.trim();
  if (!sessionId) {
    return false;
  }
  const sessionsDir = path.dirname(storePath);
  const candidates = new Set<string>();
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
  for (const filePath of candidates) {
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
      deleteError,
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
  deleteError: unknown;
}): Promise<boolean> {
  try {
    const survivor = SessionStore.get(params.storePath, params.sessionKey);
    if (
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
    const deleted = survivor.sessionId?.trim()
      ? (await SessionStore.deleteIfSessionId(params.storePath, params.sessionKey, survivor.sessionId)).deleted
      : (await SessionStore.delete(params.storePath, [params.sessionKey])) > 0;
    if (deleted) {
      log.warn(
        `acp-spawn: sessions.delete failed for ${params.sessionKey}; removed orphan session row via SessionStore fallback: ${String(params.deleteError)}`,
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
