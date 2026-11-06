/**
 * Keys that transcripts written before the rename to Player One carry, read
 * beside the current ones and never written (operator ruling 45,
 * private-repo/1p/plans/rename-player-one/PLAN.md). The UI reads two of them on messages
 * that reach it raw. They come from runtime/src/canon/legacy-names.ts, which
 * imports nothing, so the UI image copies that one file (Dockerfile.ui).
 */
import { LEGACY_TRANSCRIPT_KEYS as CANON_LEGACY_TRANSCRIPT_KEYS } from "../../../runtime/src/canon/legacy-names.js";

export const LEGACY_TRANSCRIPT_KEYS = {
  /** A typed system entry's metadata, read beside `playerOneSystem`. */
  system: CANON_LEGACY_TRANSCRIPT_KEYS.system,
  /** The mark on a persisted abort partial, read beside `playerOneAbort`. */
  abort: CANON_LEGACY_TRANSCRIPT_KEYS.abort,
} as const;
