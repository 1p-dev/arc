import { useEffect, useMemo, useState } from "react";

import { a2aDeliveryNotice } from "@/lib/a2a-connections";
import type { RawChatMessage } from "@/lib/message-converter";

/**
 * Is a chat with an agent on another installation still waiting for an answer.
 *
 * There is no local run in such a chat, so nothing the thread normally reads
 * says "working". Two facts together do. The transcript: the person's message is
 * the last thing said, with no reply and no "it did not go through" line after
 * it. And the runtime's reply window (`a2aRepliesAllowedUntil` on the session):
 * a send opens it for a day, Stop closes it, and nothing fires when it passes.
 * The window is needed because Stop writes nothing into the chat and an old
 * unanswered message would otherwise wait for ever; it is compared with now
 * here, and one timer re-renders at the deadline.
 *
 * Quiet on purpose. A wait can last an hour, so this is never the thread's
 * running state: no ribbons, no queue mode, no animation.
 */

/** The person's message is the last thing said, and nothing has answered or failed it. */
export function lastMessageAwaitsRemoteReply(messages: readonly RawChatMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.system) {
      if (a2aDeliveryNotice(message.system)) return false;
      continue;
    }
    if (message.role === "assistant") return false;
    if (message.role === "user") return true;
  }
  return false;
}

export function useRemoteReplyWaiting(params: {
  /** The chat's agent runs on another installation (`isRemoteAgent`). */
  remoteAgent: boolean;
  messages: readonly RawChatMessage[];
  repliesAllowedUntil: number | null;
}): boolean {
  const { remoteAgent, messages, repliesAllowedUntil } = params;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!remoteAgent || repliesAllowedUntil === null) return;
    const remaining = repliesAllowedUntil - Date.now();
    if (remaining <= 0) {
      setNow(Date.now());
      return;
    }
    const timer = setTimeout(() => setNow(Date.now()), remaining);
    return () => clearTimeout(timer);
  }, [remoteAgent, repliesAllowedUntil]);

  return useMemo(
    () =>
      remoteAgent &&
      repliesAllowedUntil !== null &&
      repliesAllowedUntil > now &&
      lastMessageAwaitsRemoteReply(messages),
    [remoteAgent, repliesAllowedUntil, now, messages],
  );
}
