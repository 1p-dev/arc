import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles.js";
import { accountUseRefusal } from "../agents/auth-profiles/account-use-refusal.js";
import { isProfileModelInCooldown } from "../agents/auth-profiles/model-cooldowns.js";
import { isVirtualConnectionUnreachable, resolveAuthProfileOrder } from "../agents/auth-profiles/order.js";
import { reservedLast } from "../agents/auth-profiles/placement-strategy.js";
import { planOwnStopMatcher } from "../agents/auth-profiles/plan-own-stop.js";
import { listProfilesForProvider } from "../agents/auth-profiles/provider-profiles.js";
import { selectAuthProfile } from "../agents/auth-profiles/select.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { isVirtualAccountCredential } from "../agents/auth-profiles/virtual-account-fields.js";
import { evaluateAvailability } from "../agents/availability/evaluate.js";
import { isNonSecretApiKeyMarker } from "../agents/model-auth-markers.js";
import { resolveApiKeyForProvider } from "../agents/model-auth.js";
import { readOperatorDisabledProviderIds } from "../agents/model-selection.js";
import { classifyFailoverReasonFromHttpStatus } from "../agents/pi-embedded-helpers/errors.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../agents/provider-id.js";
import { resolveOutboundTransport, type ResolvedVirtualTransport } from "../agents/providers/outbound-transport.js";
import { routerConnectionOf } from "../agents/providers/router-credential-binding.js";
import { type SignInTarget, signInDestinationRefusal } from "../agents/providers/sign-in-destination.js";
import { switchedOffRouterOf } from "../agents/providers/switched-off.js";
import { isVirtualAccountProfileId } from "../agents/providers/virtual-account-adapter.js";
import { readAccountPool } from "../agents/routing/pools-store.js";
import type { AvailabilityCaller } from "../canon/availability-verdict.js";
import { isProviderStatedUsageCooldownActive } from "../canon/availability.js";
import { REASON_POLICY } from "../canon/reason-policy.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelApi } from "../config/types.models.js";
import type { TurnUseContext } from "../sessions/turn-use-context.js";
import { accountAtLimit } from "./harness-pool/entry-account.js";
import { refuseSwitchedOffProvider } from "./protocol-proxy-provider-off.js";

/**
 * Which account serves a forwarded model request, one account at a time: the walk every model endpoint that forwards
 * a caller's request on the provider's own wire shares (the strict Anthropic endpoint, the OpenAI Responses forward,
 * and the Gemini forward). It knows no provider's wire: it hands out credentials, and the endpoint puts them on its own wire.
 *
 * Synced virtual accounts (`profile.via`) already carry their real upstream provider and servedModels, so one unified
 * walk handles both direct and virtual accounts:
 * - Candidate filtering honours `evaluateAvailability({ kind: "chat", modelRef, poolId, caller })` when a pool is bound.
 * - Direct accounts resolve credentials via `resolveApiKeyForProvider`.
 * - Virtual accounts resolve outbound transport via `resolveOutboundTransport` + `adapter.connectionHealth` + per-model cooldowns.
 */

/** One account attempt: the credential, and who it came from. */
export type AccountAttempt = {
  /** Absent when the credential came from the environment or inline config. */
  profileId?: string;
  /** The account's own stored provider (e.g. `"anthropic"`, `"openai-codex"`, `"google"`). */
  provider?: string;
  apiKey: string;
  /** True when every eligible account was cooled and this is the one probe. */
  isProbe: boolean;
  /** Present for a real-upstream `profile.via` virtual account resolved via `resolveOutboundTransport`. */
  virtualTransport?: ResolvedVirtualTransport;
};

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
  /** The account the walk is held to (`holdTo`) met a limit that leaves no mark on it: the others may serve. */
  releaseHoldAtLimit?: () => void;
  /** Skip all remaining virtual accounts sharing connection `from` for the rest of this walk. */
  skipRouterConnection?: (from: string) => void;
  /** True when the walk skipped at least one virtual account because its router connection was backed off. */
  routerUnreachable?: () => boolean;
};

