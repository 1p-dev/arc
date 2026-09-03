/**
 * Update gate: the shapes persisted in update-db.json and returned to callers.
 *
 * The file is the only durable state the gate has. Every field below is either
 * written by a terminal path or self-expiring, and the docstrings say which,
 * because the failure mode that matters here is a gate that gets stuck rather
 * than one that fires twice.
 */

export type UpdateWalkthroughLock = {
  /** Session that is running the walkthrough (e.g. "agent:main:aa:<uuid>"). */
  sessionKey: string;
  /** Platform version this walkthrough actually claimed. Older persisted
   *  locks have no value and must never block or heartbeat a later release. */
  targetVersion?: string;
  /** When this session first claimed the walkthrough (ISO). */
  startedAt: string;
  /** Last activity heartbeat (ISO) -- refreshed by the holder's prompt builds. */
  lastSeenAt: string;
};

export type UpdateWalkthroughSession = {
  /** Chat that owns this release's walkthrough (e.g. "agent:main:aa:<uuid>"). */
  sessionKey: string;
  /** Platform version this session was minted for. */
  targetVersion: string;
  /** When it was minted (ISO). */
  createdAt: string;
};

export type UpdateCompletionOutcome = "complete" | "partial" | "operator-deferred";

export type UpdateDb = {
  lastVersion: string;
  updatedAt: string;
  clearedReason?: string;
  /** Terminal result of the most recent walkthrough. A partial or deferred
   *  result still advances the gate so the operator is never trapped in the
   *  reduced update site; the report and main-workspace follow-up retain the
   *  unfinished work. Older db files omit this field. */
  clearedOutcome?: UpdateCompletionOutcome;
  /**
   * In-progress walkthrough lock -- prevents two sessions from running the
   * update walkthrough concurrently (observed live: two UpdateGate tabs each
   * auto-started a full walkthrough a minute apart).
   *
   * SELF-EXPIRING BY DESIGN -- this lock must never wedge the update:
   *   - honored only while fresh (holder active within UPDATE_LOCK_STALE_MS);
   *     a quiet/dead holder simply stops being honored -- no cleanup needed.
   *   - any malformed/unparseable lock is ignored (treated as absent).
   *   - clearUpdateGate and the boot auto-clear rewrite the file without it.
   *   - every failure in the lock machinery degrades OPEN (directive fires,
   *     acquisition succeeds) -- worst case is today's double-run, never a
   *     blocked update.
   */
  inProgress?: UpdateWalkthroughLock;
  /**
   * Canonical walkthrough conversation for `targetVersion`. The UI mounts this
   * session instead of minting a fresh key per page load, so a reload drops the
   * operator back into the walkthrough they were already having.
   *
   * Scoped to a version for the same reason the lock is: a new release is a new
   * walkthrough and must not inherit the previous one's transcript. Terminal
   * writes (clear / skip / auto-clear) rebuild the entry without this field, so
   * the next release mints a fresh session by construction.
   *
   * Best-effort like the lock: a mint failure leaves it absent and the UI falls
   * back to a per-load key -- degraded, never blocked.
   */
  walkthroughSession?: UpdateWalkthroughSession;
};

export type UpdateGateResult =
  | { action: "disabled"; reason: string }
  | { action: "seeded"; lastVersion: string }
  | { action: "current"; lastVersion: string }
  | { action: "auto-cleared"; lastVersion: string; currentVersion: string; reason: string }
  | { action: "pending"; lastVersion: string; currentVersion: string; pendingVersions: string[] }
  | { action: "error"; message: string };

export type BeginUpdateResult =
  | {
      acquired: true;
      startedAt: string;
      /** none = lock was free; own = this session already held it;
       *  stale = a previous walkthrough went quiet and was taken over
       *  (VERIFY what it already applied before redoing anything);
       *  superseded = the persisted claim belonged to an earlier release;
       *  forced = operator-approved takeover of a live walkthrough. */
      tookOver: "none" | "own" | "stale" | "superseded" | "forced";
    }
  | {
      acquired: false;
      heldBySessionKey: string;
      heldForMinutes: number;
      lastActiveMinutes: number;
    };

export type ClearUpdateGateParams = {
  mainWorkspace: string;
  currentVersion: string;
  clearedReason?: string;
  outcome?: UpdateCompletionOutcome;
};

export type ClearUpdateGateResult = {
  ok: true;
  lastVersion: string;
  preservedExisting: boolean;
  outcome: UpdateCompletionOutcome;
};

/** Minimal logger shape. Callers pass the runtime's subsystem logger; the
 *  module falls back to console so a missing logger can never silence a
 *  warning that explains why the gate found nothing to do. */
export type UpdateGateLogger = {
  info: (msg: string) => void;
  warn: (msg: string) => void;
};
