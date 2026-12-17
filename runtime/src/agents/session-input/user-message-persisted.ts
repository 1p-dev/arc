import { readClientMessageId } from "../../sessions/client-message-id.js";
import { onSessionTranscriptUpdate } from "../../sessions/transcript-events.js";

export type PersistedUserMessage = {
  /** The session the write named; absent when the writer gave no key (never resolved here: that walks the index). */
  sessionKey?: string;
  clientMessageId: string;
};

/**
 * Listen for user messages written to any transcript that carry a delivery's client message id: the moment a queued
 * message has entered its turn. One role check and one field read per append, and nothing at all for other rows.
 */
export function onUserMessagePersisted(listener: (message: PersistedUserMessage) => void): () => void {
  return onSessionTranscriptUpdate((update) => {
    const message = update.message;
    if (!message || typeof message !== "object" || !("role" in message) || message.role !== "user") {
      return;
    }
    const clientMessageId = readClientMessageId(message);
    if (!clientMessageId) {
      return;
    }
    listener({ clientMessageId, ...(update.sessionKey ? { sessionKey: update.sessionKey } : {}) });
  });
}
