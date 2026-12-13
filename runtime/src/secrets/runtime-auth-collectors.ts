import {
  apiKeySourceForProfile,
  secretProviderForProfile,
  type AuthProfileCredential,
  type AuthProfileStore,
} from "../agents/auth-profiles.js";
import { resolveSecretInputRef } from "../config/types.secrets.js";
import { pushAssignment, pushWarning, type ResolverContext, type SecretDefaults } from "./runtime-shared.js";
import { isNonEmptyString } from "./shared.js";

type ApiKeyCredentialLike = AuthProfileCredential & {
  type: "api_key";
  key?: string;
  keyRef?: unknown;
};

type TokenCredentialLike = AuthProfileCredential & {
  type: "token";
  token?: string;
  tokenRef?: unknown;
};

function removeRuntimeAuthProfile(store: AuthProfileStore, profileId: string): void {
  delete store.profiles[profileId];
  for (const [provider, profileIds] of Object.entries(store.order ?? {})) {
    const remaining = profileIds.filter((entry) => entry !== profileId);
    if (remaining.length === 0) {
      delete store.order?.[provider];
    } else {
      store.order![provider] = remaining;
    }
  }
  if (store.order && Object.keys(store.order).length === 0) {
    store.order = undefined;
  }
  for (const [provider, current] of Object.entries(store.lastGood ?? {})) {
    if (current === profileId) {
      delete store.lastGood?.[provider];
    }
  }
  if (store.lastGood && Object.keys(store.lastGood).length === 0) {
    store.lastGood = undefined;
  }
  delete store.usageStats?.[profileId];
  if (store.usageStats && Object.keys(store.usageStats).length === 0) {
    store.usageStats = undefined;
  }
}

function collectApiKeyProfileAssignment(params: {
  store: AuthProfileStore;
  profile: ApiKeyCredentialLike;
  profileId: string;
  agentDir: string;
  defaults: SecretDefaults | undefined;
  context: ResolverContext;
}): void {
  const source = apiKeySourceForProfile(params.store, params.profileId, params.profile);
  if (source.invalidParent) {
    removeRuntimeAuthProfile(params.store, params.profileId);
    return;
  }
  const {
    explicitRef: keyRef,
    inlineRef: inlineKeyRef,
    ref: resolvedKeyRef,
  } = resolveSecretInputRef({
    value: source.value,
    refValue: source.valueRef,
    defaults: params.defaults,
  });
  if (!resolvedKeyRef) {
    if (source.fromParent && isNonEmptyString(source.value)) {
      params.profile.key = source.value;
    }
    return;
  }
  // A key that only references the environment is no connection (operator,
  // 2026-11-13): never resolved, and the profile leaves the runtime store, as
  // the store's own load drops it.
  if (resolvedKeyRef.source === "env") {
    removeRuntimeAuthProfile(params.store, params.profileId);
    return;
  }
  if (source.fromParent && keyRef) {
    params.profile.keyRef = keyRef;
  } else if (!keyRef && inlineKeyRef) {
    params.profile.keyRef = inlineKeyRef;
  }
  if (keyRef && isNonEmptyString(source.value)) {
    pushWarning(params.context, {
      code: "SECRETS_REF_OVERRIDES_PLAINTEXT",
      path: `${params.agentDir}.auth-profiles.${params.profileId}.key`,
      message: `auth-profiles ${params.profileId}: keyRef is set; runtime will ignore plaintext key.`,
    });
  }
  pushAssignment(params.context, {
    ref: resolvedKeyRef,
    path: `${params.agentDir}.auth-profiles.${params.profileId}.key`,
    warningPath: `auth-profiles.${params.profileId}.key`,
    expected: "string",
    vaultConsumer: `provider:${secretProviderForProfile(params.store, params.profile).trim().toLowerCase()}`,
    apply: (value) => {
      params.profile.key = String(value);
    },
    disable: () => {
      removeRuntimeAuthProfile(params.store, params.profileId);
    },
  });
}

function collectTokenProfileAssignment(params: {
  store: AuthProfileStore;
  profile: TokenCredentialLike;
  profileId: string;
  agentDir: string;
  defaults: SecretDefaults | undefined;
  context: ResolverContext;
}): void {
  const {
    explicitRef: tokenRef,
    inlineRef: inlineTokenRef,
    ref: resolvedTokenRef,
  } = resolveSecretInputRef({
    value: params.profile.token,
    refValue: params.profile.tokenRef,
    defaults: params.defaults,
  });
  if (!resolvedTokenRef) {
    return;
  }
  if (resolvedTokenRef.source === "env") {
    removeRuntimeAuthProfile(params.store, params.profileId);
    return;
  }
  if (!tokenRef && inlineTokenRef) {
    params.profile.tokenRef = inlineTokenRef;
  }
  if (tokenRef && isNonEmptyString(params.profile.token)) {
    pushWarning(params.context, {
      code: "SECRETS_REF_OVERRIDES_PLAINTEXT",
      path: `${params.agentDir}.auth-profiles.${params.profileId}.token`,
      message: `auth-profiles ${params.profileId}: tokenRef is set; runtime will ignore plaintext token.`,
    });
  }
  pushAssignment(params.context, {
    ref: resolvedTokenRef,
    path: `${params.agentDir}.auth-profiles.${params.profileId}.token`,
    warningPath: `auth-profiles.${params.profileId}.token`,
    expected: "string",
    vaultConsumer: `provider:${secretProviderForProfile(params.store, params.profile).trim().toLowerCase()}`,
    apply: (value) => {
      params.profile.token = String(value);
    },
    disable: () => {
      removeRuntimeAuthProfile(params.store, params.profileId);
    },
  });
}

export function collectAuthStoreAssignments(params: {
  store: AuthProfileStore;
  context: ResolverContext;
  agentDir: string;
}): void {
  const defaults = params.context.sourceConfig.secrets?.defaults;
  for (const [profileId, profile] of Object.entries(params.store.profiles)) {
    if (profile.type === "api_key") {
      collectApiKeyProfileAssignment({
        store: params.store,
        profile: profile as ApiKeyCredentialLike,
        profileId,
        agentDir: params.agentDir,
        defaults,
        context: params.context,
      });
      continue;
    }
    if (profile.type === "token") {
      collectTokenProfileAssignment({
        store: params.store,
        profile: profile as TokenCredentialLike,
        profileId,
        agentDir: params.agentDir,
        defaults,
        context: params.context,
      });
    }
  }
}
