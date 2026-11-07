/**
 * The press as the user entry records it (private-repo/1p/plans/ui-cards/, seam S5):
 * `uiResponse = { uiId, round, revision, action, changed? }` on the persisted message,
 * read on the wire as `__playerOne.uiResponse`, exactly as `clientMessageId`
 * travels. The renderer derives the answered state from this and from
 * `ui.cards.get`, and the two must agree: both come from the same accepted
 * press. No imports, so the runner, the steer path and the wire projections
 * can all read it without loading the cards runtime.
 */

export type UiResponseStamp = {
  uiId: string;
  round: number;
  revision: number;
  action: string;
  /**
   * The press's values differ from what the card drew in one of its input fields, read when the press was taken: once
   * the answer lands its values are the card's data, so the answer row cannot tell afterwards. The row then names the
   * button by its `changedLabel` ("Review changes"). Absent when nothing changed.
   */
  changed?: true;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function normalizeUiResponseStamp(value: unknown): UiResponseStamp | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const { uiId, round, revision, action } = value;
  if (typeof uiId !== "string" || !uiId.trim() || typeof action !== "string" || !action.trim()) {
    return undefined;
  }
  if (!Number.isInteger(round) || !Number.isInteger(revision)) {
    return undefined;
  }
  return {
    uiId: uiId.trim(),
    round: round as number,
    revision: revision as number,
    action: action.trim(),
    ...(value.changed === true ? { changed: true as const } : {}),
  };
}

/** The stamp on a persisted user message (top level) or on a wire message (`__playerOne.uiResponse`). */
export function readUiResponseStamp(record: unknown): UiResponseStamp | undefined {
  if (!isPlainObject(record)) {
    return undefined;
  }
  const direct = normalizeUiResponseStamp(record.uiResponse);
  if (direct) {
    return direct;
  }
  const wire = record.__playerOne;
  return isPlainObject(wire) ? normalizeUiResponseStamp(wire.uiResponse) : undefined;
}

/** Add the press to the persisted copy of a user message; never overwrite one already there. */
export function applyUiResponseStampToUserMessage<T>(message: T, stamp: UiResponseStamp | undefined): T {
  const normalized = normalizeUiResponseStamp(stamp);
  if (!normalized || !isPlainObject(message) || message.role !== "user") {
    return message;
  }
  if (readUiResponseStamp(message)) {
    return message;
  }
  return { ...message, uiResponse: normalized } as T;
}
