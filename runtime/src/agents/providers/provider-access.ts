import { type RoutableKind, resolveAccountRoutability } from "../../canon/account-routability.js";
import type { AccountUseRefusal } from "../../canon/availability-verdict.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import {
  isPlayerOneVoiceProxyReady,
  PLAYER_ONE_VOICE_PROFILE_ID,
  PLAYER_ONE_VOICE_PROVIDER_ID,
  resolvePlayerOneVoiceProxyConfig,
} from "../../canon/player-one-voice.js";
import { accountUseOf } from "../../canon/routing-kinds.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import {
  accountUseRefusal,
  accountUseRefusalMessage,
  accountUseSubject,
} from "../auth-profiles/account-use-refusal.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { listProfilesForProvider } from "../auth-profiles/profiles.js";
import {
  onlyWhenPickedMessage,
  onlyWhenPickedRefusal,
  readAccountPlace,
  storedProfileCanBillEitherWay,
} from "../auth-profiles/routability.js";
import { selectAuthProfile } from "../auth-profiles/select.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileCredential, AuthProfileStore } from "../auth-profiles/types.js";
import {
  isProfileDisabledUpstream,
  isVirtualAccountCredential,
  virtualAccountServesModel,
} from "../auth-profiles/virtual-account-fields.js";
import { resolveApiKeyForProvider } from "../model-auth.js";
import {
  isHardPoolFenceId,
  readAccountPool,
  readPoolAccountSetForDisplay,
  UNREADABLE_ACCOUNT_POOL_ID,
} from "../routing/pools-store.js";
import {
  OUTSIDE_ANY_TURN,
  type TurnContextInput,
  effectiveTurnUseContext,
  refusalMayNameAccounts,
} from "../turn-use-scope.js";
import { getKnownProvider } from "./known-providers.js";
import { resolveOutboundTransport } from "./outbound-transport.js";
import { describeNotInPool, describePoolsUnreadable } from "./provider-access-message.js";
import { refusalLogDue } from "./refusal-log.js";
import { getProvider, type ProviderRecord } from "./store.js";
import { getVirtualAccountAdapter, isVirtualAccountProfileId } from "./virtual-account-adapter.js";

/**
 * THE ONE WAY a part other than chat's own dispatch asks for a provider: "this
 * provider, for this use". It answers with the key, the endpoint and the
 * account it chose, or with a reason it cannot, from the one connection the
 * Accounts page (or an agent's `providers` tool) made: the credential store's
 * accounts and the providers store's row, and nothing else. No environment
 * variable, no inline config key, no synthetic local key and no store of a
 * part's own is ever read, whatever the Vault's cutover state (operator,
 * 2026-11-12: "providers are providers"; plan one-provider-connection).
 *
 * The account is chosen by chat dispatch's selector (`selectAuthProfile` over
 * the canon availability verdict, so an account the operator switched off or
 * one cooling down never serves), over the stored accounts alone and among the
 * provider's API-key accounts:
 * a part that calls a provider's HTTP API needs a key, and a sign-in account
 * (an OAuth or token credential) is answered as `needs-api-key`. Resolving the
 * chosen account by its id goes straight to that account in
 * `resolveApiKeyForProvider`, which never reaches its environment, inline or
 * synthetic steps.
 *
 * THE CALL NAMES ITS KIND (routing experience, lane 3). With `kind`, an
 * account the operator kept out of the kind (its stored place, judged by the
 * canon rule among the API keys the seam hands out) is passed over while
 * another of the provider's accounts may serve it, so a key that is on
 * for chat and off for images never makes an image beside one that is on. When
 * every account is kept out, a call `onPurpose` (it names the provider or the
 * model, or the operator allowed the model) still takes one, and an
 * `automatic` call is refused as `kept-out`. Without `kind` every account is
 * read, as before; the guard (phase 8) holds the callers that still pass none.
 *
 * The judge's service takes its connection check, account, key and endpoint
 * from here (judge/service.ts), so there is one copy of each.
 */

/**
 * Why a provider cannot be used for a part: a closed set, read as a value, never as a sentence.
 *
 * `not-in-pool` (not `not-connected`): the provider has accounts, and the pool this call's turn pays from (`poolId` of
 * its context, `agents/turn-use-scope.ts`) holds none of them, or has the kind switched off. The call never reaches into
 * another pool: each kind runs its own refusal fallback, and the message names the account and the pool.
 */
export const PROVIDER_ACCESS_REASONS = [
  "not-connected",
  "switched-off",
  "unavailable",
  "needs-api-key",
  "kept-out",
  "not-for-others",
  "not-for-unattended",
  "only-when-picked",
  "not-in-pool",
] as const;
export type ProviderAccessReason = (typeof PROVIDER_ACCESS_REASONS)[number];

