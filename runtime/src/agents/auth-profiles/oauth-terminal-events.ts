import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { authProfileDisplayName, readStoredAccounts } from "./accounts.js";
import type { AuthProfileStore, OAuthRefreshFailureState } from "./types.js";

/**
 * A provider refresh credential just became terminal: the provider rejected it,
 * automatic retries stop, and the account will read Signed out once its access
 * token runs down. #444 was experienced as exactly this happening overnight
 * with nothing telling the operator; `providers.health` and the settings UI
 * only answer when asked. This event is the single place the auth layer
 * announces the transition, so delivery (a durable main-session entry, #453)
 * subscribes here instead of re-deriving the condition from stored state.
 *
 * Only the transition is announced. Re-persisting an already terminal state
 * for the same credential, transient failures with a retryAt, and the
 * in-flight checkpoint say nothing. Subscribers live on a globalThis
 * singleton so runtime chunks share one registry (the #442 pattern), and a
 * throwing subscriber cannot affect the refresh path that emitted.
 */
export interface OAuthTerminalCredentialEvent {
  provider: string;
  profileId: string;
  /** Operator-facing account label: their custom name, else the sign-in email. */
  accountLabel?: string;
  /** SHA-256 fingerprint of the rejected refresh credential; never the credential. */
  credentialHash: string;
  code?: OAuthRefreshFailureState["code"];
  attemptCount: number;
  atMs: number;
}

type Subscriber = (event: OAuthTerminalCredentialEvent) => void;

const log = createSubsystemLogger("agents/auth");

const STATE_KEY = Symbol.for("player-one.oauthTerminalCredentialState");

const sharedState = resolveGlobalSingleton(STATE_KEY, () => ({
  subscribers: new Set<Subscriber>(),
  /**
   * Credentials announced by this process (`profileId:credentialHash`), so the
   * several persist sites and repeated failure commits cannot re-announce one
   * death. The durable guard is the transcript idempotency key downstream;
   * this only keeps the event bus quiet within a process.
   */
  announced: new Set<string>(),
}));

export function onOAuthTerminalCredential(subscriber: Subscriber): () => void {
  sharedState.subscribers.add(subscriber);
  return () => {
    sharedState.subscribers.delete(subscriber);
  };
}

/**
 * Announce a persisted failure state when, and only when, it is the moment a
 * credential became terminal. Call it beside the store assignment; it reads
 * the operator's label from the same store snapshot being persisted.
 */
export function announceOAuthTerminalTransition(params: {
  store: AuthProfileStore;
  profileId: string;
  previous: OAuthRefreshFailureState | undefined;
  next: OAuthRefreshFailureState;
  now?: number;
}): void {
  const { previous, next } = params;
  if (next.kind !== "terminal") {
    return;
  }
  // Same credential already terminal: a forced retry or a repeated failure
  // commit is not a new death. A different hash is: the operator reconnected
  // and the replacement credential died too.
  if (
    previous?.kind === "terminal" &&
    previous.credentialHash === next.credentialHash // secret-scan-ok: hashes only
  ) {
    return;
  }
  const onceKey = `${params.profileId}:${next.credentialHash}`; // secret-scan-ok: hash only
  if (sharedState.announced.has(onceKey)) {
    return;
  }
  sharedState.announced.add(onceKey);

  const credential = params.store.profiles[params.profileId]; // secret-scan-ok: shape only
  const account = readStoredAccounts(params.store)[params.profileId];
  const event: OAuthTerminalCredentialEvent = {
    provider: credential?.provider ?? params.profileId.split(":")[0] ?? "unknown",
    profileId: params.profileId,
    ...((authProfileDisplayName(credential) ?? account?.email)
      ? { accountLabel: authProfileDisplayName(credential) ?? account?.email }
      : {}),
    credentialHash: next.credentialHash, // secret-scan-ok: hash only
    ...(next.code ? { code: next.code } : {}),
    attemptCount: next.attemptCount,
    atMs: params.now ?? Date.now(),
  };
  for (const subscriber of sharedState.subscribers) {
    try {
      subscriber(event);
    } catch (err) {
      // A delivery failure must never affect the refresh path.
      log.warn(`oauth terminal credential subscriber failed: ${String(err)}`);
    }
  }
}

export const __testing = {
  reset(): void {
    sharedState.subscribers.clear();
    sharedState.announced.clear();
  },
};
