/**
 * How a compaction that did not happen says WHY.
 *
 * pi's `session.compact()` has one way of hearing "do not compact this": the
 * `session_before_compact` extension returns `{ cancel: true }`, and pi throws
 * `Error("Compaction cancelled")`. That sentence is the same whether the
 * safeguard refused a structurally impossible cut, found no API key, or caught
 * a summariser failure -- and it is the same sentence pi throws when something
 * really did cancel the compaction.
 *
 * The runner used to read the outcome back out of that text
 * (`description.includes("cancel")`), so every refusal was recorded as
 * `cancelled` and reported to the person as "⚙️ Compaction failed: Compaction
 * cancelled" -- a failure line for a compaction nobody cancelled and nothing
 * broke. Found on mai 2026-09-16 on a transcript built with
 * `chat.appendMessage`: requested -> running -> cancelled in 430 ms.
 *
 * So the safeguard states its outcome here, on its way out, and the runner
 * reads it instead of guessing. The channel is a single slot stamped with the
 * operation id: one compaction runs per session lock, the runner takes the slot
 * in the same turn the throw reaches it, and a slot stamped with a different
 * operation is never taken.
 */

import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

/** What the compactor decided, in the compactor's own words. */
export type CompactionRefusal = {
  /** The operation the refusal belongs to, when the safeguard knew it. */
  operationId?: string;
  /**
   * `skipped` -- declined on purpose, history intact, nothing is wrong.
   * `failed` -- the compaction was attempted and broke.
   * `cancelled` -- something really did cancel it.
   */
  outcome: "skipped" | "failed" | "cancelled";
  /** Machine-readable, short, and written into the durable lifecycle entry. */
  reason: string;
};

type RefusalSlot = { current?: CompactionRefusal };

const slot = resolveGlobalSingleton<RefusalSlot>(Symbol.for("player-one.compaction.refusal.slot"), () => ({}));

export function recordCompactionRefusal(refusal: CompactionRefusal): void {
  slot.current = refusal;
}

/**
 * Read and clear the refusal for `operationId`. A refusal stamped with another
 * operation stays where it is: it belongs to a compaction that is not this one.
 */
export function takeCompactionRefusal(operationId?: string): CompactionRefusal | undefined {
  const current = slot.current;
  if (!current) {
    return undefined;
  }
  if (current.operationId !== undefined && operationId !== undefined && current.operationId !== operationId) {
    return undefined;
  }
  slot.current = undefined;
  return current;
}

export function clearCompactionRefusalForTests(): void {
  slot.current = undefined;
}

export type CompactionTerminalOutcome =
  | { state: "cancelled"; reason?: undefined }
  | { state: "failed"; reason?: string }
  | { state: "skipped"; reason: string };

/** pi's one sentence for "the extension said no" and for "something aborted me". */
const PI_COMPACTION_CANCELLED = "compaction cancelled";
/** pi refuses a session with nothing worth summarising before the extension runs. */
const PI_NOTHING_TO_COMPACT = "nothing to compact";

const DECLINED_WITHOUT_A_REASON = "compaction declined; history preserved";

/**
 * The terminal state of a compaction that threw, decided by the OUTCOME.
 *
 * `cancelled` only when something actually cancelled it: the caller's abort
 * signal, or the safety timeout's cancel hook having fired. Everything the
 * compactor declined is `skipped` and carries its reason; what the compactor
 * saw break is `failed` and carries what broke, because pi's own sentence for
 * it is "Compaction cancelled" and that is the one thing it was not.
 */
export function resolveCompactionTerminalOutcome(params: {
  error: unknown;
  /** The caller's signal is aborted, or our own cancel hook ran. */
  cancelRequested: boolean;
  refusal?: CompactionRefusal;
}): CompactionTerminalOutcome {
  if (params.cancelRequested) {
    return { state: "cancelled" };
  }
  const refusal = params.refusal;
  if (refusal) {
    return refusal.outcome === "cancelled"
      ? { state: "cancelled" }
      : { state: refusal.outcome, reason: refusal.reason };
  }
  const description = (
    params.error instanceof Error ? params.error.message : typeof params.error === "string" ? params.error : ""
  ).toLowerCase();
  if (description.includes(PI_NOTHING_TO_COMPACT)) {
    return { state: "skipped", reason: "nothing to compact" };
  }
  if (description.includes(PI_COMPACTION_CANCELLED)) {
    // Nothing cancelled this run, so the only other thing that produces the
    // sentence is a refusal whose reason never reached the slot.
    return { state: "skipped", reason: DECLINED_WITHOUT_A_REASON };
  }
  return { state: "failed" };
}