/**
 * The reason a provider gives when every account that could serve is refused for this turn by its own switch (T-1207):
 * one reason, never the two joined. `not_used_in_arc` stays `switched-off`, as before.
 */
export function providerAccessReasonOfRefusal(
  refusal: Exclude<AccountUseRefusal, "not_used_in_arc">,
): Extract<ProviderAccessReason, "not-for-others" | "not-for-unattended"> {
  return refusal === "not_for_others" ? "not-for-others" : "not-for-unattended";
}

/** The account switch a turn refusal names, or undefined for any other reason. */
export function accountUseRefusalOfReason(
  reason: ProviderAccessReason,
): Exclude<AccountUseRefusal, "not_used_in_arc"> | undefined {
  return reason === "not-for-others"
    ? "not_for_others"
    : reason === "not-for-unattended"
      ? "not_for_unattended"
      : undefined;
}

/** The reasons a call that names no automatic kind is answered with: `kept-out` is only an automatic call's. */
export type ProviderConnectionReason = Exclude<ProviderAccessReason, "kept-out">;

/**
 * A refusal as a page reads it, which asks with no kind: never `kept-out`, read
 * as `unavailable` should a caller ever pass an automatic kind through it.
 */
export function connectionReasonOf(reason: ProviderAccessReason): ProviderConnectionReason {
  return reason === "kept-out" ? "unavailable" : reason;
}

export type ProviderAccess =
  | {
      ok: true;
      provider: string;
      apiKey: string;
      baseUrl?: string;
      profileId: string;
      wireModelId?: string;
      fetch?: typeof fetch;
    }
  | ProviderAccessRefused;

/**
 * Why a provider gives a part no key. A turn refusal (`not-for-others`, `not-for-unattended`) also carries the refused
 * account (`profileId`), its switch's refusal (`refusal`) and the sentence naming that account and where to turn it
 * back on (`message`, worded by `accountUseRefusalMessage`), which a caller shows as it is.
 */
export type ProviderAccessRefused = {
  ok: false;
  provider: string;
  reason: ProviderAccessReason;
  profileId?: string;
  refusal?: Exclude<AccountUseRefusal, "not_used_in_arc">;
  message?: string;
  /**
   * `not-in-pool` only: the name of the pool the turn pays from, as the Accounts page shows it, for a caller that words
   * its own refusal (a voice path naming the chat's pool). Set for the turn's own person only, never for an outsider,
   * and never an account: an outsider is told the reason only (`describeNotInPool`).
   */
  poolName?: string;
  /** `not-in-pool` only: true when the pool holds the provider's account but has this kind switched off. */
  lacksKind?: true;
};

/**
 * Whether a provider's stored accounts can serve a call, and which one would.
 * `accounts-off`: every account is switched off by the operator;
 * `accounts-unavailable`: none can serve for another reason (cooling down,
 * failed). With no stored account at all the answer is `usable` with no
 * account: `providerAccessStatus` has answered `not-connected` before it asks.
 */
export type ProviderAccount =
  | { usable: true; profileId?: string }
  | { usable: false; reason: "accounts-off" | "accounts-unavailable" | "accounts-kept-out" }
  | {
      usable: false;
      reason: "accounts-off-for-turn";
      /** The first account the turn refused, and its switch's refusal: what the answer names. */
      profileId: string;
      refusal: Exclude<AccountUseRefusal, "not_used_in_arc">;
    }
  /** "Only when you pick it" is never a fallback (T-1207): `message` says why, by the accounts' labels. */
  | { usable: false; reason: "accounts-only-when-picked"; message: string };

/** What a call asks the seam for, beside the provider: the kind it serves and whether it chose by itself. */
export type ProviderAccessUse = {
  /** The kind of use the account serves: an account kept out of it is passed over while another can serve. */
  kind?: RoutableKind;
  /** The call names the provider or the model: a kept-out account may serve when no other can. */
  onPurpose?: boolean;
  /** Player One chose the provider by itself: with every account kept out of `kind`, the call is refused (`kept-out`). */
  automatic?: boolean;
  /**
   * Player One chose a row the operator allowed for `kind` (its model's "always" switch). Allowing a model is not the
   * yes for an account that bills (Frank, 2026-11-16): a kept-out account serves it when no other can only if that
   * account cannot add to a bill. Read only when the call is not `onPurpose`.
   */
  allowed?: boolean;
  /** Optional model id on `provider` so per-model owner billing overrides are resolved accurately. */
  modelId?: string;
  /**
   * The Account Pool the caller's chat pays from, for a caller outside any turn scope. The turn's own pool (its
   * `poolId`, from the run's scope or `turnContext`) wins when it has one: one pool answer per call.
   */
  poolId?: string;
  /**
   * The turn the key is for (`agents/turn-use-scope.ts`): an account its switches keep from the turn is passed over.
   * Joined with the run's own scope when there is one, never wider; with neither, the turn is judged unknown (outside).
   * A caller outside any turn passes `OUTSIDE_ANY_TURN` and is named in `side-call-turn-context.guard.test.ts`.
   */
  turnContext?: TurnContextInput;
};

