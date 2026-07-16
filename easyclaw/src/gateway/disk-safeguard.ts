import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import {
  clearDiskSafeguardAffectedEpisode,
  markDiskSafeguardSessionAffected,
  onDiskSafeguardSessionAffected,
  type DiskSafeguardAffectedSession,
} from "../agents/disk-safeguard.js";
import {
  abortEmbeddedPiRun,
  abortEmbeddedPiRunsExceptAgent,
  listActiveEmbeddedRuns,
  onActiveEmbeddedRunStarted,
  type ActiveEmbeddedRunInfo,
} from "../agents/pi-embedded-runner/runs.js";
import { steerIntoActiveRun } from "../agents/steering.js";
import type { OpenClawConfig } from "../config/config.js";
import type { DiskSafeguardStatus } from "../infra/resource-disk.js";
import {
  getDiskSafeguardStatus,
  type DiskSafeguardChangeEvent,
} from "../infra/resource-monitor.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { ActiveSessionRun } from "./active-session-runs.js";
import { appendSystemEntryInSessionLane } from "./system-entry.js";

const log = createSubsystemLogger("disk-safeguard");

export const DISK_SAFEGUARD_MAIN_INSTRUCTION = [
  "LOW DISK SAFEGUARD ACTIVE. Stop ordinary work now.",
  "Load the heal-diskspace skill immediately and follow it.",
  "Do not diagnose, inspect, or delete anything until the operator explicitly chooses to diagnose in this chat or a new chat.",
  "Tell the operator that agent work has stopped. Recommend a new dedicated recovery chat, but let them choose whether to diagnose there or continue here.",
].join(" ");

function formatDiskTriggerFacts(status: DiskSafeguardStatus): string {
  const facts = status.triggerMounts.map((mount) => {
    const freePercent =
      mount.totalBytes > 0 ? Math.max(0, (mount.freeBytes / mount.totalBytes) * 100) : null;
    return freePercent === null
      ? `${mount.label} (${mount.path}): free space unknown`
      : `${mount.label} (${mount.path}): ${freePercent.toFixed(2)}% free`;
  });
  return facts.length > 0 ? ` Trigger reading: ${facts.join("; ")}.` : "";
}

export function buildDiskSafeguardMainInstruction(event: DiskSafeguardChangeEvent): string {
  return `${DISK_SAFEGUARD_MAIN_INSTRUCTION}${formatDiskTriggerFacts(event.status)}`;
}

function buildDiskSafeguardMainInstructionFromStatus(status: DiskSafeguardStatus): string {
  return `${DISK_SAFEGUARD_MAIN_INSTRUCTION}${formatDiskTriggerFacts(status)}`;
}

export const DISK_SAFEGUARD_NOTICE_TEXT = [
  "Work stopped: disk space critically low",
  "Agent-owned work has stopped to protect the remaining disk space. Use one main agent to coordinate recovery; main chats remain available for that purpose. Other sessions can continue after the safeguard clears.",
].join("\n");

export type DiskSafeguardCoordinator = {
  handleChange: (event: DiskSafeguardChangeEvent) => void;
  stop: () => void;
};

function isInteractiveDefaultRun(
  run: ActiveEmbeddedRunInfo,
  trackedRuns: ActiveSessionRun[],
  defaultAgentId: string,
): boolean {
  if (normalizeAgentId(run.agentId) !== defaultAgentId) {
    return false;
  }
  return trackedRuns.some(
    (tracked) =>
      tracked.origin === "chat" &&
      normalizeAgentId(tracked.agentId) === defaultAgentId &&
      (tracked.sessionId === run.sessionId ||
        (run.sessionKey !== undefined && tracked.sessionKey === run.sessionKey)),
  );
}

