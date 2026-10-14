import type { PlayerOneConfig } from "../config/config.js";
import type { DiskSafeguardStatus } from "../infra/resource-disk.js";
import { getDiskSafeguardStatus, isDiskSafeguardActive } from "../infra/resource-monitor.js";
import { isCronSessionKey, isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { resolveSessionAgentIds } from "./agent-scope.js";
import type { EmbeddedPiRunResult } from "./pi-embedded-runner/types.js";

export type DiskSafeguardAdmission =
  | {
      allowed: true;
      status: DiskSafeguardStatus;
      defaultAgentId: string;
      sessionAgentId: string;
    }
  | {
      allowed: false;
      status: DiskSafeguardStatus;
      defaultAgentId: string;
      sessionAgentId: string;
      reason: string;
    };

export type DiskSafeguardAffectedSession = {
  episodeId: string;
  sessionKey: string;
};

type AffectedSessionSubscriber = (event: DiskSafeguardAffectedSession) => void;

const DISK_SAFEGUARD_RUNTIME_KEY = Symbol.for("player-one.diskSafeguardRuntime");
const runtimeState = resolveGlobalSingleton(DISK_SAFEGUARD_RUNTIME_KEY, () => ({
  affectedByEpisode: new Map<string, Set<string>>(),
  affectedSessionSubscribers: new Set<AffectedSessionSubscriber>(),
}));

export function onDiskSafeguardSessionAffected(cb: AffectedSessionSubscriber): () => void {
  runtimeState.affectedSessionSubscribers.add(cb);
  return () => {
    runtimeState.affectedSessionSubscribers.delete(cb);
  };
}

export function markDiskSafeguardSessionAffected(event: DiskSafeguardAffectedSession): boolean {
  const episode = runtimeState.affectedByEpisode.get(event.episodeId) ?? new Set<string>();
  if (episode.has(event.sessionKey)) {
    return false;
  }
  episode.add(event.sessionKey);
  runtimeState.affectedByEpisode.set(event.episodeId, episode);
  for (const subscriber of runtimeState.affectedSessionSubscribers) {
    try {
      subscriber(event);
    } catch {
      // Session-card delivery is best effort and must not break admission.
    }
  }
  return true;
}

export function clearDiskSafeguardAffectedEpisode(episodeId: string): void {
  runtimeState.affectedByEpisode.delete(episodeId);
}

/**
 * Common admission verdict for every agent runtime. The confirmed process-wide
 * latch is the only blocking signal; missing or merely critical samples remain
 * advisory. The configured default agent stays available for recovery.
 */
export function checkDiskSafeguardAdmission(params: {
  config?: PlayerOneConfig;
  sessionKey?: string;
  agentId?: string;
  /** Explicit background producer, even when it runs as the default agent. */
  background?: boolean;
  /** Embedded runner trigger. Non-user triggers are background work. */
  trigger?: string;
}): DiskSafeguardAdmission {
  const { defaultAgentId, sessionAgentId } = resolveSessionAgentIds({
    config: params.config,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
  });
  const status = getDiskSafeguardStatus();
  const trigger = params.trigger?.trim().toLowerCase();
  const defaultRecoveryTurn =
    sessionAgentId === defaultAgentId &&
    params.background !== true &&
    (!trigger || trigger === "user") &&
    !isCronSessionKey(params.sessionKey) &&
    !isSubagentSessionKey(params.sessionKey);
  if (!isDiskSafeguardActive() || defaultRecoveryTurn) {
    return { allowed: true, status, defaultAgentId, sessionAgentId };
  }
  const episodeId = status.episodeId;
  const sessionKey = params.sessionKey?.trim();
  if (episodeId && sessionKey) {
    markDiskSafeguardSessionAffected({ episodeId, sessionKey });
  }
  return {
    allowed: false,
    status,
    defaultAgentId,
    sessionAgentId,
    reason:
      "This agent is stopped by the low-disk safeguard. Clear disk space with the main agent, then continue this session.",
  };
}

/** A silent terminal result: no provider call and no assistant payload. */
export function buildDiskSafeguardBlockedRunResult(params: {
  sessionId: string;
  provider?: string;
  model?: string;
  startedAtMs: number;
}): EmbeddedPiRunResult {
  return {
    meta: {
      durationMs: Math.max(0, Date.now() - params.startedAtMs),
      aborted: true,
      abortReason: "disk_safeguard",
      stopReason: "aborted",
      agentMeta: {
        sessionId: params.sessionId,
        provider: params.provider?.trim() || "system",
        model: params.model?.trim() || "disk-safeguard",
      },
    },
  };
}