/**
 * The use of a call on one row of `kind`: a row the call or the operator NAMED for it (on purpose: any account may
 * serve), a row the operator ALLOWED that Player One chose by itself (`allowed`: a kept-out account serves only if it
 * cannot bill), or one the list chose by itself (`automatic`).
 */
export function rowUse(
  kind: RoutableKind,
  row: { named: boolean; allowed?: boolean; modelId?: string },
): ProviderAccessUse {
  if (row.named) {
    return { kind, onPurpose: true, automatic: false, ...(row.modelId ? { modelId: row.modelId } : {}) };
  }
  return {
    kind,
    onPurpose: false,
    automatic: true,
    ...(row.allowed ? { allowed: true } : {}),
    ...(row.modelId ? { modelId: row.modelId } : {}),
  };
}

/** What the answer reads; tests replace these. */
export type ProviderAccessDeps = {
  authStore: (agentDir?: string) => AuthProfileStore;
  providerRow: (provider: string) => ProviderRecord | undefined;
  resolveKey: (params: {
    provider: string;
    profileId: string;
    cfg?: PlayerOneConfig;
    agentDir?: string;
    poolId?: string;
    /** The turn the seam judged the account for: chat's key lookup judges the named account by the same turn. */
    turnContext?: TurnContextInput;
  }) => Promise<string | undefined>;
  now: () => number;
};

const log = createSubsystemLogger("provider-access");

/** The production readers: the real credential store, providers store and key resolution. */
export const productionProviderAccessDeps: ProviderAccessDeps = {
  authStore: (agentDir) => ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
  providerRow: (provider) => {
    try {
      return getProvider(provider);
    } catch {
      // The providers store is absent in some embedded and test contexts. No
      // row means no operator override: the registry's facts apply.
      return undefined;
    }
  },
  resolveKey: async ({ provider, profileId, cfg, agentDir, poolId, turnContext }) =>
    (
      await resolveApiKeyForProvider({
        provider,
        profileId,
        cfg,
        agentDir,
        apiKeyOnly: true,
        ...(poolId ? { poolId } : {}),
        ...(turnContext ? { turnContext } : {}),
      })
    ).apiKey,
  now: () => Date.now(),
};

/**
 * The production readers over a credential store the caller holds, in place
 * of the agent's own: a caller handed a store (image generation's live tests
 * pass one) reads that store's accounts and their keys, and still nothing else.
 */
export function providerAccessDepsForStore(store: AuthProfileStore): ProviderAccessDeps {
  return {
    ...productionProviderAccessDeps,
    authStore: () => store,
    resolveKey: async ({ provider, profileId, cfg, agentDir, poolId, turnContext }) =>
      (
        await resolveApiKeyForProvider({
          provider,
          profileId,
          cfg,
          agentDir,
          store,
          apiKeyOnly: true,
          ...(poolId ? { poolId } : {}),
          ...(turnContext ? { turnContext } : {}),
        })
      ).apiKey,
  };
}

/** True when the operator switched the provider off on the Accounts page. */
export function isProviderSwitchedOff(
  provider: string,
  deps: ProviderAccessDeps = productionProviderAccessDeps,
): boolean {
  return deps.providerRow(provider)?.enabled === false;
}

/** The provider's endpoint: the connection's own row, else the known-providers registry. */
export function providerEndpoint(
  provider: string,
  deps: ProviderAccessDeps = productionProviderAccessDeps,
): string | undefined {
  return deps.providerRow(provider)?.baseUrl ?? getKnownProvider(provider)?.baseUrl;
}

/**
 * The account a call on `provider` would use, by chat dispatch's selector over
 * the stored accounts alone: `selectAuthProfile` over the canon availability
 * verdict, so an account the operator switched off (for a while or for good) is
 * never chosen and its key is never read. `exclude` leaves accounts out of the
 * choice (the seam leaves out those that are not API keys). An order the
 * operator stored (`store.order`) still sets the candidates.
 *
 * The config is deliberately not passed: `auth.profiles` (and the legacy
 * `auth.order`) is a registry only the sign-in flows write, and the selector
 * reads a non-empty one as the provider's complete account set, so an API key
 * connected beside a sign-in (xAI's SuperGrok plus a key) was never a
 * candidate and the part answered `unavailable`. The connection is the
 * credential store and the providers row, and nothing else.
 */
