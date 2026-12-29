import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentCompactionConfig } from "../../../config/types.agent-defaults.js";
import {
  isFailedRestartResumeMessage,
  redactFailedRestartResumeMessageForNonOwner,
} from "../../../sessions/owner-failure-redaction.js";
import {
  appendCompactionHistoryReachLine,
  estimateCompactionCacheCallInstructionTokens,
  renderCompactionCacheCallInstruction,
} from "../../compaction-cache-call-prompt.js";
import {
  resolveCompactionCacheCallTransport,
  type CompactionCacheCallTransport,
} from "../../compaction-cache-call-transport.js";
import { runCompactionCacheCall, type CacheCallAgent, type CompactionCallUsage } from "../../compaction-cache-call.js";
import type { CompactionSummarySize } from "../../compaction-summary-size.js";
import { isCompactionFailureError, isLikelyContextOverflowError } from "../../pi-embedded-helpers.js";
import { log } from "../logger.js";
import type { PromptCacheLifetime } from "../prompt-cache-lifetime.js";
import { describeUnknownError } from "../utils.js";

// Where a live attempt makes the compaction call itself, before it hands the
// compaction to run.ts (private-repo/1p/plans/compaction-cache-reuse/sections/01-the-call.md).
// Only here is the turn's own request still available: once the attempt
// returns, its session is disposed and compaction rebuilds from the transcript.

/** A summary made by the attempt, and where the kept part starts, for the persistence path to write. */
export type CompactionCacheCallCheckpoint = {
  summary: string;
  firstKeptEntryId: string;
  /** The summary call's token figures, for the line that says the compaction was made. */
  usage?: CompactionCallUsage;
};

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

/**
 * The transcript entry that holds a message of the running session: the entry
 * whose message is that object, or the one reply from the same model with its
 * timestamp. Undefined when no single entry matches.
 */
