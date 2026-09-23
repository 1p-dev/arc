/**
 * What a chat's move to a project answers.
 *
 * A chat moves with its team: its lead and every helper chat under the same
 * root move too, whichever of them was picked. `session_index.setProjects`
 * answers the keys of every chat whose project changed, so the UI clears all
 * of them from the old project's lists and says when the team came along.
 */

/** The chats the move changed, as the gateway answered them. */
export function movedChatKeys(payload: unknown): string[] {
  const keys = (payload as { sessionKeys?: unknown } | null | undefined)?.sessionKeys;
  return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string" && key.length > 0) : [];
}

/** Every chat to clear from the old project's lists: the picked ones and their teams. */
export function chatsLeavingProject(requested: readonly string[], moved: readonly string[]): string[] {
  return [...new Set([...requested, ...moved])];
}

/** The toast for a finished move, naming the team only when it moved too. */
export function chatProjectMoveMessage(requested: readonly string[], moved: readonly string[]): string {
  const picked = new Set(requested);
  const team = moved.filter((key) => !picked.has(key)).length;
  const chats = requested.length === 1 ? "Chat" : `${requested.length} chats`;
  if (team === 0) {
    return `${chats} moved to project`;
  }
  return `${chats} and ${team} team ${team === 1 ? "chat" : "chats"} moved to project`;
}
