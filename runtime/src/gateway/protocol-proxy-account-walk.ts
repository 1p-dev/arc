import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles.js";
import { isProfileModelInCooldown } from "../agents/auth-profiles/model-cooldowns.js";
import { isVirtualConnectionUnreachable, resolveAuthProfileOrder } from "../agents/auth-profiles/order.js";
import { selectAuthProfile } from "../agents/auth-profiles/select.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { isProfileInCooldown } from "../agents/auth-profiles/usage.js";
import { isVirtualAccountCredential } from "../agents/auth-profiles/virtual-account-fields.js";
import { isNonSecretApiKeyMarker } from "../agents/model-auth-markers.js";
import { resolveApiKeyForProvider } from "../agents/model-auth.js";
import { classifyFailoverReasonFromHttpStatus } from "../agents/pi-embedded-helpers/errors.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../agents/provider-id.js";
import { resolveOutboundTransport, type ResolvedVirtualTransport } from "../agents/providers/outbound-transport.js";
import {
  resolveRouterAccountRoute,
  type RouterDerivedAccountsReader,
} from "../agents/providers/router-account-route.js";
import { isRouterDerivedProfile } from "../agents/providers/router-management-view.js";
import { type SignInTarget, signInDestinationRefusal } from "../agents/providers/sign-in-destination.js";
import {
  hasTerminalOAuthRefreshEvidence,
  isOperatorDisableActive,
  isProviderStatedUsageCooldownActive,
} from "../canon/availability.js";
import { REASON_POLICY } from "../canon/reason-policy.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelApi } from "../config/types.models.js";
import {
  hasMixedListedProviders,
  resolveMixedListedProfileOrder,
  selectMixedListedProfile,
} from "./harness-pool/mixed-order.js";
import { claimRouterConnectionProbe, isRouterConnectionUnreachable } from "./harness-pool/router-connection-health.js";
import {
  resolveRouterAccountFamily,
  routerAccountServesProvider,
  type RouterAccountFamilyInfo,
} from "./harness-pool/router-family.js";

/**
 * Which account serves a forwarded model request, one account at a time: the walk every model endpoint that forwards
 * a caller's request on the provider's own wire shares (the strict Anthropic endpoint, the OpenAI Responses forward).
 * It knows no provider's wire: it hands out credentials, and the endpoint puts them on its own wire.
 *
 * The operator's ruling of 2026-09-04 is that a proxy request must resolve the same way a chat turn does: the
 * operator's own ordering of their accounts, rotation, cooldown and usage-limit benching, and a walk to the next
 * account when one cannot serve.
 *
 * So nothing here decides an order. `selectAuthProfile` is the runtime's single cooldown-aware account selector -- the
 * same call the embedded runner makes for its initial pick and its in-run rotation -- and it is driven here exactly as
 * the runner drives it, with a growing `exclude` set. `resolveApiKeyForProvider` then turns the chosen profile into
 * bytes, refreshing an expired OAuth access token under the global lock on the way. Whether a failure is worth another
 * account is the canon reason policy's answer (`rotationWorthy`), read from the same table the model-fallback walk
 * reads.
 *
 * A forwarded body goes upstream as the caller wrote it, so the walk is over ACCOUNTS ONLY: the next account for the
 * same model, never a different model. Ruling 27 ("every usable account before the next model") is the whole of the
 * walk here, because there is no next model to reach.
 */

/** Verified router-derived pinning target for one attempt (`aN/<routerModelId>`). */
export type AccountAttemptRouterRoute = {
  prefix: string;
  ref: string;
  /** The plain model id as the router knows it; outbound wire sends `${prefix}/${routerModelId}`. */
  routerModelId: string;
  /** The router connection profile id (`cliproxy:default`). */
  from: string;
  /** Upstream service family reported by the router (`claude`, `codex`, `kimi`, `antigravity`, ...). */
  upstreamFamily: string;
};

