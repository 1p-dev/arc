import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { LEGACY_TRANSCRIPT_KEYS } from "../../canon/legacy-names.js";
import { isScheduledTaskPostMessage } from "../../sessions/scheduled-task-post.js";
import { awaitsSenderLabel } from "../sender-record.js";
import {
  isRedeliveredContextMessage,
  SYSTEM_ENTRY_WIRE_STAMP,
  TEAM_CHAT_GUIDANCE_WIRE_STAMP,
} from "../system-message-context.js";

type AnthropicContentBlock = {
  type: "text" | "toolUse" | "toolResult";
  text?: string;
  id?: string;
  name?: string;
  toolUseId?: string;
};

/**
 * Strips dangling tool_use blocks from assistant messages when the immediately
 * following user message does not contain a matching tool_result block.
 * This fixes the "tool_use ids found without tool_result blocks" error from Anthropic.
 */
function stripDanglingAnthropicToolUses(messages: AgentMessage[]): AgentMessage[] {
  const result: AgentMessage[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") {
      result.push(msg);
      continue;
    }

    const msgRole = (msg as { role?: unknown }).role as string | undefined;
    if (msgRole !== "assistant") {
      result.push(msg);
      continue;
    }

    const assistantMsg = msg as {
      content?: AnthropicContentBlock[];
    };

    // Get the next message to check for tool_result blocks
    const nextMsg = messages[i + 1];
    const nextMsgRole =
      nextMsg && typeof nextMsg === "object" ? ((nextMsg as { role?: unknown }).role as string | undefined) : undefined;

    // If next message is not user, keep the assistant message as-is
    if (nextMsgRole !== "user") {
      result.push(msg);
      continue;
    }

    // Collect tool_use_ids from the next user message's tool_result blocks
    const nextUserMsg = nextMsg as {
      content?: AnthropicContentBlock[];
    };
    const validToolUseIds = new Set<string>();
    if (Array.isArray(nextUserMsg.content)) {
      for (const block of nextUserMsg.content) {
        if (block && block.type === "toolResult" && block.toolUseId) {
          validToolUseIds.add(block.toolUseId);
        }
      }
    }

    // Filter out tool_use blocks that don't have matching tool_result
    const originalContent = Array.isArray(assistantMsg.content) ? assistantMsg.content : [];
    const filteredContent = originalContent.filter((block) => {
      if (!block) {
        return false;
      }
      if (block.type !== "toolUse") {
        return true;
      }
      // Keep tool_use if its id is in the valid set
      return validToolUseIds.has(block.id || "");
    });

    // If all content would be removed, insert a minimal fallback text block
    if (originalContent.length > 0 && filteredContent.length === 0) {
      result.push({
        ...assistantMsg,
        content: [{ type: "text", text: "[tool calls omitted]" }],
      } as AgentMessage);
    } else {
      result.push({
        ...assistantMsg,
        content: filteredContent,
      } as AgentMessage);
    }
  }

  return result;
}

function validateTurnsWithConsecutiveMerge<TRole extends "assistant" | "user">(params: {
  messages: AgentMessage[];
  role: TRole;
  merge: (
    previous: Extract<AgentMessage, { role: TRole }>,
    current: Extract<AgentMessage, { role: TRole }>,
  ) => Extract<AgentMessage, { role: TRole }>;
  shouldMerge?: (
    previous: Extract<AgentMessage, { role: TRole }>,
    current: Extract<AgentMessage, { role: TRole }>,
  ) => boolean;
}): AgentMessage[] {
  const { messages, role, merge, shouldMerge } = params;
  if (!Array.isArray(messages) || messages.length === 0) {
    return messages;
  }

  const result: AgentMessage[] = [];
  let lastRole: string | undefined;

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") {
      result.push(msg);
      continue;
    }

    const msgRole = (msg as { role?: unknown }).role as string | undefined;
    if (!msgRole) {
      result.push(msg);
      continue;
    }

    if (msgRole === lastRole && lastRole === role) {
      const lastMsg = result[result.length - 1];
      const currentMsg = msg as Extract<AgentMessage, { role: TRole }>;

      if (lastMsg && typeof lastMsg === "object") {
        const lastTyped = lastMsg as Extract<AgentMessage, { role: TRole }>;
        if (!shouldMerge || shouldMerge(lastTyped, currentMsg)) {
          result[result.length - 1] = merge(lastTyped, currentMsg);
          continue;
        }
      }
    }

    result.push(msg);
    lastRole = msgRole;
  }

  return result;
}

/**
 * A message's content is `string | Block[]`, and a string is the ordinary case,
 * not an exotic one: `buildSystemEntryMessage` stores every typed system
 * entry's text as a string, and so does a stored user turn. Both mergers below
 * once concatenated the array case alone, so a string-content message merged
 * into its neighbour contributed nothing and its text left the payload without
 * a trace -- a phone turn reached the model as a bare timestamp wearing the
 * caller's label, and the model answered the utterance before it
 * (old tracker #695).
 *
 * Normalise first: an array passes through, a non-empty string becomes one text
 * block, and anything else (an absent content, an empty string) contributes
 * nothing, which is what it carried.
 */
