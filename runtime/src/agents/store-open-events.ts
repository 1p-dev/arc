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
// notice writer is runtime-side, so they publish here and the gateway subscribes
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

/**
 * A store whose recorded schema version is not one this build knows how to read.
 *
 * Distinct from a failed open, and deliberately not folded into it: a store that
 * cannot be opened is NOT being used, and the gateway serves from a fallback the
 * failure notice names. This store IS opened and IS being read -- every forward
 * migration block simply skipped, because they are all `current < N` and the
 * recorded version is not below any of them. Telling the operator it fell back
 * would be false about the one thing they can see.
 *
 * `readable: false` covers the case where the recorded value is not a number at
 * all. `Number(JSON.parse(...))` yields NaN there, and `NaN < N` is false, so a
 * corrupt version skips every block in exactly the same silence as a newer one.
 * The two are different facts and the notice must not guess between them.
 */
export type StoreSchemaUnknownEvent = {
  store: "providers" | "routing";
  /** Verbatim as stored, so a corrupt value can be shown rather than described. */
  recorded: string | null;
  expected: number;
  readable: boolean;
};

type SchemaListener = (event: StoreSchemaUnknownEvent) => void;

const schemaListeners = new Set<SchemaListener>();

export function onStoreSchemaUnknown(listener: SchemaListener): () => void {
  schemaListeners.add(listener);
  return () => {
    schemaListeners.delete(listener);
  };
}

/** Publish an unreadable schema version. Never throws: booting comes first. */
export function emitStoreSchemaUnknown(event: StoreSchemaUnknownEvent): void {
  for (const listener of schemaListeners) {
    try {
      listener(event);
    } catch {
      // A subscriber's failure is its own problem; the store keeps going.
    }
  }
}

/** Test seam: drop every schema subscriber. */
export function resetStoreSchemaUnknownListenersForTest(): void {
  schemaListeners.clear();
}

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