function accountFromStore(
  store: AuthProfileStore,
  provider: string,
  params: { exclude?: ReadonlySet<string>; preferredProfile?: string; now: number; turn: TurnUseContext } & Omit<
    ProviderAccessUse,
    "turnContext"
  >,
): ProviderAccount {
  // An account its switches refuse this turn is never chosen, named on purpose or not, for any kind: off in Arc
  // (T-1206), or off for unattended work or other people's use when the turn is one (T-1207).
  const refusals = new Map<string, AccountUseRefusal>();
  for (const profileId of listProfilesForProvider(store, provider)) {
    const refusal = accountUseRefusal(store, profileId, params.turn);
    if (refusal) {
      refusals.set(profileId, refusal);
    }
  }
  const offInArc = [...refusals.keys()];
  // Every account the call could take is refused: the reason names one, a turn's switch before Use in Arc (the one
  // the operator can turn on for this kind of turn), never the keyless answer.
  const refusedAnswer = (candidates: readonly string[]): ProviderAccount => {
    const forTurn = candidates.find((profileId) => {
      const refusal = refusals.get(profileId);
      return refusal !== undefined && refusal !== "not_used_in_arc";
    });
    if (forTurn) {
      const refusal = refusals.get(forTurn) as Exclude<AccountUseRefusal, "not_used_in_arc">;
      return { usable: false, reason: "accounts-off-for-turn", profileId: forTurn, refusal };
    }
    return { usable: false, reason: "accounts-off" };
  };
  // The pool the turn pays from (its context's `poolId`): the selector reads that pool's list and no other, so a call
  // inside a chat on one pool never takes an account the chat's pool does not hold. No pool known: Default, as before.
  const poolId = params.turn.poolId;
  const select = (exclude: ReadonlySet<string> | undefined) =>
    selectAuthProfile({
      store,
      provider,
      exclude: offInArc.length > 0 ? new Set([...(exclude ?? []), ...offInArc]) : exclude,
      preferredProfile: params.preferredProfile,
      ...(params.modelId ? { modelId: params.modelId } : {}),
      now: params.now,
      ...(poolId ? { poolId } : {}),
    });
  // The kind's place, judged among the accounts this call can be handed (API keys): one kept out of the kind is
  // passed over while another may serve it, and a sign-in that serves the kind never hides a key the call can use.
  const keptOut = params.kind ? keptOutOfKind(store, provider, params.kind, params.exclude, params.modelId) : undefined;
  // An account a call names on purpose is its own: it stays a candidate whatever its place.
  if (keptOut && params.onPurpose && params.preferredProfile) {
    keptOut.delete(params.preferredProfile);
  }
  let selection = select(keptOut ? new Set([...(params.exclude ?? []), ...keptOut]) : params.exclude);
  if (keptOut && keptOut.size > 0 && (!selection.profileId || selection.allInCooldown)) {
    // An allowed row may take only the kept-out accounts that cannot bill; one that can needs its own yes for the kind.
    const billing =
      !params.onPurpose && params.allowed
        ? [...keptOut].filter((id) => storedProfileCanBillEitherWay(store, id, params.modelId, provider))
        : [];
    const liftable = params.onPurpose ? keptOut.size : params.allowed ? keptOut.size - billing.length : 0;
    if (params.automatic && liftable === 0) {
      return { usable: false, reason: "accounts-kept-out" };
    }
    // The one decider (T-1207): a provider or model named on purpose, or allowed, is not the pick of a kept-out
    // account. While another account of the provider is placed for the kind, usable or not, none is lifted.
    // Scope the refusal's wording to accounts in the turn's pool (read lazily only when a refusal is built) so it
    // never names another pool's account.
    const onlyWhenPicked = params.kind
      ? onlyWhenPickedRefusal({
          store,
          provider,
          kind: params.kind,
          ...(params.modelId ? { modelId: params.modelId } : {}),
          // Only accounts this turn may use at all: one its switches refuse is named by the turn's own answer below.
          keptOut: [...keptOut].filter((profileId) => !refusals.has(profileId)),
          visibleAccounts: () => readPoolAccountSetForDisplay(poolId),
        })
      : undefined;
    if (onlyWhenPicked) {
      return {
        usable: false,
        reason: "accounts-only-when-picked",
        message: onlyWhenPickedMessage(store, onlyWhenPicked, params.turn),
      };
    }
    // Chosen on purpose: an account kept out of the kind serves it when no other can.
    selection = select(billing.length > 0 ? new Set([...(params.exclude ?? []), ...billing]) : params.exclude);
  }
  if (selection.order.length === 0) {
    // Every account the call could take is refused for this turn: never the keyless answer.
    const refused = offInArc.filter((profileId) => !params.exclude?.has(profileId));
    if (refused.length > 0) {
      return refusedAnswer(refused);
    }
    const pausedInRouter = listProfilesForProvider(store, provider).filter(
      (profileId) => !params.exclude?.has(profileId) && isProfileDisabledUpstream(store, profileId),
    );
    if (pausedInRouter.length > 0) {
      return { usable: false, reason: "accounts-unavailable" };
    }
    return { usable: true };
  }
  if (selection.profileId && !selection.allInCooldown) {
    return { usable: true, profileId: selection.profileId };
  }
  const everyOff = selection.order.every(
    (profileId) => isOperatorDisableActive(store.operatorDisabled?.[profileId], params.now) || refusals.has(profileId),
  );
  if (!everyOff) {
    return { usable: false, reason: "accounts-unavailable" };
  }
  return refusedAnswer(selection.order);
}

