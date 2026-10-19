import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { authProfileDisplayName, readStoredAccounts } from "./accounts.js";
import type { AuthProfileStore, OAuthRefreshFailureState } from "./types.js";

/**
 * Operator ruling (#14, 2026-10-19): a transient refresh failure keeps being
 * retried on the hourly backoff, but once a credential has failed transiently
 * for a day the operator is told, once for that run of failures, so a login
 * that is dead without the provider saying so does not sit unnoticed. A
 * success or a new credential starts a new run (computeOAuthRefreshFailureState
 * owns the bookkeeping; this module decides and announces).
 */
export const OAUTH_TRANSIENT_STREAK_NOTICE_AFTER_MS = 24 * 60 * 60 * 1000;

/** Exported so a log sweep or a test matches the line exactly. */
export const OAUTH_TRANSIENT_STREAK_EVENT = "oauth-refresh-failing-for-a-day";

export interface OAuthTransientStreakEvent {
  provider: string;
  profileId: string;
  /** Operator-facing account label: their custom name, else the sign-in email. */
  accountLabel?: string;
  /** SHA-256 fingerprint of the refresh credential; never the credential. */
  credentialHash: string;
  /** When this run of failures began. */
  failingSinceMs: number;
  attemptCount: number;
  atMs: number;
}

/**
 * Pure: whether the transient state about to be persisted at `now` is the
 * first one at least a day into its run with no notice sent yet.
 */
export function isTransientStreakNoticeDue(params: {
  kind: OAuthRefreshFailureState["kind"];
  firstFailedAt: number;
  transientNoticeAt: number | undefined;
  now: number;
}): boolean {
  return (
    params.kind === "transient" &&
    params.transientNoticeAt === undefined &&
    Number.isFinite(params.firstFailedAt) &&
    Number.isFinite(params.now) &&
    params.now - params.firstFailedAt >= OAUTH_TRANSIENT_STREAK_NOTICE_AFTER_MS
  );
}

type Subscriber = (event: OAuthTransientStreakEvent) => void;

const log = createSubsystemLogger("agents/auth");

const sharedState = resolveGlobalSingleton(Symbol.for("player-one.oauthTransientStreakState"), () => ({
  subscribers: new Set<Subscriber>(),
  /**
   * Runs announced by this process (`profileId:credentialHash:firstFailedAt`),
   * so a retried store write cannot announce one run twice. The durable guards
   * are the persisted transientNoticeAt and the transcript idempotency key.
   */
  announced: new Set<string>(),
}));

export function onOAuthTransientStreak(subscriber: Subscriber): () => void {
  sharedState.subscribers.add(subscriber);
  return () => {
    sharedState.subscribers.delete(subscriber);
  };
}

/**
 * Announce a persisted failure state when, and only when, this write is the
 * one that marked its run as notified. Call it beside the store assignment,
 * like announceOAuthTerminalTransition; it reads the operator's label from the
 * same store snapshot being persisted.
 */
export function announceOAuthTransientStreak(params: {
  store: AuthProfileStore;
  profileId: string;
  previous: OAuthRefreshFailureState | undefined;
  next: OAuthRefreshFailureState;
}): void {
  const { previous, next } = params;
  if (next.kind !== "transient" || next.transientNoticeAt === undefined) {
    return;
  }
  if (
    previous?.credentialHash === next.credentialHash && // secret-scan-ok: hashes only
    previous.transientNoticeAt !== undefined
  ) {
    return;
  }
  const failingSinceMs = next.firstFailedAt ?? next.failedAt;
  const onceKey = `${params.profileId}:${next.credentialHash}:${failingSinceMs}`; // secret-scan-ok: hash only
  if (sharedState.announced.has(onceKey)) {
    return;
  }
  sharedState.announced.add(onceKey);

  const credential = params.store.profiles[params.profileId]; // secret-scan-ok: shape only
  const accountLabel = authProfileDisplayName(credential) ?? readStoredAccounts(params.store)[params.profileId]?.email;
  const event: OAuthTransientStreakEvent = {
    provider: credential?.provider ?? params.profileId.split(":")[0] ?? "unknown",
    profileId: params.profileId,
    ...(accountLabel ? { accountLabel } : {}),
    credentialHash: next.credentialHash, // secret-scan-ok: hash only
    failingSinceMs,
    attemptCount: next.attemptCount,
    atMs: next.transientNoticeAt,
  };
  log.info("oauth refresh has failed transiently for a day; telling the operator", {
    evt: OAUTH_TRANSIENT_STREAK_EVENT,
    provider: event.provider,
    profileId: event.profileId,
    failingSinceMs,
    attemptCount: event.attemptCount,
  });
  for (const subscriber of sharedState.subscribers) {
    try {
      subscriber(event);
    } catch (err) {
      // A delivery failure must never affect the refresh path.
      log.warn(`oauth transient streak subscriber failed: ${String(err)}`);
    }
  }
}

export const __testing = {
  reset(): void {
    sharedState.subscribers.clear();
    sharedState.announced.clear();
  },
  /** A process restart: subscribers stay, what this process announced is forgotten. */
  forgetAnnounced(): void {
    sharedState.announced.clear();
  },
};
