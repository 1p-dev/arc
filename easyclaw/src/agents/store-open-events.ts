// A store that fails to open is a configuration the operator did not choose.
//
// `providers` and `routing` both fail open on purpose: the gateway must not
// crash-loop over a store it cannot read, so it boots on fallbacks instead --
// provider connection from `openclaw.json`, routing from the platform default
// chain. That part is right. What was wrong is that it happened in silence: one
// `log.warn` in the noisiest part of a boot that otherwise looks perfect, while
// the instance serves a configuration nobody picked (#558).
//
// The stores cannot write the notice themselves. They live under agents/ and the
// notice writer is gateway-side, so they publish here and the gateway subscribes
// -- the same shape as the terminal-credential notices, and for the same reason.

export type StoreOpenFailureEvent = {
  /** Which store could not be opened. */
  store: "providers" | "routing";
  /** The error as the store saw it: swallowed into a warn before this existed. */
  error: string;
  /**
   * Whether the store retries on its own. `routing` is reset by
   * `flushRouterCaches` and `providers` by `flushModelProviderCaches`, so both
   * recover on the next flush. Until #561 the providers reset had no caller at
   * all and this was `false` for it. The field stays, because the notice has to
   * say which, or it promises a recovery that never comes.
   */
  retries: boolean;
};

type Listener = (event: StoreOpenFailureEvent) => void;

const listeners = new Set<Listener>();

export function onStoreOpenFailure(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Publish a failed open. Never throws: a notice must not affect booting. */
export function emitStoreOpenFailure(event: StoreOpenFailureEvent): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // A subscriber's failure is its own problem; the store keeps going.
    }
  }
}

/** Test seam: drop every subscriber. */
export function resetStoreOpenFailureListenersForTest(): void {
  listeners.clear();
}
