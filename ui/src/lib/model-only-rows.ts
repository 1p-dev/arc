import type { RawChatMessage } from "@/lib/message-converter";

/**
 * System entries the runtime writes for the model alone. The web chat draws
 * nothing for them, so they are no row of its own either.
 *
 * `agent-turn-context` is the trailing model context (#888,
 * `runtime/src/agents/pi-embedded-runner/trailing-model-context.ts`): written
 * after the operator's message, and again in the middle of a reply when its
 * text changes, which Speak back makes it do once `audio_say` has spoken (#748).
 * Kept as a row, that second copy stood between the player and the reply text
 * and cut one reply into two: the spoken words were drawn twice and the newest
 * assistant row held no clip, so the player never played (mai, 2026-10-02).
 *
 * `panel-event` is what the person did with the tabs beside the chat
 * (private-repo/1p/plans/panels/): told to the agent silently, never shown (ruling 12). It
 * can be steered into a running turn, where a row of its own would split the
 * reply the same way.
 *
 * `card-edit` says which fields of a card the person changed since the agent last saw them (private-repo task
 * card-edits-reach-the-agent): for the model only, steered into a running turn as `panel-event` is.
 *
 * `share-announcement` is what a share member sent or what happened to a send
 * (private-repo/1p/plans/shared-documents/ D5): for the model only, and it too can be steered
 * into a running turn. `share-wake` is NOT here: it starts a turn and is a row
 * drawn as nothing, so the reply it starts never merges into the one before.
 *
 * `pinned-files` is the full text of the files pinned to a session (arc), written
 * before its first model call and again after each compaction, which can be in
 * the middle of a reply that resumes after one, where a row would split it.
 *
 * `context-notice` tells the agent how full its context is (60, 80, 90%). The
 * runtime places it between two calls of one reply, after a tool batch, as it
 * places the pinned files.
 *
 * `compaction-warning` is the warning that the conversation is near its compaction point: a passive entry for the model
 * alone, placed the same way, between two calls of one reply. It draws no card (`ENTRY_TYPES_WITH_NO_CARD`,
 * system-entry-visibility.ts), but a row that draws nothing still stands between rows, so it is dropped here: it never
 * splits a reply, or a run of settings notices that are collapsed to the newest.
 */
const MODEL_ONLY_SYSTEM_ENTRY_TYPES: ReadonlySet<string> = new Set([
  "agent-turn-context",
  "pinned-files",
  "context-notice",
  "compaction-warning",
  "panel-event",
  "card-edit",
  "share-announcement",
]);

/**
 * An Always wake reaches the agent as the member's input (their provenance, so
 * the turn runs as theirs), marked `sourceTool: "share-wake"`: it is the
 * wake's prompt for the model, not the member's words, which arrive as rows of
 * their own. The chat draws nothing for it, as for Wake now's typed entry
 * (operator, 2026-10-27: "that's not something i want to see in my ui").
 */
const SHARE_WAKE_SOURCE_TOOL = "share-wake";

function isModelOnlyRow(message: RawChatMessage): boolean {
  if (message.remotePeer?.sourceTool === SHARE_WAKE_SOURCE_TOOL) return true;
  return message.system !== undefined && MODEL_ONLY_SYSTEM_ENTRY_TYPES.has(message.system.type);
}

/**
 * The rows the chat can draw: everything but what is for the model alone. The same array when nothing was dropped, so a
 * memo that reads it holds. Whatever counts, windows or measures a transcript for the screen starts from these rows: a
 * chat can end in any number of the others (each change of the tabs beside it writes one), and a window over the raw
 * rows held nothing but those, so the chat never came off its loading cover.
 */
export function withoutModelOnlyRows(messages: RawChatMessage[]): RawChatMessage[] {
  return messages.some(isModelOnlyRow)
    ? messages.filter((message) => !isModelOnlyRow(message))
    : messages;
}
