import type { OpenClawConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import { callGateway } from "../../gateway/call.js";
import { logVerbose } from "../../globals.js";
import { getSessionBindingService } from "../../infra/outbound/session-binding-service.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { getAcpSessionManager } from "./manager.js";

export type AcpSpawnRuntimeCloseHandle = {
  runtime: {
    close: (params: {
      handle: { sessionKey: string; backend: string; runtimeSessionName: string };
      reason: string;
    }) => Promise<void>;
  };
  handle: { sessionKey: string; backend: string; runtimeSessionName: string };
};

export async function cleanupFailedAcpSpawn(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  shouldDeleteSession: boolean;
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
        logVerbose(
          `acp-spawn: runtime cleanup close failed for ${params.sessionKey}: ${String(err)}`,
        );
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
      logVerbose(
        `acp-spawn: manager cleanup close failed for ${params.sessionKey}: ${String(err)}`,
      );
    });

  await getSessionBindingService()
    .unbind({
      targetSessionKey: params.sessionKey,
      reason: "spawn-failed",
    })
    .catch((err) => {
      logVerbose(
        `acp-spawn: binding cleanup unbind failed for ${params.sessionKey}: ${String(err)}`,
      );
    });

  if (!params.shouldDeleteSession) {
    return;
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
      timeoutMs: 10_000,
    });
  } catch (deleteError) {
    // Best-effort cleanup, but never silent: a surviving row keeps its label
    // reserved and every same-label retry then fails with "label already in
    // use" even though the spawn produced nothing usable.
    logVerbose(
      `acp-spawn: failed-spawn session delete failed for ${params.sessionKey}: ${String(deleteError)}`,
    );
    await releaseFailedSpawnLabelBestEffort(params);
  }
}

/**
 * Fallback for a failed ephemeral delete: strip the label from the surviving
 * row so the reservation dies with the failed spawn even when the row itself
 * cannot be removed. Patching label=null on an existing row only deletes the
 * label field; the store row check avoids re-creating a row that a slow
 * server-side delete removed after the client call timed out.
 */
async function releaseFailedSpawnLabelBestEffort(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
}): Promise<void> {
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
      timeoutMs: 10_000,
    });
  } catch (labelError) {
    logVerbose(
      `acp-spawn: failed-spawn label release failed for ${params.sessionKey}: ${String(labelError)}`,
    );
  }
}
