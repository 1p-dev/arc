import path from "node:path";
import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import {
  dedupeProfileIds,
  ensureAuthProfileStore,
  authProfileDisplayName,
  isVirtualAccountCredential,
  listProfilesForProvider,
  readStoredAccounts,
  resolveApiKeyForProfile,
  resolveAuthProfileOrder,
  type StoredProviderAccount,
} from "../agents/auth-profiles.js";
import { terminalOAuthRefreshError } from "../agents/auth-profiles/oauth.js";
import { listAgentDirs } from "../agents/auth-profiles/onboard-status.js";
import { loadAuthProfileStoreForAgent } from "../agents/auth-profiles/store.js";
import { isAuthSingleStore } from "../agents/auth-profiles/symlinks.js";
import type { OAuthRefreshFailureState } from "../agents/auth-profiles/types.js";
import { isNonSecretApiKeyMarker } from "../agents/model-auth-markers.js";
import { hasVaultCutoverForProvider } from "../agents/model-auth.js";
import { normalizeProviderId } from "../agents/model-selection.js";
import { describeProviderIssue } from "../agents/providers/provider-issue.js";
import { deriveRouterAccounts, getRouterManagementView } from "../agents/providers/router-management-view.js";
import { isVirtualAccountProfileId, type VirtualAccountVia } from "../agents/providers/virtual-account-adapter.js";
import type { AccountKind } from "../canon/account-kind.js";
import { hasTerminalOAuthRefreshEvidence } from "../canon/availability.js";
import { resolvePlayerOneStateDir } from "../canon/paths.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { resolveRouterManagementUsageKey, type RouterManagementUsageKey } from "../gateway/router-panel/usage-key.js";
import { resolveProviderUsageAuthWithPlugin } from "../plugins/provider-runtime.js";
import { resolveProviderUsageMetadataFromManifests, resolveRouterManagementUsageOwner } from "../plugins/providers.js";
import type { ProviderIssue } from "../shared/provider-issue.js";
import { normalizeSecretInput } from "../utils/normalize-secret-input.js";
import type { ProviderUsageSnapshot, UsageProviderId } from "./provider-usage.types.js";

/**
 * Identity for a single connected account, sourced from the plugin's foreign
 * `accounts` map on the auth-profile store (see {@link readStoredAccounts}).
 * Used to label per-account usage chips; never carries a token.
 */
export type ProviderUsageAccountInfo = StoredProviderAccount;

export type ProviderAuth = {
  provider: UsageProviderId;
  token: string;
  /** OAuth account id used as a request header (e.g. ChatGPT-Account-Id). */
  accountId?: string;
  /** Stable auth-profile id (`provider:default` / `provider:<slug>`). The chip key. */
  profileId?: string;
  /** Parsed sign-in identity for the chip label. Distinct from `accountId`. */
  account?: ProviderUsageAccountInfo;
  /** Operator-defined account name, preferred over provider-supplied identity. */
  displayName?: string;
  /** Sanitized failure from resolving this account's credential. */
  resolutionIssue?: ProviderIssue;
  /**
   * Which credential family backs this account; keys the Signed-out evidence rule (#499). `"api_key"` marks one
   * stored key or token of an `authMode: "api-key"` provider, read on its own (router plan v2, B-5b): its read
   * problems are described as a key's, and an ignored error on it shows no tile, as before it carried a profileId.
   */
  credentialType?: "oauth" | "token" | "api_key";
  /**
   * Narrow refresh-chain state for the canon availability predicates (#499).
   * The projection may claim "Signed out" only on terminal evidence here --
   * a failure REASON proves one dispatch failed, nothing more.
   */
  refreshFailure?: Pick<OAuthRefreshFailureState, "kind" | "retryAt">;
  /**
   * Snapshot usage kind declared in the provider's manifest (`providerUsage[id].usageKind`),
   * carried so core synthetic snapshots (placeholder, Timeout, thrown read, unsupported) keep it.
   */
  usageKind?: ProviderUsageSnapshot["usageKind"];
  /**
   * `"router-management"` reads only: `token` is the router's management key, which goes only to the usage fetch of
   * the bundled plugin named here, and only to `routerRoot`, the root of the provider row the key was linked on.
   * When `account` is present, the read targets that one derived sign-in account behind the router (`cliproxy:aN`)
   * on its own profile schedule rather than the router's unscoped credentials tile.
   */
  routerManagement?: {
    pluginId: string;
    routerRoot: string;
    account?: {
      ref: string;
      type: "claude" | "codex" | "antigravity" | "kimi" | "xai";
      prefix: string;
      plan?: string;
    };
  };
  /**
   * Virtual-account (`credential.via`) per-profile usage read: delegates directly to
   * `adapter.fetchAccountUsage(conn, via)` inside the standard per-profile usage orchestrator
   * using the parent router connection's management key — never passing a router client key
   * to direct vendor OAuth or API-key usage endpoints.
   */
  virtualAccount?: {
    via: VirtualAccountVia;
    connectionProviderId: string;
    baseUrl: string;
    routerRoot: string;
    upstreamProvider: string;
    accountKind: AccountKind;
    planHint?: string;
  };
};

