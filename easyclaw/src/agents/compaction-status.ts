import type { Agent } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  appendSystemEntryToSessionManager,
  appendSystemEntryToTranscript,
  type AppendSystemEntryResult,
} from "../gateway/system-entry.js";

export const COMPACTION_STATUS_ROLLUP_KEY = "compaction:status";

export const COMPACTION_STATUS_STATE_VALUES = [
  "running",
  "completed",
  "cancelled",
  "failed",
  "skipped",
] as const;

export type CompactionStatusState = (typeof COMPACTION_STATUS_STATE_VALUES)[number];

type CompactionStatusParams = {
  operationId: string;
  state: CompactionStatusState;
  runId?: string;
  trigger?: string;
};

function compactionStatusText(state: CompactionStatusState): string {
  switch (state) {
    case "running":
      return "Conversation compaction is in progress.";
    case "completed":
      return "Conversation compaction completed.";
    case "cancelled":
      return "Conversation compaction was cancelled.";
    case "failed":
      return "Conversation compaction failed.";
    case "skipped":
      return "Conversation compaction was not needed.";
  }
}

function buildCompactionStatusEntry(params: CompactionStatusParams) {
  return {
    type: "compaction" as const,
    text: compactionStatusText(params.state),
    severity: params.state === "failed" ? ("warn" as const) : ("info" as const),
    rollupKey: COMPACTION_STATUS_ROLLUP_KEY,
    modelContextLimit: 1,
    idempotencyKey: `compaction-status:${params.operationId}:${params.state}`,
    data: {
      source: "compaction",
      event: "status",
      state: params.state,
      operationId: params.operationId,
      ...(params.runId ? { runId: params.runId } : {}),
      ...(params.trigger ? { trigger: params.trigger } : {}),
    },
  };
}

export function appendCompactionStatusToLiveSession(
  params: CompactionStatusParams & {
    sessionManager: SessionManager;
    agent?: Agent;
  },
): AppendSystemEntryResult {
  return appendSystemEntryToSessionManager({
    sessionManager: params.sessionManager,
    ...(params.agent ? { agent: params.agent } : {}),
    ...buildCompactionStatusEntry(params),
  });
}

export function appendCompactionStatusToTranscript(
  params: CompactionStatusParams & { transcriptPath: string },
): AppendSystemEntryResult {
  return appendSystemEntryToTranscript({
    transcriptPath: params.transcriptPath,
    ...buildCompactionStatusEntry(params),
  });
}
