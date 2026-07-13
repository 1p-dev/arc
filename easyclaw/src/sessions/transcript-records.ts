/** Transcript record kinds that occupy one positional chat-history sequence slot. */
export type TranscriptSeqEntryKind = "message" | "compaction" | "model_change" | "thinking_change";

const MID_TURN_MESSAGE_CUSTOM_TYPE = "openclaw.mid_turn_message";
const MODEL_SNAPSHOT_CUSTOM_TYPE = "model-snapshot";
const THINKING_SNAPSHOT_CUSTOM_TYPE = "thinking-snapshot";

/**
 * Classify a parsed transcript record on the one sequence basis shared by
 * history paging, live message sequence tracking, and transcript mutations.
 * Records that are not visible/addressable history items return null.
 */
export function classifyTranscriptSeqEntry(entry: unknown): TranscriptSeqEntryKind | null {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const record = entry as Record<string, unknown>;
  if (record.message) {
    return "message";
  }
  if (
    record.type === "custom_message" &&
    record.customType === MID_TURN_MESSAGE_CUSTOM_TYPE &&
    record.details &&
    typeof record.details === "object" &&
    typeof (record.details as Record<string, unknown>).displayText === "string"
  ) {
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
