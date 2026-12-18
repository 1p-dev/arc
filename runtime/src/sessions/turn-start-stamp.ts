/**
 * The turn-start id a run stamps on the user-role messages, assistant-role messages, and steered custom messages it
 * persists, and the pure reads of it (`sessions/turn-start-transcript.ts` says why). Tool results are never stamped
 * and never read. No IO here, so the transcript writer imports only this.
 */

/** The field a persisted turn-scoped entry carries its run's turn-start id in. */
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
 * Pure. A user-role or assistant-role message with the run's runtime-minted turn-start id on it, over any it carried.
 * When `turnStartId` is absent, any pre-existing turn-start field on a user or assistant message is stripped so only
 * the runtime's own id for a recorded turn ever reaches disk. Tool results and any other roles are left untouched.
 */
export function stampTurnStartOnMessage<T>(message: T, turnStartId: string | undefined): T {
  const record = asRecord(message);
  if (!record || (record.role !== "user" && record.role !== "assistant")) {
    return message;
  }
  const id = turnStartId?.trim();
  if (!id) {
    if (!(TURN_START_MESSAGE_FIELD in record)) {
      return message;
    }
    const { [TURN_START_MESSAGE_FIELD]: _dropped, ...rest } = record;
    return rest as T;
  }
  return { ...record, [TURN_START_MESSAGE_FIELD]: id } as T;
}

/**
 * Pure. Steered custom-message details carrying the run's runtime-minted turn-start id, over any it carried.
 * When `turnStartId` is absent, any pre-existing turn-start field is stripped. Non-object non-nullish details are left
 * untouched.
 */
export function stampTurnStartOnCustomMessageDetails(details: unknown, turnStartId: string | undefined): unknown {
  const id = turnStartId?.trim();
  if (!id) {
    const record = asRecord(details);
    if (!record || !(TURN_START_MESSAGE_FIELD in record)) {
      return details;
    }
    const { [TURN_START_MESSAGE_FIELD]: _dropped, ...rest } = record;
    return rest;
  }
  if (details === undefined || details === null) {
    return { [TURN_START_MESSAGE_FIELD]: id };
  }
  const record = asRecord(details);
  if (!record) {
    return details;
  }
  return { ...record, [TURN_START_MESSAGE_FIELD]: id };
}

/**
 * Pure. The turn-start id of the latest stamped user message, assistant message, or custom_message entry in a
 * transcript's text, reading from the end. Tool results, lines that do not parse, other entry types, and unstamped
 * entries are passed over.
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
    if (entry?.type === "message") {
      const message = asRecord(entry.message);
      if (message?.role !== "user" && message?.role !== "assistant") {
        continue;
      }
      const id = message[TURN_START_MESSAGE_FIELD];
      if (typeof id === "string" && id.trim()) {
        return id.trim();
      }
    } else if (entry?.type === "custom_message") {
      const details = asRecord(entry.details);
      const id = details?.[TURN_START_MESSAGE_FIELD];
      if (typeof id === "string" && id.trim()) {
        return id.trim();
      }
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