type AuthStore = ReturnType<typeof ensureAuthProfileStore>;

type UsageAuthState = {
  cfg: PlayerOneConfig;
  store: AuthStore;
  env: NodeJS.ProcessEnv;
  agentDir?: string;
  /**
   * True for secondary agent stores in per-agent mode: resolve stored tokens
   * read-only (never adopt credentials from main, never refresh/rotate OAuth
   * chains). Expired OAuth profiles report "Needs refresh" instead of mutating.
   */
  readOnly?: boolean;
};

/** Classify once at the credential boundary so only sanitized detail travels onward. */
export function describeProviderUsageAuthResolutionIssue(params: {
  provider: UsageProviderId;
  credentialType: "oauth" | "token";
  error: unknown;
}): ProviderIssue {
  return describeProviderIssue({
    ...params,
    activeAccountState: true,
  });
}

function isDirectApiKeyOrTokenCredential(
  profileId: string,
  profile: AuthStore["profiles"][string] | undefined,
): profile is Extract<AuthStore["profiles"][string], { type: "api_key" | "token" }> {
  // Never treat a virtual account's router client key as a direct vendor API key,
  // even if a malformed `via` block was stripped on store load.
  return (
    !isVirtualAccountProfileId(profileId) &&
    (profile?.type === "api_key" || profile?.type === "token") &&
    !isVirtualAccountCredential(profile)
  );
}

/**
 * A provider's usage key from its connection (its stored account) only: a key
 * in the environment or an inline config key is never used to call a provider,
 * its usage endpoint included (plan one-provider-connection, phase 7).
 */
function resolveProviderApiKeyFromConfigAndStore(params: {
  state: UsageAuthState;
  providerIds: string[];
  /** Read this one profile only, and only when it belongs to `providerIds` (one read per key). */
  onlyProfileId?: string;
}): string | undefined {
  const normalizedProviderIds = new Set(
    params.providerIds.map((providerId) => normalizeProviderId(providerId)).filter(Boolean),
  );
  const match = [...normalizedProviderIds]
    .flatMap((providerId) => listProfilesForProvider(params.state.store, providerId))
    .filter((id) => params.onlyProfileId === undefined || id === params.onlyProfileId)
    .map((id) => ({ id, cred: params.state.store.profiles[id] }))
    .find((entry) => isDirectApiKeyOrTokenCredential(entry.id, entry.cred));
  const cred = match && isDirectApiKeyOrTokenCredential(match.id, match.cred) ? match.cred : undefined;
  if (!cred) {
    return undefined;
  }
  if (cred.type === "api_key") {
    const key = normalizeSecretInput(cred.key);
    if (key && !isNonSecretApiKeyMarker(key)) {
      return key;
    }
    return undefined;
  }
  const token = normalizeSecretInput(cred.token);
  if (token && !isNonSecretApiKeyMarker(token)) {
    return token;
  }
  return undefined;
}

