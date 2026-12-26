/**
 * Whether the turn now running in a harness session is the operator's own (origin `operator`, not passed on), read
 * through a slot the turn-origin module (`harness-turn-origin.ts`) fills when it loads, so the start route can ask it
 * without importing that module's graph. Unbound, or with no turn held, the answer is no: a sentence meant only for the
 * operator (a sign-in's addresses, say) is never shown to a turn that cannot be shown to be theirs. Imports nothing.
 */

let reader: ((sessionKey: string) => boolean) | undefined;

/** Binds the reader, and answers its unbinding. */
export function bindOperatorTurnReader(next: (sessionKey: string) => boolean): () => void {
  reader = next;
  return () => {
    if (reader === next) {
      reader = undefined;
    }
  };
}

/** True only when the session's current turn is shown to be the operator's own. Never throws. */
export function sessionTurnIsOperator(sessionKey: string): boolean {
  try {
    return reader?.(sessionKey) === true;
  } catch {
    return false;
  }
}
