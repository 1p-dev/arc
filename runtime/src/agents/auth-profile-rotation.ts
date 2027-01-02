// Run an operation across a provider's accounts, rotating when one of them is
// the thing that failed.
//
// The runner has always done this, but as closures inside `runEmbeddedPiSession`
// that capture a dozen mutable locals -- so every OTHER dispatch path in the
// runtime silently got "one account, never rotate". The compactor is where that
// surfaced: it dispatches directly, so an operator with several Anthropic
// accounts (two expired) saw `403 terminated` on every compaction while normal
// turns rotated to the healthy account and carried on.
//
// This is the extracted loop, deliberately free of any caller's vocabulary.
// It decides NOTHING on its own: order, cooldowns and the "a pin is a
// preference, not a lock" rule all come from `selectAuthProfile`; credential
// resolution from `getApiKeyForModel`; failure classification from
// the one-shot provider-account failure reporter. The only thing added here is
// the loop itself.
//
// Rotation is always PROVIDER-SCOPED: candidates come from
// `listProfilesForProvider` for the model's own provider, so this can never
// send one provider's credential to another (the F5 2026-08-02 guard).
//
// The rotation of raw environment keys that media understanding and Gemini
// embeddings once ran is gone (plan one-provider-connection, phases 1 and 5):
// no part calls a provider on a key from the environment.

import type { Api, Model } from "@earendil-works/pi-ai";
import { profilesRefusingModel } from "../canon/model-account-refusal.js";
import {
  attemptProviderDispatch,
  type ProviderResultAssessment,
  verdictFromAssessment,
} from "../canon/provider-result.js";
import type { PlayerOneConfig } from "../config/config.js";
import { prepareProviderRuntimeAuth } from "../plugins/provider-runtime.runtime.js";
import {
  type AuthProfileStore,
  listProfilesForProvider,
  loadAuthProfileStoreForRuntime,
  resolveAuthProfileOrder,
  selectAuthProfile,
} from "./auth-profiles.js";
import { accountUseRefusalMessage, everyAccountOffInArc } from "./auth-profiles/account-use-refusal.js";
import { accountOffMessage, namedAccountOff } from "./auth-profiles/named-account-off.js";
import { attemptOAuthRefreshRescue } from "./auth-profiles/oauth-refresh-rescue.js";
import { planOwnStopMatcher } from "./auth-profiles/plan-own-stop.js";
import type { AccountUse } from "./auth-profiles/routability.js";
import { staysOnItsAccount } from "./auth-profiles/stays-on-account.js";
import { virtualProfilesNotServingModel } from "./auth-profiles/virtual-account-fields.js";
import {
  classifyProviderAccountFailure,
  createProviderAccountFailureReporter,
} from "./cooldown/provider-account-failure.js";
import { describeFailoverError, FailoverError } from "./failover-error.js";
import { getApiKeyForModel } from "./model-auth.js";
import { newDefaultWouldBill } from "./providers/model-declined-by-accounts.js";
import { OutboundTransportError } from "./providers/outbound-transport.js";
import { describeProviderNotInPool } from "./providers/provider-access-message.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "./routing/pool-fence-seen.js";
import { isPoolListFenced, UNREADABLE_ACCOUNT_POOL_ID } from "./routing/pools-store.js";
import { refusalMayNameAccounts } from "./turn-use-scope.js";

// Injected rather than imported directly at each call site, matching
// auth-profiles/usage.ts: the store read and the credential resolution both
// touch the filesystem and the keychain, which a unit test must not.
const rotationDeps = {
  loadAuthProfileStoreForRuntime,
  getApiKeyForModel,
  prepareProviderRuntimeAuth,
  attemptOAuthRefreshRescue,
};

export const __testing = {
  setDepsForTest(overrides: Partial<typeof rotationDeps> | null) {
    rotationDeps.loadAuthProfileStoreForRuntime =
      overrides?.loadAuthProfileStoreForRuntime ?? loadAuthProfileStoreForRuntime;
    rotationDeps.getApiKeyForModel = overrides?.getApiKeyForModel ?? getApiKeyForModel;
    rotationDeps.prepareProviderRuntimeAuth = overrides?.prepareProviderRuntimeAuth ?? prepareProviderRuntimeAuth;
    rotationDeps.attemptOAuthRefreshRescue = overrides?.attemptOAuthRefreshRescue ?? attemptOAuthRefreshRescue;
  },
};