async function resolveProviderApiKeyIncludingRefs(params: {
  state: UsageAuthState;
  providerIds: string[];
  /** Read this one profile only, and only when it belongs to `providerIds` (one read per key). */
  onlyProfileId?: string;
}): Promise<string | undefined> {
  const normalizedProviderIds = new Set(
    params.providerIds.map((providerId) => normalizeProviderId(providerId)).filter(Boolean),
  );
  const vaultCutover = [...normalizedProviderIds].some((providerId) =>
    hasVaultCutoverForProvider(params.state.store, providerId),
  );

  if (!vaultCutover) {
    const direct = resolveProviderApiKeyFromConfigAndStore(params);
    if (direct) {
      return direct;
    }
  }

  const profileIds = [...normalizedProviderIds]
    .flatMap((providerId) => listProfilesForProvider(params.state.store, providerId))
    .filter((id) => params.onlyProfileId === undefined || id === params.onlyProfileId);
  for (const profileId of profileIds) {
    const profile = params.state.store.profiles[profileId];
    if (!isDirectApiKeyOrTokenCredential(profileId, profile)) {
      continue;
    }
    try {
      const resolved = await resolveApiKeyForProfile({
        cfg: undefined,
        store: params.state.store,
        profileId,
        agentDir: params.state.agentDir,
        ...(params.state.readOnly ? { readOnly: true } : {}),
      });
      const key = normalizeSecretInput(resolved?.apiKey);
      if (key && !isNonSecretApiKeyMarker(key)) {
        return key;
      }
    } catch {
      // One stale/broken account must not hide a later usable account.
    }
  }
  return undefined;
}

/**
 * Resolve usage auth for EVERY connected account of an OAuth-subscription
 * provider, not just the first. Each resolvable profile yields one
 * {@link ProviderAuth} stamped with its `profileId` and parsed account
 * identity, so the UI can render one chip per account. (Per-account cooldown is
 * owned by the cooldown subsystem and joined in the UI by profileId, not here.)
 *
 * A connected account whose token can no longer be resolved (signed out /
 * broken refresh) still emits an entry with an empty token so the operator sees
 * a chip and can re-authenticate -- the load layer turns it into a signed-out
 * snapshot rather than a network call.
 */
async function resolveOAuthTokens(params: {
  state: UsageAuthState;
  provider: UsageProviderId;
  skipScopedKeys?: ReadonlySet<string>;
}): Promise<ProviderAuth[]> {
  const eligibleOrder = resolveAuthProfileOrder({
    cfg: params.state.cfg,
    store: params.state.store,
    provider: params.provider,
  });
  // Dispatch order intentionally excludes unusable credentials. Usage status
  // has a different job: keep every stored account visible so a broken or
  // signed-out profile can explain itself and offer reconnect. Preserve the
  // dispatch order first, then append any ineligible legacy profiles.
  const order = dedupeProfileIds([...eligibleOrder, ...listProfilesForProvider(params.state.store, params.provider)]);
  const deduped = dedupeProfileIds(order);
  const accounts = readStoredAccounts(params.state.store);
  const auths: ProviderAuth[] = [];

  for (const profileId of deduped) {
    if (params.skipScopedKeys?.has(`${params.provider}\u0000${profileId}`)) {
      continue;
    }
    const cred = params.state.store.profiles[profileId];
    if (!cred || (cred.type !== "oauth" && cred.type !== "token")) {
      continue;
    }
    const account = accounts[profileId];
    const displayName = authProfileDisplayName(cred);
    const headerAccountId =
      cred.type === "oauth" && "accountId" in cred ? (cred as { accountId?: string }).accountId : undefined;

    let token: string | undefined;
    let resolutionIssue: ProviderIssue | undefined;
    const knownTerminal = hasTerminalOAuthRefreshEvidence(
      params.state.store.usageStats?.[profileId]?.oauthRefreshFailure,
    );
    if (knownTerminal) {
      // Ruling 27: a terminal-dead chain is never asked to refresh by a
      // background sweep -- it stays signed-out until the operator reconnects.
      // Same issue shape the resolver would have produced, without the call.
      token = undefined;
      resolutionIssue = describeProviderUsageAuthResolutionIssue({
        provider: params.provider,
        credentialType: cred.type,
        error: terminalOAuthRefreshError({ provider: params.provider, profileId }),
      });
    } else {
      try {
        const resolved = await resolveApiKeyForProfile({
          // Usage snapshots should work even if config profile metadata is stale.
          // (e.g. config says api_key but the store has a token profile.)
          cfg: undefined,
          store: params.state.store,
          profileId,
          agentDir: params.state.agentDir,
          ...(params.state.readOnly ? { readOnly: true } : {}),
        });
        token = resolved?.apiKey;
        if (!token && params.state.readOnly && cred.type === "oauth") {
          resolutionIssue = {
            reason: "auth",
            severity: "warning",
            title: "Needs refresh",
            message: "This account's sign-in token is expired and needs a refresh on its own turn.",
            action: "retry",
            actionLabel: "Refresh",
            detail: "Needs refresh",
            attention: false,
          };
        }
      } catch (error) {
        token = undefined;
        resolutionIssue = describeProviderUsageAuthResolutionIssue({
          provider: params.provider,
          credentialType: cred.type,
          error,
        });
      }
    }

    // The refresh-chain state travels with the auth so the projection can key
    // its Signed-out verdict on EVIDENCE (canon availability predicates)
    // rather than on a failure reason (#499).
    const refreshFailure = params.state.store.usageStats?.[profileId]?.oauthRefreshFailure;
    if (token) {
      auths.push({
        provider: params.provider,
        token,
        accountId: headerAccountId,
        profileId,
        account,
        displayName,
        credentialType: cred.type,
        ...(refreshFailure ? { refreshFailure } : {}),
      });
    } else {
      // Keep the profile visible even when legacy account metadata is absent.
      // The profile id is stable enough to render a signed-out/retry chip and
      // let the operator reconnect it; hiding it makes a dead credential look
      // as though it was never configured.
      auths.push({
        provider: params.provider,
        token: "",
        accountId: headerAccountId,
        profileId,
        account,
        displayName,
        credentialType: cred.type,
        ...(refreshFailure ? { refreshFailure } : {}),
        ...(resolutionIssue ? { resolutionIssue } : {}),
      });
    }
  }

  return auths;
}

