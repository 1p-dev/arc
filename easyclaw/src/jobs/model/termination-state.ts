/**
 * What a cancellation call can honestly say about the work it was stopping.
 *
 * Stopping a coordinator or a worker is a *request*. The signal goes out as an
 * interrupt or a queued turn, and the agent on the other end decides when it
 * acts on it -- a worker mid-tool-call notices when that call returns, not
 * when we send. Nothing in the platform then watches the target to see whether
 * it actually stopped, so no caller may be told termination is confirmed.
 *
 * This replaces `killConfirmed`, a hardcoded `false` in both cancellation
 * tools (#390). The name promised a check the platform never performed, and
 * because the literal could not vary, nothing downstream could distinguish
 * "stop sent" from "stop went nowhere" -- which is the distinction a caller
 * deciding whether it is safe to resume or re-dispatch actually needs.
 */
export type TerminationState =
  /** The stop signal was delivered. The target decides when it acts on it. */
  | "requested"
  /**
   * The target was observed to have stopped.
   *
   * Nothing reports this yet, and reaching it needs a real observation -- the
   * worker ledger reaching a terminal state on its own, or an acknowledgement
   * from the target -- not an assumption that delivery implies death. It is
   * named here so that observation has somewhere to land, and so a reader can
   * see that today's answer is deliberately never this.
   */
  | "confirmed"
  /** No stop signal reached anything. The target is unaware it was cancelled. */
  | "failed";

/**
 * Derive the reportable state from the per-target stop receipts.
 *
 * Every entry is one delivery attempt: an `error` means that target was never
 * told. All of them failing is materially different from some of them landing,
 * and is the case a caller must not read as "stopped".
 */
export function terminationStateFromStops(
  stops: ReadonlyArray<{ error?: string }>,
): TerminationState {
  if (stops.length === 0) {
    // Nothing was running to stop. The job's own state is still cancelled;
    // there was simply no target to signal.
    return "requested";
  }
  return stops.every((stop) => stop.error !== undefined) ? "failed" : "requested";
}
