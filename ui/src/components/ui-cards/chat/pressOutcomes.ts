/**
 * How a refused card press reaches the card (planning/ui-cards/BUILD.md S5).
 *
 * The press travels through `useChatSync.sendMessage` like typed text, and the
 * hook's queue is deliberately opaque to the sender. A press is different from
 * text in one way: a refusal (stale revision, closed card, undeclared action)
 * is final, so nothing is parked for retry; the card shows the reason and the
 * person presses again. The hook reports here by the envelope's idempotency
 * key, which the card chose, and the card listens for it. Nothing is imported:
 * this file sits in the entry graph beside the hook.
 */
export type PressOutcome = { ok: true } | { ok: false; reason: string };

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

/** The server's reason as the card shows it, or one sentence when the error carries none. */
export function pressRefusalReason(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error;
  if (error && typeof error === "object") {
    const e = error as { message?: unknown; reason?: unknown; hint?: unknown };
    for (const candidate of [e.reason, e.message, e.hint]) {
      if (typeof candidate === "string" && candidate.trim()) return candidate;
    }
  }
  return "The card did not accept this answer. Try again.";
}
