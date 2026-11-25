/**
 * The turn-start id a run stamps on the user-role messages it persists, and the pure reads of it
 * (`sessions/turn-start-transcript.ts` says why). No IO here, so the transcript writer imports only this.
 */

/** The field a persisted user-role message carries its run's turn-start id in. */
export const TURN_START_MESSAGE_FIELD = "playerOneTurnStart";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Pure. A user-role message with the run's turn-start id on it, over any it carried; any other message as it is. */
export function stampTurnStartOnUserMessage<T>(message: T, turnStartId: string | undefined): T {
  const record = asRecord(message);
  const id = turnStartId?.trim();
  if (!record || record.role !== "user" || !id) {
    return message;
  }
  return { ...record, [TURN_START_MESSAGE_FIELD]: id } as T;
}

/**
 * Pure. The turn-start id of the latest user-role message in a transcript's text that carries one, reading from the
 * end. Lines that do not parse, entries that are not messages, and messages with no id are passed over.
 */
export function latestTurnStartIdOfTranscriptText(text: string): string | undefined {
  const lines = text.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const entry = asRecord(parsed);
    const message = asRecord(entry?.message);
    if (entry?.type !== "message" || message?.role !== "user") {
      continue;
    }
    const id = message[TURN_START_MESSAGE_FIELD];
    if (typeof id === "string" && id.trim()) {
      return id.trim();
    }
  }
  return undefined;
}

/** Pure. The turn-start id a row's `lastTurnStart` records for its current transcript, or undefined. */
export function turnStartIdOfSessionRow(entry: Record<string, unknown> | undefined): string | undefined {
  const stored = asRecord(entry?.lastTurnStart);
  if (!stored || stored.sessionId !== entry?.sessionId) {
    return undefined;
  }
  return typeof stored.turnStartId === "string" && stored.turnStartId.trim() ? stored.turnStartId.trim() : undefined;
}