export function findEntryIdForMessage(entries: readonly unknown[], message: AgentMessage): string | undefined {
  const wanted = readRecord(message);
  const matches: string[] = [];
  for (const candidate of entries) {
    const entry = readRecord(candidate);
    if (entry?.type !== "message" || typeof entry.id !== "string") {
      continue;
    }
    if (entry.message === message) {
      return entry.id;
    }
    const stored = readRecord(entry.message);
    if (
      wanted?.role === "assistant" &&
      stored?.role === "assistant" &&
      typeof wanted.timestamp === "number" &&
      stored.timestamp === wanted.timestamp &&
      stored.provider === wanted.provider &&
      stored.model === wanted.model
    ) {
      matches.push(entry.id);
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Whether the active post-compaction branch holds a failed restart-resume entry with raw error detail. Live
 * cache-call compaction yields to the separate compactor so raw error details never enter a compaction summary.
 */
function branchHasFailedRestartResumeDetail(entries: readonly unknown[]): boolean {
  let startIndex = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (readRecord(entries[i])?.type === "compaction") {
      startIndex = i + 1;
      break;
    }
  }
  for (let i = startIndex; i < entries.length; i += 1) {
    const entry = readRecord(entries[i]);
    if (entry?.type !== "message") {
      continue;
    }
    const message = entry.message;
    if (isFailedRestartResumeMessage(message) && redactFailedRestartResumeMessageForNonOwner(message) !== message) {
      return true;
    }
  }
  return false;
}

/**
 * Whether the attempt ended because the provider refused its request as too
 * long: the case run.ts recovers by compacting (its overflow branch), read the
 * same way. A prompt error is read alone; otherwise the last reply's error.
 */
export function attemptEndedRefusedForSize(params: { promptError: unknown; lastMessage: unknown }): boolean {
  let errorText: string | undefined;
  if (params.promptError !== undefined && params.promptError !== null) {
    errorText = describeUnknownError(params.promptError);
  } else {
    const last = readRecord(params.lastMessage);
    if (last?.role === "assistant" && last.stopReason === "error" && typeof last.errorMessage === "string") {
      errorText = last.errorMessage;
    }
  }
  return errorText !== undefined && isLikelyContextOverflowError(errorText) && !isCompactionFailureError(errorText);
}

/**
 * Operator settings that shape the summary and that only the separate
 * compactor applies: with any of them set, that compactor makes the summary.
 */
function hasOperatorSummarySettings(compaction: AgentCompactionConfig | undefined): boolean {
  return Boolean(
    compaction?.customInstructions?.trim() ||
    compaction?.reportInstructions?.trim() ||
    compaction?.identifierInstructions?.trim() ||
    (compaction?.identifierPolicy !== undefined && compaction.identifierPolicy !== "strict") ||
    compaction?.qualityGuard?.enabled,
  );
}

/**
 * Makes the compaction call from the live attempt. Undefined means the separate
 * compactor makes the summary instead: the call does not apply here, declined,
 * failed, or its cut could not be tied to a transcript entry. Never throws.
 */
export async function runAttemptCompactionCacheCall(params: {
  agent: CacheCallAgent;
  readBranch: () => readonly unknown[];
  contextWindowTokens: number;
  /** How long the route's cache keeps a request (prompt-cache-lifetime.ts). */
  cacheLifetime: PromptCacheLifetime;
  compaction: AgentCompactionConfig | undefined;
  /** The size the instruction asks for and the reply room, from the session's summary setting (compaction-summary-size.ts). */
  summarySize: Pick<CompactionSummarySize, "targetTokens" | "replyRoomTokens">;
  /** Whether the session can call a tool, now or by loading it. */
  reachableTool: (toolName: string) => boolean;
  /** The transport the attempt installed in place of the model's API, when it keeps state between requests. */
  turnTransport?: CompactionCacheCallTransport;
  signal: AbortSignal;
  runId: string;
  /**
   * The session being compacted: the call's usage is recorded under it. Required,
   * though it may be undefined, so a caller cannot leave it out by accident.
   */
  sessionKey: string | undefined;
  /** The auth profile id of the account serving the turn, recorded on the compaction usage row. */
  authProfileId?: string;
  /** Told true for the length of the call, so the attempt's own observers leave the one-off request alone. */
  setCallInFlight: (inFlight: boolean) => void;
}): Promise<CompactionCacheCallCheckpoint | undefined> {
  const model = { provider: params.agent.state.model.provider, id: params.agent.state.model.id };
  const api = params.agent.state.model.api;
  if (branchHasFailedRestartResumeDetail(params.readBranch())) {
    log.info(
      `evt=compaction_cache_call_skipped reason=restart_resume_detail api=${api} runId=${params.runId} ` +
        `model=${model.provider}/${model.id}`,
    );
    return undefined;
  }
  if (hasOperatorSummarySettings(params.compaction)) {
    log.info(
      `evt=compaction_cache_call_skipped reason=operator_settings api=${api} runId=${params.runId} ` +
        `model=${model.provider}/${model.id}`,
    );
    return undefined;
  }
  const transport = resolveCompactionCacheCallTransport({ api, turnTransport: params.turnTransport });
  try {
    const instruction = renderCompactionCacheCallInstruction({
      targetTokens: params.summarySize.targetTokens, // secret-scan-ok -- token target
    });
    params.setCallInFlight(true);
    const result = await runCompactionCacheCall({
      agent: params.agent,
      contextWindowTokens: params.contextWindowTokens, // secret-scan-ok -- token count
      instruction,
      estimatedInstructionTokens: estimateCompactionCacheCallInstructionTokens(instruction, model), // secret-scan-ok -- token count
      replyRoomTokens: params.summarySize.replyRoomTokens, // secret-scan-ok -- token count
      cacheLifetime: params.cacheLifetime,
      wholeRequestOptions: transport.wholeRequestOptions,
      signal: params.signal,
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      ...(params.authProfileId ? { authProfileId: params.authProfileId } : {}),
    });
    log.info(
      `evt=compaction_cache_call_transport transport=${transport.name} outcome=${result.ok ? "summary" : result.reason} ` +
        `runId=${params.runId} model=${model.provider}/${model.id}`,
    );
    if (!result.ok) {
      return undefined;
    }
    const firstKeptEntryId = findEntryIdForMessage(params.readBranch(), result.firstKeptMessage);
    if (!firstKeptEntryId) {
      log.warn(`evt=compaction_cache_call_no_entry runId=${params.runId} attempts=${result.attempts}`);
      return undefined;
    }
    return {
      summary: appendCompactionHistoryReachLine(result.summary, params.reachableTool),
      firstKeptEntryId,
      usage: result.usage,
    };
  } catch (error) {
    log.warn(
      `evt=compaction_cache_call_seam_failed runId=${params.runId} ` +
        `error=${error instanceof Error ? error.name : typeof error}`,
    );
    return undefined;
  } finally {
    params.setCallInFlight(false);
  }
}
