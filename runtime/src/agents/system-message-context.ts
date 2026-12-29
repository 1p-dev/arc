import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { LEGACY_TRANSCRIPT_KEYS } from "../canon/legacy-names.js";
import { isOperatorDeviceEntry, OPERATOR_DEVICE_WIRE_STAMP } from "../infra/sidekick-session-lines.js";
import { stripMessageDisplayMetadata } from "../sessions/message-display.js";
import { isCardOnlySystemEntry } from "../sessions/system-entry-reader.js";
import {
  type AgentTurnContextPart,
  agentTurnContextPart,
  normalizeSystemEntryMeta,
  SYSTEM_EVENT_TEXT_PREFIX,
  type SystemEntryMeta,
  systemEntryModelRole,
} from "../sessions/system-entry.js";

export const SYSTEM_MESSAGE_MODEL_PREFIX = "[System message]";
export const SYSTEM_MESSAGE_MODEL_EXPLANATION =
  "System messages provide platform context. The operator interface may omit them for convenience. Use their contents normally when relevant.";

/**
 * Wire-only stamp set on messages this adapter converted from a typed system
 * entry that may go out in the system role (`systemEntryModelRole`): the
 * runtime's own words, and nothing that quotes somebody. A merged
 * message has it only when every message in it did (`pi-embedded-helpers/turns.ts`). Provider seams that support an operator-authority role for
 * mid-conversation messages (Anthropic system-role messages) key on it, so
 * promotion tracks the typed-entry conversion exactly — identically for live
 * in-memory entries and transcript replays — instead of `provenance`, which
 * run inputs only receive at persistence time. Serializers rebuild payload
 * messages, so the field never reaches a provider or the transcript.
 */
export const SYSTEM_ENTRY_WIRE_STAMP = "playerOneSystemEntry";
/** Wire-only marker preserving the team-message/guidance boundary during validation. */
export const TEAM_CHAT_GUIDANCE_WIRE_STAMP = "playerOneTeamChatGuidance";
/**
 * Wire-only marker naming a converted `agent-turn-context` entry, the
 * trailing context the runtime appends after the turn's input
 * (`pi-embedded-runner/trailing-model-context.ts`). Conversion deletes
 * `playerOneSystem`, and a replayed history is converted when it loads, so
 * without this the entry could be told apart only while it was live, and the
 * rules that keep it byte-stable (never merged, compared before a new copy is
 * written) would hold on the call that sent it and not on the replay (#888).
 */
export const AGENT_TURN_CONTEXT_WIRE_STAMP = "playerOneAgentTurnContext";
/** Wire-only: which part of the turn's context a converted copy holds (`AgentTurnContextPart`), for the same reason. */
export const AGENT_TURN_CONTEXT_PART_WIRE_STAMP = "playerOneAgentTurnContextPart";
/**
 * Wire-only marker naming a converted `pinned-files` entry
 * (`pi-embedded-runner/run/attach-pinned-files.ts`), for the same reason as
 * the trailing context's: the rules that keep it apart and out of the
 * summariser must hold on a replayed history, where conversion has already
 * deleted `playerOneSystem`.
 */
export const PINNED_FILES_WIRE_STAMP = "playerOnePinnedFiles";
/**
 * Wire-only marker naming a converted `context-notice` entry
 * (`context-notices.ts`). A notice recorded after a turn's last reply sits
 * right before the next run's message, so it is kept apart from it on the same
 * terms as the pinned files, live and on a replay: merged, the notice would
 * read as part of that person's message.
 */
export const CONTEXT_NOTICE_WIRE_STAMP = "playerOneContextNotice";
/**
 * Wire-only marker naming a converted `gateway-restart` entry, so the transcript
 * repair can tell, on a replayed history where conversion has already deleted
 * `playerOneSystem`, that a restart cut the turn before it short.
 */
export const GATEWAY_RESTART_WIRE_STAMP = "playerOneGatewayRestart";

/**
 * Marks the text block a converted typed entry carries, so the per-call
 * sanitiser can place the one-time explanation on the first entry of the
 * request and re-label every entry the same way on every request. A string key,
 * never a Symbol: pi-coding-agent's session clones the loop's messages before
 * every call (`transformContext` -> `ExtensionRunner.emitContext`, which runs
 * `structuredClone`), and a clone keeps string keys and drops symbols. With a
 * symbol the history's entries arrived unmarked, a typed entry written during
 * the run (the trailing context's copy) was the first marked block and took
 * the explanation, and the next run, replaying it from the transcript, sent it
 * without: an edit before every assistant turn after it, which lost the prompt
 * cache and would invalidate bound thinking blocks (#888, measured on mai
 * 2026-09-29). The finalised request carries no marker, and pi-ai sends only a
 * text block's type and text.
 */
