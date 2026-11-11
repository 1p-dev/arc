import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens, type CompactionPreparation } from "@earendil-works/pi-coding-agent/core/compaction/compaction";
import { sessionEntryToContextMessages, type SessionEntry } from "@earendil-works/pi-coding-agent/core/session-manager";
import { isExternalUserConversationalMessage } from "../sessions/external-user-input.js";
import type { CompactableTurnSpan } from "./compaction-policy.js";
import { extractToolCallsFromAssistant } from "./tool-call-id.js";

export type CompactionBranchTurn = CompactableTurnSpan & {
  startEntryIndex: number;
  startEntryId: string;
};

export function resolveCompactionBranchBoundaryStart(entries: readonly SessionEntry[]): number {
  let previousCompactionIndex = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]?.type === "compaction") {
      previousCompactionIndex = index;
      break;
    }
  }
  if (previousCompactionIndex < 0) {
    return 0;
  }
  const previousCompaction = entries[previousCompactionIndex];
  if (previousCompaction?.type !== "compaction") {
    return previousCompactionIndex + 1;
  }
  const firstKeptEntryIndex = entries.findIndex((entry) => entry.id === previousCompaction.firstKeptEntryId);
  return firstKeptEntryIndex >= 0 ? firstKeptEntryIndex : previousCompactionIndex + 1;
}

export function collectCompactionBranchTurns(entries: readonly SessionEntry[]): CompactionBranchTurn[] {
  const turns: CompactionBranchTurn[] = [];
  const boundaryStart = resolveCompactionBranchBoundaryStart(entries);
  let current:
    | {
        turnId: string;
        startEntryIndex: number;
        startEntryId: string;
        tokens: number;
        complete: boolean;
      }
    | undefined;

  const flush = () => {
    if (current && current.tokens > 0) {
      turns.push({
        turnId: current.turnId,
        startEntryIndex: current.startEntryIndex,
        startEntryId: current.startEntryId,
        tokens: current.tokens,
        complete: current.complete,
      });
    }
  };

  for (let entryIndex = boundaryStart; entryIndex < entries.length; entryIndex += 1) {
    const entry = entries[entryIndex];
    if (!entry) {
      continue;
    }
    if (entry.type === "message" && isExternalUserConversationalMessage(entry.message)) {
      flush();
      current = {
        turnId: entry.id,
        startEntryIndex: entryIndex,
        startEntryId: entry.id,
        tokens: 0,
        complete: false,
      };
    }
    if (!current) {
      continue;
    }
    for (const message of sessionEntryToContextMessages(entry)) {
      current.tokens += Math.max(0, estimateTokens(message));
      if (message.role === "assistant") {
        const hasToolCallBlock =
          extractToolCallsFromAssistant(message).length > 0 ||
          (Array.isArray(message.content) &&
            message.content.some((block) => {
              if (!block || typeof block !== "object") {
                return false;
              }
              const type = (block as { type?: unknown }).type;
              return type === "toolCall" || type === "toolUse" || type === "functionCall";
            }));
        current.complete = message.stopReason !== "toolUse" && !hasToolCallBlock;
      }
    }
  }
  flush();
  return turns;
}

export function estimateCompactionBranchSuffixTokens(params: {
  entries: readonly SessionEntry[];
  firstKeptEntryIndex: number;
}): number {
  let tokens = 0;
  for (let index = params.firstKeptEntryIndex; index < params.entries.length; index += 1) {
    const entry = params.entries[index];
    if (!entry) {
      continue;
    }
    for (const message of sessionEntryToContextMessages(entry)) {
      tokens += Math.max(0, estimateTokens(message));
    }
  }
  return tokens;
}

export type ForcedCompactionPreparationResult =
  | { ok: true; preparation: CompactionPreparation }
  | {
      ok: false;
      reason: "forced_cut_entry_missing" | "forced_cut_not_a_cut_point" | "forced_cut_empty_prefix";
    };

function messageForCompaction(entry: SessionEntry): AgentMessage | undefined {
  if (entry.type === "compaction") {
    return undefined;
  }
  if (entry.type === "message") {
    return entry.message;
  }
  return sessionEntryToContextMessages(entry)[0];
}

export function applyForcedCompactionTurnCut(params: {
  preparation: CompactionPreparation;
  branchEntries: readonly SessionEntry[];
  firstKeptEntryId: string;
}): ForcedCompactionPreparationResult {
  const boundaryStart = resolveCompactionBranchBoundaryStart(params.branchEntries);
  const firstKeptEntryIndex = params.branchEntries.findIndex(
    (entry, index) => index >= boundaryStart && entry.id === params.firstKeptEntryId,
  );
  if (firstKeptEntryIndex < 0) {
    return { ok: false, reason: "forced_cut_entry_missing" };
  }
  const firstKeptEntry = params.branchEntries[firstKeptEntryIndex];
  // A cut lands before a user message or one of the model's replies, never
  // before a tool result, which must stay with the call it answers.
  const firstKeptRole = firstKeptEntry?.type === "message" ? firstKeptEntry.message.role : undefined;
  if (firstKeptRole !== "user" && firstKeptRole !== "assistant") {
    return { ok: false, reason: "forced_cut_not_a_cut_point" };
  }

  const messagesToSummarize: AgentMessage[] = [];
  for (let index = boundaryStart; index < firstKeptEntryIndex; index += 1) {
    const entry = params.branchEntries[index];
    if (!entry) {
      continue;
    }
    const message = messageForCompaction(entry);
    if (message) {
      messagesToSummarize.push(message);
    }
  }
  if (messagesToSummarize.length === 0) {
    return { ok: false, reason: "forced_cut_empty_prefix" };
  }

  return {
    ok: true,
    preparation: {
      ...params.preparation,
      firstKeptEntryId: params.firstKeptEntryId,
      messagesToSummarize,
      turnPrefixMessages: [],
      isSplitTurn: false,
    },
  };
}