/**
 * Scope the helper callbacks' `providerIds` lookup to `ownerProvider` and its
 * normalized aliases (for example `z-ai` -> `zai`, `kimi-coding` -> `kimi`).
 * This shapes the `resolveApiKey` / `resolveApiKeyFromConfigAndStore` helper
 * contract against cross-provider lookups; it is not an isolation boundary
 * against in-process plugin code, which also receives `config`, `env`, and
 * `agentDir` on `ProviderResolveUsageAuthContext`.
 */
function scopeUsageAuthProviderIds(ownerProvider: string, requested?: readonly string[]): string[] {
  const normalizedOwner = normalizeProviderId(ownerProvider);
  if (!requested || requested.length === 0) {
    return [ownerProvider];
  }
  return requested.filter((id) => normalizeProviderId(id) === normalizedOwner);
}

async function resolveProviderUsageAuthViaPlugin(params: {
  state: UsageAuthState;
  provider: UsageProviderId;
  /** The plugin's key helpers see this one stored key or token only. */
  onlyProfileId?: string;
}): Promise<ProviderAuth | null> {
  const resolved = await resolveProviderUsageAuthWithPlugin({
    provider: params.provider,
    config: params.state.cfg,
    env: params.state.env,
    context: {
      config: params.state.cfg,
      agentDir: params.state.agentDir,
      env: params.state.env,
      provider: params.provider,
      resolveApiKeyFromConfigAndStore: (options) =>
        resolveProviderApiKeyFromConfigAndStore({
          state: params.state,
          providerIds: scopeUsageAuthProviderIds(params.provider, options?.providerIds),
          onlyProfileId: params.onlyProfileId,
        }),
      resolveApiKey: async (options) =>
        await resolveProviderApiKeyIncludingRefs({
          state: params.state,
          providerIds: scopeUsageAuthProviderIds(params.provider, options?.providerIds),
          onlyProfileId: params.onlyProfileId,
        }),
      resolveOAuthToken: async () => {
        // The plugin SDK contract is single-token; hand it the primary account.
        const [auth] = await resolveOAuthTokens({
          state: params.state,
          provider: params.provider,
        });
        return auth?.token
          ? {
              token: auth.token,
              ...(auth.accountId ? { accountId: auth.accountId } : {}),
            }
          : null;
      },
    },
  });
  if (!resolved?.token) {
    return null;
  }
  return {
    provider: params.provider,
    token: resolved.token,
    ...(resolved.accountId ? { accountId: resolved.accountId } : {}),
  };
}

type RouterVendorUsageType = "claude" | "codex" | "antigravity" | "kimi" | "xai";

const ROUTER_VENDOR_USAGE_LABELS: Readonly<Record<RouterVendorUsageType, string>> = {
  claude: "Claude",
  codex: "ChatGPT",
  antigravity: "Antigravity",
  kimi: "Kimi Code",
  xai: "Grok",
};