/** One account attempt: the credential, and who it came from. */
export type AccountAttempt = {
  /** Absent when the credential came from the environment or inline config. */
  profileId?: string;
  /** The account's own stored provider (e.g. `"anthropic"` or `"cliproxy"`). */
  provider?: string;
  apiKey: string;
  /** True when every eligible account was cooled and this is the one probe. */
  isProbe: boolean;
  /** Present only for a verified router-derived account serving this request's model. */
  routerRoute?: AccountAttemptRouterRoute;
  /** Present for a real-upstream `profile.via` virtual account resolved via `resolveOutboundTransport`. */
  virtualTransport?: ResolvedVirtualTransport;
};

export type RouterTargetResolution = {
  /** The router row's sign-in target (used for destination checks). */
  model: SignInTarget;
  /** Plain router model id served by the account. */
  routerModelId: string;
};

export type RouterTargetResolver = (params: {
  routerProvider: string;
  requestedProvider: string;
  requestedModelId: string;
  info: RouterAccountFamilyInfo;
}) => Promise<RouterTargetResolution | undefined> | RouterTargetResolution | undefined;

export type AccountWalk = {
  /** The next account to try, or undefined when the walk is exhausted. */
  next: () => Promise<AccountAttempt | undefined>;
  /** How many accounts have been handed out. */
  attempts: () => number;
  /** The store the walk reads: a limit met on an account is rested in it, so the walk's next choice sees the mark. */
  store: AuthProfileStore;
  agentDir: string;
  /** Stop holding the walk to one account (`restrictTo`): what it held back may be offered after all. */
  liftRestriction: () => void;
  /** Skip all remaining router-derived profiles sharing router connection `from` for the rest of this walk. */
  skipRouterConnection?: (from: string) => void;
  /** True when the walk skipped at least one router-derived profile because its router connection was backed off. */
  routerUnreachable?: () => boolean;
};

/** What a harness's pool asks of the walk (`harness-pool/pool.ts`); an ordinary caller passes none and gets the plain walk. */
export type AccountWalkPreferences = {
  /** The account the caller is on, used while it is usable. */
  preferredProfile?: string;
  /** The only account to try: a walk that cannot serve from it ends rather than moving on. */
  restrictTo?: string;
  /**
   * False: an account resting until a reset its provider stated is never called, not even as the one probe. When no
   * other account can serve, the walk ends and the caller says when one returns. A rest the runtime only inferred (a
   * burst of rate limits, a transient failure) is a guess, and stays worth the probe. Default true: any resting account
   * may be the probe.
   */
  probeStatedRest?: boolean;
  /**
   * A coding harness's own list (`harness-pool/list.ts`): the only accounts the walk offers, in the list's order, a
   * cooling one after those that can serve. Nothing outside it is offered, the environment's key included, and an
   * empty list offers nothing.
   */
  listed?: readonly string[];
};

/**
 * The accounts for a provider, in the runtime's own order, one at a time.
 *
 * Healthy accounts come first in the operator's configured order (or round-robin
 * by last use when they configured none). When they are exhausted, ONE cooled
 * account is offered as a probe -- the same one-shot best-effort the runner
 * allows -- and then the walk ends: hammering every benched account on every
 * proxy request is how a rate limit becomes an outage.
 *
 * A provider with no profiles at all still has the environment and inline-config
 * ladder inside `resolveApiKeyForProvider`, so that is tried once. It is not a
 * second ordering: it is the remaining rungs of the same function.
 */
