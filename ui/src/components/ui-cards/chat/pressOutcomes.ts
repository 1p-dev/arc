/**
 * How a refused card press reaches the card (private-repo/1p/plans/ui-cards/details/build-seams.md S5).
 *
 * The press travels through `useChatSync.sendMessage` like typed text, and the
 * hook's queue is deliberately opaque to the sender. A press is different from
 * text in one way: a refusal (stale revision, closed card, undeclared action)
 * is final, so nothing is parked for retry; the card shows the reason and the
 * person presses again. The hook reports here by the envelope's idempotency
 * key, which the card chose, and the card listens for it. Nothing is imported:
 * this file sits in the entry graph beside the hook.
 */
/** The door's refusal reasons (runtime/src/ui-cards/accept.ts), as `error.details.reason`. */
export type PressRefusalCode =
  | "unavailable"
  | "invalid_request"
  | "not_operator"
  | "unknown_card"
  | "wrong_session"
  | "unknown_action"
  | "invalid_values"
  | "stale_round"
  | "stale_revision"
  | "not_open"
  | "not_answered"
  | "rate_limited";

export type PressOutcome = { ok: true } | { ok: false; reason: string; code?: PressRefusalCode };

const listeners = new Map<string, Set<(outcome: PressOutcome) => void>>();

export function subscribePressOutcome(idempotencyKey: string, listener: (outcome: PressOutcome) => void): () => void {
  let set = listeners.get(idempotencyKey);
  if (!set) {
    set = new Set();
    listeners.set(idempotencyKey, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(idempotencyKey);
  };
}

export function reportPressOutcome(idempotencyKey: string, outcome: PressOutcome): void {
  for (const listener of listeners.get(idempotencyKey) ?? []) listener(outcome);
}

/** The server's sentence as the card shows it, or one of ours when the error carries none. */
export function pressRefusalReason(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error;
  if (error && typeof error === "object") {
    const e = error as { message?: unknown };
    if (typeof e.message === "string" && e.message.trim()) return e.message;
  }
  return "The card did not accept this answer. Try again.";
}

/** The chat put no answer in and shows the reason itself. */
export const PRESS_REFUSED_BY_CHAT = "Your answer was not sent. The chat says why.";
export const PRESS_IN_READ_ONLY_CHAT = "This chat is read-only, so your answer was not sent.";

/**
 * Why a press never got an answer from the runtime, from what the chat's send threw, in the card's words. `unsure`: it
 * was on its way, and may have arrived.
 */
export function pressFailure(error: unknown): { reason: string; unsure: boolean } {
  const cause = (error as { cause?: unknown } | null)?.cause ?? error;
  const noAnswer = (cause as { reason?: unknown } | null)?.reason;
  if (noAnswer === "not_connected") return { reason: "Not connected, so your answer was not sent. Try again in a moment.", unsure: false };
  if (noAnswer === "connection_lost" || noAnswer === "timeout") {
    return { reason: "Your answer may not have arrived. If this card stays open, send it again.", unsure: true };
  }
  // The runtime's own refusal, which has its sentence.
  if (cause && typeof cause === "object" && !(cause instanceof Error)) return { reason: pressRefusalReason(cause), unsure: false };
  return { reason: "Your answer was not sent. Try again.", unsure: false };
}

/** The door's reason code, when the error carries one. */
export function pressRefusalCode(error: unknown): PressRefusalCode | undefined {
  const reason = (error as { details?: { reason?: unknown } } | null)?.details?.reason;
  return typeof reason === "string" ? (reason as PressRefusalCode) : undefined;
}