function resolveRouterVendorUsageType(type: string): RouterVendorUsageType | undefined {
  const normalized = type.trim().toLowerCase();
  if (normalized === "grok") {
    return "xai";
  }
  if (normalized === "kimi-ai" || normalized === "kimi-code" || normalized === "kimi-coding") {
    return "kimi";
  }
  if (
    normalized === "claude" ||
    normalized === "codex" ||
    normalized === "antigravity" ||
    normalized === "kimi" ||
    normalized === "xai"
  ) {
    return normalized;
  }
  return undefined;
}

/**
 * A router whose usage only its management API reports (CLIProxyAPI): the management key the router panel linked on
 * the provider's row, never the chat client key in the auth store (no client-key route reports usage). Nothing when
 * the router has no linked key, so it shows no usage tile; an account that explains itself when the key can't be read.
 * The key goes only to the bundled owner's usage fetch (`resolveRouterManagementUsageOwner`).
 *
 * Beside the router's unscoped credentials read, each derived Claude, Codex, Antigravity, Kimi, or Grok/xAI sign-in
 * account (`cliproxy:aN`) joins the orchestrator as its own per-profile account so its windows, 10-minute cadence,
 * 429 backoff, Signed out, Blocked and stale marking flow through the exact same usage path as a direct account.
 */
async function resolveRouterManagementUsageAuths(params: {
  state: UsageAuthState;
  provider: UsageProviderId;
  skipScopedKeys?: ReadonlySet<string>;
}): Promise<ProviderAuth[]> {
  const pluginId = resolveRouterManagementUsageOwner({
    provider: params.provider,
    config: params.state.cfg,
    env: params.state.env,
  });
  if (!pluginId) {
    return [];
  }
  const key = await resolveRouterManagementUsageKey(params.provider);
  if (key.ok) {
    const auths: ProviderAuth[] = [
      {
        provider: params.provider,
        token: key.secret,
        routerManagement: { pluginId, routerRoot: key.routerRoot },
      },
    ];
    const view = getRouterManagementView(params.provider);
    if (view) {
      const viewByRef = new Map(view.accounts.map((account) => [account.ref, account]));
      const derived = deriveRouterAccounts(params.provider, view, {
        storedProfiles: params.state.store.profiles,
      });
      for (const account of derived) {
        if (params.skipScopedKeys?.has(`${params.provider}\u0000${account.profileId}`)) {
          continue;
        }
        const meta = viewByRef.get(account.ref);
        const vendorType = resolveRouterVendorUsageType(account.type);
        if (!meta?.signIn || account.disabledInRouter || meta.disabled || !vendorType) {
          continue;
        }
        const storedCred = params.state.store.profiles[account.profileId];
        const displayName = storedCred ? authProfileDisplayName(storedCred) : undefined;
        const planLabel = ROUTER_VENDOR_USAGE_LABELS[vendorType];
        auths.push({
          provider: params.provider,
          token: key.secret,
          profileId: account.profileId,
          ...(displayName ? { displayName } : {}),
          account: {
            // Plan and prefix, never the router's email label (#706 keeps emails operator-only).
            name: `${planLabel} ${account.prefix}`,
            planLabel,
          },
          routerManagement: {
            pluginId,
            routerRoot: key.routerRoot,
            account: {
              ref: account.ref,
              type: vendorType,
              prefix: account.prefix,
              ...(account.plan ? { plan: account.plan } : {}),
            },
          },
        });
      }
    }
    return auths;
  }
  if (!key.linked) {
    return [];
  }
  return [
    {
      provider: params.provider,
      token: "",
      resolutionIssue: {
        reason: "auth",
        severity: "warning",
        title: "Management key unavailable",
        message: `The router's management key can't be read: ${key.message}`,
        action: "retry",
        actionLabel: "Retry",
        detail: "Management key unavailable",
        attention: true,
      },
    },
  ];
}

/**
 * Usage auth for EVERY stored key or token of an `authMode: "api-key"` provider (router plan v2, B-5b): the plugin's
 * `resolveUsageAuth` runs once per profile with its key helpers restricted to that profile, so each key's usage is
 * read with its own key and stamped with its own `profileId`, and each account's detail finds its own snapshot. The
 * plugin contract is unchanged. A key the plugin resolves nothing for adds nothing, as the single read did.
 */