const SYSTEM_MESSAGE_TEXT_BLOCK = "playerOneSystemMessageText";
type TextBlock = {
  type: "text";
  text: string;
  [SYSTEM_MESSAGE_TEXT_BLOCK]?: true;
};

function isTextBlock(value: unknown): value is TextBlock {
  if (!value || typeof value !== "object") {
    return false;
  }
  const block = value as { type?: unknown; text?: unknown };
  return block.type === "text" && typeof block.text === "string";
}

/**
 * Is this a typed entry's own text block, marked for the provider seam's relabel? The marker lives until the
 * request is finalised, so a block that carries it is a system entry's text whichever message it now sits in: one of
 * its own, or a user message the history merged it into (the survivor of a merge is the later message, so a typed
 * entry merged before a teammate's words sits inside the teammate's message).
 */
export function isSystemEntryTextBlock(value: unknown): boolean {
  return isTextBlock(value) && value[SYSTEM_MESSAGE_TEXT_BLOCK] === true;
}

/** An entry's own words, without the label the platform puts before them in storage or for the model. */
export function stripSystemMessagePrefix(text: string): string {
  let body = text.trim();
  if (body.startsWith(SYSTEM_MESSAGE_MODEL_PREFIX)) {
    body = body.slice(SYSTEM_MESSAGE_MODEL_PREFIX.length).trimStart();
    if (body.startsWith(SYSTEM_MESSAGE_MODEL_EXPLANATION)) {
      body = body.slice(SYSTEM_MESSAGE_MODEL_EXPLANATION.length).trimStart();
    }
  }
  if (body.toLowerCase().startsWith(SYSTEM_EVENT_TEXT_PREFIX.toLowerCase())) {
    body = body.slice(SYSTEM_EVENT_TEXT_PREFIX.length).trimStart();
  }
  return body.trim();
}

function formatSystemMessageForModel(text: string, explain: boolean): string {
  const body = stripSystemMessagePrefix(text);
  const header = explain
    ? `${SYSTEM_MESSAGE_MODEL_PREFIX}\n${SYSTEM_MESSAGE_MODEL_EXPLANATION}`
    : SYSTEM_MESSAGE_MODEL_PREFIX;
  return body ? `${header}\n\n${body}` : header;
}

function markSystemMessageContent(content: unknown): unknown[] {
  const blocks = Array.isArray(content)
    ? [...content]
    : typeof content === "string"
      ? [{ type: "text", text: content }]
      : [];
  const textIndex = blocks.findIndex(isTextBlock);
  if (textIndex === -1) {
    return [
      {
        type: "text",
        text: SYSTEM_MESSAGE_MODEL_PREFIX,
        [SYSTEM_MESSAGE_TEXT_BLOCK]: true,
      } satisfies TextBlock,
      ...blocks,
    ];
  }

  const block = blocks[textIndex] as TextBlock;
  blocks[textIndex] = {
    ...block,
    text: formatSystemMessageForModel(block.text, false),
    [SYSTEM_MESSAGE_TEXT_BLOCK]: true,
  } satisfies TextBlock;
  return blocks;
}

function markPlainSystemMessageContent(content: unknown): unknown[] {
  const blocks = Array.isArray(content)
    ? [...content]
    : typeof content === "string"
      ? [{ type: "text", text: content }]
      : [];
  const textIndex = blocks.findIndex(isTextBlock);
  if (textIndex === -1) {
    return blocks;
  }
  const block = blocks[textIndex] as TextBlock;
  blocks[textIndex] = { ...block, text: stripSystemMessagePrefix(block.text) };
  return blocks;
}

