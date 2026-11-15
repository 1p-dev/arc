/**
 * What a read-only copy of a chat holds, decided from the transcript's
 * messages: pure, so the content rules are pinned by tests without a gateway.
 *
 * - The operator's messages and the agent's replies, with the operator's
 *   images and attachments and the agent's images. Reasoning never goes.
 * - Each tool step by its name only; with "Include tool details", its input
 *   and output too.
 * - Messages between agents (a teammate, the agent's own sends to another
 *   agent, another installation, an app or a flow) follow the chat's
 *   Show/Compact/Hide setting: in full, folded to one line per run, or left
 *   out.
 * - System entries, hidden turns and silent replies are never in a copy.
 * - EVERY string that reaches the snapshot goes through `deps.mask` (the
 *   stored-secret mask), tool details through `deps.maskDetail` as well, and
 *   file names too. The builder never sees the masked values.
 *
 * Files are returned as requests in the order the items name them; the media
 * step turns each into bytes or a reason it was left out.
 */

import { isSilentReplyText } from "../../auto-reply/tokens.js";
import type { ChatDisplayFacts } from "../../gateway/chat-display-facts.js";
import {
  extractAttachmentManifestFromText,
  type ChatAttachmentManifestRef,
} from "../../sessions/chat-attachment-manifest-codec.js";
import { normalizeInputProvenance } from "../../sessions/input-provenance.js";
import { isAssistantMessageHidden } from "../../sessions/message-display.js";
import { messageSpeakerKind, userSpeakerLabel } from "../../sessions/message-speaker.js";
import { isTypedSystemEntry } from "../../sessions/system-entry-reader.js";
import { normalizeTeamChatRecord } from "../../sessions/team-chat.js";
import { stripInlineDirectiveTagsForDisplay } from "../../utils/directive-tags.js";
import {
  READONLY_TEXT_MAX_CHARS,
  READONLY_TOOL_DETAIL_MAX_CHARS,
  type ReadonlyAgentMessages,
  type ReadonlyItem,
  type ReadonlyToolStep,
} from "./types.js";

/**
 * How a copy draws messages between agents: as the chat itself draws them. The
 * chat's own Show, Compact or Hide (Chat settings, This chat, Messages) wins
 * over the operator's value for every chat, and a coding harness's own chat
 * always shows them (`gateway/chat-display-facts.ts`).
 */
export function readonlyAgentMessagesOf(
  facts: ChatDisplayFacts,
  everyChat: () => ReadonlyAgentMessages,
): ReadonlyAgentMessages {
  if (facts.harnessChat) {
    return "show";
  }
  return facts.teamChatDisplay ?? everyChat();
}

/** A file the copy wants: inline bytes from the transcript, or an upload by its workspace path. */
export type ReadonlyFileRequest =
  | { kind: "inline"; data: string; mimeType: string; name: string }
  | { kind: "ref"; ref: ChatAttachmentManifestRef; name: string };

export type ReadonlyBuildOptions = {
  includeToolDetails: boolean;
  agentMessages: ReadonlyAgentMessages;
  agentName: string;
  /**
   * Whether the operator's rows are the operator's own uploads to honor: false
   * in a chat on a channel, where those rows are an outside sender's words
   * and an attachment manifest in them is only text (the security review's
   * first finding). Absent means true.
   */
  honorAttachments?: boolean;
};

export type ReadonlyBuildDeps = {
  /** The stored-secret mask, applied to every string. */
  mask: (text: string) => string;
  /** Applied after `mask` to tool inputs and outputs, which carry most of what leaks. */
  maskDetail?: (text: string) => string;
  /** An agent's display name by id, for a message between agents. */
  agentNameOf: (agentId: string) => string;
};

export type ReadonlyBuild = { items: ReadonlyItem[]; files: ReadonlyFileRequest[] };