/**
 * The credential one attempt runs on. `profileId` is absent on the env-key
 * path, where there is exactly one binding and nothing to rotate to.
 */
export type AuthProfileBinding = {
  profileId?: string;
  apiKey?: string;
  /** Set only when the provider plugin rewrites it for this account. */
  baseUrl?: string;
  /**
   * Request headers to send WITH this binding. Never assemble these yourself
   * from a value resolved before rotation -- see `inheritedHeaders`.
   */
  headers?: Record<string, string>;
  /** True once this is not the account the caller started on. */
  rotated: boolean;
};

/**
 * Headers that carry a credential rather than describing the request.
 *
 * These are dropped the moment we move to a different account, because a
 * provider client merges caller headers OVER the auth it derives from the api
 * key (pi-ai's `mergeHeaders(..., optionsHeaders)` puts them last). Carrying
 * the original account's `authorization` alongside the new account's key would
 * send the dead credential and make rotation look like it ran while changing
 * nothing -- the exact failure this module exists to fix, one layer down.
 */
const CREDENTIAL_HEADER_NAMES = new Set(["authorization", "x-api-key", "api-key", "cf-aig-authorization"]);

/**
 * Drop credential headers resolved for a DIFFERENT account, keeping everything
 * else (beta flags, routing and identity headers) intact.
 */
export function stripCredentialHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  const kept = Object.entries(headers).filter(([name]) => !CREDENTIAL_HEADER_NAMES.has(name.toLowerCase()));
  return kept.length === Object.keys(headers).length ? headers : Object.fromEntries(kept);
}

export type AuthProfileRotationEvent =
  | { kind: "rotate"; from: string; to: string; reason: string; message: string }
  | { kind: "probe"; profileId: string }
  | { kind: "exhausted"; tried: number; message: string }
  | { kind: "resolve_failed"; profileId: string; message: string }
  /** The one-shot #498 rescue was ATTEMPTED on this profile: `refreshed`
   * means the same account retries next with a fresh credential and no bench
   * was recorded; `refresh_failed` means the failure now earns today's
   * bench-and-rotate path. Skipped rescues emit nothing. */
  | { kind: "refresh_rescue"; profileId: string; outcome: "refreshed" | "refresh_failed" };

export type AuthProfileRotationParams<T> = {
  model: Model<Api>;
  cfg?: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  runId?: string;
  /** The caller's pinned/active account. A preference, never a lock. */
  preferredProfileId?: string;
  /** Arc placed `preferredProfileId`, nobody named it: once it is switched off, the next account may answer. */
  preferredPlaced?: boolean;
  /** Active account pool id: fences rotation and credential resolution strictly to this pool (or Default when omitted). */
  poolId?: string;
  /** Hard payer-affinity allowlist intersected with the active pool. */
  allowedProfiles?: readonly string[];
  /** Who chose the model (`AuthProfileOrderParams.use`). */
  use?: AccountUse;
  /**
   * The binding the caller would have used on its own. Used verbatim when the
   * provider has no auth profiles, and as the fallback when the store cannot be
   * read -- so a provider on an env key behaves exactly as it did before
   * rotation was introduced.
   */
  fallback: Omit<AuthProfileBinding, "rotated" | "headers">;
  /**
   * Headers already resolved for `preferredProfileId`. Passed straight through
   * on the caller's own account and stripped of credentials on any other, so
   * `attempt` can use `binding.headers` without knowing rotation happened.
   */
  inheritedHeaders?: Record<string, string>;
  attempt: (binding: AuthProfileBinding) => Promise<T>;
  /**
   * Allow ONE last-resort attempt on a cooled account when every candidate is
   * benched. Right for callers where giving up is worse than a likely-doomed
   * request (compaction: the thread cannot continue without it); wrong for
   * callers that have somewhere better to fail over to.
   */
  allowCooldownProbe?: boolean;
  /** Where the call goes when it must leave `preferredProfileId`: the placer, over the healthy accounts left. */
  chooseMove?: (available: readonly string[], store: AuthProfileStore) => string | undefined;
  onEvent?: (event: AuthProfileRotationEvent) => void;
  now?: () => number;
};

