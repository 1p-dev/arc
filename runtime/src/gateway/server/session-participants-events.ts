/**
 * `session.participants.changed`, from the runtime's participants write to the
 * pages that have that chat open.
 *
 * TO THE CHAT'S OWN SUBSCRIBERS ONLY: the connections that called
 * `sessions.messages.subscribe` for that key, the same set `session.message`
 * goes to, so an instance with a hundred open tabs tells the one or two that
 * show the room and nobody else. The key only; the page reads
 * `session.participants.get` again with its own scope. Not `dropIfSlow`: it is
 * one small frame, and a dropped one leaves a page naming the wrong room until
 * it is reopened.
 *
 * Its own module so the wiring is tested without booting a gateway.
 */

import { onSessionParticipantsChanged } from "../../sessions/participant-events.js";

export const SESSION_PARTICIPANTS_CHANGED_EVENT = "session.participants.changed";

export function wireSessionParticipantsEvents(params: {
  subscribersOf: (sessionKey: string) => ReadonlySet<string>;
  broadcastToConnIds: (event: string, payload: unknown, connIds: ReadonlySet<string>) => void;
}): () => void {
  return onSessionParticipantsChanged(({ sessionKey }) => {
    const connIds = params.subscribersOf(sessionKey);
    if (connIds.size === 0) {
      return;
    }
    params.broadcastToConnIds(SESSION_PARTICIPANTS_CHANGED_EVENT, { sessionKey }, connIds);
  });
}
