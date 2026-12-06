import { LEGACY_CUSTOM_TYPES } from "../canon/legacy-names.js";
import { normalizeUiResponseStamp, type UiResponseStamp } from "../ui-cards/stamp.js";
import { normalizeClientMessageId } from "./client-message-id.js";
import { normalizeInputProvenance, type InputProvenance } from "./input-provenance.js";
import { readReplyToMessageFlag } from "./reply-to-message.js";
import { normalizeTeamChatRecord, type TeamChatRecord } from "./team-chat.js";

/** Transcript record kinds that occupy one positional chat-history sequence slot. */
export type TranscriptSeqEntryKind = "message" | "compaction" | "model_change" | "thinking_change";

export const INBOUND_CONTEXT_CUSTOM_TYPE = "player-one.inbound_context";
export const MID_TURN_MESSAGE_CUSTOM_TYPE = "player-one.mid_turn_message";
/** The custom record a run writes when the model it runs on changes; the chat draws its divider from it. */
export const MODEL_SNAPSHOT_CUSTOM_TYPE = "model-snapshot";
/** Its twin for the effort a run runs at. */
export const THINKING_SNAPSHOT_CUSTOM_TYPE = "thinking-snapshot";

/** Is `customType` a mid-turn message's, as this build writes it or as an older build did? */
export function isMidTurnMessageCustomType(customType: unknown): boolean {
  return customType === MID_TURN_MESSAGE_CUSTOM_TYPE || customType === LEGACY_CUSTOM_TYPES.midTurnMessage;
}

/** Read the clean, user-visible text carried by a mid-turn custom record. */
export function readDisplayedMidTurnText(entry: unknown): string | null {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const record = entry as Record<string, unknown>;
  if (
    !isMidTurnMessageCustomType(record.customType) ||
    !record.details ||
    typeof record.details !== "object" ||
    Array.isArray(record.details)
  ) {
    return null;
  }
  const text = (record.details as Record<string, unknown>).displayText;
  return typeof text === "string" && text.trim() ? text.trim() : null;
}

/** Read delivery-correlation metadata from a visible mid-turn custom record. */
export function readMidTurnClientMessageId(entry: unknown): string | undefined {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return undefined;
  }
  const record = entry as Record<string, unknown>;
  if (
    !isMidTurnMessageCustomType(record.customType) ||
    !record.details ||
    typeof record.details !== "object" ||
    Array.isArray(record.details)
  ) {
    return undefined;
  }
  return normalizeClientMessageId((record.details as Record<string, unknown>).clientMessageId);
}

function readMidTurnDetails(entry: unknown): Record<string, unknown> | undefined {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return undefined;
  }
  const record = entry as Record<string, unknown>;
  if (
    !isMidTurnMessageCustomType(record.customType) ||
    !record.details ||
    typeof record.details !== "object" ||
    Array.isArray(record.details)
  ) {
    return undefined;
  }
  return record.details as Record<string, unknown>;
}

export function readMidTurnTeamChatRecord(entry: unknown): TeamChatRecord | undefined {
  return normalizeTeamChatRecord(readMidTurnDetails(entry)?.teamChat);
}

export function readMidTurnInputProvenance(entry: unknown): InputProvenance | undefined {
  return normalizeInputProvenance(readMidTurnDetails(entry)?.inputProvenance);
}

export function readMidTurnReplyToMessageFlag(entry: unknown): boolean {
  return readReplyToMessageFlag(readMidTurnDetails(entry));
}

/** The card press a drained mid-turn steer carried, if it was one (private-repo/1p/plans/ui-cards/). */
export function readMidTurnUiResponse(entry: unknown): UiResponseStamp | undefined {
  return normalizeUiResponseStamp(readMidTurnDetails(entry)?.uiResponse);
}

/**
 * Semantics version for `classifyTranscriptSeqEntry`. Bump whenever the set of
 * transcript records that consume a positional sequence slot changes so
 * persisted repair watermarks (`session-file-repair.ts`) re-scan after a roll
 * instead of reusing an older build's `rawSeq`.
 */
export const TRANSCRIPT_SEQ_SEMANTICS_VERSION = 1;

/**
 * Classify a parsed transcript record on the one sequence basis shared by
 * history paging, live message sequence tracking, and transcript mutations.
 * Records that are not visible/addressable history items return null.
 *
 * Bump `TRANSCRIPT_SEQ_SEMANTICS_VERSION` above when changing this function.
 */
export function classifyTranscriptSeqEntry(entry: unknown): TranscriptSeqEntryKind | null {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const record = entry as Record<string, unknown>;
  if (record.message) {
    return "message";
  }
  if (record.type === "custom_message" && readDisplayedMidTurnText(record) !== null) {
    return "message";
  }
  if (record.type === "compaction") {
    return "compaction";
  }
  if (
    record.type === "model_change" ||
    (record.type === "custom" && record.customType === MODEL_SNAPSHOT_CUSTOM_TYPE)
  ) {
    return "model_change";
  }
  if (
    record.type === "thinking_level_change" ||
    (record.type === "custom" && record.customType === THINKING_SNAPSHOT_CUSTOM_TYPE)
  ) {
    return "thinking_change";
  }
  return null;
}

export function isTranscriptSeqEntry(entry: unknown): boolean {
  return classifyTranscriptSeqEntry(entry) !== null;
}
