/**
 * What a harness's `session/update` means to Arc's turn: the ACP update read into the runtime's own event
 * (`AcpRuntimeEvent`), which the manager and the turn's transcript take (`commands/acp-turn-transcript.ts`). Pure.
 *
 * The update is read leniently, field by field: an adapter on a newer ACP SDK sends variants and fields this SDK has
 * no schema for, and dropping a whole update for one unknown field lost a turn's text. An update that means nothing to
 * a turn (a user message chunk replayed by `session/load`, an unknown kind) maps to nothing.
 */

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

function toolCallEvent(update: Fields, tag: AcpSessionUpdateTag): AcpRuntimeEvent {
  const title = text(update.title) || "tool call";
  const status = text(update.status);
  const toolCallId = text(update.toolCallId);
  const kind = text(update.kind);
  return {
    type: "tool_call",
    text: status ? `${title} (${status})` : title,
    tag,
    ...(toolCallId ? { toolCallId } : {}),
    ...(status ? { status } : {}),
    title,
    ...(kind ? { kind } : {}),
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
export function harnessUpdateEvent(update: unknown): AcpRuntimeEvent | undefined {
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
      return toolCallEvent(update, kind);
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