function contentBlocks<TBlock>(content: TBlock[] | string | undefined): (TBlock | { type: "text"; text: string })[] {
  if (Array.isArray(content)) {
    return content;
  }
  if (typeof content === "string" && content.length > 0) {
    return [{ type: "text", text: content }];
  }
  return [];
}

function mergeConsecutiveAssistantTurns(
  previous: Extract<AgentMessage, { role: "assistant" }>,
  current: Extract<AgentMessage, { role: "assistant" }>,
): Extract<AgentMessage, { role: "assistant" }> {
  const mergedContent = [...contentBlocks(previous.content), ...contentBlocks(current.content)];
  return {
    ...previous,
    content: mergedContent,
    ...(current.usage && { usage: current.usage }),
    ...(current.stopReason && { stopReason: current.stopReason }),
    ...(current.errorMessage && {
      errorMessage: current.errorMessage,
    }),
  };
}

/** Marker prepended to an error tool result whose wire error flag had to be cleared. */
const TOOL_ERROR_MARKER = "[tool error]";

type ErrorToolResultMessage = {
  role: "toolResult";
  isError?: unknown;
  content?: unknown;
  addedToolNames?: unknown;
};

function hasNonTextContentBlock(content: unknown): boolean {
  if (!Array.isArray(content)) {
    return false;
  }
  return content.some((block) => {
    if (!block || typeof block !== "object") {
      return false;
    }
    return (block as { type?: unknown }).type !== "text";
  });
}

function carriesLoadedToolNames(value: unknown): boolean {
  if (!Array.isArray(value)) {
    return false;
  }
  return value.some((name) => typeof name === "string" && name.trim().length > 0);
}

function markToolResultErrorInText(content: unknown): unknown {
  const marker = { type: "text", text: TOOL_ERROR_MARKER };
  if (!Array.isArray(content)) {
    return content;
  }
  return [marker, ...content];
}

/**
 * Anthropic rejects a `tool_result` block whose `is_error` is true unless every
 * one of its content blocks is text: "all content must be type text if is_error
 * is true". Two of our own paths produce exactly that shape -- a failing tool
 * that still returns an image, and a failing tool result carrying
 * `addedToolNames`, which the serializer turns into `tool_reference` blocks
 * inside the tool_result. Because both markers persist in the transcript, the
 * illegal turn replays at a fixed index on every later request and the chat is
 * bricked for good: no message, model switch or new turn clears it
 * (old tracker #324).
 *
 * Keep the content and drop the wire-level error flag, stating the failure in
 * text instead. Stripping the content would delete the user's image, and for a
 * reference-bearing result it would break progressive tool loading -- the model
 * never learns the tool exists and loops on "tool not found". The flag is a hint
 * the model reads; the text carries the same information.
 *
 * Send-time only. The persisted transcript keeps `isError`, so chat history, the
 * tool-failure circuit breaker and analytics are unaffected.
 */
export function sanitizeAnthropicErrorToolResults(messages: AgentMessage[]): AgentMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) {
    return messages;
  }

  let changed = false;
  const out: AgentMessage[] = [];

  for (const message of messages) {
    if (!message || typeof message !== "object") {
      out.push(message);
      continue;
    }
    const toolResult = message as ErrorToolResultMessage;
    if (toolResult.role !== "toolResult" || toolResult.isError !== true) {
      out.push(message);
      continue;
    }
    if (!hasNonTextContentBlock(toolResult.content) && !carriesLoadedToolNames(toolResult.addedToolNames)) {
      out.push(message);
      continue;
    }

    changed = true;
    out.push({
      ...toolResult,
      isError: false,
      content: markToolResultErrorInText(toolResult.content),
    } as AgentMessage);
  }

  return changed ? out : messages;
}

/**
 * Validates and fixes conversation turn sequences for Gemini API.
 * Gemini requires strict alternating user→assistant→tool→user pattern.
 * Merges consecutive assistant messages together.
 */
export function validateGeminiTurns(messages: AgentMessage[]): AgentMessage[] {
  return validateTurnsWithConsecutiveMerge({
    messages,
    role: "assistant",
    merge: mergeConsecutiveAssistantTurns,
  });
}

/**
 * Metadata rule, unchanged by the content fix and pinned by its own case: the
 * survivor is the LATER message. It keeps `current`'s own fields -- its
 * `playerOneSystem`, `provenance`, attachments and everything else it carries --
 * and takes the earlier timestamp only when it has none of its own. That holds
 * when both sides are typed system entries too: the survivor is described by
 * the entry that arrived last, and the merged content reads oldest first.
 *
 * The one field it does not take over alone is the system-entry stamp, which
 * a provider adapter reads as "all of this is the runtime's own" and may
 * promote to a system role: the survivor has it only when both sides did, so
 * somebody's words never go out in that role with the entry after them.
 *
 * One boundary a merge would damage is excluded before the merge is reached:
 * `validateAnthropicTurns` refuses to merge a team-chat-guidance entry at all,
 * because the provider adapter promotes exactly that entry to Anthropic's
 * mid-conversation system role.
 */
