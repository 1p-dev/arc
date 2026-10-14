import { stripProgressNoteLines } from "player-one/plugin-sdk/text-runtime";

/**
 * What the voice channel speaks of the agent's reply: its text payloads, joined.
 * A `[*]` progress note is for the web chat's progress line; spoken here it
 * would be read out as part of the answer, so it never is.
 */
export function discordVoiceReplyText(payloads: ReadonlyArray<{ text?: string | null }>): string {
  return stripProgressNoteLines(
    payloads
      .map((payload) => payload.text)
      .filter((text): text is string => typeof text === "string" && text.trim().length > 0)
      .join("\n"),
  ).trim();
}
