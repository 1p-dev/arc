/**
 * Keys that transcripts written before the rename to Player One carry, read
 * beside the current ones and never written (operator ruling 45,
 * planning/rename-player-one/PLAN.md). The runtime owns them in
 * runtime/src/canon/legacy-names.ts (`LEGACY_TRANSCRIPT_KEYS`); the UI cannot
 * import it, so this copy is pinned to it by
 * runtime/src/canon/legacy-names.ui-parity.test.ts.
 */
export const LEGACY_TRANSCRIPT_KEYS = {
  /** A typed system entry's metadata, read beside `playerOneSystem`. */
  system: "openclawSystem",
  /** The mark on a persisted abort partial, read beside `playerOneAbort`. */
  abort: "openclawAbort",
} as const;