/** The provider's accounts, outside `exclude`, whose place for `kind` keeps them out of automatic use (canon rule). */
function keptOutOfKind(
  store: AuthProfileStore,
  provider: string,
  kind: RoutableKind,
  exclude: ReadonlySet<string> | undefined,
  modelId?: string,
): Set<string> {
  return new Set(
    listProfilesForProvider(store, provider).filter(
      (profileId) =>
        !exclude?.has(profileId) &&
        !resolveAccountRoutability({ kind, place: readAccountPlace(store, profileId, kind, modelId, provider) })
          .routable,
    ),
  );
}

/**
 * Why the pool this turn pays from cannot serve `provider` for `kind`, or undefined when it can (or no pool is known:
 * Default, as a call with no turn reads it). The provider HAS accounts (the caller answered `not-connected` before),
 * so a pool that holds none of them, or has the kind switched off, is `not-in-pool`: never `not-connected`, and the
 * call never reaches into another pool. A pool that cannot be read is `unavailable`: temporary absence never moves a
 * payer into another pool. The message names the account and the pool, for the turn's own person only.
 */
function refusalForPool(params: {
  store: AuthProfileStore;
  provider: string;
  accounts: readonly string[];
  kind: RoutableKind | undefined;
  turn: TurnUseContext;
  now: number;
}): ProviderAccessRefused | undefined {
  const { store, provider, accounts, kind, turn, now } = params;
  const poolId = turn.poolId;
  if (!poolId) {
    return undefined;
  }
  // The provider's accounts are not the fault, so the refusal says what is and how to fix it.
  const unreadable = (): ProviderAccessRefused => ({
    ok: false,
    provider,
    reason: "unavailable",
    message: describePoolsUnreadable({ outside: turn.outside }),
  });
  if (poolId === UNREADABLE_ACCOUNT_POOL_ID) {
    return unreadable();
  }
  let pool: ReturnType<typeof readAccountPool>;
  try {
    pool = readAccountPool(poolId);
  } catch (err) {
    log.warn(`evt=provider_access_pool_unreadable pool=${poolId} error=${formatErrorMessage(err)}`);
    return unreadable();
  }
  if (!pool && !isHardPoolFenceId(poolId)) {
    // Default before any pool row exists, or while the store cannot open: the selector's own rule (no list to read).
    return undefined;
  }
  const poolName = pool?.name;
  const lacksKind = Boolean(kind && pool?.disabledKinds?.[kind] === true);
  if (!lacksKind) {
    // The pool's answer is the selector's own (`selectAuthProfile` reads this order with the turn's pool): whatever that
    // pool offers a call, Default's payer fallbacks included, it offers here. Only when that order is empty while the
    // provider's own accounts, read by the same order with no pool's list (`listed`), are not is the pool the reason;
    // any other empty answer is left to the later checks, which name their own reason.
    if (resolveAuthProfileOrder({ store, provider, poolId, now }).length > 0) {
      return undefined;
    }
    if (resolveAuthProfileOrder({ store, provider, listed: accounts, now }).length === 0) {
      return undefined;
    }
  }
  const profileId = accounts[0];
  log.debug(
    `evt=provider_access_not_in_pool provider=${provider} pool=${poolId} kind=${kind ?? "any"} lacksKind=${lacksKind}`,
  );
  const mayName = refusalMayNameAccounts(turn);
  return {
    ok: false,
    provider,
    reason: "not-in-pool",
    ...(profileId ? { profileId } : {}),
    ...(poolName && mayName ? { poolName } : {}),
    ...(lacksKind ? { lacksKind: true as const } : {}),
    message: describeNotInPool({
      provider,
      ...(poolName ? { poolName } : {}),
      outside: !mayName,
      lacksKind,
      // A kind switched off in the pool is the pool's word on the provider, not on one account: the provider is named,
      // never an account the pool may not hold (`accounts[0]` can be another pool's).
      ...(profileId && !lacksKind ? { account: accountUseSubject(store, profileId) } : {}),
    }),
  };
}