async function resolveApiKeyProfileAuths(params: {
  state: UsageAuthState;
  provider: UsageProviderId;
  skipScopedKeys?: ReadonlySet<string>;
}): Promise<ProviderAuth[]> {
  const auths: ProviderAuth[] = [];
  for (const profileId of dedupeProfileIds(listProfilesForProvider(params.state.store, params.provider))) {
    const cred = params.state.store.profiles[profileId];
    if (
      !isDirectApiKeyOrTokenCredential(profileId, cred) ||
      params.skipScopedKeys?.has(`${params.provider}\u0000${profileId}`)
    ) {
      continue;
    }
    const auth = await resolveProviderUsageAuthViaPlugin({
      state: params.state,
      provider: params.provider,
      onlyProfileId: profileId,
    });
    if (!auth) {
      continue;
    }
    const displayName = authProfileDisplayName(cred);
    auths.push({ ...auth, profileId, ...(displayName ? { displayName } : {}), credentialType: "api_key" });
  }
  return auths;
}

/**
 * Primary/single-store usage reads keep the default store mode so CLI-only
 * accounts remain visible when no runtime snapshot exists, with keychain
 * prompting disabled.
 */
const PRIMARY_USAGE_AUTH_STORE_OPTIONS = {
  allowKeychainPrompt: false,
} as const;

/**
 * Secondary agent dirs in per-agent mode are loaded strictly read-only without
 * main-store merging or external CLI sync: display reads never pull external
 * CLI/keychain credentials onto secondary dirs and never mutate another agent's
 * store.
 */
const SECONDARY_USAGE_AUTH_STORE_OPTIONS = {
  readOnly: true,
  allowKeychainPrompt: false,
  mode: "canonical-no-external-sync",
} as const;

function resolveUsageAuthAgentDirs(cfg: PlayerOneConfig, env: NodeJS.ProcessEnv): string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  const add = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed) {
      return;
    }
    const key = path.resolve(trimmed);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    dirs.push(trimmed);
  };

  const stateDir = resolvePlayerOneStateDir(env);
  // Keep the runtime default agent dir first so precedence and any in-memory
  // runtime snapshot on the default store are preserved.
  add(resolvePlayerOneCodingAgentDir(env));
  for (const dir of listAgentDirs(stateDir, env)) {
    add(dir);
  }
  for (const agent of cfg.agents?.list ?? []) {
    if (!agent || typeof agent !== "object") {
      continue;
    }
    if (typeof agent.agentDir === "string" && agent.agentDir.trim()) {
      add(agent.agentDir);
      add(path.join(agent.agentDir, "agent"));
    } else if (typeof agent.id === "string" && agent.id.trim()) {
      add(path.join(stateDir, "agents", agent.id, "agent"));
    }
  }
  return dirs;
}

