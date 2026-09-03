import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

/**
 * Bound the size of tool call inputs persisted into a session transcript.
 *
 * Tool *results* have been capped at persistence for a while
 * (HARD_MAX_TOOL_RESULT_CHARS, applied in session-tool-result-guard). Tool call
 * *inputs* never were: an assistant message carrying a large `content` argument
 * to a write tool was written to the session JSONL verbatim, and then replayed
 * on every subsequent turn of that session. That is how sessions on the
 * affected tenant reached 50 MB of JSONL while the files they described already
 * existed on disk.
 *
 * The contract matches the one the inbound attachment lane already uses: the
 * payload lives in a store (for workspace tools the store is the destination
 * file itself, addressed by the workspace:// link in the paired tool result)
 * and the transcript carries a reference to it -- size, sha256 and a leading
 * preview -- rather than a copy. Downstream consumers therefore meet one
 * reference shape, not two.
 *
 * This is a persistence-time bound only. The tool has already run against the
 * full argument by the time this is reached, so nothing an agent asked for is
 * lost; only the transcript's copy of it is elided.
 */

/**
 * Per-argument ceiling. Above this a string argument is stored as a reference.
 *
 * Sized well above any legitimate argument: it is over 15k tokens of model
 * output in a single parameter, and the tool result that follows is itself
 * capped at 400 KB. It exists to catch payloads, not prose.
 */
export const MAX_PERSISTED_TOOL_CALL_INPUT_CHARS = 64_000;

/** Leading characters of an elided argument kept so the entry stays readable. */
const PREVIEW_CHARS = 512;

type RawToolCallBlock = {
  type: string;
  input?: unknown;
  arguments?: unknown;
};

function isToolCallBlock(block: unknown): block is RawToolCallBlock {
  if (!block || typeof block !== "object") {
    return false;
  }
  const type = (block as { type?: unknown }).type;
  return type === "toolCall" || type === "toolUse" || type === "functionCall";
}

function buildReference(value: string): string {
  const bytes = Buffer.byteLength(value, "utf-8");
  const sha256 = createHash("sha256").update(value, "utf-8").digest("hex");
  const preview = value.slice(0, PREVIEW_CHARS);
  return (
    `${preview}\n\n⚠️ [Argument stored by reference — ${bytes} bytes, sha256:${sha256}. ` +
    "The full value was passed to the tool; only this transcript copy is elided. " +
    "The tool result names where the content now lives.]"
  );
}

/**
 * Replace oversized string arguments in one tool call input object.
 * Returns the original object when nothing exceeded the limit.
 */
function boundInputValue(input: unknown, maxChars: number): { value: unknown; changed: boolean } {
  if (typeof input === "string") {
    if (input.length <= maxChars) {
      return { value: input, changed: false };
    }
    return { value: buildReference(input), changed: true };
  }
  if (Array.isArray(input)) {
    let changed = false;
    const next = input.map((entry) => {
      const bounded = boundInputValue(entry, maxChars);
      if (bounded.changed) {
        changed = true;
      }
      return bounded.value;
    });
    return changed ? { value: next, changed: true } : { value: input, changed: false };
  }
  if (input && typeof input === "object") {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(input as Record<string, unknown>)) {
      const bounded = boundInputValue(entry, maxChars);
      if (bounded.changed) {
        changed = true;
      }
      next[key] = bounded.value;
    }
    return changed ? { value: next, changed: true } : { value: input, changed: false };
  }
  return { value: input, changed: false };
}

/**
 * Cap oversized string arguments inside an assistant message's tool calls.
 *
 * Returns the original message unchanged when every argument is within the
 * limit, so the common case is byte-identical and allocation-free.
 */
export function capToolCallInputSize(
  message: AgentMessage,
  maxChars: number = MAX_PERSISTED_TOOL_CALL_INPUT_CHARS,
): AgentMessage {
  if ((message as { role?: unknown }).role !== "assistant") {
    return message;
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return message;
  }

  let changed = false;
  const nextContent = content.map((block: unknown) => {
    if (!isToolCallBlock(block)) {
      return block;
    }
    let nextBlock = block;
    for (const field of ["input", "arguments"] as const) {
      if (!(field in nextBlock)) {
        continue;
      }
      const raw = nextBlock[field];
      if (raw === undefined || raw === null) {
        continue;
      }
      const bounded = boundInputValue(raw, maxChars);
      if (bounded.changed) {
        nextBlock = { ...nextBlock, [field]: bounded.value };
        changed = true;
      }
    }
    return nextBlock;
  });

  return changed ? ({ ...message, content: nextContent } as AgentMessage) : message;
}