function convertSystemMessage(message: AgentMessage, meta: SystemEntryMeta): AgentMessage {
  const operatorDeviceEntry = isOperatorDeviceEntry(message);
  const raw = message as unknown as Record<string, unknown>;
  const next = { ...raw };
  delete next.playerOneSystem;
  delete next[LEGACY_TRANSCRIPT_KEYS.system];
  delete next.playerOneAbort;
  delete next[LEGACY_TRANSCRIPT_KEYS.abort];

  if (raw.role === "assistant") {
    delete next.api;
    delete next.provider;
    delete next.model;
    delete next.usage;
    delete next.stopReason;
    delete next.errorMessage;
  }

  const provenance =
    raw.provenance && typeof raw.provenance === "object" && !Array.isArray(raw.provenance)
      ? (raw.provenance as Record<string, unknown>)
      : {};
  next.role = "user";
  next.provenance = { ...provenance, kind: "internal_system" };
  // A pinned file is written by whoever can edit the workspace, so it reaches
  // the model as what it is, its manager's directive, framed by its own entry
  // text: no "[System message]" label, and never the operator-authority
  // system role (arc lane B review, finding 1).
  // A manager's stop notice is the same: its manager's words (arc lane F). So is a release from the restart-loop
  // pause, which quotes the releaser's reason (A-1125-32, `gateway/restart-release.ts`).
  const fromManager =
    meta.type === "pinned-files" || meta.type === "manager-stop" || meta.type === "gateway-restart-released";
  next.content =
    meta.type === "team-chat-guidance" || fromManager
      ? markPlainSystemMessageContent(raw.content)
      : markSystemMessageContent(raw.content);
  if (systemEntryModelRole(meta) === "system") {
    next[SYSTEM_ENTRY_WIRE_STAMP] = true;
  }
  if (meta.type === "team-chat-guidance") {
    next[TEAM_CHAT_GUIDANCE_WIRE_STAMP] = true;
  }
  if (meta.type === "agent-turn-context") {
    next[AGENT_TURN_CONTEXT_WIRE_STAMP] = true;
    const part = agentTurnContextPart(meta);
    if (part) {
      next[AGENT_TURN_CONTEXT_PART_WIRE_STAMP] = part;
    }
  }
  if (meta.type === "pinned-files") {
    next[PINNED_FILES_WIRE_STAMP] = true;
  }
  if (meta.type === "context-notice") {
    next[CONTEXT_NOTICE_WIRE_STAMP] = true;
  }
  if (meta.type === "gateway-restart") {
    next[GATEWAY_RESTART_WIRE_STAMP] = true;
  }
  if (operatorDeviceEntry) {
    next[OPERATOR_DEVICE_WIRE_STAMP] = true;
  }
  return next as unknown as AgentMessage;
}

/** Is this message an entry that may go out in the system role, live (its metadata) or converted (its stamp)? */
export function mayGoOutInSystemRole(message: unknown): boolean {
  const raw = message as Record<string, unknown>;
  const meta = normalizeSystemEntryMeta(raw.playerOneSystem ?? raw[LEGACY_TRANSCRIPT_KEYS.system]);
  return raw[SYSTEM_ENTRY_WIRE_STAMP] === true || (meta !== undefined && systemEntryModelRole(meta) === "system");
}

/** Is this message a typed entry of `type`, live (its metadata) or converted (its wire stamp)? */
function isTypedEntryMessage(message: unknown, type: string, wireStamp: string): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return false;
  }
  const raw = message as Record<string, unknown>;
  if (raw[wireStamp] === true) {
    return true;
  }
  const system = raw.playerOneSystem ?? raw[LEGACY_TRANSCRIPT_KEYS.system];
  return (
    !!system && typeof system === "object" && !Array.isArray(system) && (system as { type?: unknown }).type === type
  );
}

/**
 * Is this message a copy of a session's pinned files (`pinned-files`), in any
 * shape: live, converted on the call that sent it, or replayed?
 */
export function isPinnedFilesMessage(message: unknown): boolean {
  return isTypedEntryMessage(message, "pinned-files", PINNED_FILES_WIRE_STAMP);
}

/**
 * An entry the runtime writes again after a compaction instead of having it
 * summarised: the trailing context and the pinned files; and a context notice,
 * which a compaction makes stale rather than worth summarising. Each is the
 * runtime's own context rather than anything said, may sit right after the
 * operator's message, and must keep its exact bytes on replay, so every such
 * copy is never merged with a neighbour, never counted as a turn, and never
 * handed to the summariser (where it would read as `[User]: ...`).
 */
export function isRedeliveredContextMessage(message: unknown): boolean {
  return isAgentTurnContextMessage(message) || isPinnedFilesMessage(message) || isContextNoticeMessage(message);
}

/**
 * Is this message the entry that records a gateway restart (or a stop) cutting a
 * turn short (`gateway-restart`), live, converted or replayed?
 */
export function isGatewayRestartMessage(message: unknown): boolean {
  return isTypedEntryMessage(message, "gateway-restart", GATEWAY_RESTART_WIRE_STAMP);
}

/** Is this message a context notice (`context-notice`), live, converted or replayed? */
export function isContextNoticeMessage(message: unknown): boolean {
  return isTypedEntryMessage(message, "context-notice", CONTEXT_NOTICE_WIRE_STAMP);
}