/** Which account would serve, or why none can: the access decision without reading a key. */
export type ProviderAccessStatus = { ok: true; provider: string; profileId: string } | ProviderAccessRefused;

/**
 * Whether `provider`'s connection can serve a part other than chat, and which
 * account would, without reading the key: what a list of choices (the admin
 * model pages, through models.purposes) shows, so it says what the part will
 * find when it calls `resolveProviderAccess`. `preferredProfile` names the
 * account a part's own setting prefers (a media entry's `profile`): it is
 * chosen when it is one of the provider's API-key accounts and can serve now,
 * else the account the rule chooses, as chat dispatch treats a preference.
 */
/**
 * Whether a stored credential may serve API-key-only provider access (D-1203 §2).
 * Virtual accounts (`credential.via`) are stored with `type: "api_key"` for the
 * parent router's client key, so they must gate on canon `accountKind === "api"`
 * and `servedKinds` so `via` subscriptions never leak into API-key-only kinds.
 */
function isApiKeyCredentialForAccess(
  credential: AuthProfileCredential | undefined, // secret-scan-ok: type-only parameter
  kind: RoutableKind | undefined,
): boolean {
  if (!credential) {
    return false;
  }
  if (isVirtualAccountCredential(credential)) {
    if (credential.accountKind !== "api") {
      return false;
    }
    return kind ? credential.servedKinds.includes(kind) : true;
  }
  return credential.type === "api_key";
}

export function providerAccessStatus(
  params: { provider: string; cfg?: PlayerOneConfig; agentDir?: string; preferredProfile?: string } & ProviderAccessUse,
  deps: ProviderAccessDeps = productionProviderAccessDeps,
): ProviderAccessStatus {
  return accessStatusForTurn(params, turnOfCall(params), deps);
}

/**
 * The turn a call is judged for, with the one pool it pays from: the turn's own (the run's scope, else the context the
 * call passes), else the `poolId` a caller outside any turn scope names for its chat, else none (Default). A pool the
 * caller names never replaces the turn's.
 */
function turnOfCall(params: Pick<ProviderAccessUse, "turnContext" | "poolId">): TurnUseContext {
  const turn = effectiveTurnUseContext(params.turnContext);
  const named = params.poolId?.trim().toLowerCase();
  return turn.poolId || !named ? turn : { ...turn, poolId: named };
}

