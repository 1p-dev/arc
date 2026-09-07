import fs from "node:fs";
import type { Agent } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import {
  appendSystemEntryToSessionManager,
  appendSystemEntryToTranscript,
  type AppendSystemEntryResult,
} from "../gateway/system-entry.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import type { CompactionTriggerPolicyDiagnostics } from "./compaction-boundaries.js";

export const COMPACTION_STATUS_ROLLUP_KEY = "compaction:status";

/**
 * Tell attached clients a compaction is starting or finishing, right now.
 *
 * The durable status entry is the RECORD; this is the LIVE signal, and the two
 * are not interchangeable. A browser reads the durable entry out of a
 * transcript snapshot, which during a run generally arrives only once the run
 * is over -- so a compaction lasting a minute or more rendered as a chat that
 * sat doing nothing, then jumped. Every compaction path must emit this,
 * including the ones that skip the durable write because another layer owns it.
 *
 * Kept beside the durable writer on purpose: adding a compaction path and
 * remembering only one of the two is the mistake this pairing exists to make
 * obvious.
 */
export function emitCompactionActivity(params: { runId: string; phase: "start" | "end"; completed?: boolean }): void {
  emitAgentEvent({
    runId: params.runId,
    stream: "compaction",
    data: {
      phase: params.phase,
      ...(params.phase === "end" ? { completed: params.completed === true } : {}),
    },
  });
}

export const COMPACTION_STATUS_STATE_VALUES = ["running", "completed", "cancelled", "failed", "skipped"] as const;

export type CompactionStatusState = (typeof COMPACTION_STATUS_STATE_VALUES)[number];

export type CompactionStatusReductivenessDiagnostics = {
  sourcePrefixTokens: number;
  replacementTokens: number;
  minimumSavingsTokens: number;
  savingsTokens: number;
};

export type CompactionStatusTriggerPolicyDiagnostics = CompactionTriggerPolicyDiagnostics;

export type CompactionStatusDetails = {
  triggerPolicy?: CompactionStatusTriggerPolicyDiagnostics;
  reductiveness?: CompactionStatusReductivenessDiagnostics;
};

export type CompactionStatusCompletedDiagnostics = {
  reportStatus?: "persisted" | "reportless";
  reportWriteStatus?: "appended" | "deduplicated";
  reportEntryId?: string;
  reportIndexed?: boolean;
  reportFailureReason?: string;
  details?: CompactionStatusDetails;
};

export type CompactionStatusReportDiagnostics = CompactionStatusCompletedDiagnostics & {
  reportStatus: "persisted" | "reportless";
};

const COMPACTION_MARKER_TAIL_BYTES = 1024 * 1024;

export function readCompletedCompactionOperationId(message: unknown): string | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  const meta = (message as { openclawSystem?: unknown }).openclawSystem;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return undefined;
  }
  const typedMeta = meta as { type?: unknown; data?: unknown };
  if (typedMeta.type !== "compaction" || !typedMeta.data || typeof typedMeta.data !== "object") {
    return undefined;
  }
  const data = typedMeta.data as Record<string, unknown>;
  const operationId = typeof data.operationId === "string" ? data.operationId.trim() : "";
  return data.source === "compaction" && data.event === "status" && data.state === "completed" && operationId
    ? operationId
    : undefined;
}

