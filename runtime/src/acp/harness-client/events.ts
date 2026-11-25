/**
 * What a harness's `session/update` means to Arc's turn: the ACP update read into the runtime's own event
 * (`AcpRuntimeEvent`), which the manager and the turn's transcript take (`commands/acp-turn-transcript.ts`). Pure.
 *
 * The update is read leniently, field by field: an adapter on a newer ACP SDK sends variants and fields this SDK has
 * no schema for, and dropping a whole update for one unknown field lost a turn's text. An update that means nothing to
 * a turn (a user message chunk replayed by `session/load`, an unknown kind) maps to nothing.
 */

import { boundHarnessStepInput, boundHarnessText } from "../../agents/tool-result-mask/harness-text.js";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import type { AcpRuntimeEvent, AcpSessionUpdateTag } from "../runtime/types.js";

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The text of a content chunk; none for an image, a resource or an empty chunk. */
function chunkText(update: Fields): string | undefined {
  const content = update.content;
  if (!isFields(content) || (content.type !== undefined && content.type !== "text")) {
    return undefined;
  }
  return typeof content.text === "string" && content.text.length > 0 ? content.text : undefined;
}

/** How long a step's input and output may be in the chat; the harness keeps the whole in its own record. */
export const HARNESS_STEP_INPUT_MAX_CHARS = 4_000;
export const HARNESS_STEP_OUTPUT_MAX_CHARS = 8_000;
/** How much of a step's title is kept here; the chat masks it and shows less. */
const HARNESS_STEP_TITLE_HEAD_CHARS = 1_000;

/** What a harness's tool calls carry that Arc reads: which of its tools are its own subagents. */
export type HarnessToolCallFacts = Pick<HarnessDefinition["acp"], "subagentTools">;

/** The text blocks of an ACP tool call's `content` (`{ type: "content", content: { type: "text", text } }`). */
function contentText(value: unknown): string {
  if (!Array.isArray(value)) {
    return "";
  }
  return value
    .flatMap((item) => {
      if (!isFields(item)) {
        return [];
      }
      const inner = isFields(item.content) ? item.content : item;
      return inner.type === "text" && typeof inner.text === "string" ? [inner.text] : [];
    })
    .join("\n")
    .trim();
}

function rawText(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "string") {
    return value.trim();
  }
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

/** The subagent session a tool call operates on (the ACP subagents RFD's `{ type: "session", sessionId }` content). */
function sessionReference(value: unknown): string | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const item = value.find(
    (entry) => isFields(entry) && entry.type === "session" && typeof entry.sessionId === "string",
  );
  return item ? text((item as Fields).sessionId) || undefined : undefined;
}

/** The `_meta` mark on a step Arc makes from a parent's message to or from one of its subagents (`subagent-sessions.ts`). */
export const ARC_SUBAGENT_STEP_META = "arc/subagent";

/** The value at a dotted path of the update's `_meta` (`claudeCode.toolName`). */
function metaAt(update: Fields, dotted: string): unknown {
  let at: unknown = update._meta;
  for (const part of dotted.split(".")) {
    at = isFields(at) ? at[part] : undefined;
  }
  return at;
}

/** Whether the call is one of the harness's own subagents (Claude Code's Agent and Task tools). */
function isSubagentCall(update: Fields, facts: HarnessToolCallFacts | undefined): boolean {
  // The step Arc makes from a parent's message to or from a subagent session (`subagent-sessions.ts`).
  if (isFields(update._meta) && update._meta[ARC_SUBAGENT_STEP_META] === true) {
    return true;
  }
  const tools = facts?.subagentTools;
  if (!tools) {
    return false;
  }
  const name = metaAt(update, tools.metaField);
  return typeof name === "string" && tools.names.includes(name);
}

/**
 * The text without each block of the named tags (`<name>…</name>`, and the space after it). One pass per tag, never
 * back over what it read: a report is the harness's text, and a pattern scan could be made to take quadratic time.
 */
function withoutTagBlocks(value: string, tags: readonly string[] | undefined): string {
  if (!tags?.length) {
    return value;
  }
  let out = value;
  for (const tag of tags) {
    const open = `<${tag}`;
    const close = `</${tag}>`;
    let kept = "";
    let at = 0;
    for (;;) {
      const start = out.indexOf(open, at);
      if (start < 0) {
        break;
      }
      const after = out.charAt(start + open.length);
      if (after !== ">" && after.trim() !== "") {
        // A longer tag name that starts with this one.
        kept += out.slice(at, start + open.length);
        at = start + open.length;
        continue;
      }
      const end = out.indexOf(close, start);
      if (end < 0) {
        break;
      }
      kept += out.slice(at, start);
      at = end + close.length;
      while (at < out.length && out.charAt(at).trim() === "") {
        at += 1;
      }
    }
    out = kept + out.slice(at);
  }
  return out.trim();
}

