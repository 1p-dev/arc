import fs from "node:fs";
import { readClientMessageId } from "../sessions/client-message-id.js";
import { onSessionTranscriptMutation, type SessionTranscriptMutation } from "../sessions/transcript-mutations.js";
import { readDisplayedMidTurnText, readMidTurnClientMessageId } from "../sessions/transcript-records.js";
import { answerData } from "./build.js";
import { parseUiResponseMarkers } from "./compose.js";
import type { UiInstancesStore } from "./store.js";

/**
 * Where `pending` becomes `answered` (seam S5): the transcript's own append
 * certificates. Every entry pi or the gateway writes publishes one with the
 * entry's id and the exact bytes it added. When a card on that transcript is
 * pending, the watcher reads those bytes, and if the entry carries the
 * press's key as its `clientMessageId` (the runtime stamps it from the
 * connection, never from the text), the card is answered by that entry.
 *
 * The answer's values go into the card's data model on the same move, read
 * from the marker the server composed into that entry (`build.ts`
 * `answerData`), which is what the rebuild reads too: a reload, a second tab
 * and `ui.cards.get` then show what was chosen, and a press whose turn never
 * landed leaves the data model as the agent set it.
 *
 * A dismiss and a reopen move the card at the door; their row landing ends
 * their time in flight, which is what a rebuild before then keeps the card
 * moved for (`store.replaceSession`).
 *
 * The same stream says when the transcript was rewritten (rewind, reset,
 * truncation, a replaced file): the rows for that transcript are marked stale
 * and rebuilt on the next read. A cut that only takes back the runtime's own
 * pause line (`undoesOwnAppend`, before a compaction or a model switch in a
 * turn) leaves them current: no card comes from that line, and a rebuild reads
 * the whole chat.
 */

export type AppendedEntryReader = (path: string, byteStart: number, byteEnd: number) => Record<string, unknown> | null;

export const readAppendedEntryFromDisk: AppendedEntryReader = (path, byteStart, byteEnd) => {
  const length = byteEnd - byteStart;
  if (length <= 0 || length > 64 * 1024 * 1024) {
    return null;
  }
  let handle: number | undefined;
  try {
    handle = fs.openSync(path, "r");
    const buffer = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const count = fs.readSync(handle, buffer, read, length - read, byteStart + read);
      if (count === 0) {
        break;
      }
      read += count;
    }
    const parsed = JSON.parse(buffer.subarray(0, read).toString("utf8").trim()) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    if (handle !== undefined) {
      fs.closeSync(handle);
    }
  }
};

export function entryClientMessageId(entry: Record<string, unknown>): string | undefined {
  return readClientMessageId(entry.message) ?? readMidTurnClientMessageId(entry);
}

/** The text an answering entry carries: a user message's text, or a drained steer's display text. */
export function entryAnswerText(entry: Record<string, unknown>): string {
  const message = entry.message;
  if (message && typeof message === "object" && !Array.isArray(message)) {
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") {
      return content;
    }
    if (Array.isArray(content)) {
      return content
        .filter((block) => block && typeof block === "object" && (block as { type?: unknown }).type === "text")
        .map((block) => (block as { text?: unknown }).text)
        .filter((text): text is string => typeof text === "string")
        .join("\n");
    }
    return "";
  }
  return readDisplayedMidTurnText(entry) ?? "";
}

export function createUiCardsTranscriptWatch(params: { store: UiInstancesStore; readEntry?: AppendedEntryReader }): {
  onMutation: (mutation: SessionTranscriptMutation) => void;
} {
  const readEntry = params.readEntry ?? readAppendedEntryFromDisk;
  return {
    onMutation(mutation) {
      if (mutation.kind === "invalidate" && mutation.undoesOwnAppend) {
        return;
      }
      if (mutation.kind === "invalidate" || mutation.kind === "entry_remap") {
        params.store.markStaleByTranscript(mutation.path);
        return;
      }
      const pending = params.store.pendingByTranscript(mutation.path);
      const inFlight = params.store.inFlightByTranscript(mutation.path);
      if (pending.length === 0 && inFlight.length === 0) {
        return;
      }
      const entry = readEntry(mutation.path, mutation.byteStart, mutation.byteEnd);
      if (!entry) {
        return;
      }
      const clientMessageId = entryClientMessageId(entry);
      if (!clientMessageId) {
        return;
      }
      for (const press of pending) {
        if (press.pressKey !== clientMessageId) {
          continue;
        }
        const card = params.store.get(press.uiId);
        if (!card) {
          continue;
        }
        const own = parseUiResponseMarkers(entryAnswerText(entry)).find(
          (marker) =>
            marker.uiId === card.uiId && marker.body.round === card.round && marker.body.revision === card.revision,
        );
        const values = own?.body.values;
        params.store.transition(press.uiId, "pending", "answered", {
          answeredEntryId: mutation.entryId,
          pendingSince: null,
          ...(values ? { data: answerData(card.data, values) } : {}),
        });
      }
      // A dismiss or a reopen was applied at the door; its row landing only
      // ends its time in flight.
      for (const press of inFlight) {
        if (press.pressKey === clientMessageId) {
          params.store.settleInFlight(press.uiId, press.pressKey);
        }
      }
    },
  };
}

let installed: (() => void) | null = null;

/** Subscribe once per process. A repeat is a no-op; the returned function unsubscribes. */
export function ensureUiCardsTranscriptWatch(store: UiInstancesStore, readEntry?: AppendedEntryReader): () => void {
  if (installed) {
    return installed;
  }
  const watch = createUiCardsTranscriptWatch({ store, readEntry });
  const stop = onSessionTranscriptMutation((mutation) => watch.onMutation(mutation));
  installed = () => {
    stop();
    installed = null;
  };
  return installed;
}