function readMarkerFromTranscriptTail(transcriptPath: string): string | undefined {
  try {
    const size = fs.statSync(transcriptPath).size;
    let content: string;
    if (size <= COMPACTION_MARKER_TAIL_BYTES) {
      // turn-path: whole-read allowed because the branch is taken only when the
      // whole file is smaller than the tail window, so the read is bounded by
      // COMPACTION_MARKER_TAIL_BYTES and not by the transcript.
      content = fs.readFileSync(transcriptPath, "utf8");
    } else {
      const descriptor = fs.openSync(transcriptPath, "r");
      try {
        const buffer = Buffer.allocUnsafe(COMPACTION_MARKER_TAIL_BYTES);
        const bytesRead = fs.readSync(
          descriptor,
          buffer,
          0,
          COMPACTION_MARKER_TAIL_BYTES,
          size - COMPACTION_MARKER_TAIL_BYTES,
        );
        content = buffer.toString("utf8", 0, bytesRead);
      } finally {
        fs.closeSync(descriptor);
      }
      const firstNewline = content.indexOf("\n");
      content = firstNewline >= 0 ? content.slice(firstNewline + 1) : "";
    }

    const lines = content.split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index]?.trim();
      if (!line) {
        continue;
      }
      try {
        const parsed = JSON.parse(line) as { message?: unknown };
        const marker = readCompletedCompactionOperationId(parsed.message);
        if (marker) {
          return marker;
        }
      } catch {
        // Ignore malformed and partial tail lines.
      }
    }
  } catch {
    // A missing or unreadable transcript has no known completed generation.
  }
  return undefined;
}

export function readLatestCompletedCompactionMarker(params: {
  sessionManager?: Pick<SessionManager, "getEntries">;
  transcriptPath?: string;
  /** The marker, or the literal `"none"` when the transcript has no completed compaction. */
}): string {
  if (params.sessionManager) {
    const entries = params.sessionManager.getEntries();
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];
      if (entry?.type !== "message") {
        continue;
      }
      const marker = readCompletedCompactionOperationId(entry.message);
      if (marker) {
        return marker;
      }
    }
  }
  return (params.transcriptPath && readMarkerFromTranscriptTail(params.transcriptPath)) || "none";
}

type CompactionStatusParams = {
  operationId: string;
  state: CompactionStatusState;
  runId?: string;
  trigger?: string;
  reason?: string;
  report?: CompactionStatusCompletedDiagnostics;
};

function skippedCompactionStatusText(reason?: string): string {
  switch (reason) {
    case "base_prompt_exceeds_model_window":
      return "Conversation cannot be compacted enough for this model: the fixed part of the prompt (instructions and tools) is already larger than its context window. Start a new chat or pick a model with a bigger window.";
    case "newest_turn_exceeds_model_window":
      // Says what to DO. The previous wording ("the newest turn must remain
      // intact") described an internal rule and left the operator with no move,
      // which is how a stuck thread stayed stuck.
      return "Conversation compaction could not run: the most recent message and its replies are too large to keep whole for this model. Start a new chat, or remove the large attachment or pasted text from the last message.";
    case "keep_recent_consumed_history":
      return "Conversation compaction could not reduce the thread any further.";
    case "no real conversation messages":
    case "no_real_history":
    case undefined:
      return "Conversation compaction was not needed.";
    default:
      return "Conversation compaction did not reduce the thread.";
  }
}

/** Copy surfaces are user-facing contracts; exposed so tests can fence them. */
export const __testing = {
  skippedCompactionStatusText,
};

function compactionStatusText(state: CompactionStatusState, reason?: string): string {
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
      return skippedCompactionStatusText(reason);
  }
}

function buildCompactionStatusEntry(params: CompactionStatusParams) {
  return {
    type: "compaction" as const,
    text: compactionStatusText(params.state, params.reason),
    severity:
      params.state === "failed" || (params.state === "skipped" && params.reason)
        ? ("warn" as const)
        : ("info" as const),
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
      ...(params.reason ? { reason: params.reason } : {}),
      ...(params.state === "completed" && params.report ? params.report : {}),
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
  params: CompactionStatusParams & {
    transcriptPath: string;
    /**
     * The session this transcript belongs to, so the live push names it instead
     * of sending every listener back to the session index to work it out from
     * the path. Must be the CANONICAL key -- see `sessionKey` on
     * `AppendSystemEntryToTranscriptParams`. Omitted, resolution is unchanged.
     */
    sessionKey?: string;
  },
): AppendSystemEntryResult {
  return appendSystemEntryToTranscript({
    transcriptPath: params.transcriptPath,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    ...buildCompactionStatusEntry(params),
  });
}