async function resolveVirtualAccountUsageAuths(params: {
  state: UsageAuthState;
  provider: UsageProviderId;
  allRequestedProviders: ReadonlySet<string>;
  skipScopedKeys?: ReadonlySet<string>;
  seenProfileIds: Set<string>;
  managementKeyCache: Map<string, Promise<RouterManagementUsageKey>>;
  includeByConnectionProvider?: boolean;
}): Promise<ProviderAuth[]> {
  const normalizedTarget = normalizeProviderId(params.provider);
  const auths: ProviderAuth[] = [];
  const resolveManagementKey = (connectionProviderId: string): Promise<RouterManagementUsageKey> => {
    const cacheKey = normalizeProviderId(connectionProviderId) || connectionProviderId;
    let pending = params.managementKeyCache.get(cacheKey);
    if (!pending) {
      pending = resolveRouterManagementUsageKey(connectionProviderId);
      params.managementKeyCache.set(cacheKey, pending);
    }
    return pending;
  };

  for (const [profileId, cred] of Object.entries(params.state.store.profiles ?? {})) {
    if (!isVirtualAccountCredential(cred) || params.seenProfileIds.has(profileId)) {
      continue;
    }
    const upstreamProvider = normalizeProviderId(cred.provider) || cred.provider;
    const parentProfile = params.state.store.profiles[cred.via.connectionProfileId];
    const connectionProviderId = parentProfile?.provider?.trim() || cred.via.adapter;
    const normalizedConnProvider = normalizeProviderId(connectionProviderId) || connectionProviderId;

    const matchesUpstream = upstreamProvider === normalizedTarget;
    const matchesViaConnection =
      params.includeByConnectionProvider === true &&
      normalizedConnProvider === normalizedTarget &&
      !params.allRequestedProviders.has(upstreamProvider);
    if (!matchesUpstream && !matchesViaConnection) {
      continue;
    }

    const scopedProvider: UsageProviderId = upstreamProvider;
    if (params.skipScopedKeys?.has(`${scopedProvider}\u0000${profileId}`)) {
      continue;
    }
    params.seenProfileIds.add(profileId);

    const key = await resolveManagementKey(connectionProviderId);
    const displayName = authProfileDisplayName(cred);
    const planLabel = cred.display?.plan;
    const accountLabel = displayName
      ? `${displayName} · via ${cred.via.label}`
      : `${cred.via.prefix} · via ${cred.via.label}`;

    if (key.ok) {
      auths.push({
        provider: scopedProvider,
        token: key.secret, // secret-scan-ok: parent router management key (never the router client key)
        profileId,
        ...(displayName ? { displayName } : {}),
        account: {
          // Never copy operator email/orgName here (#706 keeps emails operator-only at usage.status).
          name: accountLabel,
          ...(planLabel ? { plan: planLabel } : {}),
        },
        credentialType: cred.accountKind === "api" ? "api_key" : "oauth",
        virtualAccount: {
          via: cred.via,
          connectionProviderId,
          baseUrl: key.routerRoot,
          routerRoot: key.routerRoot,
          upstreamProvider: cred.provider,
          accountKind: cred.accountKind,
          ...(planLabel ? { planHint: planLabel } : {}),
        },
      });
      continue;
    }
    if (key.linked) {
      auths.push({
        provider: scopedProvider,
        token: "",
        profileId,
        ...(displayName ? { displayName } : {}),
        account: {
          name: accountLabel,
          ...(planLabel ? { plan: planLabel } : {}),
        },
        credentialType: cred.accountKind === "api" ? "api_key" : "oauth",
        resolutionIssue: {
          reason: "auth",
          severity: "warning",
          title: "Management key unavailable",
          message: `The router's management key can't be read: ${key.message}`,
          action: "retry",
          actionLabel: "Retry",
          detail: "Management key unavailable",
          attention: true,
        },
      });
    }
  }

  return auths;
}

async function resolveProviderAuthsForState(params: {
  state: UsageAuthState;
  providers: UsageProviderId[];
  skipScopedKeys?: ReadonlySet<string>;
  skipUnscopedProviders?: ReadonlySet<UsageProviderId>;
}): Promise<ProviderAuth[]> {
  const auths: ProviderAuth[] = [];
  const allRequestedProviders = new Set(params.providers.map((provider) => normalizeProviderId(provider) || provider));
  const seenVirtualProfileIds = new Set<string>();
  const managementKeyCache = new Map<string, Promise<RouterManagementUsageKey>>();

  for (const provider of params.providers) {
    const usageMeta = resolveProviderUsageMetadataFromManifests({
      provider,
      config: params.state.cfg,
      env: params.state.env,
    });
    if (usageMeta?.authMode === "oauth-accounts") {
      // Per-account sign-in providers fan out to one auth PER connected account
      // directly from the auth store without cold-loading the provider plugin.
      // Each account's token then flows through the plugin usage reader in the
      // load layer (`resolveProviderUsageSnapshotWithPlugin`).
      const oauthAuths = await resolveOAuthTokens({
        state: params.state,
        provider,
        skipScopedKeys: params.skipScopedKeys,
      });
      auths.push(...oauthAuths);
      auths.push(
        ...(await resolveVirtualAccountUsageAuths({
          state: params.state,
          provider,
          allRequestedProviders,
          skipScopedKeys: params.skipScopedKeys,
          seenProfileIds: seenVirtualProfileIds,
          managementKeyCache,
        })),
      );
      continue;
    }
    if (params.skipUnscopedProviders?.has(provider)) {
      auths.push(
        ...(await resolveVirtualAccountUsageAuths({
          state: params.state,
          provider,
          allRequestedProviders,
          skipScopedKeys: params.skipScopedKeys,
          seenProfileIds: seenVirtualProfileIds,
          managementKeyCache,
          includeByConnectionProvider: usageMeta?.authMode === "router-management",
        })),
      );
      continue;
    }
    if (usageMeta?.authMode === "router-management") {
      const routerAuths = await resolveRouterManagementUsageAuths({
        state: params.state,
        provider,
        skipScopedKeys: params.skipScopedKeys,
      });
      auths.push(...routerAuths);
      auths.push(
        ...(await resolveVirtualAccountUsageAuths({
          state: params.state,
          provider,
          allRequestedProviders,
          skipScopedKeys: params.skipScopedKeys,
          seenProfileIds: seenVirtualProfileIds,
          managementKeyCache,
          includeByConnectionProvider: true,
        })),
      );
      continue;
    }
    if (usageMeta?.authMode === "api-key") {
      // Manifest declares this provider only meters a stored API key/token: one read per key, none (and no cold
      // plugin load) when the store holds no key.
      auths.push(
        ...(await resolveApiKeyProfileAuths({ state: params.state, provider, skipScopedKeys: params.skipScopedKeys })),
      );
      auths.push(
        ...(await resolveVirtualAccountUsageAuths({
          state: params.state,
          provider,
          allRequestedProviders,
          skipScopedKeys: params.skipScopedKeys,
          seenProfileIds: seenVirtualProfileIds,
          managementKeyCache,
        })),
      );
      continue;
    }
    const pluginAuth = await resolveProviderUsageAuthViaPlugin({
      state: params.state,
      provider,
    });
    if (pluginAuth) {
      auths.push(pluginAuth);
    }
    auths.push(
      ...(await resolveVirtualAccountUsageAuths({
        state: params.state,
        provider,
        allRequestedProviders,
        skipScopedKeys: params.skipScopedKeys,
        seenProfileIds: seenVirtualProfileIds,
        managementKeyCache,
      })),
    );
  }

  return auths;
}