/**
 * Is this message a trailing-context copy (`agent-turn-context`)? One answer
 * for every shape it takes: the live entry, which still carries its typed
 * metadata, and the entry converted for the model, on the call that sent it or
 * after a reload from the transcript.
 */
export function isAgentTurnContextMessage(message: unknown): boolean {
  return isTypedEntryMessage(message, "agent-turn-context", AGENT_TURN_CONTEXT_WIRE_STAMP);
}

/**
 * The body of a trailing-context copy, with every label the adapter applies
 * taken off: `[system]` as stored, `[System message]` and the one-time
 * explanation as sent. The same text for the same copy in every shape, so a
 * copy can be compared with the context a call would send. With a `part`, only
 * a copy that holds it; one written before there were two counts for both.
 */
export function agentTurnContextBody(message: unknown, part?: AgentTurnContextPart): string | undefined {
  if (!isAgentTurnContextMessage(message) || (part && (partOfTurnContextMessage(message) ?? part) !== part)) {
    return undefined;
  }
  const content = (message as { content?: unknown }).content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .filter(isTextBlock)
            .map((block) => block.text)
            .join("\n")
        : "";
  return stripSystemMessagePrefix(text);
}

function partOfTurnContextMessage(message: unknown): AgentTurnContextPart | undefined {
  const raw = message as Record<string, unknown>;
  const system = raw.playerOneSystem ?? raw[LEGACY_TRANSCRIPT_KEYS.system];
  return agentTurnContextPart(
    system && typeof system === "object"
      ? (system as Pick<SystemEntryMeta, "data">)
      : { data: { part: raw[AGENT_TURN_CONTEXT_PART_WIRE_STAMP] } },
  );
}

/** The caller's authoritative `[[e:voice-interrupt]]` turn already carries
 * this event. Keep the duplicate typed entry durable for transcript history
 * and diagnosis, but do not send a second copy to the model.
 *
 * This is NOT a history mutation and survives the roll-up reversal below: it is
 * a constant, per-turn suppression of an exact duplicate of content already in
 * the request. It removes nothing the model would otherwise have seen once, and
 * it never changes with history, so the prefix it produces is byte-stable turn
 * to turn. Eliding an EARLIER entry because a LATER one arrived is the thing
 * that was removed. */
function isDuplicateVoiceInterruptionEntry(meta: SystemEntryMeta): boolean {
  return meta.type === "system-notice" && meta.data?.source === "voice" && meta.data?.event === "interrupted";
}

function isPlanUsageNoticeMeta(meta: SystemEntryMeta): boolean {
  return meta.type === "usage-notice" && typeof meta.data?.planId === "string";
}

/** Whether a persisted system entry is a Player One AI plan usage notice (including rows written before `cardOnly`). */
export function isPlanUsageNoticeMessage(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return false;
  }
  const raw = message as Record<string, unknown>;
  const marker = raw.__playerOne;
  const markerSystem =
    marker && typeof marker === "object" && !Array.isArray(marker)
      ? (marker as { system?: unknown }).system
      : undefined;
  for (const candidate of [raw.playerOneSystem, raw[LEGACY_TRANSCRIPT_KEYS.system], markerSystem]) {
    const meta = normalizeSystemEntryMeta(candidate);
    if (meta && isPlanUsageNoticeMeta(meta)) {
      return true;
    }
  }
  return false;
}

function applySystemMessageExplanations(messages: AgentMessage[], removeMarkers: boolean): AgentMessage[] {
  let explainNext = true;
  let touched = false;
  const out: AgentMessage[] = [];

  for (const message of messages) {
    if ((message as { role?: unknown }).role === "compactionSummary") {
      explainNext = true;
      out.push(message);
      continue;
    }

    const raw = message as unknown as Record<string, unknown>;
    if (!Array.isArray(raw.content)) {
      out.push(message);
      continue;
    }

    let contentTouched = false;
    const content = raw.content.map((value) => {
      if (!isTextBlock(value) || value[SYSTEM_MESSAGE_TEXT_BLOCK] !== true) {
        return value;
      }
      const next = { ...value };
      const text = formatSystemMessageForModel(value.text, explainNext);
      explainNext = false;
      if (removeMarkers) {
        delete next[SYSTEM_MESSAGE_TEXT_BLOCK];
      }
      if (text !== value.text || removeMarkers) {
        contentTouched = true;
      }
      next.text = text;
      return next;
    });

    if (!contentTouched) {
      out.push(message);
      continue;
    }
    touched = true;
    out.push({ ...raw, content } as unknown as AgentMessage);
  }

  return touched ? out : messages;
}