/** What a harness's pool asks of the walk (`harness-pool/pool.ts`); an ordinary caller passes none and gets the plain walk. */
export type AccountWalkPreferences = {
  /** The account the caller is on, used while it is usable. */
  preferredProfile?: string;
  /** The only account to try: a walk that cannot serve from it ends rather than moving on. */
  restrictTo?: string;
  /**
   * The account a routing entry names (`harness-pool/entry-account.ts`): no other is offered until this one is at its
   * usage limit. Unlike `restrictTo`, a refusal that is not a limit does not let the walk move on.
   */
  holdTo?: string;
  /** The accounts that pay as `holdTo` does (`harness-pool/same-payer.ts`): offered after it, under the same hold. */
  holdWith?: readonly string[];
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
  /** Optional Account Pool ID evaluated through `evaluateAvailability` (Mode 1 endpoint-routed harnesses). */
  poolId?: string;
  /** Caller authority for `evaluateAvailability` (defaults to `"automatic"`). */
  caller?: AvailabilityCaller;
  /**
   * The turn the walk serves (`sessions/turn-use-context.ts`): an account its switches keep from such a turn
   * (`accountUseRefusal`) is never offered (Use in Arc, T-1206).
   */
  turnContext?: Partial<TurnUseContext>;
};

/** Throws a `ProtocolRequestError` (403) when the provider is switched off (`protocol-proxy-provider-off.ts`). */
export function createAccountWalk(
  params: {
    provider: string;
    model: SignInTarget;
    cfg?: PlayerOneConfig;
    agentDir?: string;
    store?: AuthProfileStore;
    apiKeyOnly?: boolean;
    /** Requested model id (plain, without provider prefix). Required to resolve `profile.via` virtual accounts. */
    modelId?: string;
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
  // The account the caller is on or held to, when it has one: behind a switched-off router, no other takes its place.
  const own = params.restrictTo ?? params.holdTo ?? params.preferredProfile;
  refuseSwitchedOffProvider({
    provider: params.provider,
    ...(requestedModelId ? { modelId: requestedModelId } : {}),
    accounts: { store, ids: own ? [own] : (params.listed ?? listProfilesForProvider(store, params.provider)) },
  });

  // When a Mode 1 poolId is bound and modelId is known, consult the single availability verdict engine
  // so pool `disabledKinds` and per-pool account membership govern candidate eligibility cleanly.
  const normalizedBoundPoolId = params.poolId?.trim().toLowerCase() || undefined;
  const isNonDefaultBoundPool = Boolean(normalizedBoundPoolId && normalizedBoundPoolId !== "default");
  const switchedOff = readOperatorDisabledProviderIds();
  const initialExcluded = new Set<string>(
    Object.keys(store.profiles).filter((id) => {
      const cred = store.profiles[id];
      if (keysOnly && cred?.type !== "api_key") {
        return true;
      }
      if (switchedOffRouterOf(store, id, switchedOff) !== undefined) {
        return true;
      }
      // An account switched off for this kind of turn (unattended, from outside) is never offered (T-1206).
      if (params.turnContext && accountUseRefusal(store, id, params.turnContext) !== undefined) {
        return true;
      }
      // Legacy router-derived accounts (pre-D-1203 `metadata.routerDerivedFrom`) are never walked as
      // plain router connection accounts.
      const meta = (cred as { metadata?: { routerDerivedFrom?: unknown } } | undefined)?.metadata;
      return typeof meta?.routerDerivedFrom === "string" && meta.routerDerivedFrom.trim().length > 0;
    }),
  );
  let poolDisabledForChat = false;
  let poolDerivedListed: string[] | undefined;
  if (normalizedBoundPoolId && requestedModelId) {
    const verdict = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: normalizeProviderId(params.provider), model: requestedModelId },
        poolId: normalizedBoundPoolId,
        caller: params.caller ?? "automatic",
        ...(params.turnContext ? { context: params.turnContext } : {}),
        ...(params.now ? { now: params.now() } : {}),
      },
      { store, agentDir },
    );
    if (verdict.reason === "disabled_capability_for_pool" || verdict.reason === "not_in_pool") {
      poolDisabledForChat = true;
    } else if (verdict.accounts.length > 0) {
      const inPoolOrder: string[] = [];
      for (const account of verdict.accounts) {
        if (account.status === "not_in_pool") {
          initialExcluded.add(account.profileId);
        } else {
          inPoolOrder.push(account.profileId);
        }
      }
      if (isNonDefaultBoundPool && inPoolOrder.length === 0) {
        poolDisabledForChat = true;
      } else if (params.listed === undefined) {
        const routableSet = new Set(
          resolveAuthProfileOrder({
            cfg: params.cfg,
            store,
            provider: params.provider,
            poolId: normalizedBoundPoolId,
            routableFor: "chat",
            ...(params.turnContext ? { turnContext: params.turnContext } : {}),
          }),
        );
        poolDerivedListed = inPoolOrder.filter((id) => routableSet.has(id));
      }
    }
  } else if (isNonDefaultBoundPool && normalizedBoundPoolId) {
    const boundPool = (() => {
      try {
        return readAccountPool(normalizedBoundPoolId);
      } catch {
        return undefined;
      }
    })();
    if (!boundPool || boundPool.disabledKinds?.chat === true) {
      poolDisabledForChat = true;
    } else if (params.listed === undefined) {
      const routableSet = new Set(
        resolveAuthProfileOrder({
          cfg: params.cfg,
          store,
          provider: params.provider,
          poolId: normalizedBoundPoolId,
          routableFor: "chat",
          ...(params.turnContext ? { turnContext: params.turnContext } : {}),
        }),
      );
      poolDerivedListed = boundPool.accountOrder.filter((id) => routableSet.has(id));
    }
  }
  const walked = params.listed ?? poolDerivedListed;
  // An account the owner keeps back is asked once the list's others have no room.
  const effectiveListed =
    walked &&
    reservedLast(walked, params.cfg, {
      listed: true,
      ...(normalizedBoundPoolId ? { poolId: normalizedBoundPoolId } : {}),
    });

  const tried = new Set<string>(initialExcluded);
  let handedOut = 0;
  let probeSpent = false;
  let ladderTried = false;
  let done = poolDisabledForChat;
  const unreachableRouters = new Set<string>();
  let skippedUnreachableRouter = false;
  let held: Set<string> | undefined;
  let narrowed = false;
  let holdTo = params.holdTo;
  // Chosen by the selector, so it could serve but for a rest. One it never chooses can't be used, and is not let go
  // for a limit it still carries.
  let holdReached = false;
  // Set to wait (`restrictTo`), the caller stays on the named account at its limit too.
  const waits = params.restrictTo !== undefined;
  let endedByPool = effectiveListed !== undefined || isNonDefaultBoundPool || poolDisabledForChat;

  const narrow = (): void => {
    if (narrowed) {
      return;
    }
    narrowed = true;
    if (params.restrictTo === undefined) {
      return;
    }
    const order = resolveAuthProfileOrder({
      cfg: params.cfg,
      store,
      provider: params.provider,
      ...(effectiveListed ? { listed: effectiveListed } : { routableFor: "chat" as const }),
      ...(params.turnContext ? { turnContext: params.turnContext } : {}),
    });
    if (!order.includes(params.restrictTo)) {
      return;
    }
    held = new Set(order.filter((id) => id !== params.restrictTo));
    endedByPool = true;
  };

  const release = (): void => {
    if (held) {
      held = undefined;
      done = false;
    }
  };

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
      if (holdTo !== undefined && !waits && holdReached && accountAtLimit(store, holdTo, requestedModelId, walkNow)) {
        holdTo = undefined;
      }
      const exclude = new Set([...tried, ...(held ?? [])]);
      if (holdTo !== undefined) {
        for (const id of Object.keys(store.profiles)) {
          if (id !== holdTo && !params.holdWith?.includes(id)) {
            exclude.add(id);
          }
        }
      }
      const selection = selectAuthProfile({
        cfg: params.cfg,
        store,
        provider: params.provider,
        exclude,
        allowCooldownProbe: !probeSpent,
        now: walkNow,
        isPastPlanStop: planOwnStopMatcher({ store, provider: params.provider, cfg: params.cfg, now: walkNow }),
        ...(params.preferredProfile ? { preferredProfile: params.preferredProfile } : {}),
        ...(requestedModelId ? { restingModelId: requestedModelId } : {}),
        ...(effectiveListed ? { listed: effectiveListed } : { routableFor: "chat" as const }),
      });
      if (!selection.profileId) {
        break;
      }
      if (selection.allInCooldown && probeSpent) {
        break;
      }
      tried.add(selection.profileId);
      holdReached ||= selection.profileId === holdTo;

      const storedCred = store.profiles[selection.profileId];
      const accountProvider = normalizeProviderId(storedCred?.provider ?? params.provider);
      const isVirtual = isVirtualAccountCredential(storedCred);
      // A router account id whose credential is not a router account (no via) holds only the router's client
      // key: never hand it out for a direct send. A direct sign-in stored under such an id stays usable (T-1206).
      if (
        !isVirtual &&
        isVirtualAccountProfileId(selection.profileId) &&
        storedCred?.type !== "oauth" &&
        storedCred?.type !== "token"
      ) {
        release();
        continue;
      }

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
            ...(normalizedBoundPoolId ? { poolId: normalizedBoundPoolId } : {}),
            ...(effectiveListed ? { listed: effectiveListed } : {}),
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
            ...(normalizedBoundPoolId ? { poolId: normalizedBoundPoolId } : {}),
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

      if (selection.allInCooldown) {
        if (
          params.probeStatedRest === false &&
          isProviderStatedUsageCooldownActive(store.usageStats?.[selection.profileId], params.now?.() ?? Date.now())
        ) {
          endedByPool = true;
          continue;
        }
        probeSpent = true;
        done = true;
      }
      let apiKey: string | undefined;
      try {
        const auth = await resolveApiKeyForProvider({
          provider: accountProvider,
          cfg: params.cfg,
          profileId: selection.profileId,
          ...(normalizedBoundPoolId ? { poolId: normalizedBoundPoolId } : {}),
          ...(effectiveListed ? { listed: effectiveListed } : {}),
          store,
          agentDir,
          allowProviderPlugins: false,
          ...(keysOnly ? { apiKeyOnly: true } : {}),
        });
        apiKey = usable(auth, params.model); // secret-scan-ok: a resolved credential, never logged
      } catch {
        apiKey = undefined;
      }
      if (!apiKey) {
        release();
        continue;
      }
      handedOut += 1;
      return {
        profileId: selection.profileId,
        provider: accountProvider,
        apiKey,
        isProbe: selection.allInCooldown,
      };
    }
    if (ladderTried || handedOut > 0 || endedByPool || holdTo !== undefined) {
      return undefined;
    }
    ladderTried = true;
    try {
      const auth = await resolveApiKeyForProvider({
        provider: params.provider,
        cfg: params.cfg,
        ...(normalizedBoundPoolId ? { poolId: normalizedBoundPoolId } : {}),
        store,
        agentDir,
        allowProviderPlugins: false,
        routableFor: "chat",
        skipTurnedOff: true,
        ...(keysOnly ? { apiKeyOnly: true } : {}),
        ...(params.turnContext ? { turnContext: params.turnContext } : {}),
      });
      // The ladder sends direct, with no account id, so it never hands out a router's key: the walk above already
      // offered every router account through its router, and a router it skipped (unreachable, cooled, not serving)
      // is no reason to send that router's key to the provider's own host (T-1206, review of #1008).
      const ladderCred = auth.profileId ? store.profiles[auth.profileId] : undefined;
      const directSignIn = ladderCred?.type === "oauth" || ladderCred?.type === "token";
      if (
        auth.profileId &&
        ((isVirtualAccountProfileId(auth.profileId) && !directSignIn) || routerConnectionOf(store, auth.profileId))
      ) {
        return undefined;
      }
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
    releaseHoldAtLimit: () => {
      if (!waits) {
        holdTo = undefined;
      }
    },
    skipRouterConnection,
    routerUnreachable: () => {
      if (skippedUnreachableRouter) {
        return true;
      }
      const now = params.now?.() ?? Date.now();
      const targetProvider = normalizeProviderId(params.provider);
      for (const [profileId, cred] of Object.entries(store.profiles)) {
        if (normalizeProviderId(cred.provider) !== targetProvider) {
          continue;
        }
        if (isVirtualConnectionUnreachable(store, profileId, now).unreachable) {
          return true;
        }
      }
      return false;
    },
  };
}

/**
 * Whether an upstream refusal is worth trying the caller's next account.
 */
export function shouldTryNextAccount(status: number, body?: string): boolean {
  const reason = classifyFailoverReasonFromHttpStatus(status, body);
  return reason !== null && REASON_POLICY[reason].rotationWorthy;
}
