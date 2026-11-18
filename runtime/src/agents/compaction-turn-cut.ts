import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens, type CompactionPreparation } from "@earendil-works/pi-coding-agent/core/compaction/compaction";
import { sessionEntryToContextMessages, type SessionEntry } from "@earendil-works/pi-coding-agent/core/session-manager";
import {
  isExternalUserConversationalCustomMessage,
  isExternalUserConversationalMessage,
  isExternalUserInputMessage,
} from "../sessions/external-user-input.js";
import type { CompactableTurnSpan } from "./compaction-policy.js";
import { hasMeaningfulConversationContent } from "./compaction-real-conversation.js";
import { isFailedAssistantMessage } from "./session-transcript-repair.js";
import { extractToolCallsFromAssistant, extractToolResultId } from "./tool-call-id.js";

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

/** A move back adds at most this many times the minimum: about the minimum is wanted, not a large tool result. */
export const KEPT_PART_MAX_GROWTH_MULTIPLE = 1;
/**
 * While the kept part is still under the minimum, the one step that carries it
 * past may be up to this many times the minimum, so a large tool result just
 * before the cut is kept rather than leaving almost nothing (operator,
 * 2026-11-11). At the default minimum that is 20,000 tokens, the reply room's ballpark.
 */
export const KEPT_PART_MAX_CROSSING_STEP_MULTIPLE = 4;
/** A move back takes at most this share of what the chosen cut would have summarized. */
export const KEPT_PART_MAX_PREFIX_SHARE = 0.5;

/** The one owner's judgement (`isFailedAssistantMessage`): an error, an abort, or a call that was all thinking (#87). */
function isFailedReply(message: AgentMessage): boolean {
  return isFailedAssistantMessage(message as unknown as Record<string, unknown>);
}

/**
 * The entry's share of the kept conversation: the user's input, written or an
 * image, and steering the user sent mid-turn, the model's replies and the tool
 * results. Summaries, status entries and failed replies are not conversation.
 */
function conversationTokens(entry: SessionEntry): number {
  if (entry.type === "custom_message") {
    return isExternalUserConversationalCustomMessage(entry)
      ? sessionEntryToContextMessages(entry).reduce((sum, message) => sum + Math.max(0, estimateTokens(message)), 0)
      : 0;
  }
  if (entry.type !== "message") {
    return 0;
  }
  const { message } = entry;
  const counted =
    message.role === "toolResult" ||
    (message.role === "assistant" && !isFailedReply(message)) ||
    (message.role === "user" && isExternalUserInputMessage(message));
  return counted ? Math.max(0, estimateTokens(message)) : 0;
}

/**
 * One of the model's replies the continued conversation shows: text or a tool
 * call, which is how a tool loop replies. Not a failure, and not thinking alone.
 */
function isVisibleReply(entry: SessionEntry): boolean {
  if (entry.type !== "message" || entry.message.role !== "assistant" || isFailedReply(entry.message)) {
    return false;
  }
  return hasMeaningfulConversationContent(entry.message) || extractToolCallsFromAssistant(entry.message).length > 0;
}

/** Something the compaction can summarize: the user's own words or a reply with text. */
function isRealConversation(entry: SessionEntry): boolean {
  if (entry.type !== "message") {
    return false;
  }
  const { message } = entry;
  if (message.role === "user") {
    return isExternalUserInputMessage(message) && hasMeaningfulConversationContent(message);
  }
  return message.role === "assistant" && !isFailedReply(message) && hasMeaningfulConversationContent(message);
}

/**
 * Where a moved kept part may start: the user's own message or a reply that did
 * not fail. Steering stored as a custom message is counted but is not a start,
 * since a compaction's kept part starts on a message entry.
 */
function isMovedStartCandidate(entry: SessionEntry): boolean {
  if (entry.type !== "message") {
    return false;
  }
  const { message } = entry;
  return (
    (message.role === "user" && isExternalUserInputMessage(message)) ||
    (message.role === "assistant" && !isFailedReply(message))
  );
}

/** Tool-call ids an entry answers (a tool result) or makes (a reply). */
function toolIds(entry: SessionEntry): { answers?: string; calls: string[] } {
  if (entry.type !== "message") {
    return { calls: [] };
  }
  const { message } = entry;
  if (message.role === "toolResult") {
    return { answers: extractToolResultId(message) ?? undefined, calls: [] };
  }
  if (message.role === "assistant") {
    return { calls: extractToolCallsFromAssistant(message).map((call) => call.id) };
  }
  return { calls: [] };
}

export type KeptPartResolution = {
  firstKeptEntryId: string;
  /** The kept conversation from that entry, as estimated. */
  keptTokens: number;
  /** Why the start stayed short of the minimum, when it did. */
  short?: "growth_limit" | "prefix_share_limit" | "nothing_earlier";
};

/**
 * Where the kept part starts so that the continued conversation opens with
 * some of the old one, word for word: about `keepTokens` of it, holding at
 * least one of the model's replies (operator, 2026-11-11). A kept part that
 * already meets both is left alone, so nothing is kept twice. A smaller one
 * starts earlier, and the summary may then cover part of what is kept: the
 * overlap is the price of a smooth lead-in.
 *
 * The minimum is a ballpark. A move back stops before a step that would add
 * more than the minimum again, except that while the kept part is still under
 * the minimum, the one step that carries it past may be up to four times the
 * minimum. It never takes more than half of what the chosen cut summarizes,
 * and always leaves the generation's first real message to be summarized. A
 * moved start never parts a tool result from its call, and never starts on a
 * status entry or a failed reply.
 */