/**
 * Convert typed transcript system entries into model-facing user context.
 *
 * **The request's history IS the transcript.** It changes only by delete,
 * rewind or compaction -- never because a later entry arrived. Between
 * 2026-07-15 (`4b03e0d80`) and this change, an entry carrying a `rollupKey`
 * with a `modelContextLimit` had its older copies REMOVED from this array, from
 * the middle, while the transcript kept them. Two costs followed: the model
 * silently lost content the operator could still see, and the removal moved the
 * provider's cache prefix, so every arrival of a rolled-up kind rewrote the
 * message cache from the elided position onward. `rollupKey` now means display
 * grouping only; the model sees what the transcript holds.
 *
 * The one surviving omission is the widget-mirrored voice duplicate below,
 * which is a constant per-turn suppression rather than a history mutation.
 *
 * The marker stays on text blocks while history validation and limiting run so
 * the first surviving entry can receive the explanation at the provider seam.
 */
export function prepareSystemMessagesForModel(messages: AgentMessage[]): AgentMessage[] {
  let touched = false;
  const converted: AgentMessage[] = [];
  for (const message of messages) {
    const raw = message as unknown as Record<string, unknown>;
    // A replayed row an older build wrote carries the old key.
    const meta = normalizeSystemEntryMeta(raw.playerOneSystem ?? raw[LEGACY_TRANSCRIPT_KEYS.system]);
    if (!meta) {
      converted.push(message);
      continue;
    }
    touched = true;
    // A card for the person alone is a constant per-entry suppression like the voice duplicate, not a history
    // mutation. For an approval under a permission mode or a permission request, the agent already reads the pending
    // result and is told the answer as a turn of its own (private-repo/1p/plans/exec-approvals/
    // agent-permission-modes.md, decision 9 and section 9). A share join request
    // (private-repo/1p/plans/shared-documents/ D6) and the reason a contact's message failed are never its business.
    if (isDuplicateVoiceInterruptionEntry(meta) || isCardOnlySystemEntry(message) || isPlanUsageNoticeMeta(meta)) {
      continue;
    }
    converted.push(convertSystemMessage(message, meta));
  }
  return applySystemMessageExplanations(touched ? converted : messages, false);
}

/**
 * A provider reads the text blocks of one message as a single text, with
 * nothing between them, and a user-role message often holds several: the
 * request merges consecutive user messages for Anthropic and strict
 * OpenAI-compatible providers (`validateAnthropicTurns`), so a typed entry and
 * the person's message after it, or two messages sent in a row, arrive as one.
 * So a text block that another text block follows ends with a blank line, and
 * the next one starts a paragraph of its own. Without it a model switch read
 * "Model switched to anthropic/claude-opus-5-5." and the ask after it, "3
 * wireless headphones to buy under £150", as "claude-opus-5-5.3 wireless
 * headphones", and lost the number (steering round 19, Opus).
 *
 * Applied last, to the exact payload, because the per-call relabelling of a
 * typed entry trims its text. A pure function of the message: a replay sends
 * the bytes the request sent, and a payload already finalised is left as it is.
 */
function separateUserTextBlocks(message: AgentMessage): AgentMessage {
  const raw = message as unknown as Record<string, unknown>;
  if (raw.role !== "user" || !Array.isArray(raw.content) || raw.content.length < 2) {
    return message;
  }
  const blocks = raw.content as unknown[];
  let touched = false;
  const content = blocks.map((block, index) => {
    if (!isTextBlock(block) || !block.text.trim() || block.text.endsWith("\n\n")) {
      return block;
    }
    // pi-ai drops a whitespace-only text block, so the block that follows is the next one that is not.
    const next = blocks.slice(index + 1).find((later) => !isTextBlock(later) || later.text.trim());
    if (!next || !isTextBlock(next)) {
      return block;
    }
    touched = true;
    return { ...block, text: `${block.text}${block.text.endsWith("\n") ? "\n" : "\n\n"}` };
  });
  return touched ? ({ ...raw, content } as unknown as AgentMessage) : message;
}

/**
 * Finalize the exact provider payload. This recalculates the one-time note
 * after history limiting, removes private block markers before transport, and
 * keeps the texts a message carries apart (`separateUserTextBlocks`).
 */
export function finalizeSystemMessagesForModel(messages: AgentMessage[]): AgentMessage[] {
  return applySystemMessageExplanations(prepareSystemMessagesForModel(messages), true).map((message) =>
    separateUserTextBlocks(stripMessageDisplayMetadata(message)),
  );
}
