/**
 * A teammate message whose whole text is `/stop`. A teammate's message is never a command: it reached the session as
 * plain text, joined the turn it was meant to end, and its sender was told "accepted". It is refused instead, with the
 * way to stop a session. Only the bare command counts, so a message that mentions it, or asks in words, is sent.
 */
const BARE_STOP = /^\/stop[.!]*$/iu;

/** Why this message is not sent, or undefined when it is an ordinary one. */
export function stopAsMessageRefusal(message: unknown): string | undefined {
  if (typeof message !== "string" || !BARE_STOP.test(message.trim())) {
    return undefined;
  }
  return "Not sent: a teammate message is never a command, so /stop stops nothing. To stop a session below you, use oc_subagents with action=kill. To ask a teammate to stop, say so in words.";
}
