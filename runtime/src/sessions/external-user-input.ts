import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { LEGACY_TRANSCRIPT_KEYS } from "../canon/legacy-names.js";
import { normalizeInputProvenance } from "./input-provenance.js";
import { readDisplayedMidTurnText } from "./transcript-records.js";

const SYNTHETIC_RUNTIME_MARKER_RE = /^\s*(?:\[Team Chat Message\]\s*:\s*)?\[\[(?:oc|e):/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * The prose a persisted message carries: a bare string, or the text blocks of a
 * block array joined by newlines. Exported because the classifiers here and any
 * caller that wants the same text (the server-side auto-titler reads both user
 * and assistant rows) must agree on what a message says, or one of them will
 * judge a row the other cannot read.
 */
export function readMessageTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) => {
      const record = asRecord(part);
      return record?.type === "text" && typeof record.text === "string" ? record.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function hasToolResultContent(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some((part) => {
      const type = asRecord(part)?.type;
      return type === "toolResult" || type === "tool_result";
    })
  );
}

/** Return true for runtime envelopes that are persisted as user-role text. */
export function isSyntheticRuntimeText(text: string): boolean {
  return SYNTHETIC_RUNTIME_MARKER_RE.test(text);
}

/**
 * Classify one persisted agent message using the same role, provenance, text,
 * and synthetic-record rules as the chat catalog.
 */
export function isExternalUserConversationalMessage(message: unknown): boolean {
  const record = readExternalUserRecord(message);
  if (!record) {
    return false;
  }
  const text = readMessageTextContent(record.content);
  return Boolean(text.trim()) && !isSyntheticRuntimeText(text);
}

/**
 * The same rules, but an image the user sent with no words counts too: what a
 * compaction keeps word for word is the user's input, written or not.
 */
export function isExternalUserInputMessage(message: unknown): boolean {
  if (isExternalUserConversationalMessage(message)) {
    return true;
  }
  const content = readExternalUserRecord(message)?.content;
  return Array.isArray(content) && content.some((part) => asRecord(part)?.type === "image");
}

/** A user-role record the user sent: not a system entry, internal input or a tool result. */
function readExternalUserRecord(message: unknown): Record<string, unknown> | undefined {
  const record = asRecord(message);
  if (!record || record.role !== "user") {
    return undefined;
  }
  if (normalizeInputProvenance(record.provenance)?.kind === "internal_system") {
    return undefined;
  }
  if (
    asRecord(record.playerOneSystem ?? record[LEGACY_TRANSCRIPT_KEYS.system]) ||
    hasToolResultContent(record.content)
  ) {
    return undefined;
  }
  return record;
}

/** Classify a displayed Pi mid-turn custom record as conversational input. */
export function isExternalUserConversationalCustomMessage(entry: unknown): boolean {
  const record = asRecord(entry);
  const details = asRecord(record?.details);
  const text = readDisplayedMidTurnText(record);
  if (!record || !details || !text) {
    return false;
  }
  if (details.source === "runtime") {
    return false;
  }
  if (normalizeInputProvenance(details.inputProvenance)?.kind === "internal_system") {
    return false;
  }
  return !isSyntheticRuntimeText(text);
}

function trimNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** Read the inbound retry identity from a message or a Pi custom record. */
export function readExternalUserIdempotencyKey(entry: unknown): string | undefined {
  const record = asRecord(entry);
  if (!record) {
    return undefined;
  }
  const message = asRecord(record.message) ?? record;
  const details = asRecord(record.details);
  return (
    trimNonEmptyString(message.idempotencyKey) ??
    trimNonEmptyString(message.clientMessageId) ??
    trimNonEmptyString(details?.idempotencyKey) ??
    trimNonEmptyString(details?.clientMessageId)
  );
}

function normalizeTurnNo(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** The turn stamp on one record, under its key or under the one an older build wrote. */
function readTurnStamp(record: Record<string, unknown> | undefined): number | undefined {
  return normalizeTurnNo(record?.playerOneTurn) ?? normalizeTurnNo(record?.[LEGACY_TRANSCRIPT_KEYS.turn]);
}

/** Read a turn stamp from an agent message or either raw transcript record shape. */
export function readStampedTurnNo(entry: unknown): number | undefined {
  const record = asRecord(entry);
  if (!record) {
    return undefined;
  }
  return readTurnStamp(record) ?? readTurnStamp(asRecord(record.message)) ?? readTurnStamp(asRecord(record.details));
}

export function stampMessageWithTurn(message: AgentMessage, turnNo: number): AgentMessage {
  return {
    ...(message as unknown as Record<string, unknown>),
    playerOneTurn: turnNo,
  } as unknown as AgentMessage;
}