/** `providerAccessStatus` for a turn already judged (`effectiveTurnUseContext`), so the key is read for the same one. */
function accessStatusForTurn(
  params: { provider: string; cfg?: PlayerOneConfig; agentDir?: string; preferredProfile?: string } & ProviderAccessUse,
  turn: TurnUseContext,
  deps: ProviderAccessDeps,
): ProviderAccessStatus {
  const provider = params.provider.trim().toLowerCase();
  const refuse = (reason: ProviderAccessReason): ProviderAccessStatus => ({ ok: false, provider, reason });
  if (provider === PLAYER_ONE_VOICE_PROVIDER_ID && resolvePlayerOneVoiceProxyConfig().configured) {
    if (isProviderSwitchedOff(provider, deps)) {
      return refuse("switched-off");
    }
    return isPlayerOneVoiceProxyReady()
      ? { ok: true, provider, profileId: PLAYER_ONE_VOICE_PROFILE_ID }
      : refuse("unavailable");
  }
  let store: AuthProfileStore;
  try {
    store = deps.authStore(params.agentDir);
  } catch (err) {
    log.warn(`evt=provider_access_store_unreadable provider=${provider} error=${formatErrorMessage(err)}`);
    return refuse("unavailable");
  }
  const accounts = listProfilesForProvider(store, provider);
  if (accounts.length === 0) {
    return refuse("not-connected");
  }
  if (isProviderSwitchedOff(provider, deps)) {
    return refuse("switched-off");
  }
  const notInPool = refusalForPool({ store, provider, accounts, kind: params.kind, turn, now: deps.now() });
  if (notInPool) {
    return notInPool;
  }
  const signIns = new Set(
    accounts.filter((profileId) => !isApiKeyCredentialForAccess(store.profiles[profileId], params.kind)),
  );
  if (signIns.size === accounts.length) {
    return refuse("needs-api-key");
  }
  const excluded = new Set(signIns);
  const now = deps.now();
  for (const profileId of accounts) {
    if (excluded.has(profileId)) {
      continue;
    }
    const credential = store.profiles[profileId];
    if (!isVirtualAccountCredential(credential)) {
      continue;
    }
    if (credential.display?.status === "not_serving") {
      excluded.add(profileId);
      continue;
    }
    const adapter = getVirtualAccountAdapter(credential.via.adapter);
    if (!adapter || !adapter.connectionHealth(credential.via.connectionProfileId, now).healthy) {
      excluded.add(profileId);
      continue;
    }
    if (params.modelId && !virtualAccountServesModel(credential, params.modelId)) {
      excluded.add(profileId);
      continue;
    }
    if (
      params.kind &&
      Array.isArray(credential.servedKinds) &&
      !credential.servedKinds.includes(accountUseOf(params.kind))
    ) {
      excluded.add(profileId);
    }
  }
  const account = accountFromStore(store, provider, {
    exclude: excluded,
    preferredProfile: params.preferredProfile?.trim() || undefined,
    now: deps.now(),
    kind: params.kind,
    onPurpose: params.onPurpose,
    automatic: params.automatic,
    allowed: params.allowed,
    ...(params.modelId ? { modelId: params.modelId } : {}),
    turn,
  });
  if (!account.usable) {
    if (account.reason === "accounts-off-for-turn") {
      // The account is named here, in the log, for the operator: the message is worded for whoever reads it.
      const reason = providerAccessReasonOfRefusal(account.refusal);
      const due = refusalLogDue(
        `${provider}\0${account.profileId}\0${account.refusal}\0${params.kind ?? ""}\0${turn.poolId ?? ""}\0${turn.outside}\0${turn.unattended}`,
        deps.now(),
      );
      if (due) {
        log.info(
          `evt=provider_access_refused_for_turn provider=${provider} profile=${account.profileId} refusal=${account.refusal} reason=${reason} kind=${params.kind ?? "-"} pool=${turn.poolId ?? "-"} outside=${turn.outside} unattended=${turn.unattended} repeats_since_last=${due.suppressed}`,
        );
      }
      return {
        ok: false,
        provider,
        reason,
        profileId: account.profileId,
        refusal: account.refusal,
        // Worded for the turn this call answers (its explicit context joined with the run's scope): an outsider is
        // told the reason only, never the account, its key or where to turn it on.
        message: accountUseRefusalMessage(store, account.profileId, account.refusal, turn),
      };
    }
    if (account.reason === "accounts-only-when-picked") {
      log.debug(`evt=provider_access_only_when_picked provider=${provider} kind=${params.kind}`);
      return { ok: false, provider, reason: "only-when-picked", message: account.message };
    }
    if (account.reason === "accounts-kept-out") {
      log.debug(`evt=provider_access_kept_out provider=${provider} kind=${params.kind}`);
      return refuse("kept-out");
    }
    return refuse(account.reason === "accounts-off" ? "switched-off" : "unavailable");
  }
  if (!account.profileId) {
    // API-key accounts exist, and none is eligible to be chosen (an expired or
    // mismatched credential, or a stored order that leaves the key out): none
    // can serve now.
    // Debug: the model pages ask on every read, and the state persists.
    log.debug(`evt=provider_access_no_candidate provider=${provider} accounts=${accounts.length}`);
    return refuse("unavailable");
  }
  return { ok: true, provider, profileId: account.profileId };
}

/**
 * The key and endpoint `provider`'s connection gives a part other than chat,
 * or the reason it gives none. Never throws for an expected refusal.
 */
