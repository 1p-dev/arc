/**
 * Update gate: the public surface.
 *
 * The gate owns update-db.json, the single-run walkthrough lock, the canonical
 * walkthrough session per release, and the per-turn directive that sends main
 * into the `main-update` skill. Release notes are content and are NOT owned
 * here: every entry point that needs them takes `shippedUpdatesDir` from the
 * caller that knows where the content shipped (see shipped-notes.ts for why
 * finding them by adjacency was unsafe).
 */

export { UPDATE_DB_FILENAME, updateDbPath, seedUpdateDbIfMissing } from "./db.js";
export {
  beginUpdateWalkthrough,
  isUpdateLockForVersion,
  isUpdateLockFresh,
  refreshUpdateLockIfMine,
  UPDATE_LOCK_STALE_MS,
} from "./lock.js";
export { compareSemver } from "./semver.js";
export { listPendingUpdateVersions, VERSION_UPDATES_DIRNAME } from "./shipped-notes.js";
export {
  ensureWalkthroughSessionKey,
  isWalkthroughSessionForVersion,
} from "./walkthrough-session.js";
export {
  buildMainUpdateDirective,
  checkUpdateGate,
  clearUpdateGate,
  prepareForUpdate,
  readUpdateStatus,
  skipUpdateGate,
} from "./gate.js";
export type {
  BeginUpdateResult,
  ClearUpdateGateParams,
  ClearUpdateGateResult,
  UpdateCompletionOutcome,
  UpdateDb,
  UpdateGateLogger,
  UpdateGateResult,
  UpdateWalkthroughLock,
  UpdateWalkthroughSession,
} from "./types.js";
