import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import type { AuthProfileCredential, ResolvedOAuthCredential } from "./types.js";

export type AuthProfileCredentialUpdate = {
  revision: number;
  profileId: string;
  provider: string;
  credential: Readonly<ResolvedOAuthCredential>; // secret-scan-ok: in-process runtime event
  storedCredential: Readonly<AuthProfileCredential>; // secret-scan-ok: credential shape only
};

type RuntimeCredentialSubscriber = {
  storeIdentity: string;
  provider: string;
  profileIds: ReadonlySet<string>;
  onUpdate: (update: AuthProfileCredentialUpdate) => void;
};

type RuntimeCredentialUpdateState = {
  nextRevision: number;
  subscribers: Set<RuntimeCredentialSubscriber>;
};

const RUNTIME_CREDENTIAL_UPDATE_STATE_KEY = Symbol.for("player-one.authProfileRuntimeCredentialUpdates");

const state = resolveGlobalSingleton<RuntimeCredentialUpdateState>(RUNTIME_CREDENTIAL_UPDATE_STATE_KEY, () => ({
  nextRevision: 1,
  subscribers: new Set(),
}));

export function subscribeToAuthProfileCredentialUpdates(params: {
  storeIdentity: string;
  provider: string;
  profileIds: Iterable<string>;
  onUpdate: (update: AuthProfileCredentialUpdate) => void;
}): () => void {
  const profileIds = new Set([...params.profileIds].map((profileId) => profileId.trim()).filter(Boolean));
  if (profileIds.size === 0) {
    return () => undefined;
  }
  const subscriber: RuntimeCredentialSubscriber = {
    storeIdentity: params.storeIdentity,
    provider: normalizeProviderIdForAuth(params.provider),
    profileIds,
    onUpdate: params.onUpdate,
  };
  state.subscribers.add(subscriber);
  let subscribed = true;
  return () => {
    if (!subscribed) {
      return;
    }
    subscribed = false;
    state.subscribers.delete(subscriber);
  };
}

export function publishAuthProfileCredentialUpdate(params: {
  storeIdentity: string;
  profileId: string;
  credential: ResolvedOAuthCredential; // secret-scan-ok: in-process runtime event
  storedCredential: AuthProfileCredential; // secret-scan-ok: credential shape only
}): { revision: number; matched: number; updated: number; failed: number } {
  const revision = state.nextRevision++;
  let provider: string;
  let update: AuthProfileCredentialUpdate;
  try {
    provider = normalizeProviderIdForAuth(params.credential.provider);
    update = {
      revision,
      profileId: params.profileId,
      provider: params.credential.provider,
      credential: structuredClone(params.credential), // secret-scan-ok: in-process clone
      storedCredential: structuredClone(params.storedCredential), // secret-scan-ok: in-process clone
    };
  } catch {
    // The canonical credential is already durable by the time callers publish.
    // Notification preparation must never turn that successful write into a
    // reported refresh failure that might spend a one-time refresh token again.
    return { revision, matched: 0, updated: 0, failed: 1 };
  }
  let matched = 0;
  let updated = 0;
  let failed = 0;

  // oxlint-disable-next-line unicorn/no-useless-spread -- a snapshot: `onUpdate` can unsubscribe while the loop runs.
  for (const subscriber of [...state.subscribers]) {
    if (
      subscriber.storeIdentity !== params.storeIdentity ||
      subscriber.provider !== provider ||
      !subscriber.profileIds.has(params.profileId)
    ) {
      continue;
    }
    matched += 1;
    try {
      subscriber.onUpdate(update);
      updated += 1;
    } catch {
      // The canonical credential is already durable. Isolate stale or broken
      // run listeners so one cannot block other runs or fail the refresh.
      failed += 1;
    }
  }

  return { revision, matched, updated, failed };
}

export const __testing = {
  reset(): void {
    state.nextRevision = 1;
    state.subscribers.clear();
  },
};
