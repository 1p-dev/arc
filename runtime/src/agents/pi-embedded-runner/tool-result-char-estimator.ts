import type { AgentMessage } from "@earendil-works/pi-agent-core";

// Estimates the characters of what the provider is actually SENT for each
// message, so the context guard and the compaction warning size the request,
// not the transcript. Transcript-only fields (a tool result's `details`, which
// pi-ai never serialises) are not counted, and no role is weighted: converting
// characters to tokens is the caller's job, with the model's own ratio.
export const CHARS_PER_TOKEN_ESTIMATE = 4;
const IMAGE_CHAR_ESTIMATE = 8_000;
const UNKNOWN_MESSAGE_CHAR_ESTIMATE = 256;

export type MessageCharEstimateCache = WeakMap<AgentMessage, number>;

function isTextBlock(block: unknown): block is { type: "text"; text: string } {
  return !!block && typeof block === "object" && (block as { type?: unknown }).type === "text";
}

function isImageBlock(block: unknown): boolean {
  return !!block && typeof block === "object" && (block as { type?: unknown }).type === "image";
}

function estimateUnknownChars(value: unknown): number {
  if (typeof value === "string") {
    return value.length;
  }
  if (value === undefined) {
    return 0;
  }
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" ? serialized.length : 0;
  } catch {
    return 256;
  }
}

export function isToolResultMessage(msg: AgentMessage): boolean {
  const role = (msg as { role?: unknown }).role;
  const type = (msg as { type?: unknown }).type;
  return role === "toolResult" || role === "tool" || type === "toolResult";
}

function getToolResultContent(msg: AgentMessage): unknown[] {
  if (!isToolResultMessage(msg)) {
    return [];
  }
  const content = (msg as { content?: unknown }).content;
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  return Array.isArray(content) ? content : [];
}

function estimateContentBlockChars(content: unknown[]): number {
  let chars = 0;
  for (const block of content) {
    if (isTextBlock(block)) {
      chars += block.text.length;
    } else if (isImageBlock(block)) {
      chars += IMAGE_CHAR_ESTIMATE;
    } else {
      chars += estimateUnknownChars(block);
    }
  }
  return chars;
}

export function getToolResultText(msg: AgentMessage): string {
  const content = getToolResultContent(msg);
  const chunks: string[] = [];
  for (const block of content) {
    if (isTextBlock(block)) {
      chunks.push(block.text);
    }
  }
  return chunks.join("\n");
}

function estimateMessageChars(msg: AgentMessage): number {
  if (!msg || typeof msg !== "object") {
    return 0;
  }

  if (msg.role === "user") {
    const content = msg.content;
    if (typeof content === "string") {
      return content.length;
    }
    if (Array.isArray(content)) {
      return estimateContentBlockChars(content);
    }
    return 0;
  }

  if (msg.role === "assistant") {
    let chars = 0;
    const content = (msg as { content?: unknown }).content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") {
          continue;
        }
        const typed = block as {
          type?: unknown;
          text?: unknown;
          thinking?: unknown;
          arguments?: unknown;
        };
        if (typed.type === "text" && typeof typed.text === "string") {
          chars += typed.text.length;
        } else if (typed.type === "thinking" && typeof typed.thinking === "string") {
          chars += typed.thinking.length;
        } else if (typed.type === "toolCall") {
          try {
            chars += JSON.stringify(typed.arguments ?? {}).length;
          } catch {
            chars += 128;
          }
        } else {
          chars += estimateUnknownChars(block);
        }
      }
    }
    return chars;
  }

  if (isToolResultMessage(msg)) {
    // Only `content` reaches the provider (pi-ai builds function_call_output
    // and tool_result blocks from it). `details` is UI metadata that is never
    // sent, and counting it once made a 244k-token chat read as 2.7M chars
    // and trim itself on every call (old tracker #783).
    return estimateContentBlockChars(getToolResultContent(msg));
  }

  // Pi's own message kinds that convertToLlm turns into user text.
  const record = msg as { role?: unknown; summary?: unknown; content?: unknown; command?: unknown; output?: unknown };
  if (record.role === "compactionSummary" || record.role === "branchSummary") {
    return typeof record.summary === "string" ? record.summary.length : UNKNOWN_MESSAGE_CHAR_ESTIMATE;
  }
  if (record.role === "custom") {
    if (typeof record.content === "string") {
      return record.content.length;
    }
    return Array.isArray(record.content) ? estimateContentBlockChars(record.content) : UNKNOWN_MESSAGE_CHAR_ESTIMATE;
  }
  if (record.role === "bashExecution") {
    return estimateUnknownChars(record.command) + estimateUnknownChars(record.output);
  }

  return UNKNOWN_MESSAGE_CHAR_ESTIMATE;
}

export function createMessageCharEstimateCache(): MessageCharEstimateCache {
  return new WeakMap<AgentMessage, number>();
}

export function estimateMessageCharsCached(msg: AgentMessage, cache: MessageCharEstimateCache): number {
  const hit = cache.get(msg);
  if (hit !== undefined) {
    return hit;
  }
  const estimated = estimateMessageChars(msg);
  cache.set(msg, estimated);
  return estimated;
}

export function estimateContextChars(messages: AgentMessage[], cache: MessageCharEstimateCache): number {
  return messages.reduce((sum, msg) => sum + estimateMessageCharsCached(msg, cache), 0);
}

export function invalidateMessageCharsCacheEntry(cache: MessageCharEstimateCache, msg: AgentMessage): void {
  cache.delete(msg);
}