/**
 * Failures that mean THIS ACCOUNT cannot serve the request, so trying the next
 * one is worth a round trip.
 *
 * A whitelist, deliberately, rather than the excludes-list
 * `resolveAuthProfileFailureReason` applies on its own. Rotation costs a live
 * provider call per account and benches the account it moves off, so anything
 * not positively identified as account-specific -- an overflow, a malformed
 * request, an empty response, a bug in the caller -- must surface as itself
 * instead of quietly burning the operator's remaining accounts.
 */
/**
 * Should this error move the work to a different account?
 *
 * Runs the failure through the SAME classifier the runner uses, so a transient
 * provider throttle (Anthropic's bare "Rate limited") or a provider-wide 529
 * resolves to "do not bench this account" here exactly as it does there.
 */
export function isAuthProfileRotationWorthy(error: unknown): {
  rotate: boolean;
  reason: string;
  message: string;
} {
  const verdict = classifyProviderAccountFailure(error);
  return {
    rotate: verdict.shouldRotate,
    reason: verdict.profileFailureReason ?? verdict.failoverReason ?? "unclassified",
    message: verdict.message,
  };
}

function loadStore(agentDir?: string): AuthProfileStore | null {
  try {
    return rotationDeps.loadAuthProfileStoreForRuntime(agentDir, {
      readOnly: true,
      allowKeychainPrompt: false,
      mode: "canonical-no-external-sync",
    });
  } catch {
    return null;
  }
}

async function resolveBinding(params: {
  model: Model<Api>;
  cfg?: PlayerOneConfig;
  agentDir?: string;
  workspaceDir?: string;
  store: AuthProfileStore;
  profileId: string;
  poolId?: string;
  allowedProfiles?: readonly string[];
  use?: AccountUse;
  rotated: boolean;
  inheritedHeaders?: Record<string, string>;
}): Promise<AuthProfileBinding> {
  const headers = params.rotated ? stripCredentialHeaders(params.inheritedHeaders) : params.inheritedHeaders;
  const resolved = await rotationDeps.getApiKeyForModel({
    model: params.model,
    cfg: params.cfg,
    profileId: params.profileId,
    ...(params.poolId ? { poolId: params.poolId } : {}),
    ...(params.allowedProfiles !== undefined ? { allowedProfiles: params.allowedProfiles } : {}),
    ...(params.use ? { use: params.use } : {}),
    store: params.store,
    agentDir: params.agentDir,
  });
  if (!resolved.apiKey) {
    if (resolved.mode !== "aws-sdk") {
      throw new Error(`No API key resolved for provider "${params.model.provider}" (auth mode: ${resolved.mode}).`);
    }
    return { profileId: resolved.profileId ?? params.profileId, headers, rotated: params.rotated };
  }
  // A provider plugin may rewrite the base URL or swap in a per-account runtime
  // token. Skipping it would send one account's credential to another account's
  // endpoint.
  const prepared = await rotationDeps.prepareProviderRuntimeAuth({
    provider: params.model.provider,
    config: params.cfg,
    workspaceDir: params.workspaceDir,
    env: process.env,
    context: {
      config: params.cfg,
      agentDir: params.agentDir,
      workspaceDir: params.workspaceDir,
      env: process.env,
      provider: params.model.provider,
      modelId: params.model.id,
      model: params.model,
      apiKey: resolved.apiKey, // secret-scan-ok -- resolved credential handed to the provider plugin
      authMode: resolved.mode,
      profileId: resolved.profileId,
    },
  });
  return {
    profileId: resolved.profileId ?? params.profileId,
    apiKey: prepared?.apiKey ?? resolved.apiKey, // secret-scan-ok -- resolved provider credential, not a literal
    baseUrl: prepared?.baseUrl,
    headers,
    rotated: params.rotated,
  };
}

/**
 * Run `attempt` once per usable account of the model's provider until one
 * succeeds.
 *
 * A failure that is not account-specific propagates from the first attempt --
 * rotating on it would burn healthy accounts on a problem no account can fix.
 */