export function createAccountWalk(
  params: {
    provider: string;
    /**
     * The row the walk's credentials are sent with, on its connection's wire: a sign-in that may not go there
     * (`sign-in-destination.ts`) is passed over like an account that will not resolve, so a refusal from a host the
     * config names never hands the next account's sign-in to it.
     */
    model: SignInTarget;
    cfg?: PlayerOneConfig;
    agentDir?: string;
    store?: AuthProfileStore;
    /**
     * The wire carries API keys only (`carriesNonApiKeyCredential`): a sign-in is never handed out, and is not the
     * probe either.
     */
    apiKeyOnly?: boolean;
    /**
     * Requested model id (plain, without provider prefix). Required to walk router-derived profiles
     * (`cliproxy:aN`): without a model id, derived profiles cannot be verified against `account.models`
     * and are skipped so unprefixed calls are never attributed to one router account.
     */
    modelId?: string;
    /** Optional override for reading derived router accounts (tests). */
    readDerivedAccounts?: RouterDerivedAccountsReader;
    /** Optional resolver mapping a canonical-provider request onto a router account's model row + id. */
    resolveRouterTarget?: RouterTargetResolver;
    /** Preferred wire API for `profile.via` virtual accounts (e.g. `"anthropic-messages"`, `"openai-responses"`, `"google-generative-ai"`). */
    api?: ModelApi;
    /** Optional clock override for deterministic tests. */
    now?: () => number;
  } & AccountWalkPreferences,
): AccountWalk {
  const agentDir = params.agentDir ?? resolvePlayerOneCodingAgentDir();
  const store = params.store ?? ensureAuthProfileStore(agentDir);
  const keysOnly = params.apiKeyOnly === true;
  const requestedModelId = params.modelId?.trim();
  const mixedListed = hasMixedListedProviders(store, params.provider, params.listed);
  // Accounts the wire cannot carry are never offered: they count as tried from the start.
  // Router-derived accounts (`cliproxy:a1`) are verified per attempt against `resolveRouterAccountRoute` and
  // `account.models`; without a `modelId` to verify, they remain excluded so plain-id calls never book to one account.
  const tried = new Set<string>(
    Object.keys(store.profiles).filter(
      (id) =>
        (keysOnly && store.profiles[id]?.type !== "api_key") ||
        (!requestedModelId && isRouterDerivedProfile(store.profiles, id)),
    ),
  );
  let handedOut = 0;
  let probeSpent = false;
  let ladderTried = false;
  let done = false;
  const unreachableRouters = new Set<string>();
  let skippedUnreachableRouter = false;
  // The accounts a restricted walk holds back: every account of the order but the one it is held to.
  let held: Set<string> | undefined;
  let narrowed = false;
  // The walk passed an account over because the caller's pool says so (resting until a stated reset, or held to one
  // account), not because no account exists: the environment ladder below is for the second case only, and would hand
  // a resting account back. A harness's list is the whole pool: nothing outside it is offered.
  let endedByPool = params.listed !== undefined;

  const hasUntriedDirectFallback = (now: number): boolean => {
    const storedProfiles = store.profiles as Record<string, unknown>;
    const isUsableDirect = (id: string): boolean => {
      if (
        tried.has(id) ||
        isRouterDerivedProfile(storedProfiles, id) ||
        isVirtualAccountCredential(store.profiles[id])
      ) {
        return false;
      }
      if (!store.profiles[id]) {
        return false;
      }
      if (isOperatorDisableActive(store.operatorDisabled?.[id], now)) {
        return false;
      }
      if (isProfileInCooldown(store, id, now)) {
        return false;
      }
      if (hasTerminalOAuthRefreshEvidence(store.usageStats?.[id]?.oauthRefreshFailure)) {
        return false;
      }
      return true;
    };
    if (params.listed) {
      return params.listed.some(isUsableDirect);
    }
    const targetProvider = normalizeProviderIdForAuth(params.provider);
    return Object.keys(store.profiles).some(
      (id) => isUsableDirect(id) && normalizeProviderIdForAuth(store.profiles[id]?.provider ?? "") === targetProvider,
    );
  };

  const narrow = (): void => {
    if (narrowed) {
      return;
    }
    narrowed = true;
    if (params.restrictTo === undefined) {
      return;
    }
    const order =
      params.listed && mixedListed
        ? resolveMixedListedProfileOrder({ cfg: params.cfg, store, listed: params.listed })
        : resolveAuthProfileOrder({
            cfg: params.cfg,
            store,
            provider: params.provider,
            ...(params.listed ? { listed: params.listed } : { routableFor: "chat" as const }),
          });
    // A restriction names an account of this provider's order; one that is not there restricts nothing.
    if (!order.includes(params.restrictTo)) {
      return;
    }
    held = new Set(order.filter((id) => id !== params.restrictTo));
    endedByPool = true;
  };

  // Stop holding the walk to one account. The walk goes on to what it held back, though the held account ended it as
  // the one probe: the others were never looked at.
  const release = (): void => {
    if (held) {
      held = undefined;
      done = false;
    }
  };

  // A credential the walk may hand out: a real one, and, for a sign-in, one the row's address and API may carry.
  const usable = (auth: { apiKey?: string; mode: string }, target: SignInTarget = params.model): string | undefined => {
    const trimmed = auth.apiKey?.trim();
    if (!trimmed || isNonSecretApiKeyMarker(trimmed)) {
      return undefined;
    }
    return signInDestinationRefusal(target, auth.mode) ? undefined : trimmed;
  };

  const next = async (): Promise<AccountAttempt | undefined> => {
    narrow();
    const walkNow = params.now?.() ?? Date.now();
    const targetProvider = normalizeProviderIdForAuth(params.provider);
    for (const [id, cred] of Object.entries(store.profiles)) {
      if (
        isVirtualAccountCredential(cred) &&
        normalizeProviderIdForAuth(cred.provider) === targetProvider &&
        isVirtualConnectionUnreachable(store, id, walkNow).unreachable
      ) {
        skippedUnreachableRouter = true;
        unreachableRouters.add(cred.via.connectionProfileId);
      }
    }
    while (!done) {
      const exclude = held ? new Set([...tried, ...held]) : tried;
      const selection =
        params.listed && mixedListed
          ? selectMixedListedProfile({
              cfg: params.cfg,
              store,
              listed: params.listed,
              exclude,
              allowCooldownProbe: !probeSpent,
              ...(params.preferredProfile ? { preferredProfile: params.preferredProfile } : {}),
            })
          : selectAuthProfile({
              cfg: params.cfg,
              store,
              provider: params.provider,
              exclude,
              // A cooled account is worth one best-effort attempt rather than a
              // refusal that reads as "no account connected", which would be a lie.
              allowCooldownProbe: !probeSpent,
              ...(params.preferredProfile ? { preferredProfile: params.preferredProfile } : {}),
              // A harness's own list, else chat's order: a key kept out of automatic use is not handed out by itself.
              ...(params.listed ? { listed: params.listed } : { routableFor: "chat" as const }),
            });
      if (!selection.profileId) {
        break;
      }
      // The one probe is spent: a second resting account is not called.
      if (selection.allInCooldown && probeSpent) {
        break;
      }
      tried.add(selection.profileId);

      const storedCred = store.profiles[selection.profileId];
      const accountProvider = normalizeProviderId(storedCred?.provider ?? params.provider);
      const storedProfiles = store.profiles as Record<string, unknown>;
      const isVirtual = isVirtualAccountCredential(storedCred);
      const isDerived = !isVirtual && isRouterDerivedProfile(storedProfiles, selection.profileId);

      // Real-upstream virtual accounts (`profile.via`, D-1203 §3): resolve through the single
      // `resolveOutboundTransport` seam, honouring per-model cooldowns and 20 s connectionHealth holds.
      if (isVirtual) {
        if (!requestedModelId) {
          release();
          continue;
        }
        const now = params.now?.() ?? Date.now();
        if (unreachableRouters.has(storedCred.via.connectionProfileId)) {
          skippedUnreachableRouter = true;
          release();
          continue;
        }
        if (isProfileModelInCooldown(store, selection.profileId, requestedModelId, now)) {
          release();
          continue;
        }
        if (storedCred.display?.status === "not_serving") {
          release();
          continue;
        }
        if (storedCred.servedModels.length > 0 && !storedCred.servedModels.includes(requestedModelId)) {
          release();
          continue;
        }
        let clientApiKey: string | undefined;
        try {
          const auth = await resolveApiKeyForProvider({
            provider: accountProvider,
            cfg: params.cfg,
            profileId: selection.profileId,
            store,
            agentDir,
            allowProviderPlugins: false,
            apiKeyOnly: true,
          });
          const trimmedKey = auth.apiKey?.trim();
          clientApiKey = trimmedKey && !isNonSecretApiKeyMarker(trimmedKey) ? trimmedKey : undefined; // secret-scan-ok: resolved runtime credential
        } catch {
          clientApiKey = undefined;
        }
        if (!clientApiKey) {
          release();
          continue;
        }
        const transport = resolveOutboundTransport(
          store,
          selection.profileId,
          `${accountProvider}/${requestedModelId}`,
          "chat",
          {
            api: params.api ?? (params.model.api as ModelApi | undefined),
            clientToken: clientApiKey, // secret-scan-ok: resolved runtime credential
            cfg: params.cfg,
            now: () => now,
          },
        );
        if (!transport.ok) {
          if (transport.reason === "connection_unhealthy") {
            skippedUnreachableRouter = true;
            unreachableRouters.add(storedCred.via.connectionProfileId);
          }
          release();
          continue;
        }
        if (transport.mode === "virtual") {
          if (selection.allInCooldown) {
            if (
              params.probeStatedRest === false &&
              isProviderStatedUsageCooldownActive(store.usageStats?.[selection.profileId], now)
            ) {
              endedByPool = true;
              continue;
            }
            probeSpent = true;
            done = true;
          }
          handedOut += 1;
          return {
            profileId: selection.profileId,
            provider: accountProvider,
            apiKey: transport.token, // secret-scan-ok: resolved runtime credential
            isProbe: selection.allInCooldown,
            virtualTransport: transport,
          };
        }
      }

      // Verify router-derived accounts BEFORE spending the single cooldown probe so a non-serving or
      // router-disabled account never burns the probe or receives an unserved `aN/<model>` call.
      let routerRoute: AccountAttemptRouterRoute | undefined;
      let targetSignIn: SignInTarget = params.model;
      if (isDerived) {
        if (!requestedModelId) {
          release();
          continue;
        }
        const info = resolveRouterAccountFamily(
          store,
          selection.profileId,
          params.readDerivedAccounts ? { readDerivedAccounts: params.readDerivedAccounts } : undefined,
        );
        if (!info || info.disabledInRouter) {
          release();
          continue;
        }
        if (unreachableRouters.has(info.from)) {
          skippedUnreachableRouter = true;
          release();
          continue;
        }
        const now = Date.now();
        if (isRouterConnectionUnreachable(info.from, now)) {
          if (hasUntriedDirectFallback(now)) {
            skippedUnreachableRouter = true;
            unreachableRouters.add(info.from);
            release();
            continue;
          }
          if (!claimRouterConnectionProbe(info.from, now)) {
            skippedUnreachableRouter = true;
            unreachableRouters.add(info.from);
            endedByPool = true;
            release();
            continue;
          }
        }
        let routerModelId: string | undefined;
        if (params.resolveRouterTarget) {
          const resolvedTarget = await params.resolveRouterTarget({
            routerProvider: accountProvider,
            requestedProvider: params.provider,
            requestedModelId,
            info,
          });
          if (!resolvedTarget) {
            release();
            continue;
          }
          routerModelId = resolvedTarget.routerModelId;
          targetSignIn = resolvedTarget.model;
        } else if (
          normalizeProviderIdForAuth(accountProvider) === normalizeProviderIdForAuth(params.provider) ||
          routerAccountServesProvider(info, params.provider)
        ) {
          routerModelId = requestedModelId;
        }
        if (!routerModelId) {
          release();
          continue;
        }
        const verified = resolveRouterAccountRoute({
          provider: accountProvider,
          profileId: selection.profileId,
          modelId: routerModelId,
          storedProfiles,
          ...(params.readDerivedAccounts ? { readDerivedAccounts: params.readDerivedAccounts } : {}),
        });
        if (!verified) {
          release();
          continue;
        }
        routerRoute = {
          prefix: verified.route.prefix,
          ref: verified.ref,
          routerModelId,
          from: info.from,
          upstreamFamily: info.serviceType,
        };
      }

      if (selection.allInCooldown) {
        // Its provider said when it returns, and the caller will say so: not called, and the walk looks on for an
        // account whose rest is only the runtime's inference.
        if (
          params.probeStatedRest === false &&
          isProviderStatedUsageCooldownActive(store.usageStats?.[selection.profileId], Date.now())
        ) {
          endedByPool = true;
          continue;
        }
        // The probe is the last attempt of the walk either way: a second cooled
        // account is another request against a limit that is already known hit.
        probeSpent = true;
        done = true;
      }
      let apiKey: string | undefined;
      try {
        const auth = await resolveApiKeyForProvider({
          provider: accountProvider,
          cfg: params.cfg,
          profileId: selection.profileId,
          store,
          agentDir,
          allowProviderPlugins: false,
          ...(keysOnly || isDerived ? { apiKeyOnly: true } : {}),
        });
        apiKey = usable(auth, targetSignIn); // secret-scan-ok: a resolved credential, never logged
      } catch {
        apiKey = undefined;
      }
      if (!apiKey) {
        // A profile whose credential will not resolve is not an attempt; the
        // walk moves on rather than spending the caller's request on it. That
        // holds for the one account a walk is held to as well: it cannot
        // serve, so the walk is held to it no longer.
        release();
        continue;
      }
      handedOut += 1;
      return {
        profileId: selection.profileId,
        provider: accountProvider,
        apiKey,
        isProbe: selection.allInCooldown,
        ...(routerRoute ? { routerRoute } : {}),
      };
    }
    if (ladderTried || handedOut > 0 || endedByPool) {
      return undefined;
    }
    ladderTried = true;
    try {
      const auth = await resolveApiKeyForProvider({
        provider: params.provider,
        cfg: params.cfg,
        store,
        agentDir,
        allowProviderPlugins: false,
        routableFor: "chat",
        ...(keysOnly ? { apiKeyOnly: true } : {}),
      });
      const apiKey = usable(auth); // secret-scan-ok: a resolved credential, never logged
      if (!apiKey) {
        return undefined;
      }
      handedOut += 1;
      return { provider: normalizeProviderId(params.provider), apiKey, isProbe: false };
    } catch {
      return undefined;
    }
  };

  const skipRouterConnection = (from: string): void => {
    const key = from.trim();
    if (!key) {
      return;
    }
    unreachableRouters.add(key);
    release();
  };

  return {
    next,
    attempts: () => handedOut,
    store,
    agentDir,
    liftRestriction: release,
    skipRouterConnection,
    routerUnreachable: () => skippedUnreachableRouter,
  };
}

/**
 * Whether an upstream refusal is worth trying the caller's next account.
 *
 * Read from the canon reason table rather than a status list of this module's
 * own: `rotationWorthy` is the column that says "THIS ACCOUNT cannot serve the
 * request", and the classifier behind it already carries the corrections that
 * cost incidents -- a bare 404 is `model_not_found` and rotates nothing (#686),
 * a 429 whose body says "recharge" is `billing`, a 403 naming a model is not an
 * auth failure.
 */
export function shouldTryNextAccount(status: number, body?: string): boolean {
  const reason = classifyFailoverReasonFromHttpStatus(status, body);
  return reason !== null && REASON_POLICY[reason].rotationWorthy;
}
