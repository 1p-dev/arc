import type { SessionEntry } from "../config/sessions.js";
import { isTeamChatDisplayMode, type TeamChatDisplayMode } from "../infra/team-chat-display.js";
import { isHarnessChat } from "./harness-chat-ownership.js";

/**
 * What the UI reads off a chat's own record to draw its messages between
 * agents. `session_index.get` attaches it to the chat's catalogue row, as
 * `session_index.list` attaches a description: the session entry is the one
 * source, never a catalogue column.
 *
 * - `teamChatDisplay`: the chat's own show, compact or hide (Chat settings,
 *   This chat, Messages), which wins over the operator's value for every chat.
 *   Absent while the chat follows that value.
 * - `harnessChat`: a coding harness's own chat (`isHarnessChat`). It always
 *   shows every message, as a helper's own chat does, whatever either value
 *   says. Absent otherwise.
 */
export type ChatDisplayFacts = {
  teamChatDisplay?: TeamChatDisplayMode;
  harnessChat?: true;
};

export function chatDisplayFacts(
  sessionKey: string,
  entry: Pick<SessionEntry, "teamChatDisplay" | "startedBy"> | undefined,
): ChatDisplayFacts {
  const mode = entry?.teamChatDisplay;
  return {
    ...(isTeamChatDisplayMode(mode) ? { teamChatDisplay: mode } : {}),
    ...(isHarnessChat({ sessionKey, startedBy: entry?.startedBy }) ? { harnessChat: true as const } : {}),
  };
}
