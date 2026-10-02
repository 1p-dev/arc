/** The conversation a Teams target names, compared without prefix, thread suffix or case. */
function normalizeMSTeamsConversationTarget(raw: string): string {
  return raw
    .trim()
    .replace(/^msteams:/i, "")
    .replace(/^conversation:/i, "")
    .split(";", 1)[0]
    .trim()
    .toLowerCase();
}

/**
 * The thread a message the agent sends should go into: the current channel
 * thread, when the target is the conversation the turn came from. Anywhere
 * else (another chat, a person) it is a new message.
 */
export function resolveMSTeamsAutoThreadId(params: {
  to: string;
  toolContext?: { currentChannelId?: string; currentThreadTs?: string };
}): string | undefined {
  const context = params.toolContext;
  if (!context?.currentThreadTs || !context.currentChannelId) {
    return undefined;
  }
  const current = normalizeMSTeamsConversationTarget(context.currentChannelId);
  if (!current || normalizeMSTeamsConversationTarget(params.to) !== current) {
    return undefined;
  }
  return context.currentThreadTs;
}