export async function runWithAuthProfileRotation<T>(params: AuthProfileRotationParams<T>): Promise<T> {
  const provider = params.model.provider;
  const attemptFallback = () =>
    params.attempt({ ...params.fallback, headers: params.inheritedHeaders, rotated: false });
  let store = loadStore(params.agentDir);
  const candidates = store ? listProfilesForProvider(store, provider) : [];
  if (!store || candidates.length === 0) {
    // Env key, inline key, or an unreadable store: one binding, no rotation.
    return attemptFallback();
  }
  // Use in Arc (T-1206): a provider whose every account is off in Arc is tried on none of them and on no fallback
  // binding either: the caller's own binding may hold an off account's key (pi's registry), so no attempt is made.
  if (everyAccountOffInArc(store, candidates)) {
    throw new FailoverError(accountUseRefusalMessage(store, candidates[0], "not_used_in_arc"), {
      reason: "no_usable_account",
      code: "not_used_in_arc",
      provider,
      model: params.model.id,
    });
  }

  const chooseMove = params.chooseMove;
  /** Named for the selection, unless Arc placed it and it was switched off since. */
  const preferredSourceIn = (current: AuthProfileStore) =>
    params.preferredProfileId &&
    !(
      params.preferredPlaced &&
      namedAccountOff({
        store: current,
        profileId: params.preferredProfileId,
        provider,
        ...(params.poolId ? { poolId: params.poolId } : {}),
      })
    )
      ? { preferredSource: "user" as const }
      : {};

  // #732: accounts that already refused THIS model are not knocked on again
  // while the memo stands. Seeded into `tried` so selection passes over them
  // exactly as it does an account this run has already burned.
  // A router's derived account serves only its own models (router full integration, S3).
  const tried = new Set<string>([
    ...profilesRefusingModel({
      provider,
      modelId: params.model.id,
      profileIds: candidates,
    }),
    ...virtualProfilesNotServingModel({
      profiles: store.profiles,
      profileIds: candidates,
      modelId: params.model.id,
    }),
  ]);
  // The provider allows no move between accounts: the caller's own is the only one to ask, until that account itself
  // turns out not to be usable.
  let onlyAccount =
    params.preferredProfileId &&
    staysOnItsAccount({
      store,
      profileId: params.preferredProfileId,
      provider,
      modelId: params.model.id,
      now: params.now?.(),
    })
      ? [params.preferredProfileId]
      : undefined;
  if ((onlyAccount ?? candidates).every((id) => tried.has(id))) {
    // Every account has refused: asking again would spend a live request per
    // account to be told the same thing. Raise the verdict the model chain
    // reads, so the walk moves to the next model instead of the next account.
    throw new FailoverError(
      onlyAccount
        ? `${provider}/${params.model.id} is not available on the account this chat uses.`
        : `${provider}/${params.model.id} is not included in the plan of any connected account.`,
      { reason: "model_unavailable_on_account", provider, model: params.model.id },
    );
  }
  // One-shot, mirroring the runner: three benched accounts should cost one
  // hopeful request, not three guaranteed failures.
  let probeAvailable = params.allowCooldownProbe ?? true;
  let lastError: unknown;
  // #498: profiles that already spent their one refresh rescue this run, and
  // the profile a successful rescue retries next, bypassing selection -- the
  // whole point is that THIS account is healthy again with a fresh credential.
  const rescuedProfiles = new Set<string>();
  let rescueRetryProfileId: string | undefined;

  for (;;) {
    let profileId: string;
    if (rescueRetryProfileId !== undefined) {
      profileId = rescueRetryProfileId;
      rescueRetryProfileId = undefined;
    } else {
      const selectionStore = store;
      const selectable = onlyAccount ?? params.allowedProfiles;
      const selectionNow = params.now?.();
      const selection = selectAuthProfile({
        cfg: params.cfg,
        store,
        provider,
        modelId: params.model.id,
        ...(params.poolId ? { poolId: params.poolId } : {}),
        ...(selectable !== undefined ? { allowedProfiles: selectable } : {}),
        ...(params.use ? { use: params.use } : {}),
        preferredProfile: params.preferredProfileId,
        exclude: tried,
        allowCooldownProbe: probeAvailable,
        routableFor: "chat",
        isPastPlanStop: planOwnStopMatcher({ store, provider, cfg: params.cfg, now: selectionNow }),
        // The caller's active account is the one the chat is already running on
        // (a user's pin, or an account the walk admitted): a choice already made,
        // so the rotation keeps it even when it is kept out of automatic use.
        ...preferredSourceIn(store),
        ...(chooseMove ? { chooseMove: (available: readonly string[]) => chooseMove(available, selectionStore) } : {}),
        now: selectionNow,
      });
      const selected = selection.profileId;
      if (!selected || (selection.allInCooldown && !selection.isProbe)) {
        break;
      }
      if (selection.isProbe) {
        probeAvailable = false;
        params.onEvent?.({ kind: "probe", profileId: selected });
      }
      profileId = selected;
    }

    let binding: AuthProfileBinding;
    try {
      binding = await resolveBinding({
        model: params.model,
        cfg: params.cfg,
        agentDir: params.agentDir,
        workspaceDir: params.workspaceDir,
        store,
        profileId,
        ...(params.poolId ? { poolId: params.poolId } : {}),
        ...(params.allowedProfiles !== undefined ? { allowedProfiles: params.allowedProfiles } : {}),
        ...(params.use ? { use: params.use } : {}),
        // The inherited headers were resolved for the caller's own account, so
        // they are only safe to reuse verbatim on that same account. That is
        // the first attempt -- unless the caller named an account and the
        // selector already yielded off it (a cooled pin), in which case attempt
        // one is ALREADY somewhere else. Without a named account we cannot tell
        // the two apart, so the first attempt keeps its headers: a provider
        // whose credential lives only in a header (a runtime's
        // `cf-aig-authorization`) must not lose it to a rotation that has not
        // happened yet.
        rotated: tried.size > 0 || (params.preferredProfileId !== undefined && profileId !== params.preferredProfileId),
        inheritedHeaders: params.inheritedHeaders,
      });
    } catch (error) {
      tried.add(profileId);
      const { reason } = describeFailoverError(error);
      if (!reason || !staysOnItsAccount({ store, profileId, provider, modelId: params.model.id, failedWith: reason })) {
        onlyAccount = undefined;
      }
      lastError = error;
      params.onEvent?.({
        kind: "resolve_failed",
        profileId,
        message: describeFailoverError(error).message,
      });
      continue;
    }

    const failureReporter = createProviderAccountFailureReporter({
      provider,
      profileId,
      modelId: params.model.id,
      store,
      cfg: params.cfg,
      agentDir: params.agentDir,
      runId: params.runId,
      now: params.now,
    });
    // The attempt runs through the canon dispatch seam: class-O faults
    // short-circuit here, and a real failure is assessed exactly once -- the
    // reporter records the seam's verdict instead of classifying again, and
    // refuses durable writes on injected provenance.
    let lastAssessment: ProviderResultAssessment | undefined;
    try {
      return await attemptProviderDispatch({
        provider,
        modelId: params.model.id,
        profileId,
        attempt: () => params.attempt(binding),
        onAssessed: (assessment) => {
          lastAssessment = assessment;
        },
      });
    } catch (error) {
      // The one-shot #498 rescue: an auth-classified failure on an oauth
      // profile whose chain is not known-dead gets ONE forced refresh and a
      // same-account retry BEFORE the failure may bench or rotate. The seam
      // already logged the assessment; a rescued attempt records no durable
      // verdict because benching a healthy-after-refresh account is a lie.
      if (lastAssessment) {
        const rescue = await rotationDeps.attemptOAuthRefreshRescue({
          store,
          profileId,
          provider,
          agentDir: params.agentDir,
          assessment: lastAssessment,
          rescued: rescuedProfiles,
          now: params.now?.(),
        });
        if (rescue.outcome === "refreshed") {
          // Adopt the post-refresh snapshot: this loop has no credential-update
          // subscription, and the stale store's lying expiry would otherwise
          // hand the retry the very token that just failed.
          store = rescue.store;
          rescueRetryProfileId = profileId;
          params.onEvent?.({ kind: "refresh_rescue", profileId, outcome: "refreshed" });
          continue;
        }
        if (rescue.outcome === "refresh_failed") {
          params.onEvent?.({ kind: "refresh_rescue", profileId, outcome: "refresh_failed" });
        }
      }
      const verdict = await failureReporter.report(
        error,
        lastAssessment
          ? {
              verdict: verdictFromAssessment(lastAssessment),
              injected: Boolean(lastAssessment.injected),
            }
          : undefined,
      );
      if (
        !verdict.shouldRotate ||
        (verdict.failoverReason === "model_unavailable_on_account" &&
          newDefaultWouldBill({
            cfg: params.cfg,
            store,
            provider,
            modelId: params.model.id,
            onAccount: profileId,
            ...(params.poolId ? { poolId: params.poolId } : {}),
          })) ||
        (!(error instanceof OutboundTransportError && error.reason === "virtual_account_missing") &&
          staysOnItsAccount({
            store,
            profileId,
            provider,
            modelId: params.model.id,
            failedWith: verdict.failoverReason,
            now: params.now?.(),
          }))
      ) {
        throw error;
      }
      onlyAccount = undefined;
      lastError = error;
      tried.add(profileId);
      const peekNow = params.now?.();
      const peek = selectAuthProfile({
        cfg: params.cfg,
        store,
        provider,
        modelId: params.model.id,
        ...(params.poolId ? { poolId: params.poolId } : {}),
        ...(params.allowedProfiles !== undefined ? { allowedProfiles: params.allowedProfiles } : {}),
        ...(params.use ? { use: params.use } : {}),
        preferredProfile: params.preferredProfileId,
        exclude: tried,
        allowCooldownProbe: probeAvailable,
        routableFor: "chat",
        isPastPlanStop: planOwnStopMatcher({ store, provider, cfg: params.cfg, now: peekNow }),
        // The caller's active account is the one the chat is already running on
        // (a user's pin, or an account the walk admitted): a choice already made,
        // so the rotation keeps it even when it is kept out of automatic use.
        ...preferredSourceIn(store),
        now: peekNow,
      });
      params.onEvent?.({
        kind: "rotate",
        from: profileId,
        to: peek.profileId ?? "none",
        reason: verdict.localRefusal ?? verdict.profileFailureReason ?? verdict.failoverReason ?? "unclassified",
        message: verdict.message,
      });
    }
  }

  params.onEvent?.({
    kind: "exhausted",
    tried: tried.size,
    message: describeFailoverError(lastError).message,
  });
  if (lastError !== undefined) {
    throw lastError;
  }
  // The caller's own account was switched off since the run began, and no other may answer: its own key is not used.
  const ownOff = namedAccountOff({
    store,
    profileId: params.fallback.profileId ?? params.preferredProfileId,
    provider,
    ...(params.poolId ? { poolId: params.poolId } : {}),
  });
  if (ownOff) {
    throw new FailoverError(accountOffMessage(store, ownOff), {
      reason: "no_usable_account",
      code: ownOff.code,
      provider,
      model: params.model.id,
      profileId: ownOff.profileId,
    });
  }
  const poolFenced = isPoolListFenced(params.poolId);
  if (poolFenced || params.allowedProfiles !== undefined) {
    // Allow falling back to the caller's own binding only when that profile belongs to the active
    // pool (and allowed list, if any) and did not already refuse this model. That preserves
    // single-pool and in-pool behaviour when all accounts are cooling with probes disabled, while
    // never falling back onto an out-of-pool, unplaced, or unattributed credential.
    const fallbackProfileId = params.fallback.profileId?.trim() || params.preferredProfileId?.trim();
    const fallbackAllowed =
      Boolean(fallbackProfileId) &&
      !tried.has(fallbackProfileId!) &&
      resolveAuthProfileOrder({
        cfg: params.cfg,
        store,
        provider,
        modelId: params.model.id,
        ...(params.poolId ? { poolId: params.poolId } : {}),
        ...(params.allowedProfiles !== undefined ? { allowedProfiles: params.allowedProfiles } : {}),
        ...(params.use ? { use: params.use } : {}),
        routableFor: "chat",
        named: [fallbackProfileId!],
      }).includes(fallbackProfileId!);
    if (!fallbackAllowed) {
      throw new FailoverError(
        params.poolId === UNREADABLE_ACCOUNT_POOL_ID
          ? ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL
          : poolFenced
            ? describeProviderNotInPool({
                provider,
                poolId: params.poolId,
                routableFor: "chat",
                outside: !refusalMayNameAccounts(undefined),
              })
            : `No eligible allowed auth profile found for provider "${provider}".`,
        {
          reason: "auth",
          provider,
          model: params.model.id,
        },
      );
    }
  }
  // Nothing was ever attempted (every account excluded, or all cooled with no
  // probe allowed). Fall back to the caller's own binding rather than failing
  // without having asked the provider anything at all.
  return attemptFallback();
}
