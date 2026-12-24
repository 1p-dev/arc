const CONTINUATION_REFUSED = Symbol.for("player-one.turn-continuation-refused");

/**
 * The turn itself could not be continued: the request built from its transcript
 * holds nothing to act on. No provider was asked, so no account is at fault and
 * another account of the same model would do no better. Another provider's
 * request is built differently, so the next model is still tried.
 */
export class TurnContinuationError extends Error {
  readonly [CONTINUATION_REFUSED] = true;
}

/** Read by its mark, not `instanceof`: the walk and the runner can hold different copies of this module. */
export function isTurnContinuationError(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as Record<symbol, unknown>)[CONTINUATION_REFUSED] === true
  );
}