export function createDiskSafeguardCoordinator(params: {
  getConfig: () => OpenClawConfig;
  getDefaultAgentId: () => string;
  listTrackedRuns: () => ActiveSessionRun[];
  abortTrackedRun: (runId: string, sessionKey: string) => void;
  appendEntry?: typeof appendSystemEntryInSessionLane;
  retryMs?: number;
  listEmbeddedRuns?: () => ActiveEmbeddedRunInfo[];
  steerMainRun?: (sessionId: string, text: string) => void;
  abortEmbeddedRunsExceptAgent?: (agentId: string) => void;
  cancelAcpNonMainTurns?: (params: { cfg: OpenClawConfig; defaultAgentId: string }) => void;
  cancelManagedProcesses?: () => void;
  subscribeEmbeddedRunStarts?: (cb: (info: ActiveEmbeddedRunInfo) => void) => () => void;
  abortEmbeddedRun?: (sessionId: string) => void;
}): DiskSafeguardCoordinator {
  const appendEntry = params.appendEntry ?? appendSystemEntryInSessionLane;
  const retryMs = params.retryMs ?? 5_000;
  const retryTimers = new Set<NodeJS.Timeout>();
  let stopped = false;

  const writeAffectedSession = (event: DiskSafeguardAffectedSession): void => {
    const attempt = async (): Promise<void> => {
      if (stopped) {
        return;
      }
      const result = await appendEntry({
        sessionKey: event.sessionKey,
        type: "disk-safeguard",
        severity: "error",
        text: DISK_SAFEGUARD_NOTICE_TEXT,
        rollupKey: `disk-safeguard:${event.sessionKey}`,
        modelContextLimit: 1,
        data: { episodeId: event.episodeId },
        idempotencyKey: `disk-safeguard:${event.episodeId}:${event.sessionKey}`,
      });
      if (result.ok || stopped) {
        return;
      }
      const status = getDiskSafeguardStatus();
      if (!status.active || status.episodeId !== event.episodeId) {
        return;
      }
      const timer = setTimeout(() => {
        retryTimers.delete(timer);
        void attempt().catch((err) => {
          log.warn(`disk safeguard session entry retry failed: ${String(err)}`);
        });
      }, retryMs);
      timer.unref?.();
      retryTimers.add(timer);
    };
    void attempt().catch((err) => {
      log.warn(`disk safeguard session entry failed: ${String(err)}`);
    });
  };

  const unsubscribeAffected = onDiskSafeguardSessionAffected(writeAffectedSession);

  // Close the narrow race where the latch enters after outer admission but
  // before an embedded run publishes its live steer/abort handle.
  const unsubscribeEmbeddedStarts = (
    params.subscribeEmbeddedRunStarts ?? onActiveEmbeddedRunStarted
  )((run) => {
    const status = getDiskSafeguardStatus();
    if (!status.active || !status.episodeId) {
      return;
    }
    if (run.sessionKey) {
      markDiskSafeguardSessionAffected({
        episodeId: status.episodeId,
        sessionKey: run.sessionKey,
      });
    }
    const defaultAgentId = normalizeAgentId(params.getDefaultAgentId());
    if (isInteractiveDefaultRun(run, params.listTrackedRuns(), defaultAgentId)) {
      const instruction = buildDiskSafeguardMainInstructionFromStatus(status);
      if (params.steerMainRun) {
        params.steerMainRun(run.sessionId, instruction);
      } else {
        steerIntoActiveRun(run.sessionId, instruction, { source: "runtime" });
      }
      return;
    }
    if (params.abortEmbeddedRun) {
      params.abortEmbeddedRun(run.sessionId);
    } else {
      abortEmbeddedPiRun(run.sessionId);
    }
  });

  const handleChange = (event: DiskSafeguardChangeEvent): void => {
    if (event.transition === "cleared") {
      clearDiskSafeguardAffectedEpisode(event.episodeId);
      return;
    }

    const defaultAgentId = normalizeAgentId(params.getDefaultAgentId());
    const mainInstruction = buildDiskSafeguardMainInstruction(event);
    const trackedRuns = params.listTrackedRuns();
    const embeddedRuns = (params.listEmbeddedRuns ?? listActiveEmbeddedRuns)();
    const sessions = new Set<string>();
    for (const run of trackedRuns) {
      sessions.add(run.sessionKey);
    }
    for (const run of embeddedRuns) {
      if (run.sessionKey) {
        sessions.add(run.sessionKey);
      }
      if (isInteractiveDefaultRun(run, trackedRuns, defaultAgentId)) {
        if (params.steerMainRun) {
          params.steerMainRun(run.sessionId, mainInstruction);
        } else {
          steerIntoActiveRun(run.sessionId, mainInstruction, {
            source: "runtime",
          });
        }
      } else if (normalizeAgentId(run.agentId) === defaultAgentId) {
        if (params.abortEmbeddedRun) {
          params.abortEmbeddedRun(run.sessionId);
        } else {
          abortEmbeddedPiRun(run.sessionId);
        }
      }
    }

    for (const run of trackedRuns) {
      if (normalizeAgentId(run.agentId) !== defaultAgentId || run.origin !== "chat") {
        params.abortTrackedRun(run.runId, run.sessionKey);
      }
    }
    (params.abortEmbeddedRunsExceptAgent ?? abortEmbeddedPiRunsExceptAgent)(defaultAgentId);
    const acpParams = { cfg: params.getConfig(), defaultAgentId };
    if (params.cancelAcpNonMainTurns) {
      params.cancelAcpNonMainTurns(acpParams);
    } else {
      getAcpSessionManager().cancelActiveNonMainTurns(acpParams);
    }
    if (params.cancelManagedProcesses) {
      params.cancelManagedProcesses();
    } else {
      getProcessSupervisor().cancelAll("disk-safeguard");
    }

    for (const sessionKey of sessions) {
      markDiskSafeguardSessionAffected({ episodeId: event.episodeId, sessionKey });
    }
  };

  return {
    handleChange,
    stop: () => {
      stopped = true;
      unsubscribeAffected();
      unsubscribeEmbeddedStarts();
      for (const timer of retryTimers) {
        clearTimeout(timer);
      }
      retryTimers.clear();
    },
  };
}