function toolCallEvent(update: Fields, tag: AcpSessionUpdateTag, facts?: HarnessToolCallFacts): AcpRuntimeEvent {
  // Bounded here and masked where it is shown, exact stored values first and then shapes (`agents/tool-result-mask/
  // harness-text.ts`): masking shapes first would leave a stored value with a shape of its own unfindable.
  const title = text(update.title).slice(0, HARNESS_STEP_TITLE_HEAD_CHARS) || "tool call";
  const status = text(update.status);
  const toolCallId = text(update.toolCallId);
  const kind = text(update.kind);
  const subagent = isSubagentCall(update, facts);
  // A subagent's brief is its prompt; another step's input is what it was called with. Its output is what it
  // reported, in its content, else its raw output, less any blocks its harness wraps a report in for its own model.
  // Each is bounded here; the transcript masks it and then caps it (`harness-text.ts`), never the other way round.
  const brief = subagent && isFields(update.rawInput) ? text(update.rawInput.prompt) : "";
  const input = brief || rawText(update.rawInput);
  const reported = contentText(update.content) || (tag === "tool_call_update" ? rawText(update.rawOutput) : "");
  const output = subagent ? withoutTagBlocks(reported, facts?.subagentTools?.stripTags) : reported;
  const childSessionId = sessionReference(update.content);
  return {
    type: "tool_call",
    text: status ? `${title} (${status})` : title,
    tag,
    ...(toolCallId ? { toolCallId } : {}),
    ...(status ? { status } : {}),
    title,
    ...(kind ? { kind } : {}),
    ...(subagent ? { subagent: true } : {}),
    ...(childSessionId ? { childSessionId } : {}),
    // An input that is JSON (a call's arguments) stays JSON when it is long: it is cut inside its values (`harness-json.ts`).
    ...(input ? { input: boundHarnessStepInput(input, HARNESS_STEP_INPUT_MAX_CHARS) } : {}),
    ...(output ? { output: boundHarnessText(output, HARNESS_STEP_OUTPUT_MAX_CHARS) } : {}),
  };
}

function statusText(kind: string, update: Fields): string | undefined {
  switch (kind) {
    case "available_commands_update": {
      const count = Array.isArray(update.availableCommands) ? update.availableCommands.length : 0;
      return count > 0 ? `available commands updated (${count})` : "available commands updated";
    }
    case "current_mode_update": {
      const mode = text(update.currentModeId);
      return mode ? `mode updated: ${mode}` : "mode updated";
    }
    case "config_option_update":
      return "config updated";
    case "session_info_update":
      return text(update.title) || "session updated";
    case "plan": {
      const first = Array.isArray(update.entries) ? update.entries.find(isFields) : undefined;
      const content = first ? text(first.content) : "";
      return content ? `plan: ${content}` : undefined;
    }
    default:
      return undefined;
  }
}

/** The turn event a `session/update`'s `update` makes, or undefined when it makes none. */
export function harnessUpdateEvent(update: unknown, facts?: HarnessToolCallFacts): AcpRuntimeEvent | undefined {
  if (!isFields(update)) {
    return undefined;
  }
  const kind = text(update.sessionUpdate);
  switch (kind) {
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const chunk = chunkText(update);
      return chunk === undefined
        ? undefined
        : { type: "text_delta", text: chunk, stream: kind === "agent_message_chunk" ? "output" : "thought", tag: kind };
    }
    case "tool_call":
    case "tool_call_update":
      return toolCallEvent(update, kind, facts);
    case "usage_update": {
      const used = finite(update.used);
      const size = finite(update.size);
      return {
        type: "status",
        text: used !== undefined && size !== undefined ? `usage updated: ${used}/${size}` : "usage updated",
        tag: "usage_update",
        ...(used !== undefined ? { used } : {}),
        ...(size !== undefined ? { size } : {}),
      };
    }
    default: {
      const status = statusText(kind, update);
      return status ? { type: "status", text: status, tag: kind } : undefined;
    }
  }
}
