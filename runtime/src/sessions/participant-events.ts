/**
 * "Who is in this chat changed", as an in-process event.
 *
 * Emitted by the one writer of a chat's participants
 * (`a2a/conversation/participants.ts`) after a write, and turned by the gateway
 * into `session.participants.changed { sessionKey }` for the connections
 * subscribed to that session's messages (`server.impl.ts`), so an open chat
 * reads `session.participants.get` again instead of polling it. It carries the
 * key and nothing else: who they are is the RPC's answer, read with the
 * reader's own scope.
 *
 * The same shape as `transcript-events.ts`: a set of listeners, and a listener
 * that throws never stops the others or the writer.
 */

export type SessionParticipantsChange = { sessionKey: string };

type SessionParticipantsListener = (change: SessionParticipantsChange) => void;

const SESSION_PARTICIPANTS_LISTENERS = new Set<SessionParticipantsListener>();

export function onSessionParticipantsChanged(listener: SessionParticipantsListener): () => void {
  SESSION_PARTICIPANTS_LISTENERS.add(listener);
  return () => {
    SESSION_PARTICIPANTS_LISTENERS.delete(listener);
  };
}

export function emitSessionParticipantsChanged(change: SessionParticipantsChange): void {
  const sessionKey = change.sessionKey.trim();
  if (!sessionKey) {
    return;
  }
  for (const listener of SESSION_PARTICIPANTS_LISTENERS) {
    try {
      listener({ sessionKey });
    } catch {
      /* ignore */
    }
  }
}
