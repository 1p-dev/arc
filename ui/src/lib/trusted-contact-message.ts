/**
 * A trusted contact's message in one of the operator's chats (`runtime/src/agents/team-chat/trusted-contact.ts`).
 */

const FENCED = /<<<EXTERNAL_UNTRUSTED_CONTENT id="([0-9a-f]{16})">>>\n[\s\S]*?\n---\n([\s\S]*)\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="\1">>>/;

/**
 * The person's own words, without the fence the stored message keeps them in for the agent. A message with no such
 * fence is shown as it is.
 */
export function trustedContactWords(text: string): string {
  return FENCED.exec(text)?.[2] ?? text;
}

type ThreadRow = { id: string; role: string; metadata?: { custom?: unknown } };

/** Whether the message this reply answers, the latest one written to the chat before it, is a trusted contact's. */
export function answersTrustedContact(messages: readonly ThreadRow[] | undefined, replyId: string): boolean {
  if (!messages) return false;
  let index = messages.length - 1;
  while (index >= 0 && messages[index].id !== replyId) index -= 1;
  for (index -= 1; index >= 0; index -= 1) {
    const row = messages[index];
    if (row.role !== "user") continue;
    const custom = row.metadata?.custom as { teamChat?: { direction?: string; fromContact?: unknown } } | undefined;
    // The agent's own sends are user rows too, and nobody wrote them to the chat.
    if (custom?.teamChat?.direction === "outgoing") continue;
    return Boolean(custom?.teamChat?.fromContact);
  }
  return false;
}