export function resolveKeptPartStart(params: {
  entries: readonly SessionEntry[];
  firstKeptEntryId: string;
  keepTokens: number;
}): KeptPartResolution {
  const { entries } = params;
  const boundaryStart = resolveCompactionBranchBoundaryStart(entries);
  const given = entries.findIndex((entry, index) => index >= boundaryStart && entry.id === params.firstKeptEntryId);
  if (given < 0) {
    return { firstKeptEntryId: params.firstKeptEntryId, keptTokens: 0 }; // secret-scan-ok -- token count
  }

  // The kept part as chosen: its size, whether it shows a reply, and the tool
  // results in it whose calls lie before it, which a move must not add to.
  let keptTokens = 0; // secret-scan-ok -- token count
  let holdsReply = false;
  const unanswered = new Set<string>();
  for (let index = entries.length - 1; index >= given; index -= 1) {
    const entry = entries[index];
    keptTokens += conversationTokens(entry);
    holdsReply ||= isVisibleReply(entry);
    const ids = toolIds(entry);
    for (const id of ids.calls) {
      unanswered.delete(id);
    }
    if (ids.answers) {
      unanswered.add(ids.answers);
    }
  }
  const givenKeptTokens = keptTokens; // secret-scan-ok -- token count
  const keepTokens = Math.max(0, params.keepTokens); // secret-scan-ok -- token count
  const met = () => keptTokens >= keepTokens && holdsReply;
  if (met()) {
    return { firstKeptEntryId: params.firstKeptEntryId, keptTokens }; // secret-scan-ok -- token count
  }

  const firstReal = entries.findIndex(
    (entry, index) => index >= boundaryStart && index < given && isRealConversation(entry),
  );
  if (firstReal < 0) {
    return { firstKeptEntryId: params.firstKeptEntryId, keptTokens, short: "nothing_earlier" }; // secret-scan-ok -- token count
  }
  let prefixTokens = 0; // secret-scan-ok -- token count
  for (let index = boundaryStart; index < given; index += 1) {
    prefixTokens += conversationTokens(entries[index]);
  }
  const growthLimit = keepTokens * KEPT_PART_MAX_GROWTH_MULTIPLE;
  const crossingStepLimit = keepTokens * KEPT_PART_MAX_CROSSING_STEP_MULTIPLE;
  const prefixShareLimit = Math.floor(prefixTokens * KEPT_PART_MAX_PREFIX_SHARE);
  const unansweredAtGiven = new Set(unanswered);
  const pending = new Set(unanswered);

  let start = given;
  let startTokens = keptTokens; // secret-scan-ok -- token count
  let startHoldsReply = holdsReply;
  let short: KeptPartResolution["short"] = "nothing_earlier";
  for (let index = given - 1; index > firstReal; index -= 1) {
    const entry = entries[index];
    keptTokens += conversationTokens(entry);
    holdsReply ||= isVisibleReply(entry);
    const ids = toolIds(entry);
    for (const id of ids.calls) {
      pending.delete(id);
    }
    if (ids.answers) {
      pending.add(ids.answers);
    }
    const added = keptTokens - givenKeptTokens;
    // The step from the last start taken, still being walked through.
    const crossingStep = startTokens < keepTokens && keptTokens - startTokens <= crossingStepLimit;
    if (added > growthLimit && !crossingStep) {
      short = "growth_limit";
      break;
    }
    if (added > prefixShareLimit) {
      short = "prefix_share_limit";
      break;
    }
    const partsNoToolResult = [...pending].every((id) => unansweredAtGiven.has(id));
    if (!isMovedStartCandidate(entry) || !partsNoToolResult) {
      continue;
    }
    start = index;
    startTokens = keptTokens; // secret-scan-ok -- token count
    startHoldsReply = holdsReply;
    if (met()) {
      return { firstKeptEntryId: entry.id, keptTokens }; // secret-scan-ok -- token count
    }
  }
  return {
    firstKeptEntryId: entries[start]?.id ?? params.firstKeptEntryId,
    keptTokens: startTokens, // secret-scan-ok -- token count
    ...(startTokens >= keepTokens && startHoldsReply ? {} : { short }),
  };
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

/**
 * Moves a prepared cut back to an earlier start. A cut Pi made inside a turn
 * stays a split turn while the new start is still inside that turn, so the
 * turn's start is summarized as the turn's prefix, as Pi prepared it.
 */
export function moveCompactionCut(params: {
  preparation: CompactionPreparation;
  branchEntries: readonly SessionEntry[];
  firstKeptEntryId: string;
}): ForcedCompactionPreparationResult {
  const { preparation, branchEntries } = params;
  const turnStartMessage = preparation.isSplitTurn ? preparation.turnPrefixMessages[0] : undefined;
  if (turnStartMessage) {
    const turnStart = branchEntries.findIndex(
      (entry) => entry.type === "message" && entry.message === turnStartMessage,
    );
    const moved = branchEntries.findIndex((entry) => entry.id === params.firstKeptEntryId);
    if (turnStart >= 0 && moved > turnStart) {
      const turnPrefixMessages = branchEntries
        .slice(turnStart, moved)
        .map(messageForCompaction)
        .filter((message): message is AgentMessage => message !== undefined);
      return {
        ok: true,
        preparation: { ...preparation, firstKeptEntryId: params.firstKeptEntryId, turnPrefixMessages },
      };
    }
  }
  return applyForcedCompactionTurnCut(params);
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