export function mergeConsecutiveUserTurns(
  previous: Extract<AgentMessage, { role: "user" }>,
  current: Extract<AgentMessage, { role: "user" }>,
): Extract<AgentMessage, { role: "user" }> {
  const mergedContent = [...contentBlocks(previous.content), ...contentBlocks(current.content)];
  const merged = {
    ...current,
    content: mergedContent,
    timestamp: current.timestamp ?? previous.timestamp,
  };
  if (!isStampedSystemEntry(previous)) {
    delete (merged as Record<string, unknown>)[SYSTEM_ENTRY_WIRE_STAMP];
  }
  return merged;
}

function isStampedSystemEntry(message: AgentMessage): boolean {
  return (message as unknown as Record<string, unknown>)[SYSTEM_ENTRY_WIRE_STAMP] === true;
}

function isTeamChatGuidanceBoundary(message: AgentMessage): boolean {
  const raw = message as unknown as Record<string, unknown>;
  if (raw[TEAM_CHAT_GUIDANCE_WIRE_STAMP] === true) {
    return true;
  }
  const system = raw.playerOneSystem ?? raw[LEGACY_TRANSCRIPT_KEYS.system];
  return (
    !!system &&
    typeof system === "object" &&
    !Array.isArray(system) &&
    (system as { type?: unknown }).type === "team-chat-guidance"
  );
}

export type UserTurnMergeOptions = {
  /**
   * A message that must stay a message of its own on this request: model-only
   * content registered as ephemeral (`trailing-model-context.ts`), which is
   * gone next turn and so must not become part of a message that is not.
   */
  keepApart?: (message: AgentMessage) => boolean;
};

/**
 * Merges consecutive user messages into one, the user-turn half of
 * `validateAnthropicTurns`, except across a team-chat-guidance entry, a
 * trailing-context or pinned-files copy, a projected scheduled-task post, a
 * message whose sender's label is not written yet (`sender-record.ts`), or a
 * message `keepApart` names.
 * Returns the input itself when nothing merges.
 *
 * A trailing-context copy (`agent-turn-context`), and for the same reasons a
 * pinned-files copy (`pinned-files`), is never merged, in any shape
 * and on every path (attempt start, every request, compaction): it sits right
 * after the operator's message, the survivor of a merge is the later message,
 * and the Anthropic adapter promotes a stamped text-only message to the
 * system role, so a merge would hand the operator's words system authority.
 * It must also merge the same way when replayed as when it was sent, or the
 * next run's history differs from what the thinking and the cache were
 * bound to (#888).
 *
 * The history merges this way at attempt start, and every request of a
 * provider that does must merge the same way (#867): the prompt joins pi's
 * messages only after that, so on the first turn a chat's time entry and its
 * opening message went as two messages, which every later turn replays as one,
 * and the prompt cache matched nothing after the system prompt.
 */
export function mergeConsecutiveUserMessages(
  messages: AgentMessage[],
  options: UserTurnMergeOptions = {},
): AgentMessage[] {
  const { keepApart } = options;
  const merged = validateTurnsWithConsecutiveMerge({
    messages,
    role: "user",
    merge: mergeConsecutiveUserTurns,
    // The provider adapter may promote this exact entry to Anthropic's
    // mid-conversation system role. Merging it with teammate speech would
    // incorrectly promote both and destroy the durable two-entry boundary.
    shouldMerge: (previous, current) =>
      !isTeamChatGuidanceBoundary(previous) &&
      !isTeamChatGuidanceBoundary(current) &&
      !isRedeliveredContextMessage(previous) &&
      !isRedeliveredContextMessage(current) &&
      !isScheduledTaskPostMessage(previous) &&
      !isScheduledTaskPostMessage(current) &&
      // A merge keeps the later message's sender alone. The history is merged
      // before a request labels its messages, and each request merges again
      // after that, so a live message and its replay end in the same shape.
      !awaitsSenderLabel(previous) &&
      !awaitsSenderLabel(current) &&
      !keepApart?.(previous) &&
      !keepApart?.(current),
  });
  return merged.length === messages.length ? messages : merged;
}

/**
 * Validates and fixes conversation turn sequences for Anthropic API.
 * Anthropic requires strict alternating user→assistant pattern.
 * Merges consecutive user messages together.
 * Also strips dangling tool_use blocks that lack corresponding tool_result blocks.
 */
export function validateAnthropicTurns(messages: AgentMessage[], options: UserTurnMergeOptions = {}): AgentMessage[] {
  // First, strip dangling tool_use blocks from assistant messages
  const stripped = stripDanglingAnthropicToolUses(messages);

  return mergeConsecutiveUserMessages(stripped, options);
}