export async function resolveProviderAuths(params: {
  providers: UsageProviderId[];
  auth?: ProviderAuth[];
  agentDir?: string;
  config?: PlayerOneConfig;
  env?: NodeJS.ProcessEnv;
}): Promise<ProviderAuth[]> {
  if (params.auth) {
    return params.auth;
  }

  const cfg = params.config ?? loadConfig();
  const env = params.env ?? process.env;

  // Caller-scoped agentDir or single-store installs (the system default): read
  // the single authoritative store directly with the default mode (unchanged)
  // and no extra directory scan.
  if (params.agentDir || isAuthSingleStore()) {
    const state: UsageAuthState = {
      cfg,
      store: ensureAuthProfileStore(params.agentDir, PRIMARY_USAGE_AUTH_STORE_OPTIONS),
      env,
      agentDir: params.agentDir,
    };
    return await resolveProviderAuthsForState({
      state,
      providers: params.providers,
    });
  }

  // Per-agent stores: enumerate every agent dir (matching onboard.status) so
  // accounts held only in non-default stores appear in usage summaries. Each
  // secondary dir is loaded strictly read-only without main-store merging or
  // external CLI sync, and resolved with `readOnly: true` (no main adoption, no
  // OAuth refresh/rotation) so a display read never mutates another agent's
  // store. Colliding profileIds keep first-seen wins (default agent dir first),
  // matching onboard.status and downstream profileId-keyed snapshots.
  const agentDirs = resolveUsageAuthAgentDirs(cfg, env);
  const auths: ProviderAuth[] = [];
  const seenScopedKeys = new Set<string>();
  const unscopedProviders = new Set<UsageProviderId>();

  for (let i = 0; i < agentDirs.length; i += 1) {
    const agentDir = agentDirs[i];
    const isSecondary = i > 0;
    let store: AuthStore;
    try {
      store = isSecondary
        ? loadAuthProfileStoreForAgent(agentDir, SECONDARY_USAGE_AUTH_STORE_OPTIONS)
        : ensureAuthProfileStore(agentDir, PRIMARY_USAGE_AUTH_STORE_OPTIONS);
    } catch {
      // One unreadable secondary store must not hide accounts from other dirs.
      continue;
    }

    const dirAuths = await resolveProviderAuthsForState({
      state: { cfg, store, env, agentDir, ...(isSecondary ? { readOnly: true } : {}) },
      providers: params.providers,
      skipScopedKeys: seenScopedKeys,
      skipUnscopedProviders: unscopedProviders,
    });

    for (const auth of dirAuths) {
      if (auth.profileId) {
        const key = `${auth.provider}\u0000${auth.profileId}`;
        if (!seenScopedKeys.has(key)) {
          seenScopedKeys.add(key);
          auths.push(auth);
        }
      } else if (!unscopedProviders.has(auth.provider)) {
        unscopedProviders.add(auth.provider);
        auths.push(auth);
      }
    }
  }

  return auths;
}

/** @internal -- exposed for unit tests only (the per-provider listing loop). */
export const __testing = { resolveOAuthTokens };