/** Dividers the history reader adds (compaction, model and effort changes): never conversation. */
const DIVIDER_KINDS = new Set(["system", "compaction", "model_change", "thinking_level_change"]);
const COMMENT = /<!--[\s\S]*?-->/g;
const TOOL_CALL_TYPES = new Set(["toolCall", "tool_use"]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… (cut short)` : text;
}

/** Every string in a value, masked, so a tool's arguments are masked before they are written as JSON. */
function maskValue(value: unknown, mask: (text: string) => string, depth = 0): unknown {
  if (typeof value === "string") {
    return mask(value);
  }
  if (depth > 8 || !value || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskValue(item, mask, depth + 1));
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      mask(key),
      maskValue(item, mask, depth + 1),
    ]),
  );
}

function timeOf(message: Record<string, unknown>): number | null {
  if (typeof message.timestamp === "number" && Number.isFinite(message.timestamp)) {
    return message.timestamp;
  }
  if (typeof message.timestamp === "string") {
    const parsed = Date.parse(message.timestamp);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  const ts = asRecord(message.__playerOne)?.ts;
  return typeof ts === "number" && Number.isFinite(ts) ? ts : null;
}

function blocksOf(message: Record<string, unknown>): unknown[] {
  if (typeof message.content === "string") {
    return [{ type: "text", text: message.content }];
  }
  return Array.isArray(message.content) ? message.content : [];
}

function plainText(message: Record<string, unknown>): string {
  return blocksOf(message)
    .map((block) => {
      const record = asRecord(block);
      return record?.type === "text" && typeof record.text === "string" ? record.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function isDivider(message: Record<string, unknown>): boolean {
  const kind = asRecord(message.__playerOne)?.kind;
  return message.role === "system" || (typeof kind === "string" && DIVIDER_KINDS.has(kind));
}

function inlineImage(block: Record<string, unknown>, fallbackName: string): ReadonlyFileRequest | null {
  if (block.type !== "image" || typeof block.data !== "string" || block.data.length === 0) {
    return null;
  }
  const mimeType = typeof block.mimeType === "string" ? block.mimeType : "image/png";
  const name = typeof block.fileName === "string" && block.fileName ? block.fileName : fallbackName;
  return { kind: "inline", data: block.data, mimeType, name };
}

/** Who wrote a message between agents, as the copy names them. */
function otherSpeaker(
  message: Record<string, unknown>,
  options: ReadonlyBuildOptions,
  deps: ReadonlyBuildDeps,
): string {
  const kind = messageSpeakerKind(message);
  const teamChat = normalizeTeamChatRecord(message.teamChat);
  if (kind === "teammate" && teamChat) {
    return teamChat.remoteAuthor?.displayName || deps.agentNameOf(teamChat.fromAgentId);
  }
  if (kind === "agent_send") {
    return options.agentName;
  }
  if (kind === "remote_peer") {
    return normalizeInputProvenance(message.provenance)?.remoteAuthor?.displayName || "Another installation";
  }
  if (kind === "other_agent") {
    return "Another agent";
  }
  return userSpeakerLabel(message);
}

/**
 * Build the copy's items from the chat's messages, oldest first. Consecutive
 * agent messages and the tool results between them are one agent item, as the
 * chat draws one turn.
 */
export function buildReadonlyItems(
  messages: readonly unknown[],
  options: ReadonlyBuildOptions,
  deps: ReadonlyBuildDeps,
): ReadonlyBuild {
  const mask = deps.mask;
  const maskDetail = (text: string) => (deps.maskDetail ? deps.maskDetail(mask(text)) : mask(text));
  const items: ReadonlyItem[] = [];
  const files: ReadonlyFileRequest[] = [];
  const steps = new Map<string, ReadonlyToolStep>();
  let agent: Extract<ReadonlyItem, { kind: "agent" }> | null = null;

  const addFile = (request: ReadonlyFileRequest): number => {
    files.push({ ...request, name: mask(request.name) });
    return files.length - 1;
  };
  const closeAgent = () => {
    if (agent && agent.parts.length > 0) {
      items.push(agent);
    }
    agent = null;
    steps.clear();
  };

  for (const raw of messages) {
    const message = asRecord(raw);
    if (!message || isDivider(message) || isTypedSystemEntry(message)) {
      continue;
    }
    const speaker = messageSpeakerKind(message);
    if (speaker === "agent") {
      if (isAssistantMessageHidden(message)) {
        continue;
      }
      agent ??= { kind: "agent", at: timeOf(message), parts: [] };
      for (const block of blocksOf(message)) {
        const record = asRecord(block);
        if (!record) {
          continue;
        }
        if (record.type === "text" && typeof record.text === "string") {
          const text = stripInlineDirectiveTagsForDisplay(record.text).text.trim();
          if (text && !isSilentReplyText(text)) {
            agent.parts.push({ type: "text", text: cut(mask(text), READONLY_TEXT_MAX_CHARS) });
          }
        } else if (record.type === "image") {
          const image = inlineImage(record, "image");
          if (image) {
            agent.parts.push({ type: "image", file: addFile(image) });
          }
        } else if (typeof record.type === "string" && TOOL_CALL_TYPES.has(record.type)) {
          const name = typeof record.name === "string" && record.name ? record.name : "tool";
          const step: ReadonlyToolStep = { type: "tool", name: mask(name) };
          const args = record.arguments ?? record.input;
          if (options.includeToolDetails && args !== undefined) {
            // Masked before it is written as JSON and before it is cut, so no
            // escaping and no cut can split a secret out of the mask's reach.
            const input = typeof args === "string" ? mask(args) : JSON.stringify(maskValue(args, mask), null, 2);
            step.input = cut(maskDetail(input ?? ""), READONLY_TOOL_DETAIL_MAX_CHARS);
          }
          agent.parts.push(step);
          if (typeof record.id === "string") {
            steps.set(record.id, step);
          }
        }
      }
      continue;
    }
    if (speaker === "tool") {
      const step = typeof message.toolCallId === "string" ? steps.get(message.toolCallId) : undefined;
      if (!step) {
        continue;
      }
      if (message.isError === true) {
        step.failed = true;
      }
      if (options.includeToolDetails) {
        step.output = cut(maskDetail(plainText(message)), READONLY_TOOL_DETAIL_MAX_CHARS);
      }
      continue;
    }
    closeAgent();
    if (speaker === "operator" || speaker === "owner") {
      const { text, attachments: named } = extractAttachmentManifestFromText(plainText(message));
      const attachments = options.honorAttachments === false ? [] : named;
      const fileIds: number[] = [];
      blocksOf(message).forEach((block, index) => {
        const record = asRecord(block);
        const image = record ? inlineImage(record, `image-${index + 1}`) : null;
        if (image) {
          fileIds.push(addFile(image));
        }
      });
      for (const ref of attachments) {
        fileIds.push(addFile({ kind: "ref", ref, name: ref.fileName || "attachment" }));
      }
      const shown = text.replace(COMMENT, "").trim();
      if (shown || fileIds.length > 0) {
        items.push({
          kind: "operator",
          at: timeOf(message),
          text: cut(mask(shown), READONLY_TEXT_MAX_CHARS),
          files: fileIds,
        });
      }
      continue;
    }
    if (speaker === undefined || speaker === "system" || options.agentMessages === "hide") {
      continue;
    }
    const from = mask(otherSpeaker(message, options, deps));
    const at = timeOf(message);
    if (options.agentMessages === "compact") {
      const last = items.at(-1);
      if (last?.kind === "others") {
        last.count += 1;
        if (!last.from.includes(from)) {
          last.from.push(from);
        }
      } else {
        items.push({ kind: "others", at, from: [from], count: 1 });
      }
      continue;
    }
    const text = plainText(message).replace(COMMENT, "").trim();
    if (text) {
      items.push({ kind: "other", at, from, text: cut(mask(text), READONLY_TEXT_MAX_CHARS) });
    }
  }
  closeAgent();
  return { items, files };
}