export async function resolveProviderAccess(
  params: { provider: string; cfg?: PlayerOneConfig; agentDir?: string; preferredProfile?: string } & ProviderAccessUse,
  deps: ProviderAccessDeps = productionProviderAccessDeps,
): Promise<ProviderAccess> {
  const turn = turnOfCall(params);
  const status = accessStatusForTurn(params, turn, deps);
  if (!status.ok) {
    return status;
  }
  const { provider, profileId } = status;
  let apiKey: string | undefined;
  try {
    apiKey = await deps.resolveKey({
      provider,
      profileId,
      cfg: params.cfg,
      agentDir: params.agentDir,
      ...(turn.poolId ? { poolId: turn.poolId } : {}),
      turnContext: turn,
    });
  } catch (err) {
    log.warn(
      `evt=provider_access_key_unresolved provider=${provider} profile=${profileId} error=${formatErrorMessage(err)}`,
    );
    return { ok: false, provider, reason: "unavailable" };
  }
  if (!apiKey?.trim()) {
    return { ok: false, provider, reason: "unavailable" };
  }
  let store: AuthProfileStore;
  try {
    store = deps.authStore(params.agentDir);
  } catch (err) {
    log.warn(`evt=provider_access_store_unreadable provider=${provider} error=${formatErrorMessage(err)}`);
    return { ok: false, provider, reason: "unavailable" };
  }
  const selectedProfile = store.profiles[profileId];
  if (isVirtualAccountProfileId(profileId) && !isVirtualAccountCredential(selectedProfile)) {
    log.warn(`evt=provider_access_virtual_profile_missing provider=${provider} profile=${profileId}`);
    return { ok: false, provider, reason: "unavailable" };
  }
  if (isVirtualAccountCredential(selectedProfile)) {
    const modelRef = params.modelId?.trim() ? `${provider}/${params.modelId.trim()}` : `${provider}/`;
    const parentProvider =
      store.profiles[selectedProfile.via.connectionProfileId]?.provider ?? selectedProfile.via.adapter;
    const parentBaseUrl = providerEndpoint(parentProvider, deps);
    const transport = resolveOutboundTransport(store, profileId, modelRef, params.kind ?? "chat", {
      clientToken: apiKey, // secret-scan-ok: resolved runtime credential
      ...(parentBaseUrl ? { baseUrl: parentBaseUrl } : {}),
      cfg: params.cfg,
      now: deps.now,
    });
    if (!transport.ok || transport.mode !== "virtual") {
      const reason = !transport.ok ? transport.reason : "unexpected_direct_mode";
      log.warn(`evt=provider_access_transport_refused provider=${provider} profile=${profileId} reason=${reason}`);
      return { ok: false, provider, reason: "unavailable" };
    }
    return {
      ok: true,
      provider,
      apiKey: transport.token, // secret-scan-ok: resolved runtime credential
      baseUrl: transport.baseUrl,
      profileId,
      wireModelId: transport.wireModelId,
      fetch: transport.fetch,
    };
  }
  const baseUrl = providerEndpoint(provider, deps);
  return { ok: true, provider, apiKey, profileId, ...(baseUrl ? { baseUrl } : {}) };
}

/**
 * The key and endpoint of ONE named account, for a test of that account (Test
 * on the Accounts page, `providers.testAccount`). Nothing is chosen: the
 * account is the one named, and no availability verdict applies, because
 * testing an account the operator parked or one cooling down is theirs to ask
 * for (the Accounts page keeps Test on such a row). Still the credential store
 * and the providers row alone: a missing account is `not-connected`, a sign-in
 * is no key (`needs-api-key`), and a key that will not resolve is
 * `unavailable`.
 */
export async function resolveAccountConnection(
  params: { provider: string; profileId: string; cfg?: PlayerOneConfig; agentDir?: string },
  deps: ProviderAccessDeps = productionProviderAccessDeps,
): Promise<ProviderAccess> {
  const provider = params.provider.trim().toLowerCase();
  const profileId = params.profileId.trim();
  let store: AuthProfileStore;
  try {
    store = deps.authStore(params.agentDir);
  } catch (err) {
    log.warn(`evt=provider_access_store_unreadable provider=${provider} error=${formatErrorMessage(err)}`);
    return { ok: false, provider, reason: "unavailable" };
  }
  if (!listProfilesForProvider(store, provider).includes(profileId)) {
    return { ok: false, provider, reason: "not-connected" };
  }
  const selectedProfile = store.profiles[profileId];
  if (!isApiKeyCredentialForAccess(selectedProfile, undefined)) {
    return { ok: false, provider, reason: "needs-api-key" };
  }
  if (isVirtualAccountCredential(selectedProfile) || isVirtualAccountProfileId(profileId)) {
    // Never pair a virtual account's router client token with a direct upstream providerEndpoint.
    return { ok: false, provider, reason: "unavailable" };
  }
  let apiKey: string | undefined;
  try {
    // Test of one named account is the operator's, outside any turn (joined with a run's turn when one asks it).
    apiKey = await deps.resolveKey({
      provider,
      profileId,
      cfg: params.cfg,
      agentDir: params.agentDir,
      turnContext: OUTSIDE_ANY_TURN,
    });
  } catch (err) {
    log.warn(
      `evt=provider_access_key_unresolved provider=${provider} profile=${profileId} error=${formatErrorMessage(err)}`,
    );
    return { ok: false, provider, reason: "unavailable" };
  }
  if (!apiKey?.trim()) {
    return { ok: false, provider, reason: "unavailable" };
  }
  const baseUrl = providerEndpoint(provider, deps);
  return { ok: true, provider, apiKey, profileId, ...(baseUrl ? { baseUrl } : {}) };
}
