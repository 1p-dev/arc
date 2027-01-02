import { accountPoolListUnread } from "../../canon/account-pools-unreadable.js";
import type { AvailabilityReasonCode, AvailabilityVerdict } from "../../canon/availability-verdict.js";
import { isProviderSwitchedOff, resolveOperatorDisabledProviderIds } from "../../canon/availability.js";
import { type ChainEntryHarness, isChainEntryHarness, splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import { isFixtureProvider } from "../../canon/fixture-providers.js";
import { POOL_HARNESS_NOT_ALLOWED_FIX, poolHarnessNotAllowed } from "../../canon/harnesses/pool-not-allowed.js";
import { MODEL_ACCOUNT_REFUSAL_TTL_MS } from "../../canon/model-account-refusal.js";
import { rowDropReason } from "../../canon/model-routability.js";
import { isPlayerOnePlanProvider } from "../../canon/player-one-plans.js";
import { isProviderExtensionInstalled } from "../../canon/provider-extension-installed.js";
import { isLiveDiscoveredChatProvider } from "../../canon/routing-kinds.js";
import { blendedPricePerMillion } from "../../catalog/catalogue-format.js";
import { curatedAliasRef, curatedModelsForRole, isCuratedChatUnsupported } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ModelRoutingConfig, RoutingListRef, RoutingNeed, RoutingRule } from "../../config/types.model-routing.js";
import type { ModelCapabilityGrade } from "../../config/types.models.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isManagedInfrastructureCredential } from "../auth-profiles/credential-state.js";
import {
  isProviderExtensionAvailableForRouter,
  mayCredentialExtensionServe,
} from "../auth-profiles/extension-ready.js";
import { resolvePayerAffinityProfiles } from "../auth-profiles/payer-affinity.js";
import {
  providerAccountsAllOffInArc,
  readAccountPlace,
  servedKindsOfStoredProfile,
} from "../auth-profiles/routability.js";
import { ensureAuthProfileStore, withAuthProfileStoreReadScope } from "../auth-profiles/store.js";
import { providersWithStoredAccounts } from "../auth-profiles/stored-providers.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { createBatchAvailabilityEvaluator } from "../availability/evaluate.js";
import { HARNESS_SCOPE_PREFIX } from "../harness-scope.js";
import type { ModelInputType } from "../model-catalog.js";
import { NEED_CHAIN_CAP, type NeedPick, type NeedPicked, pickChainEntries, pickFor } from "../model-picks.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import {
  bareModelRefError,
  buildModelAliasIndex,
  type ModelAliasIndex,
  type ModelRef,
  modelKey,
  normalizeProviderIdForAuth,
  resolveModelRefFromString,
  type ThinkLevel,
} from "../model-selection.js";
import { normalizeProviderId } from "../provider-id.js";
import { isDelegatedManualOnly } from "../providers/discovered-model-metadata.js";
import {
  accountDeclinesModel,
  everyAccountDeclinesModel,
  newDefaultWouldBill,
  newDefaultWouldMoveChat,
} from "../providers/model-declined-by-accounts.js";
import { readProviders } from "../providers/store.js";
import { isTestHarnessProviderEnabled, TEST_HARNESS_PROVIDER_ID } from "../test-harness/catalog.js";
import {
  type ActivePoolSource,
  emptyDefaultFailClosedPool,
  emptyFailClosedPool,
  type ResolvedActivePool,
  resolveActivePoolForContext,
  UNREADABLE_ACTIVE_POOL_ID,
} from "./active-pool.js";
import { type ChainAccountFacts, readChainAccountFacts, resetChainAccountFacts } from "./chain-accounts.js";
import {
  type ChatRowJudge,
  chatRowJudge,
  noteChatNeedsOk,
  readChatAccountFacts,
  readChatRowJudge,
} from "./chat-row-routability.js";
import { listRefOnArc, routingTableOnArc } from "./entries-on-arc.js";
import { emitRouteEvent } from "./events.js";
import {
  type KeptOutProviders,
  resetKeptOutProviderCache,
  resolveKeptOutForModel,
  resolveKeptOutProviders,
} from "./kept-out-providers.js";
import { migrateLegacyRoutingIntoStore } from "./migrate.js";
import { builtInJob } from "./needs.js";
import {
  isPoolFenceSeen,
  isRoutingStoreAvailable,
  ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL,
  warnRoutingDbDegraded,
} from "./pool-fence-seen.js";
import {
  type AccountPool,
  DEFAULT_ACCOUNT_POOL_ID,
  deriveProviderOrderFromPool,
  isAccountPoolListUnreadable,
  isHardPoolFenceId,
  listAccountPools,
  readAccountPool,
  readDefaultAccountPool,
  resolvePoolAllowedHarnessesPolicy,
} from "./pools-store.js";
import {
  type CompiledPredicate,
  compilePredicate,
  matchesPredicate,
  ROUTING_PREDICATE_PROVIDERS,
  type RoutingContext,
} from "./providers.js";
import {
  formatRemovedRoutingFallbackNotice,
  formatRemovedRoutingPrimaryRefusal,
  type RemovedRoutingTarget,
} from "./removed-account-refusal.js";
import type { RemovedAccount } from "./removed-accounts.js";
import { assessModelForRole, isKnownRole } from "./roles.js";
import { buildRouteDecisionFromRoute, type RouteDecision } from "./route-decision.js";
import { readRouterNameCheck } from "./router-name-entries.js";
import { skippedModelCause, skippedModelsProblem, type SkippedModel } from "./skipped-models.js";
import {
  clearCatalogueMissFlags,
  flagModelUnavailable,
  getRouteActivation,
  getSessionRouteEntry,
  maintainRoutingStore,
  modelRefusedSince,
  purgeStaleUnavailable,
  readAllowedModelKeys,
  readNotRoutableModelKeys,
  readOperatorIgnoredModelKeys,
  readRetryableUnavailableModelKeys,
  readRoutingTable,
  readUnavailableModelKeys,
  resetRoutingStoreFailure,
  routingStoreRevision,
} from "./store.js";
import { migrateSupersededRoutingChains, persistSupersededSessionRoute, supersedeListRef } from "./superseded.js";
import { shouldVoiceRouteOverrideSessionModel } from "./voice-session.js";

const log = createSubsystemLogger("model-router");

/**
 * The Model Router. THE single place a Player One gateway decides which model
 * chain a run uses. Every consumer (chat command, auto-reply, OpenAI-compat
 * HTTP, voice, jobs/flows, RPC, the routing tool) calls `resolveRoute` --
 * model choice must never be derived anywhere else.
 *
 * Data lives in the SQLite routing store (store.ts), not in config.
 *
 * Precedence (highest wins):
 *   1. session /model override + sticky fallback promotion -- applied by the
 *      CALLER on top of the resolved route (they pick the primary; the
 *      route's fallbacks still apply). A route explicitly scoped to live voice
 *      temporarily wins during voice turns without rewriting that selection,
 *   2. scoped activation (e.g. live voice call; reverts on release/expiry),
 *   3. per-chat route (routing_sessions row, point query),
 *   4. rules -- ordered, first match wins, predicates AND-chained,
 *   4b. the need tier -- a job that is not the chat itself (Fold's summaries,
 *      a chat title) and asks for `fast` or `cheap` (or whose surface or scope
 *      the built-in table in needs.ts names) gets the connected providers'
 *      best graded rows for it, each at the effort a pick runs it at,
 *      led by the operator's `agents.defaults.modelPicks` when set
 *      (agents/model-picks.ts). Below operator rules, above the capability
 *      fallback,
 *   5. built-in capability fallback -- when the run's scope names a known
 *      capability role (e.g. routingScope "coding"/"reasoning"), route to that
 *      role's graded, agentic-filtered models with no seeded rule. Below
 *      operator rules (they win), above the default chain.
 *   6. the store's default chain,
 *   7. the implicit chain: the connected providers' recommended rows, in the
 *      operator's provider order -- also the fail-open answer when the store
 *      is empty or unavailable,
 *   8. nothing: with no provider connected the route has NO model
 *      (`source: "none"`). No model id is written here to fall back on; a
 *      turn refuses before dispatch, and the UI shows provider setup.
 *
 * An activation, a per-chat route, a rule or the default chain may hold a
 * `{ need }` ref instead of models ("this rule gets the fast model"): it
 * resolves, for each call, to the need tier's own chain for that need.
 *
 * Resolution is sync (node:sqlite). The rule table compiles once into
 * `CompiledRoutes`, cached by store revision + catalogue signature. Models
 * the catalogue does not know are dropped at compile time and flagged in the
 * store (route.model_unavailable -- never silent); models a provider rejects
 * at dispatch are flagged via `markRouteModelUnavailable`. Flags purge
 * automatically when the catalogue signature changes, so a model/provider
 * change re-tries them.
 */

/**
 * A configured chain entry the compiler had to skip. Carried on the resolved
 * route so operators can SEE a chain that silently shrank (a flagged model in
 * the default chain once collapsed a tenant's chain to one entry and turned a
 * provider cooldown into a hard "All models failed (1)").
 */
export type RouteDroppedModel = {
  /** The configured ref as written (unparseable) or normalised "provider/model". */
  ref: string;
  reason:
    | "unparseable"
    | "not_in_catalog"
    | "flagged_unavailable"
    | "operator_ignored"
    | "provider_not_connected"
    /** The operator switched the provider off (providers store enabled=false) --
     * intent, reported as intent and never dressed as a connection problem (#488). */
    | "provider_disabled"
    /** Every account of the provider is kept out of automatic use: the operator placed it in the not-routable
     * list, when it was added or since (canon/account-routability.ts). Routing does not fall back to
     * it, and a choice on purpose (the user's pin) still serves on it. */
    | "account_not_routable"
    /** The model is in the Not routable list on Agent Models (canon/model-routability.ts): the default, a
     * role, a need, Auto and a fallback never pick it, and a choice on purpose (a pin, the first model of a
     * rule the operator wrote) still serves on it. */
    | "model_not_routable"
    /** The entry names its account by `@profile`, and that account is no longer in the credential store: it was
     * removed (router sync, account removal). Checked before the catalogue, never recorded as unavailable (T-1206). */
    | "account_removed"
    /** The entry is written on a router's own name, and the router answers through its synced accounts only
     * (router-name-entries.ts), so no turn is served by it. */
    | "router_name"
    /** Off in Arc, switched off in its account window (Use in Arc, T-1206): every account that could serve the model
     * is off, so it serves nothing, picked or not. Or the entry names such an account by `@profile`, and stays in the
     * rule, so turning the account back on restores it as written. Never worded as `account_not_routable`, whose
     * accounts still serve when picked. No semicolon here: dropped-reason-mirror.test.ts reads the union up to one. */
    | "not_used_in_arc";
  /** This was the chain's requested primary, so dropping it changed the model used. */
  wasPrimary?: true;
  /**
   * With `account_not_routable`: the operator allowed the model, but its account bills and was never allowed for chat,
   * so it waits for the operator's OK (canon `needsOk`). The card says so, and how to give it.
   */
  needsOk?: true;
};

/** A route that names a model: every tier that resolved something. */
export type RoutedRoute = {
  primary: ModelRef;
  /** Raw "provider/model" strings, ready for runWithModelFallback's fallbacksOverride. */
  fallbacks: string[];
  role?: string;
  source: "activation" | "session" | "rule" | "pool_strategy" | "need" | "capability" | "default" | "platform";
  matchedRuleId?: string;
  /** Active account pool id when resolved under a pool. */
  poolId?: string;
  /** Active account pool display name when resolved under a pool. */
  poolName?: string;
  /** Which tier of the pool hierarchy chose the pool (`resolveActivePoolForContext`); set on every resolved route. */
  poolSource?: ActivePoolSource;
  /** False when the chosen pool id is not in `account_pools` (fail-closed: it never reads as Default Pool). */
  poolExists?: boolean;
  /** True when the pool in force could not be read (`ResolvedActivePool.storeUnavailableFenced`). */
  poolStoreUnavailableFenced?: true;
  /** Transparent "What decided this?" metadata for UI and `chat.activity`. */
  routeDecision?: RouteDecision;
  /**
   * This live-voice run matched routing that explicitly targets voice. The
   * agent runner uses this to bypass, but preserve, the chat's sticky model
   * selection for the duration of the voice turn.
   */
  voiceSpecific?: boolean;
  /** Configured entries the winning chain lost at compile time (absent when none). */
  dropped?: RouteDroppedModel[];
  /**
   * The thinking level each chain entry carries (`provider/model[level]`,
   * canon/chain-entry.ts), keyed by normalised model key; absent when no entry
   * carries one. Keyed by model rather than by position so it survives the
   * fallback walk and sticky promotion: the attempt asks for the level of the
   * model it is about to try (`agents/thinking-resolution.ts`). `fallbacks`
   * stays the clean list of keys the fallback runner reads.
   */
  thinking?: Record<string, ThinkLevel>;
  /**
   * Quarantined models appended to the END of `fallbacks` as a last resort
   * (absent when none). Present so an operator can tell a run that fell back
   * onto a flagged model from a clean one. See `appendLastResortQuarantined`.
   */
  restoredQuarantined?: string[];
  /**
   * A pick by need (`source: "need"`): the account it stays on, where its
   * model came from, and why it fell back to the session's own model when it
   * did (agents/model-picks.ts).
   */
  needPick?: { account: { provider: string; profileId?: string }; source: NeedPicked["source"]; fellBack?: string };
  /** The auth profile a pick by need runs on, so the job uses the chat's own credential. */
  authProfile?: string;
  /**
   * Optional hard payer-affinity profile ID carried on the winning primary chain entry
   * (`provider/model@profileId`). Distinct from soft `authProfile` preferences so dispatch
   * never widens a migrated router choice onto a direct or other-router account.
   */
  primaryProfileId?: string;
  /**
   * Nobody chose `primary` by its exact id: the entry is a catalogue name such as `opus`, the row the catalogue leads a
   * role with, or a default taken from Arc's own offer. The provider's next model may answer for it (`recommendedModelAfterRefusal`).
   */
  primaryUnpicked?: true;
  /** The model `primary` stands in for, when the connection doesn't offer the one its unpicked entry means now. */
  primaryStandsInFor?: ModelRef;
  /**
   * The level written on the first entry, for the model that stands in for it. Beside `thinking` and not in it: that
   * map speaks for every run on a model, and this level was written for this entry alone.
   */
  standInThinking?: ThinkLevel;
  /** Optional harness preference carried on the winning primary chain entry (`[harness=<id>]`), absent for Auto. */
  primaryHarness?: ChainEntryHarness;
  /**
   * Optional per-entry harness preferences parallel to `[primary, ...fallbacks]`,
   * present only when at least one surviving entry carried a `harness=` preference.
   */
  entryHarnesses?: ReadonlyArray<ChainEntryHarness | undefined>;
  refused?: undefined;
  /**
   * The rule or default that serves this context is an Auto pick: a chat with
   * no pin has its model chosen by the decision model (agents/auto-model).
   * `models` (normalised `provider/model` keys) narrow the choice; empty means
   * every eligible model. A list whose models were all skipped is handed on as
   * written, so its limit holds and Auto chooses nothing. Set only on a route
   * from the rules, the default or the implicit default (resolveRoute).
   */
  autoPick?: {
    models: string[];
    ruleId?: string;
    /** The whole list as it was written, when some of it can't serve now and `models` is shorter for it. */
    written?: readonly string[];
  };
};

/**
 * No tier resolved a model: nothing is pinned or routed and no connected
 * provider has a recommended row, which is an instance with no provider
 * connected. There is deliberately no model to fall back on. A caller that
 * needs one to run a turn refuses (the terminal failure's auth arm); a caller
 * that only displays the default shows none. `dropped` still reports any
 * configured chain that collapsed on the way here.
 */
export type NoRoute = {
  primary?: undefined;
  /** Always empty: there is no chain. */
  fallbacks: string[];
  source: "none";
  role?: undefined;
  matchedRuleId?: undefined;
  poolId?: string;
  poolName?: string;
  poolSource?: ActivePoolSource;
  poolExists?: boolean;
  poolStoreUnavailableFenced?: true;
  routeDecision?: undefined;
  voiceSpecific?: undefined;
  dropped?: RouteDroppedModel[];
  thinking?: undefined;
  restoredQuarantined?: undefined;
  needPick?: undefined;
  authProfile?: undefined;
  primaryProfileId?: undefined;
  primaryUnpicked?: undefined;
  primaryStandsInFor?: undefined;
  standInThinking?: undefined;
  primaryHarness?: undefined;
  entryHarnesses?: undefined;
  autoPick?: undefined;
  /** Why there is no model, in words: every empty answer says why, Simulate's included. */
  reason: string;
  /**
   * True when routing intentionally failed closed on an active pool boundary (disabled chat capability,
   * missing/empty named pool, or unreadable pool binding) so callers surface `reason` directly to the operator.
   */
  poolRefused?: true;
  /**
   * True when routing intentionally failed closed because a matched rule, default chain, or agent
   * model setting starts with an account that has a `removed_accounts` record.
   */
  removedAccountRefused?: true;
  /**
   * A job by need that has no model: one no person watches, on an account
   * whose terms rule out background use, or one naming an account with
   * nothing for its need and no model of its own (agents/model-picks.ts). The
   * caller fails the job with `message`; it never moves to another account.
   */
  refused?: {
    need: RoutingNeed;
    provider?: string;
    reason: string;
    /** The sentence the job fails with, naming it and how to give it a model. */
    message: string;
  };
};

export type ResolvedRoute = RoutedRoute | NoRoute;

/**
 * Format a resolved route's primary model as a chain entry string, preserving
 * its hard payer-affinity `@profileId` suffix when present.
 */
export function formatRoutePrimaryEntry(route: ResolvedRoute | undefined): string | undefined {
  if (!route || route.source === "none" || !route.primary) {
    return undefined;
  }
  const base = modelKey(route.primary.provider, route.primary.model);
  return route.primaryProfileId ? `${base}@${route.primaryProfileId}` : base;
}

/**
 * The fallbacks with the route's own first model ahead of them, for a turn whose chosen first model (a chat's pin, a
 * model the caller named) runs as a program here and is refused for that turn (`agents/cli-owner-turn.ts`): the
 * owner's list is then tried from its start, by the normal account rules. Unchanged when the route has no first model
 * of its own, when it is the chosen model, or when the fallbacks already hold it.
 */
export function withRoutePrimaryAhead(
  fallbacks: string[],
  route: ResolvedRoute | undefined,
  primaryProvider: string | undefined,
  primaryModel: string | undefined,
): string[] {
  const primaryEntry = formatRoutePrimaryEntry(route);
  if (!primaryEntry || !route?.primary) {
    return fallbacks;
  }
  if (
    primaryProvider?.trim() &&
    primaryModel?.trim() &&
    modelKey(route.primary.provider, route.primary.model) === modelKey(primaryProvider.trim(), primaryModel.trim())
  ) {
    return fallbacks;
  }
  if (fallbacks.includes(primaryEntry)) {
    return fallbacks;
  }
  return [primaryEntry, ...fallbacks];
}

/**
 * Fallback chain handed to `runWithModelFallback` for a turn whose primary may
 * have been overridden by a session pin or an explicit run override.
 *
 * By router contract (precedence #1 above), a session pin replaces the route's
 * primary and `route.fallbacks` still apply (preserving fail-closed `[]` when a
 * route has no fallbacks, and avoiding unrequested retries of an unrelated
 * `route.primary`). However, when a route splits its primary model across
 * multiple `@profileId` accounts (e.g. `[neon@a8, neon@a2, carbon@a8]`, where
 * `route.primary` carries `primaryProfileId = a8` while `route.fallbacks` still
 * carries `neon@a2`), dropping `route.primary` behind a session pin severs `@a8`
 * off the same-model fallback entry and leaves only `@a2`. In that case, insert
 * `formatRoutePrimaryEntry(route)` directly ahead of its same-model fallback
 * sibling so `createModelCandidateCollector` merges `[a8, a2]` cleanly.
 */
export function resolveRouteFallbacksForTurn(params: {
  route: ResolvedRoute | undefined;
  primaryProvider?: string;
  primaryModel?: string;
  primaryAllowedProfileIds?: readonly string[];
}): string[] | undefined {
  const route = params.route;
  if (!route) {
    return undefined;
  }
  const primaryEntry = formatRoutePrimaryEntry(route);
  if (!primaryEntry || !route.primary || !route.primaryProfileId || route.fallbacks.length === 0) {
    return route.fallbacks;
  }
  const primaryProvider = params.primaryProvider?.trim();
  const primaryModel = params.primaryModel?.trim();
  if (!primaryProvider || !primaryModel) {
    return route.fallbacks;
  }
  const routeKey = modelKey(route.primary.provider, route.primary.model);
  const sameModel = modelKey(primaryProvider, primaryModel) === routeKey;
  if (
    sameModel &&
    (!params.primaryAllowedProfileIds ||
      params.primaryAllowedProfileIds.length === 0 ||
      params.primaryAllowedProfileIds.includes(route.primaryProfileId))
  ) {
    return route.fallbacks;
  }
  if (route.fallbacks.includes(primaryEntry)) {
    return route.fallbacks;
  }
  const siblingIndex = route.fallbacks.findIndex((raw) => {
    const bare = splitTrailingAuthProfile(splitTrailingThinkingLevel(raw).ref).model;
    const slash = bare.indexOf("/");
    if (slash <= 0 || slash >= bare.length - 1) {
      return false;
    }
    return modelKey(bare.slice(0, slash), bare.slice(slash + 1)) === routeKey;
  });
  if (siblingIndex < 0) {
    return route.fallbacks;
  }
  return [...route.fallbacks.slice(0, siblingIndex), primaryEntry, ...route.fallbacks.slice(siblingIndex)];
}

/** The route with no model, saying why and reporting any configured chain that collapsed on the way. */
function noRoute(dropped: RouteDroppedModel[], reason: string, refused?: NoRoute["refused"]): NoRoute {
  return {
    fallbacks: [],
    source: "none",
    reason,
    ...(dropped.length > 0 ? { dropped } : {}),
    ...(refused ? { refused } : {}),
  };
}

type CompiledChain = {
  refs: ModelRef[];
  /** Normalised "provider/model" (or "provider/model@profileId" when pinned) strings of `refs`. */
  raw: string[];
  /** Optional per-entry pinned profile IDs parallel to `refs` (present only when at least one entry carried `@profileId`). */
  profiles?: Array<string | undefined>;
  /** Optional per-entry harness preferences parallel to `refs` (present only when at least one entry carried `harness=`). */
  harnesses?: Array<ChainEntryHarness | undefined>;
  /**
   * Which entries, parallel to `refs`, name no exact model: a catalogue name such as `opus`, the row a role leads each
   * provider with, or a default taken from Arc's own offer. `withStandIns` answers them with their provider's next model when the connection doesn't
   * offer the one they mean. An alias the operator set for a model is that model.
   */
  unpicked?: boolean[];
  /** The chain is a role's, so only the role's own models stand in. */
  ofRole?: true;
  /** What a stand-in answers for, parallel to `refs`. */
  standsInFor?: Array<ModelRef | undefined>;
  /** Configured entries this chain lost at compile time. */
  dropped: RouteDroppedModel[];
  /** Present when entry 0 named an account that has a `removed_accounts` record (missing in single-store mode). */
  removedPrimary?: RemovedAccount;
  /** Non-primary entries dropped because their account has a `removed_accounts` record (for the one-time operator notice). */
  removedFallbacks?: Array<{ ref: string; record: RemovedAccount }>;
  /**
   * The key of the first entry the operator WROTE, when it parsed, whether or not
   * it survived compile. Only that entry is a choice on purpose: when the written
   * first entry was dropped, the row now leading the chain was a fallback and
   * stays one (`restrictToConnectedProviders`, `collectRoutedModelKeys`).
   */
  firstEntryKey?: string;
  /**
   * The level each configured entry carried, keyed by normalised model key,
   * recorded for every parseable entry (dropped ones included, so a quarantined
   * model restored as a last resort keeps its level). Absent on chains the
   * router builds itself (the implicit default).
   */
  thinking?: ReadonlyMap<string, ThinkLevel>;
  /**
   * The chain came from a `{ need }` ref: it names no model, and its refs stay
   * empty here. Each tier resolves it for the call with `liveChain`, because
   * the need's answer depends on who is connected, which no compile cache key
   * tracks.
   */
  need?: RoutingNeed;
  /**
   * The chain came from an Auto pick (`{ auto: true }`): its models, when it
   * lists any, narrow Auto's choice and are routing's own answer meanwhile.
   */
  auto?: true;
  /** With `auto`: the models as they were written. */
  written?: readonly string[];
};

type CompiledRule = {
  id: string;
  role?: string;
  predicates: CompiledPredicate[];
  chain: CompiledChain;
  /**
   * The rule used a `{ role }` or `{ need }` ref, so its chain is the
   * CATALOGUE graded for that role or ranked for that need rather than ids the
   * operator wrote. Drops are then expected
   * filtering and stay unreported, exactly as resolveListRef treats a bare
   * capability route.
   */
  catalogueDerived?: true;
};

type CompiledRoutes = {
  cacheKey: string;
  /** What `@profile` entries meet in the credential store (chain-accounts.ts), its key part of `cacheKey`. */
  chainAccounts: ChainAccountFacts;
  rules: CompiledRule[];
  lists: Map<string, CompiledChain>;
  defaultChain: CompiledChain | null;
  /** Operator provider priority for the implicit default (store data, so revision-keyed). */
  providerOrder?: string[];
  aliasIndex: ModelAliasIndex;
  unavailable: Set<string>;
  /** Of `unavailable`, the rows worth one more try -- see `appendLastResortQuarantined`. */
  retryableUnavailable: Set<string>;
  /**
   * Of `unavailable`, the rows that are the OPERATOR'S deliberate ignores.
   * Chain contents are identical either way; this only decides whether a drop
   * reports as the operator's own decision or as a fault (#496).
   */
  operatorIgnored: Set<string>;
  /**
   * The models the operator keeps out of automatic use, as of this compile
   * (store data, so revision-keyed). Not in `unavailable`: a model here still
   * serves when chosen on purpose.
   */
  notRoutableModels: ReadonlySet<string>;
  /**
   * The chat models the operator ALLOWED one by one (canon/model-routability.ts):
   * automatic even when their account is kept out. Store data, so revision-keyed.
   */
  allowedModels: ReadonlySet<string>;
  /**
   * Connected providers as of this compile, used ONLY to decide whether a
   * catalogue miss is worth recording. Never to shape a chain: that stays at
   * resolution, where a provider connected since this compile is still seen.
   */
  connectedProviders: ReadonlySet<string>;
  /** Providers the operator switched off, as of this compile (#488): a
   * dropped ref carrying both an ignore and a provider switch reports the
   * HIGHER intent, provider_disabled -- the family ladder within intent. */
  disabledProviders: ReadonlySet<string>;
};

// ── Catalogue prime (async refresh, sync reads) ─────────────────────────────

type PrimedCatalog = {
  /** modelKey(provider, model) for every dispatchable model. */
  known: Set<string>;
  capabilities: Map<string, Record<string, ModelCapabilityGrade>>;
  /** Provider-qualified context windows for synchronous dispatch admission. */
  contextWindows: Map<string, number>;
  /**
   * Declared input modalities per model -- the same `input` array dispatch
   * reads, so an admission decision taken from here cannot disagree with what
   * the runner then sends. Optional, and a missing key means the same thing as
   * an absent map: UNKNOWN. Every reader must fail lenient on unknown, exactly
   * as unknown context windows do.
   */
  inputs?: Map<string, ModelInputType[]>;
  /**
   * Implicit-default flagship per provider: the first NON-SPECIALISED
   * catalogue entry (skipping coding specialists and limited-reasoning
   * rows), falling back to the literal first entry. Used for providers that
   * have NO models.providers config rows (display/discovery providers like
   * xai or google, whose models arrive via provider hooks) -- config-backed
   * providers scan their own models[] the same way.
   */
  firstModelByProvider: Map<string, string>;
  /**
   * Every model of a provider, flagship tier first (the order `firstModelByProvider`
   * takes its one from), so the implicit default can lead with the next row when
   * the operator keeps the first out of automatic use. Optional: a fixture may
   * hand in only `firstModelByProvider`.
   */
  rankedModelsByProvider?: Map<string, string[]>;
  /** Keys with catalogue grades (so flagship selection ranks graded generalists strictly above ungraded rows). */
  gradedKeys?: Set<string>;
  /** Blended price per 1M tokens of each model whose price is known (canon of the cost grade). */
  prices?: Map<string, number>;
  /** How each graded model stands among its provider's: its power grade, then its release date. */
  standings?: Map<string, { power: number; releasedAt: string }>;
  /** Keys whose price is unknown (must not rank ahead of graded, priced generalists). */
  costUnknownKeys?: Set<string>;
  /** Keys marked `manualOnly` in the catalogue (explicit selection only; excluded from implicit defaults). */
  manualOnlyKeys?: Set<string>;
  signature: string;
  /**
   * The catalogue array this prime was built from. `loadModelCatalog` hands back the same memoised array until the
   * catalogue is reset, so the same array means nothing a prime reads has changed. Absent on a fixture's prime.
   */
  source?: readonly unknown[];
  /** The providers connected when this catalogue's load began, normalized. Absent on a fixture's prime. */
  connectedAtLoad?: ReadonlySet<string>;
};

/**
 * Four-tier flagship ranking for automatic routing:
 *   0 = recommended pick (with known price)
 *   1 = graded generalist (`agentic: "native"` or catalogue-graded, non-specialist, known price)
 *   2 = ungraded or unpriced non-specialist (usable when a provider has only ungraded models, or when picked explicitly)
 *   3 = non-agentic specialist (`agentic: "limited"` / `"unsupported"`)
 */
function flagshipTier(entry: {
  recommended?: boolean;
  capabilities?: Record<string, ModelCapabilityGrade>;
  graded?: boolean;
  costUnknown?: boolean;
  /**
   * When true (catalog entries in `primeRouterCatalog`), tier 1 requires real
   * catalogue `grades` so an ungraded discovered/extension row cannot promote
   * itself to tier 1 via `capabilities: { agentic: "native" }`.
   */
  requireGradesForTier1?: boolean;
}): number {
  if (entry.recommended === true && entry.costUnknown !== true) {
    return 0;
  }
  if (isNonAgentic(entry.capabilities)) {
    return 3;
  }
  if (
    entry.costUnknown !== true &&
    (entry.graded === true || (entry.requireGradesForTier1 !== true && entry.capabilities?.agentic === "native"))
  ) {
    return 1;
  }
  return 2;
}

/**
 * A non-agentic model must never be the implicit default: one the curated
 * catalogue graded `agentic: "limited"` (a coding specialist like
 * grok-build, a weak/small tier like Gemini 3.1 Flash-Lite or Mistral Small 4,
 * a vision specialist, ...). It cannot reliably drive an autonomous tool-using loop.
 * Operators can still route at it explicitly. Note this is the SINGLE
 * signal -- a model that is both a coding specialist AND agentic (GLM 5.1,
 * MiniMax M3) is NOT excluded, because it is not graded agentic:limited.
 */
function isNonAgentic(caps: Record<string, ModelCapabilityGrade> | undefined): boolean {
  return caps?.agentic === "limited" || caps?.agentic === "unsupported";
}

let primedCatalog: PrimedCatalog | null = null;
/**
 * The primed catalogue is kept only until a reload brings the next one: it still ranks the models it has for the
 * automatic default, and says nothing of a model it lacks, whose provider may have been connected since.
 */
let primedCatalogOutdated = false;
/** Counts the reloads that outdated the catalogue, so a load begun before the last one is told from its own. */
let catalogReloads = 0;
/** The providers connected since the primed catalogue was loaded, whose rows the running or scheduled load brings. */
const awaitedProviders = new Set<string>();
let modelCatalogRuntime: Promise<typeof import("../model-catalog.runtime.js")> | null = null;
/** The change handling (purge, superseded-chain migration) of the latest prime, which a caller that skips awaits. */
let primeSettled: Promise<void> = Promise.resolve();

/**
 * Load the model catalogue and remember the known-model set for sync
 * resolution. Call at boot and from the cache-flush path. Until primed,
 * availability filtering is OFF (lenient -- same stance as unknown context
 * windows). A signature change purges stale unavailable flags from the store:
 * this is the "model or provider change detected" moment.
 */
export async function primeRouterCatalog(cfg?: PlayerOneConfig): Promise<void> {
  try {
    // Lazy import: the resolver is in the hot synchronous path of every core
    // module; a static edge to model-catalog would drag the provider-plugin
    // runtime into the core chunk graph (the build's
    // INEFFECTIVE_DYNAMIC_IMPORT guard rejects exactly that).
    // One import for the process, shared by concurrent primes rather than one per caller.
    modelCatalogRuntime ??= import("../model-catalog.runtime.js").catch((err: unknown) => {
      modelCatalogRuntime = null;
      throw err;
    });
    const { loadModelCatalog } = await modelCatalogRuntime;
    const reload = catalogReloads;
    const connectedAtLoad = connectedProvidersNow(cfg);
    const catalog = await loadModelCatalog({ config: cfg });
    // Begun before the last reload: that reload's own load brings the catalogue.
    if (primedCatalog && reload !== catalogReloads) {
      return;
    }
    // Already primed from this catalogue: nothing to rebuild. Every open UI's routing.test primes, and after a
    // catalogue reset they all arrive together; only the first rebuilds the maps (T-1207).
    if (primedCatalog?.source === catalog) {
      if (awaitedProviders.size === 0) {
        primedCatalogOutdated = false;
      }
      await primeSettled;
      return;
    }
    // A load that fails answers no rows instead of throwing. It never takes the place of a catalogue in use: the
    // automatic default would find no model, and every stored chain entry would read as not in the catalogue.
    if (catalog.length === 0 && primedCatalog && primedCatalog.known.size > 0) {
      primedCatalogOutdated = true;
      // The next change of the catalogue asks for them again.
      awaitedProviders.clear();
      log.warn("evt=router_catalogue_kept reason=empty_load");
      return;
    }
    const known = new Set<string>();
    const capabilities = new Map<string, Record<string, ModelCapabilityGrade>>();
    const contextWindows = new Map<string, number>();
    const inputs = new Map<string, ModelInputType[]>();
    const firstModelByProvider = new Map<string, string>();
    const gradedKeys = new Set<string>();
    const prices = new Map<string, number>();
    const standings = new Map<string, { power: number; releasedAt: string }>();
    const costUnknownKeys = new Set<string>();
    const manualOnlyKeys = new Set<string>();
    // Flagship pick per provider, best tier wins: recommended (0) beats
    // graded generalist (1) beats ungraded/unpriced (2) beats specialist (3);
    // ties keep the earlier entry.
    const pickTier = new Map<string, number>();
    const rankedEntries = new Map<string, Array<{ id: string; tier: number }>>();
    for (const entry of catalog) {
      const key = modelKey(entry.provider, entry.id);
      known.add(key);
      if (entry.capabilities) {
        capabilities.set(key, entry.capabilities);
      }
      if (entry.grades) {
        gradedKeys.add(key);
        standings.set(key, { power: entry.grades.provider?.power ?? 0, releasedAt: entry.releasedAt ?? "" });
      }
      if (entry.costUnknown === true) {
        costUnknownKeys.add(key);
      } else if (entry.cost) {
        prices.set(key, blendedPricePerMillion(entry.cost));
      }
      if (Array.isArray(entry.input) && entry.input.length > 0) {
        inputs.set(key, entry.input);
      }
      const contextWindow = entry.contextWindow;
      if (typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0) {
        contextWindows.set(key, Math.floor(contextWindow));
      }
      if (
        entry.manualOnly === true ||
        isDelegatedManualOnly({
          provider: entry.provider,
          modelId: entry.id,
          canonicalRef: entry.canonicalRef,
          cfg,
        })
      ) {
        manualOnlyKeys.add(key);
        continue;
      }
      const tier = flagshipTier({
        recommended: entry.recommended,
        capabilities: entry.capabilities,
        graded: Boolean(entry.grades),
        costUnknown: entry.costUnknown,
        requireGradesForTier1: true,
      });
      const rankedForProvider = rankedEntries.get(entry.provider);
      if (rankedForProvider) {
        rankedForProvider.push({ id: entry.id, tier });
      } else {
        rankedEntries.set(entry.provider, [{ id: entry.id, tier }]);
      }
      if (tier < (pickTier.get(entry.provider) ?? Number.POSITIVE_INFINITY)) {
        firstModelByProvider.set(entry.provider, entry.id);
        pickTier.set(entry.provider, tier);
      }
    }
    const signature = Array.from(known).toSorted().join(",");
    const changed = primedCatalog?.signature !== signature;
    primedCatalog = {
      known,
      capabilities,
      contextWindows,
      inputs,
      firstModelByProvider,
      rankedModelsByProvider: new Map(
        [...rankedEntries].map(([provider, entries]) => [
          provider,
          // Array.sort is stable: ties keep the catalogue's order.
          entries.toSorted((a, b) => a.tier - b.tier).map((entry) => entry.id),
        ]),
      ),
      gradedKeys,
      prices,
      standings,
      costUnknownKeys,
      manualOnlyKeys,
      signature,
      source: catalog,
      connectedAtLoad,
    };
    // A first load can end after a reload has begun.
    primedCatalogOutdated = reload !== catalogReloads;
    if (!primedCatalogOutdated) {
      awaitedProviders.clear();
    }
    if (changed) {
      const purged = purgeStaleUnavailable(signature);
      if (purged > 0) {
        log.info(`catalogue changed; re-trying ${purged} previously unavailable model(s)`);
      }
      // A catalogue change is also when a row may have been superseded: move
      // every stored chain naming it onto its successor before recompiling.
      const settled = (async () => {
        try {
          await migrateSupersededRoutingChains();
        } catch (err) {
          log.warn(`superseded-model migration failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        compiledCache = null;
        compiledOnArcCache = null;
      })();
      primeSettled = settled;
      await settled;
    }
  } catch (err) {
    // Keep whatever prime we had; resolution stays lenient without one.
    log.warn(`catalogue prime failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Gateway-boot initialisation: one-shot legacy config migration into the
 * store, catalogue prime, and a hygiene pass. Deliberately NOT lazy -- only
 * the runtime may migrate, so unit tests and CLI tooling that resolve models
 * with synthetic configs can never write a developer's real routing.db.
 */
export async function initModelRouter(params: { cfg: PlayerOneConfig }): Promise<void> {
  migrateLegacyRoutingIntoStore(params.cfg);
  await primeRouterCatalog(params.cfg);
  maintainRoutingStore();
}

/** Capabilities for a model as primed from the catalogue (undefined = unknown). */
export function getPrimedCapabilities(
  provider: string,
  model: string,
): Record<string, ModelCapabilityGrade> | undefined {
  return primedCatalog?.capabilities.get(modelKey(provider, model));
}

/** Context window for a model as primed from the catalogue (undefined = unknown). */
export function getPrimedContextWindow(provider: string, model: string): number | undefined {
  return primedCatalog?.contextWindows.get(modelKey(provider, model));
}

/**
 * Declared input modalities for a model as primed from the catalogue
 * (undefined = unknown, which every caller must treat leniently).
 */
export function getPrimedInputModalities(provider: string, model: string): ModelInputType[] | undefined {
  return primedCatalog?.inputs?.get(modelKey(provider, model));
}

/**
 * Dispatch feedback: a provider said it does not have this model
 * (failover reason "model_not_found"). Flag it in the store so subsequent
 * resolutions skip it instead of burning a fallback attempt every message.
 */
export function markRouteModelUnavailable(provider: string, model: string): void {
  const key = modelKey(provider, model);
  const flagged = flagModelUnavailable({
    modelKey: key,
    reason: "model_not_found",
    catalogSignature: primedCatalog?.signature ?? "",
  });
  if (flagged) {
    emitRouteEvent({
      type: "route.model_unavailable",
      model: key,
      where: "dispatch",
      reason: "model_not_found",
    });
  }
}

// ── Compilation (cached by store revision + catalogue signature) ────────────

let compiledCache: CompiledRoutes | null = null;
/** The same for a turn on Arc (`entries-on-arc.ts`): `compiledCache`'s own while no list names another harness. */
let compiledOnArcCache: CompiledRoutes | null = null;
const announcedProblems = new Set<string>();
/** Dedupe for the per-message quarantine fail-open notice; see its emit site. */
const announcedQuarantineFailOpen = new Set<string>();

/**
 * Trailing debounce for background router catalogue re-primes triggered by
 * catalogue/discovery events (`setCatalogChangedSink`). Coalesces bursts (e.g.
 * `providers.connect` + `discovery` + `providers.confirmPlaces`) into one
 * non-blocking re-prime while keeping the previous `primedCatalog` live until
 * the fresh one swaps in.
 */
export const ROUTER_REPRIME_DEBOUNCE_MS = 200;

let reprimeTimer: ReturnType<typeof setTimeout> | null = null;
let reprimeImmediate: ReturnType<typeof setImmediate> | null = null;
let reprimeInFlight: Promise<void> | null = null;
let reprimeDirty = false;
let reprimePendingCfg: (() => PlayerOneConfig | undefined) | undefined;
let reprimePendingReason: string | undefined;
let reprimePendingDebounceMs = ROUTER_REPRIME_DEBOUNCE_MS;
let lastReprimeDurationMs: number | undefined;
let reprimeRunCount = 0;

export function cancelScheduledRouterCatalogReprime(): void {
  if (reprimeTimer) {
    clearTimeout(reprimeTimer);
    reprimeTimer = null;
  }
  if (reprimeImmediate) {
    clearImmediate(reprimeImmediate);
    reprimeImmediate = null;
  }
  reprimeDirty = false;
  reprimePendingCfg = undefined;
  reprimePendingReason = undefined;
}

/** The connected providers, normalized; undefined when they can't be read. */
function connectedProvidersNow(cfg: PlayerOneConfig | undefined): ReadonlySet<string> | undefined {
  try {
    return new Set(connectedProviderIds(cfg ?? {}).map((id) => normalizeProviderIdForAuth(id)));
  } catch {
    return undefined;
  }
}

/**
 * The provider a model's key belongs to, by the id its account connects as: a plan's rows keep the plan's own id
 * (`volcengine-plan/...`), while its account connects as `volcengine`.
 */
function connectedIdOfKey(key: string): string {
  return normalizeProviderIdForAuth(key.slice(0, key.indexOf("/")));
}

/** Whether a connected provider was connected after the primed catalogue was loaded, which has no row of it. */
function connectedSinceLoad(providerId: string): boolean {
  const before = primedCatalog?.connectedAtLoad;
  const wanted = normalizeProviderIdForAuth(providerId);
  return (
    before !== undefined &&
    !before.has(wanted) &&
    ![...(primedCatalog?.known ?? [])].some((key) => connectedIdOfKey(key) === wanted)
  );
}

/** Drop the saved "not in the catalogue" marks of these providers' models: made before their rows could be loaded. */
function clearMissesOf(providers: readonly string[]): void {
  try {
    clearCatalogueMissFlags([...readUnavailableModelKeys()].filter((key) => providers.includes(connectedIdOfKey(key))));
  } catch (err) {
    log.warn(`evt=catalogue_misses_not_cleared error=${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * A provider connected since the catalogue was loaded makes it out of date at once, not when the re-prime runs: Auto
 * saves its choice on the chat, so a list read without the new provider would settle who pays. Connecting one leaves
 * the loaded catalogue as it was, so it is reset here, once for each new provider; any other change rebuilds nothing.
 */
function outdateCatalogForNewProviders(cfg: PlayerOneConfig | undefined): void {
  const added = [...(connectedProvidersNow(cfg) ?? [])].filter(
    (id) => !awaitedProviders.has(id) && connectedSinceLoad(id),
  );
  if (added.length === 0) {
    return;
  }
  for (const id of added) {
    awaitedProviders.add(id);
  }
  primedCatalogOutdated = true;
  catalogReloads += 1;
  // A message between the account's write and this change can have marked its models as missing.
  clearMissesOf(added);
  void modelCatalogRuntime?.then(({ resetModelCatalogCache }) => resetModelCatalogCache()).catch(() => {});
}

function readReprimeConfig(cfg: (() => PlayerOneConfig | undefined) | undefined): PlayerOneConfig | undefined {
  try {
    return cfg?.();
  } catch {
    return undefined;
  }
}

/**
 * Coalesce and schedule an off-tick router catalogue re-prime without dropping
 * the currently primed catalogue. Any turn arriving while the re-prime is
 * pending or running keeps reading the previous `primedCatalog` until the new
 * maps swap in atomically.
 */
export function scheduleRouterCatalogReprime(params?: {
  cfg?: () => PlayerOneConfig | undefined;
  debounceMs?: number;
  reason?: string;
}): void {
  const debounceMs = Math.max(0, params?.debounceMs ?? ROUTER_REPRIME_DEBOUNCE_MS);
  reprimePendingCfg = params?.cfg ?? reprimePendingCfg;
  reprimePendingReason = params?.reason ?? reprimePendingReason;
  reprimePendingDebounceMs = debounceMs;
  outdateCatalogForNewProviders(readReprimeConfig(reprimePendingCfg));

  if (reprimeInFlight) {
    reprimeDirty = true;
    return;
  }

  if (reprimeTimer) {
    clearTimeout(reprimeTimer);
    reprimeTimer = null;
  }
  if (reprimeImmediate) {
    clearImmediate(reprimeImmediate);
    reprimeImmediate = null;
  }

  const startOffLoop = () => {
    reprimeTimer = null;
    if (reprimeInFlight) {
      reprimeDirty = true;
      return;
    }
    reprimeImmediate = setImmediate(() => {
      reprimeImmediate = null;
      if (reprimeInFlight) {
        reprimeDirty = true;
        return;
      }
      const cfgFn = reprimePendingCfg;
      const reason = reprimePendingReason ?? "catalog";
      reprimeDirty = false;
      reprimeInFlight = (async () => {
        const startedAt = performance.now();
        // Drop routing/account caches without nulling `primedCatalog` so
        // concurrent turns keep the prior snapshot while the rebuild runs.
        flushRouterCaches({ keepPrimedCatalog: true });
        await primeRouterCatalog(cfgFn?.());
        const elapsedMs = Math.round((performance.now() - startedAt) * 100) / 100;
        lastReprimeDurationMs = elapsedMs;
        reprimeRunCount += 1;
        if (elapsedMs >= 50) {
          log.info(`router catalogue re-primed in ${elapsedMs}ms (reason=${reason})`);
        } else {
          log.debug(`router catalogue re-primed in ${elapsedMs}ms (reason=${reason})`);
        }
      })()
        .catch((err: unknown) => {
          log.warn(`scheduled router catalogue re-prime failed: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          reprimeInFlight = null;
          if (reprimeDirty) {
            reprimeDirty = false;
            scheduleRouterCatalogReprime({
              cfg: reprimePendingCfg,
              debounceMs: reprimePendingDebounceMs,
              reason: reprimePendingReason,
            });
          }
        });
    });
    reprimeImmediate.unref?.();
  };

  if (debounceMs === 0) {
    startOffLoop();
    return;
  }
  reprimeTimer = setTimeout(startOffLoop, debounceMs);
  reprimeTimer.unref?.();
}

/** Told once per (rule/default, profileId) when compile skips a removed fallback entry. */
export type RemovedFallbackNoticeListener = (notice: {
  message: string;
  ruleId?: string;
  profileId: string;
}) => void | Promise<void>;

let removedFallbackNoticeListener: RemovedFallbackNoticeListener | undefined;
const announcedRemovedFallbacks = new Set<string>();

/** Set (or clear) who receives the one-time operator notice when a removed fallback entry is skipped. */
export function setRemovedFallbackNoticeListener(listener?: RemovedFallbackNoticeListener): void {
  removedFallbackNoticeListener = listener;
}

function removedRoutingTargetKey(target: RemovedRoutingTarget): string {
  switch (target.kind) {
    case "rule":
      return `rule:${target.ruleId}`;
    case "pool":
      return `pool:${target.poolName}`;
    case "session":
      return "session";
    case "activation":
      return "activation";
    case "default":
      return "default";
  }
}

function notifyRemovedFallbacks(
  fallbacks: ReadonlyArray<{ ref: string; record: RemovedAccount }> | undefined,
  target: RemovedRoutingTarget = { kind: "default" },
): void {
  if (!fallbacks || fallbacks.length === 0) {
    return;
  }
  const where = removedRoutingTargetKey(target);
  const ruleId = target.kind === "rule" ? target.ruleId : undefined;
  for (const entry of fallbacks) {
    const dedupeKey = `${where}|${entry.record.profileId}`;
    if (announcedRemovedFallbacks.has(dedupeKey)) {
      continue;
    }
    announcedRemovedFallbacks.add(dedupeKey);
    const message = formatRemovedRoutingFallbackNotice({ record: entry.record, target });
    log.warn(`evt=routing_removed_fallback_skipped where=${where} profile=${entry.record.profileId}`);
    if (removedFallbackNoticeListener) {
      void Promise.resolve(
        removedFallbackNoticeListener({
          message,
          ...(ruleId ? { ruleId } : {}),
          profileId: entry.record.profileId,
        }),
      ).catch((err) => {
        log.warn(`evt=routing_removed_fallback_notice_failed error=${String(err)}`);
      });
    }
  }
}

/**
 * `keepPrimedCatalog: "outdated"` keeps the catalogue for the automatic default while a reload builds the next one, and
 * drops no chain entry for being absent from it, as with no catalogue at all.
 */
export function flushRouterCaches(opts?: { keepPrimedCatalog?: boolean | "outdated" }): void {
  resetKeptOutProviderCache();
  resetChainAccountFacts();
  compiledCache = null;
  compiledOnArcCache = null;
  if (!opts?.keepPrimedCatalog) {
    cancelScheduledRouterCatalogReprime();
    primedCatalog = null;
    primedCatalogOutdated = false;
    awaitedProviders.clear();
  } else if (opts.keepPrimedCatalog === "outdated") {
    // The reload primes by itself.
    cancelScheduledRouterCatalogReprime();
    primedCatalogOutdated = true;
    catalogReloads += 1;
  }
  announcedProblems.clear();
  announcedQuarantineFailOpen.clear();
  announcedRemovedFallbacks.clear();
  resetRoutingStoreFailure();
}

function announceOnce(cacheKey: string, problem: string, where: string): void {
  const dedupeKey = `${cacheKey}|${where}|${problem}`;
  if (announcedProblems.has(dedupeKey)) {
    return;
  }
  announcedProblems.add(dedupeKey);
  // Surfacing matters more than volume: a dropped model or bad predicate
  // silently changes which LLM answers.
  log.warn(`${where}: ${problem}`);
  if (announcedProblems.size > 512) {
    announcedProblems.clear();
  }
}

function compileChain(params: {
  models: string[];
  cacheKey: string;
  where: string;
  aliasIndex: ModelAliasIndex;
  unavailable: Set<string>;
  /** Of `unavailable`, the operator's deliberate ignores -- reason only, never contents. */
  operatorIgnored?: ReadonlySet<string>;
  /**
   * Gates the PERSISTENT catalogue-miss verdict only, never the chain. Empty
   * means "no connection data", which records as before.
   */
  connectedProviders?: ReadonlySet<string>;
  /** The operator-off set, so a flagged ref whose provider is switched off
   * reports provider_disabled over operator_ignored (ladder: provider > model). */
  disabledProviders?: ReadonlySet<string>;
  /** An entry naming a removed account, or one off in Arc, leaves with that reason, before the catalogue test. */
  chainAccounts?: ChainAccountFacts;
  /** The models are the catalogue's for a role, each provider's lead first. */
  ofRole?: true;
  /** The models narrow Auto's choice, so none stands in for another: Auto passes over what cannot serve. */
  forAuto?: true;
  /** The model the operator took from Arc's offer (`ModelRoutingConfig.defaultFromOffer`), when this is the default. */
  fromOffer?: string;
}): CompiledChain {
  const refs: ModelRef[] = [];
  const raw: string[] = [];
  const profiles: Array<string | undefined> = [];
  const harnesses: Array<ChainEntryHarness | undefined> = [];
  const dropped: RouteDroppedModel[] = [];
  let removedPrimary: RemovedAccount | undefined;
  const removedFallbacks: Array<{ ref: string; record: RemovedAccount }> = [];
  const thinking = new Map<string, ThinkLevel>();
  const seen = new Set<string>();
  const skipped: SkippedModel[] = [];
  const unpicked: boolean[] = [];
  const roleProviders = new Set<string>();
  let firstEntryKey: string | undefined;
  let hasProfiles = false;
  let hasHarnesses = false;
  for (const [index, value] of params.models.entries()) {
    // The entry's own thinking level comes off first (canon/chain-entry.ts),
    // so aliasing, dedupe and every drop reason below see the plain ref. A
    // token outside the vocabulary makes the entry unparseable, the reason
    // that already exists for an entry the router cannot read.
    const entry = splitTrailingThinkingLevel(value ?? "");
    const { profile: rawProfile } = splitTrailingAuthProfile(entry.ref);
    const profileId = rawProfile?.trim() || undefined;
    // A bare entry reads through the catalogue alone: the one model that
    // answers to it. Compile never depends on which providers are connected
    // (see CompiledRoutes.connectedProviders), so a bare id several providers
    // serve does not parse here, and the announcement names each full ref.
    const resolved =
      entry.invalidThinking === undefined
        ? resolveModelRefFromString({
            raw: entry.ref,
            aliasIndex: params.aliasIndex,
          })
        : null;
    if (!resolved) {
      const why = entry.invalidThinking === undefined ? bareModelRefError(entry.ref) : undefined;
      announceOnce(params.cacheKey, why ?? `unparseable model ${JSON.stringify(value)}`, params.where);
      dropped.push({
        ref: value ?? "",
        reason: "unparseable",
        ...(index === 0 ? { wasPrimary: true as const } : {}),
      });
      continue;
    }
    const key = modelKey(resolved.ref.provider, resolved.ref.model);
    const entryRaw = profileId ? `${key}@${profileId}` : key;
    const namesNoModel = params.ofRole
      ? !roleProviders.has(resolved.ref.provider)
      : (index === 0 && key === params.fromOffer) || (!params.forAuto && isCatalogueName(entry.ref, resolved.ref));
    roleProviders.add(resolved.ref.provider);
    const harness = entry.harness;
    const dedupeKey = harness ? `${entryRaw}\u0000harness=${harness}` : entryRaw;
    if (index === 0) {
      firstEntryKey = entryRaw;
    }
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    if (entry.thinking && !thinking.has(key)) {
      thinking.set(key, entry.thinking);
    }
    // The entry's own account first (Use in Arc, T-1206): a removed account is the true reason, whatever the
    // catalogue says of a model only that account served, and it never marks the model unavailable.
    const accountRefusal = profileId ? params.chainAccounts?.refusal(profileId) : undefined;
    if (accountRefusal) {
      const removedRecord =
        profileId && accountRefusal === "account_removed" ? params.chainAccounts?.removedRecord(profileId) : undefined;
      if (removedRecord) {
        if (index === 0) {
          removedPrimary = removedRecord;
        } else {
          removedFallbacks.push({ ref: entryRaw, record: removedRecord });
        }
      }
      dropped.push({
        ref: entryRaw,
        reason: accountRefusal,
        ...(index === 0 ? { wasPrimary: true as const } : {}),
      });
      continue;
    }
    if (primedCatalog && !primedCatalogOutdated && !primedCatalog.known.has(key)) {
      const cause = skippedModelCause(resolved.ref.provider, params.connectedProviders);
      skipped.push({ key, cause });
      // An instance primes only the providers it holds credentials for, so
      // every catalogue model from an unconnected provider misses here. Left
      // ungated, one capability resolution stamps the whole unsubscribed
      // catalogue as unavailable: 15 rows across 6 providers on a tenant with
      // ONE connected provider, seen live on 2026-08-14. That verdict is also
      // wrong -- the catalogue knows these models perfectly well, the instance
      // simply cannot reach them, which is what `provider_not_connected` says
      // at resolution. Recording it hides real misses among noise and shows the
      // operator models marked unavailable that are only unsubscribed.
      //
      // Chain contents are untouched: the model is dropped either way, and the
      // connected filter at resolution is what actually shapes the route. So a
      // stale set here can only mean a verdict skipped or kept, never a
      // different model.
      if (cause === "not_in_catalogue") {
        flagModelUnavailable({
          modelKey: key,
          reason: "not_in_catalog",
          catalogSignature: primedCatalog.signature,
        });
        emitRouteEvent({
          type: "route.model_unavailable",
          model: key,
          where: params.where,
          reason: "not_in_catalog",
        });
      }
      dropped.push({
        ref: key,
        reason: "not_in_catalog",
        ...(index === 0 ? { wasPrimary: true as const } : {}),
      });
      continue;
    }
    if (params.unavailable.has(key)) {
      // Already flagged; skip quietly -- the flag's own event already
      // announced it. Still recorded in `dropped` so the route reports the
      // shrink. The REASON distinguishes the operator's own ignore from an
      // automatic flag: collapsing both to `flagged_unavailable` presented a
      // deliberate decision as "model not found" (#496).
      // Within operator intent the ladder is provider > account > model: a
      // ref the operator ignored AND whose provider they switched off reports
      // the switch -- the broadest deliberate act is the governing fact.
      const switchedOff =
        params.disabledProviders !== undefined &&
        isProviderSwitchedOff(resolved.ref.provider, params.disabledProviders, normalizeProviderIdForAuth);
      const reason = switchedOff
        ? "provider_disabled"
        : params.operatorIgnored?.has(key)
          ? "operator_ignored"
          : "flagged_unavailable";
      // A refused model nobody chose by its id stays for `withStandIns`, which knows the accounts and the clock.
      if (!namesNoModel || reason !== "flagged_unavailable") {
        dropped.push({ ref: entryRaw, reason, ...(index === 0 ? { wasPrimary: true as const } : {}) });
        continue;
      }
    }
    unpicked.push(namesNoModel);
    refs.push(resolved.ref);
    raw.push(entryRaw);
    profiles.push(profileId);
    harnesses.push(harness);
    if (profileId) {
      hasProfiles = true;
    }
    if (harness) {
      hasHarnesses = true;
    }
  }
  // One line for the whole order, after the loop, naming each skipped model and why (skipped-models.ts).
  const skippedProblem = skippedModelsProblem(skipped);
  if (skippedProblem) {
    announceOnce(params.cacheKey, skippedProblem, params.where);
  }
  return {
    refs,
    raw,
    ...(hasProfiles ? { profiles } : {}),
    ...(hasHarnesses ? { harnesses } : {}),
    ...(unpicked.some(Boolean) ? { unpicked, ...(params.ofRole ? { ofRole: true as const } : {}) } : {}),
    dropped,
    ...(removedPrimary ? { removedPrimary } : {}),
    ...(removedFallbacks.length > 0 ? { removedFallbacks } : {}),
    ...(firstEntryKey ? { firstEntryKey } : {}),
    ...(thinking.size > 0 ? { thinking } : {}),
  };
}

/**
 * Whether a written entry is a name the catalogue gives to one row (`opus`), rather than a model's id. A config that
 * labels that same row with the name, as loading one does, still means the name; a label on another model is that model.
 */
function isCatalogueName(entry: string, ref: ModelRef): boolean {
  const named = curatedAliasRef(splitTrailingAuthProfile(entry).model);
  return named !== undefined && modelKey(named.provider, named.id) === modelKey(ref.provider, ref.model);
}

/**
 * The chain with each unpicked entry its connection doesn't offer answered by its provider's next model, as the
 * implicit default does for the recommended one. An entry with nothing to stand in for it leaves as a refused model
 * does. A refusal more than a day old no longer holds the entry back: this turn asks for it again.
 */
function withStandIns(params: {
  cfg: PlayerOneConfig;
  chain: CompiledChain;
  compiled: CompiledRoutes;
  judge: ChatRowJudge;
  poolId?: string;
  chatAccount?: string;
}): CompiledChain {
  const { cfg, chain, compiled, judge, poolId, chatAccount } = params;
  const store = readAccountsOrNull();
  const declines = (ref: ModelRef, profileId?: string): boolean =>
    connectionDeclinesModel({ cfg, store, poolId, chatAccount, ...ref, ...(profileId ? { profileId } : {}) });
  const own = new Set(chain.refs.map((ref) => modelKey(ref.provider, ref.model)));
  const standInOf = (asked: ModelRef, profileId?: string): string | undefined =>
    nextModelBelow(asked.provider, asked.model, (id) => {
      const key = modelKey(asked.provider, id);
      return (
        compiled.unavailable.has(key) ||
        (chain.ofRole === true && !own.has(key)) ||
        declines({ provider: asked.provider, model: id }, profileId) ||
        !judge({ provider: asked.provider, model: id, ...(profileId ? { profileId } : {}) }).routable
      );
    });
  if (!chain.refs.some((ref, index) => chain.unpicked?.[index] && declines(ref, chain.profiles?.[index]))) {
    return chain;
  }
  const next = { ...chain, refs: [] as ModelRef[], raw: [] as string[], dropped: [...chain.dropped] };
  const profiles: Array<string | undefined> = [];
  const harnesses: Array<ChainEntryHarness | undefined> = [];
  const unpicked: boolean[] = [];
  const standsInFor: Array<ModelRef | undefined> = [];
  const seen = new Set<string>();
  for (const [index, asked] of chain.refs.entries()) {
    const profileId = chain.profiles?.[index];
    const harness = chain.harnesses?.[index];
    const askedKey = modelKey(asked.provider, asked.model);
    let ref = asked;
    if (chain.unpicked?.[index] && declines(asked, profileId)) {
      const model = standInOf(asked, profileId);
      if (model) {
        ref = { provider: asked.provider, model };
      } else if (compiled.unavailable.has(askedKey)) {
        next.dropped.push({
          ref: chain.raw[index],
          reason: "flagged_unavailable",
          ...(index === 0 ? { wasPrimary: true as const } : {}),
        });
        continue;
      }
    }
    const key = modelKey(ref.provider, ref.model);
    const raw = profileId ? `${key}@${profileId}` : key;
    const entry = `${raw}\u0000${harness ?? ""}`;
    if (seen.has(entry)) {
      continue;
    }
    seen.add(entry);
    if (ref !== asked && chain.firstEntryKey === chain.raw[index]) {
      next.firstEntryKey = raw;
    }
    next.refs.push(ref);
    next.raw.push(raw);
    unpicked.push(chain.unpicked?.[index] === true);
    standsInFor.push(ref === asked ? undefined : asked);
    profiles.push(profileId);
    harnesses.push(harness);
  }
  return {
    ...next,
    ...(chain.profiles ? { profiles } : {}),
    ...(chain.harnesses ? { harnesses } : {}),
    unpicked,
    standsInFor,
  };
}

/**
 * Narrow a role's catalogue-graded models to one provider class.
 *
 * The grading and its flagship-first order come first, so the answer stays
 * catalogue-derived; this only drops the rows belonging to other providers.
 * A provider that grades nothing for the role (or a name that matches no
 * provider at all) leaves an empty chain, which the caller already reports as
 * "resolves to no usable models" and ignores -- the same answer an empty role
 * gives, so no new outcome is introduced.
 */
function narrowRoleModelsToProvider(models: string[], provider: string | undefined): string[] {
  const wanted = provider?.trim();
  if (!wanted) {
    return models;
  }
  return models.filter((ref) => ref.slice(0, ref.indexOf("/")) === wanted);
}

function resolveListRef(params: {
  use: RoutingListRef;
  compiled: CompiledRoutes;
  where: string;
  /** `compileChain`'s, for the default. */
  fromOffer?: string;
}): CompiledChain | null {
  // Auto pick: its listed models compile as an ordinary chain, which is
  // routing's answer until Auto chooses; with none, the tiers below answer.
  if ("auto" in params.use) {
    const models = params.use.models ?? [];
    if (models.length === 0) {
      return { refs: [], raw: [], dropped: [], auto: true };
    }
    return {
      ...compileChain({
        models,
        forAuto: true,
        cacheKey: params.compiled.cacheKey,
        where: params.where,
        aliasIndex: params.compiled.aliasIndex,
        unavailable: params.compiled.unavailable,
        operatorIgnored: params.compiled.operatorIgnored,
        connectedProviders: params.compiled.connectedProviders,
        disabledProviders: params.compiled.disabledProviders,
        chainAccounts: params.compiled.chainAccounts,
      }),
      auto: true,
      written: models,
    };
  }
  // A need names no model: the chain is resolved for each call (liveChain).
  if ("need" in params.use) {
    return { refs: [], raw: [], dropped: [], need: params.use.need };
  }
  if ("list" in params.use) {
    const chain = params.compiled.lists.get(params.use.list);
    if (!chain) {
      announceOnce(params.compiled.cacheKey, `unknown list "${params.use.list}"`, params.where);
      return null;
    }
    return chain;
  }
  // Capability route: resolve to the catalogue's models graded for this role,
  // flagship-first. Model-agnostic — no ids pinned; compiled cache is keyed on
  // the catalogue signature, so a grade change re-resolves it.
  if ("role" in params.use) {
    if (!isKnownRole(params.use.role)) {
      announceOnce(params.compiled.cacheKey, `unknown role "${params.use.role}"`, params.where);
      return null;
    }
    const chain = compileChain({
      models: narrowRoleModelsToProvider(curatedModelsForRole(params.use.role), params.use.provider),
      ofRole: true,
      cacheKey: params.compiled.cacheKey,
      where: params.where,
      aliasIndex: params.compiled.aliasIndex,
      unavailable: params.compiled.unavailable,
      operatorIgnored: params.compiled.operatorIgnored,
      connectedProviders: params.compiled.connectedProviders,
      disabledProviders: params.compiled.disabledProviders,
      chainAccounts: params.compiled.chainAccounts,
    });
    // A role ref is catalogue-derived: curated models the operator doesn't
    // have are EXPECTED filtering, not a configured chain shrinking. Reporting
    // them as dropped would bury the real signal in noise.
    return { ...chain, dropped: [] };
  }
  return compileChain({
    models: params.use.models,
    ...(params.fromOffer ? { fromOffer: params.fromOffer } : {}),
    cacheKey: params.compiled.cacheKey,
    where: params.where,
    aliasIndex: params.compiled.aliasIndex,
    unavailable: params.compiled.unavailable,
    operatorIgnored: params.compiled.operatorIgnored,
    connectedProviders: params.compiled.connectedProviders,
    disabledProviders: params.compiled.disabledProviders,
    chainAccounts: params.compiled.chainAccounts,
  });
}

function inferRuleRole(rule: RoutingRule, predicates: CompiledPredicate[]): string | undefined {
  if (rule.role) {
    return rule.role;
  }
  const inferred = new Set<string>();
  for (const pred of predicates) {
    const provider = ROUTING_PREDICATE_PROVIDERS[pred.provider];
    if (!provider?.defaultRole) {
      continue;
    }
    for (const value of pred.values) {
      const role = provider.defaultRole(value);
      if (role) {
        inferred.add(role);
      }
    }
  }
  // Conflicting inferences mean the operator must declare the role explicitly.
  return inferred.size === 1 ? inferred.values().next().value : undefined;
}

function explicitlyTargetsVoice(predicates: CompiledPredicate[], context: RoutingContext): boolean {
  if (context.voiceMode !== true && context.surface !== "voice") {
    return false;
  }
  return predicates.some((predicate) => {
    if (predicate.provider === "surface" || predicate.provider === "voice") {
      return true;
    }
    return predicate.provider === "scope" && context.scope === "voice";
  });
}

function liveVoiceRouteHasPriority(context: RoutingContext): boolean {
  if (context.voiceMode !== true && context.surface !== "voice") {
    return false;
  }
  return shouldVoiceRouteOverrideSessionModel(context.sessionId);
}

/**
 * The routing a turn in this context reads: Arc's own, or all of it for a harness's scope. Of the rule that still settles
 * where a new chat runs (`placeOpenRuleId`), every entry is read, since one written for a harness can be the chat's.
 */
function compileRoutesFor(cfg: PlayerOneConfig, context: RoutingContext): CompiledRoutes {
  const { placeOpenRuleId } = context;
  if (routingTargetHarness(context.scope) !== "arc") {
    return compileRoutes(cfg);
  }
  const onArc = compileRoutes(cfg, true);
  const whole = placeOpenRuleId ? compileRoutes(cfg) : onArc;
  if (whole === onArc) {
    return onArc;
  }
  const rules = whole.rules.flatMap((rule) =>
    rule.id === placeOpenRuleId ? [rule] : onArc.rules.filter(({ id }) => id === rule.id),
  );
  return { ...onArc, rules };
}

function compileRoutes(cfg: PlayerOneConfig, onArc = false): CompiledRoutes {
  const chainAccounts = readChainAccountFacts();
  const catalogKey = `${primedCatalog?.signature ?? ""}${primedCatalogOutdated ? "|outdated" : ""}`;
  const cacheKey = `${routingStoreRevision()}|${catalogKey}|${chainAccounts.key}`;
  const cached = onArc ? compiledOnArcCache : compiledCache;
  if (cached?.cacheKey === cacheKey) {
    return cached;
  }
  const written: ModelRoutingConfig = readRoutingTable();
  const table = onArc ? routingTableOnArc(written) : written;
  if (onArc && table === written) {
    compiledOnArcCache = compileRoutes(cfg);
    return compiledOnArcCache;
  }
  const aliasIndex = buildModelAliasIndex({ cfg });
  const unavailable = readUnavailableModelKeys();
  const compiled: CompiledRoutes = {
    cacheKey,
    chainAccounts,
    rules: [],
    lists: new Map(),
    defaultChain: null,
    aliasIndex,
    unavailable,
    retryableUnavailable: readRetryableUnavailableModelKeys(),
    operatorIgnored: readOperatorIgnoredModelKeys(),
    notRoutableModels: readNotRoutableModelKeys(),
    allowedModels: readAllowedModelKeys("chat"),
    ...(() => {
      const connectivity = resolveProviderConnectivity(cfg);
      return {
        connectedProviders: new Set(connectivity.ids),
        disabledProviders: connectivity.disabled,
      };
    })(),
  };

  for (const [id, list] of Object.entries(table.lists ?? {})) {
    compiled.lists.set(
      id,
      compileChain({
        models: list.models,
        cacheKey,
        where: `list "${id}"`,
        aliasIndex,
        unavailable,
        operatorIgnored: compiled.operatorIgnored,
        connectedProviders: compiled.connectedProviders,
        disabledProviders: compiled.disabledProviders,
        chainAccounts: compiled.chainAccounts,
      }),
    );
  }

  for (const rule of table.rules ?? []) {
    if (rule.enabled === false) {
      continue;
    }
    if (rule.when.length === 0) {
      announceOnce(cacheKey, `rule "${rule.id}" has no predicates; ignoring`, "rules");
      continue;
    }
    const predicates: CompiledPredicate[] = [];
    let broken = false;
    for (const pred of rule.when) {
      const { compiled: compiledPred, problem } = compilePredicate(pred);
      if (problem) {
        announceOnce(cacheKey, `rule "${rule.id}": ${problem}; rule disabled`, "rules");
        emitRouteEvent({ type: "route.compile_problem", problem: `rule "${rule.id}": ${problem}` });
        broken = true;
        break;
      }
      predicates.push(compiledPred);
    }
    if (broken) {
      continue;
    }
    const chain = resolveListRef({ use: rule.use, compiled, where: `rule "${rule.id}"` });
    // An Auto pick that lists no models still routes: it marks the chats it
    // matches for Auto, and the tiers below give routing's own answer.
    if (chain?.need || (chain?.auto && chain.raw.length === 0 && chain.dropped.length === 0)) {
      compiled.rules.push({
        id: rule.id,
        role: inferRuleRole(rule, predicates),
        predicates,
        chain,
        catalogueDerived: true,
      });
      continue;
    }
    if (!chain) {
      announceOnce(cacheKey, `rule "${rule.id}" resolves to no usable models; ignoring`, "rules");
      continue;
    }
    if (chain.refs.length === 0) {
      announceOnce(cacheKey, `rule "${rule.id}" resolves to no usable models; ignoring`, "rules");
      // Keep a collapsed matching rule long enough for resolution to report
      // that its requested primary was replaced by a lower-precedence route.
      if (chain.dropped.length === 0) {
        continue;
      }
    }
    compiled.rules.push({
      id: rule.id,
      role: inferRuleRole(rule, predicates),
      predicates,
      chain,
      ...("role" in rule.use ? { catalogueDerived: true as const } : {}),
    });
  }

  // A default held in a list is compiled from the list's own models, so what is said of the default stays off the rules
  // that use the same list.
  const defaultList = table.default && "list" in table.default ? table.lists?.[table.default.list] : undefined;
  const defaultUse = table.defaultFromOffer && defaultList ? { models: defaultList.models } : table.default;
  compiled.defaultChain = defaultUse
    ? resolveListRef({ use: defaultUse, compiled, where: "default", fromOffer: table.defaultFromOffer })
    : null;
  compiled.providerOrder = table.providerOrder;

  if (onArc) {
    compiledOnArcCache = compiled;
  } else {
    compiledCache = compiled;
  }
  return compiled;
}

// ── Implicit default (no catch-all configured) ──────────────────────────────

/**
 * Providers safe to pick implicitly, scanned FIRST. Subscription-style
 * (Claude Pro OAuth, Codex OAuth) with predictable per-token cost. Other
 * providers are still considered afterwards in declared order -- the operator
 * connected them deliberately -- but never ahead of these. (old tracker #37:
 * implicitly preferring an arbitrary API-key provider caused a billing leak.)
 */
const IMPLICIT_DEFAULT_PREFERRED_PROVIDERS = ["anthropic", "openai-codex"] as const;

/**
 * Whether chats with no saved default lead with the provider once it is connected, and keep doing so: it is one routing
 * puts first by itself, and no provider stands before it, by the Default pool's accounts or the operator's order.
 */
export function defaultLeadsWithProvider(cfg: PlayerOneConfig, providerId: string): boolean {
  if (!IMPLICIT_DEFAULT_PREFERRED_PROVIDERS.some((id) => id === providerId)) {
    return false;
  }
  const store = readAccountsOrNull();
  const pool = readAccountPool(DEFAULT_ACCOUNT_POOL_ID) ?? undefined;
  const chat = resolveProviderConnectivity(cfg).ids.filter((id) => providerServesChatInPool(id, pool, store));
  // Before the first start there is no pool: it is made then from the accounts as they are stored, which may put any
  // provider first.
  if (!pool && chat.some((id) => id !== providerId)) {
    return false;
  }
  const order = effectiveProviderOrderForPool(pool, readRoutingTable().providerOrder, store);
  return orderConnectedProviders([...new Set([...chat, providerId])], order)[0] === providerId;
}

const KEYLESS_CURATED_PROVIDER_IDS = new Set(["anthropic", "openai", "openai-codex"]);
const IMPLICIT_DEFAULT_CHAIN_CAP = 3;
/** How long the recommendation steps aside after its provider refused it, before one turn asks again. */
const RECOMMENDATION_RETRY_MS = MODEL_ACCOUNT_REFUSAL_TTL_MS;

/**
 * A config row is a connection of its own unless it is one of the keyless
 * catalogue rows above, which runs only through an account for its provider
 * (an auth profile, counted below). A key on the row never counts: it is
 * retired and removed on load (config/retired-provider-keys.ts).
 */
function isConnectedConfigProvider(providerId: string): boolean {
  return !KEYLESS_CURATED_PROVIDER_IDS.has(providerId);
}

/**
 * THE RULE (first-class, also what routing.test/the simulator reports): with
 * no default chain configured, the route is the FIRST PROVIDER's FIRST
 * NON-SPECIALISED MODEL. "First provider" = the operator's dragged order
 * (Admin → Accounts, stored in the routing store; revision-keyed so a
 * re-order takes effect on the next resolution). "First model" = the
 * provider's flagship: the first models[] config row that is not a
 * specialist (coding specialists and limited-reasoning rows are skipped --
 * xai leads with grok-4.3, never grok-build; curated rows keep the flagship
 * first, the established convention also relied on by the stale-pin
 * rewriter), or the equivalent pick primed from the catalogue. Subsequent
 * providers' flagships form the implicit fallback chain. Catalogue presence
 * alone does not make a provider eligible: the provider must have a config
 * connection, an enabled providers-store row, or a credential in the auth
 * store. When none of the connected providers has a flagship model (in
 * practice: nothing is connected) the chain is EMPTY and the route has no
 * model at all. No model id is written in code to fall back on.
 */
/**
 * Every provider this instance can actually dispatch to, in discovery order:
 * credentialed config rows, then enabled providers-store rows, then the
 * accounts in the credential store itself. The signals are independent by
 * design and none of them implies the others -- `providers.connect` writes
 * only the store row, and subscription OAuth writes the credential store
 * directly (while 1p.json `auth.profiles` is non-secret metadata that can
 * outlive a deleted credential and therefore never counts as connected on its
 * own), so filtering on `cfg.models.providers` alone collapses a real
 * connection (2026-07-22).
 *
 * They are independent as SIGNALS, not as permissions: an explicit
 * `enabled: false` on the store row is the operator's provider-wide intent and
 * overrides all three, so a config row or an auth profile cannot resurrect a
 * provider that has been switched off (see the body).
 *
 * Catalogue membership deliberately does NOT count: the curated catalogue is
 * broader than any one instance's connections, which is the whole reason a
 * chain can otherwise name a provider that has no credentials.
 *
 * The environment-gated test harness is the one provider whose connection is
 * the gate itself: it serves from loopback and the runtime hands it an inert
 * credential, so it has no config row, no store row and no auth profile to
 * find. `model-auth` already grants it exactly this exemption at dispatch;
 * without the matching one here a harness model is silently dropped from every
 * resolved chain as "provider not connected", which makes the harness unusable
 * for the fallback-chain behaviour it exists to test.
 */
/**
 * "Can this instance dispatch to provider X" -- the connected ids, plus the
 * operator-off set the connected ids were filtered by, so a compile drop can
 * say WHICH it was (#488: a switched-off provider is intent, not a missing
 * connection).
 */
export function resolveProviderConnectivity(cfg: PlayerOneConfig): {
  ids: string[];
  /** Providers the operator switched off, normalised for membership. */
  disabled: ReadonlySet<string>;
} {
  const storeProviders = readProviders();
  // An operator's `enabled: false` is INTENT, and its intended effect is
  // provider-wide. That intent lives in exactly one place -- the providers-store
  // row -- while this answer is built from three contributions, so the other two
  // have to honour it explicitly. Without that, a stale config row or a leftover
  // auth profile silently resurrects a provider the operator switched off, and
  // the router keeps offering its models (old tracker #488).
  //
  // The derivation itself is the canon's (one owner: absence of a row is NOT a
  // disable, only an explicit `enabled: false` counts, alias-normalised so the
  // switch cannot be defeated by a spelling). Route compile, run-primary
  // admission and the choosing-surface annotation all read that one set.
  const disabled = resolveOperatorDisabledProviderIds(storeProviders, normalizeProviderIdForAuth);
  // Normalise only for the membership test; the emitted id stays verbatim so
  // callers keep matching on the spelling their own source used.
  const notDisabled = (id: string) => !isProviderSwitchedOff(id, disabled, normalizeProviderIdForAuth);
  const ids = [
    ...(isTestHarnessProviderEnabled() ? [TEST_HARNESS_PROVIDER_ID] : []),
    ...Object.entries(cfg.models?.providers ?? {})
      .filter(([id]) => isConnectedConfigProvider(id) && !isPlayerOnePlanProvider(id) && notDisabled(id))
      .map(([id]) => id),
    ...storeProviders
      .filter((provider) => provider.enabled && !isPlayerOnePlanProvider(provider.id))
      .map((provider) => provider.id),
    // The credential store's own accounts: the connection, whether or not the
    // config still registers them (auth-profiles/stored-providers.ts). Stale
    // `cfg.auth.profiles` metadata in 1p.json holds no credential and must not
    // mark a provider connected when auth-profiles.json has no account for it.
    ...providersWithStoredAccounts().filter(notDisabled),
  ].filter((id, index, ids) => id && ids.indexOf(id) === index);
  return { ids, disabled };
}

function connectedProviderIds(cfg: PlayerOneConfig): string[] {
  return resolveProviderConnectivity(cfg).ids;
}

/**
 * Drop chain entries whose provider has no connection. A fallback chain exists
 * to skip what cannot answer, and an unauthenticated provider cannot answer at
 * all: without this a capability or rule chain hands a worker a model it can
 * never dispatch, and the run dies at startup instead of falling through to a
 * provider the operator actually connected (old tracker #345).
 *
 * No exception for an empty connected set, and none for Default Pool: every
 * pool runs this same filter (D-1205). The 2026-07-22 collapse that once
 * justified failing open came from reading `cfg.models.providers` alone;
 * `resolveProviderConnectivity` now reads config rows, providers.db, auth
 * profiles and stored accounts, so an empty set means nothing is connected,
 * and the route ends in "no provider is connected" rather than a pick on a
 * provider with no account. One kind is not read: host cloud credentials
 * (the AWS chain for amazon-bedrock, ADC for google-vertex and
 * anthropic-vertex) count only through a config or providers.db row.
 *
 * `report` OFF for capability chains: those are catalogue-derived, so curated
 * models the operator never connected are EXPECTED filtering, and reporting
 * them would bury the real signal (same reason resolveListRef clears a role
 * ref's drops). ON for rule and default chains, where the entry is something
 * the operator wrote and the shrink must stay visible.
 */
/** No models: the default for a reader with no set to hand. */
const NO_MODELS: ReadonlySet<string> = new Set();

/**
 * Why a row leaves a chain, or undefined when it stays. `once` names what a
 * catalogue-derived chain reports a single time (a provider, or a model), so
 * Simulate can say what was passed over without a line for every model; with
 * no `once`, the drop is reported only for a chain the operator wrote.
 */
type RowDrop = { reason: RouteDroppedModel["reason"]; once?: string; needsOk?: true };

/** Keep the rows `drop` leaves, reporting the rest by `report`'s rule. The chain object is kept when nothing left. */
function filterChain(params: {
  chain: CompiledChain;
  report: boolean;
  drop: (ref: ModelRef, key: string, index: number, profileId?: string) => RowDrop | undefined;
}): CompiledChain {
  if (params.chain.refs.length === 0) {
    return params.chain;
  }
  const refs: ModelRef[] = [];
  const raw: string[] = [];
  const profiles: Array<string | undefined> = [];
  const harnesses: Array<ChainEntryHarness | undefined> = [];
  const kept: number[] = [];
  let hasProfiles = false;
  let hasHarnesses = false;
  const dropped: RouteDroppedModel[] = [...params.chain.dropped];
  const reported = new Set<string>();
  for (const [index, ref] of params.chain.refs.entries()) {
    const key = params.chain.raw[index];
    const profileId = params.chain.profiles?.[index];
    const harness = params.chain.harnesses?.[index];
    const drop = params.drop(ref, key, index, profileId);
    if (!drop) {
      kept.push(index);
      refs.push(ref);
      raw.push(key);
      profiles.push(profileId);
      harnesses.push(harness);
      if (profileId) {
        hasProfiles = true;
      }
      if (harness) {
        hasHarnesses = true;
      }
      continue;
    }
    if (params.report || (drop.once !== undefined && !reported.has(drop.once))) {
      if (drop.once !== undefined) {
        reported.add(drop.once);
      }
      dropped.push({
        ref: key,
        reason: drop.reason,
        ...(index === 0 ? { wasPrimary: true as const } : {}),
        ...(drop.needsOk ? { needsOk: true as const } : {}),
      });
    }
  }
  return refs.length === params.chain.refs.length
    ? params.chain
    : {
        refs,
        raw,
        ...(hasProfiles ? { profiles } : {}),
        ...(hasHarnesses ? { harnesses } : {}),
        ...(params.chain.unpicked ? { unpicked: kept.map((index) => params.chain.unpicked?.[index] === true) } : {}),
        ...(params.chain.standsInFor ? { standsInFor: kept.map((index) => params.chain.standsInFor?.[index]) } : {}),
        dropped,
        ...(params.chain.firstEntryKey ? { firstEntryKey: params.chain.firstEntryKey } : {}),
        ...(params.chain.thinking ? { thinking: params.chain.thinking } : {}),
      };
}

/**
 * The rule's answer for one row of a chain (chat-row-routability.ts, the one
 * rule): undefined when it may serve. The chain's first row is a choice on
 * purpose when `firstRowOnPurpose` says so (the first model of a chain the
 * operator wrote): a blocked MODEL leading it stays. An account kept out is
 * dropped from the first row too, as before; only an allowed model lifts it.
 */
type RowAvailabilityCheck = (
  ref: ModelRef,
  profileId?: string,
) => "not_in_pool" | "extension_not_installed" | "managed_only" | undefined;

function notRoutableDrop(params: {
  judge: ChatRowJudge;
  chain: CompiledChain;
  ref: ModelRef;
  key: string;
  index: number;
  profileId?: string;
  activePool?: AccountPool;
  checkAvailability?: RowAvailabilityCheck;
  firstRowOnPurpose?: boolean;
}): RowDrop | undefined {
  // Unified availability check runs identically across Default Pool and every
  // named pool (zero `.isDefault` bypasses, D-1205).
  const unavailableReason = params.checkAvailability?.(params.ref, params.profileId);
  if (unavailableReason === "managed_only") {
    return { reason: "provider_not_connected" };
  }
  if (unavailableReason === "extension_not_installed" || unavailableReason === "not_in_pool") {
    return {
      reason: "account_not_routable",
      once: params.profileId ? `account:${params.ref.provider}:${params.profileId}` : `account:${params.ref.provider}`,
    };
  }
  if (params.profileId && params.activePool && !params.activePool.accountOrder.includes(params.profileId)) {
    return {
      reason: "account_not_routable",
      once: `account:${params.ref.provider}:${params.profileId}`,
    };
  }
  const verdict = params.judge(params.profileId ? { ...params.ref, profileId: params.profileId } : params.ref);
  if (verdict.routable) {
    return undefined;
  }
  const writtenFirst = params.index === 0 && params.key === params.chain.firstEntryKey;
  // The first model of a rule the operator wrote is a choice on purpose, and so is the one a fixture's own rule pins (a
  // fake agent's), though a fixture provider is never used by itself (canon/fixture-providers.ts).
  if (
    writtenFirst &&
    params.firstRowOnPurpose &&
    (verdict.level === "model" || isFixtureProvider(params.ref.provider))
  ) {
    return undefined;
  }
  return {
    reason: rowDropReason(verdict),
    // A held row is its own line: the card names the model that waits for the operator's OK.
    once:
      verdict.level === "account"
        ? `account:${params.ref.provider}${params.profileId ? `:${params.profileId}` : ""}${verdict.needsOk ? `:${params.key}` : ""}`
        : `model:${params.key}`,
    ...(verdict.level === "account" && verdict.needsOk ? { needsOk: true as const } : {}),
  };
}

function restrictToConnectedProviders(params: {
  chain: CompiledChain;
  connected: ReadonlySet<string>;
  /** The operator-off set: a drop for one of these is intent, not a missing
   * connection, and is reported as `provider_disabled` (#488). */
  disabled?: ReadonlySet<string>;
  report: boolean;
  /**
   * The one rule, for chat: a row whose account is kept out of automatic use
   * (unless the model is allowed), or whose model is blocked, leaves the chain.
   * Routing never falls back to a not-routable row, and a chat with nothing
   * routable left reads "Select a model". A choice on purpose (a pin) is not a
   * chain. Absent: connection only.
   */
  judge?: ChatRowJudge;
  /** Active pool for checking named-pool membership of `@profileId` entries. */
  activePool?: AccountPool;
  /** Unified availability check for absent extensions / pool membership across all pools. */
  checkAvailability?: RowAvailabilityCheck;
  /** The chain's first row is a choice on purpose (`notRoutableDrop`). */
  firstRowOnPurpose?: boolean;
}): CompiledChain {
  return filterChain({
    chain: params.chain,
    report: params.report,
    drop: (ref, key, index, profileId) => {
      if (params.connected.has(ref.provider)) {
        return params.judge
          ? notRoutableDrop({
              judge: params.judge,
              chain: params.chain,
              ref,
              key,
              index,
              profileId,
              activePool: params.activePool,
              checkAvailability: params.checkAvailability,
              firstRowOnPurpose: params.firstRowOnPurpose,
            })
          : undefined;
      }
      const switchedOff =
        params.disabled !== undefined &&
        isProviderSwitchedOff(ref.provider, params.disabled, normalizeProviderIdForAuth);
      return { reason: switchedOff ? "provider_disabled" : "provider_not_connected" };
    },
  });
}

/**
 * How a written route's first row is held: `chosen`, the first row of a chat's
 * route the operator set or confirmed, or an agent set from an instruction the
 * operator wrote, which runs as a pin does, kept out or blocked
 * (canon/agent-model-choice.ts); `blocked-only`, an activation's or a route a
 * caller hands in, whose first written model stays when it is only blocked,
 * as a rule's does; `judged`, a chat's route an agent set, of which no row
 * runs outside routing.
 */
type WrittenFirstRow = "chosen" | "blocked-only" | "judged";

/**
 * A route written for one chat or one activation (a list of models, a list, a
 * role or an Auto pick), asked of the rule like every chain and kept to no
 * connection: what cannot answer fails over in the walk, as before. Its first
 * written row is held as `firstRow` says, unless the route is a role (the
 * catalogue's pick) or an Auto pick (Auto chooses by itself), where no row is.
 */
function judgeWrittenRoute(params: {
  chain: CompiledChain;
  use: RoutingListRef;
  judge: ChatRowJudge;
  activePool?: AccountPool;
  checkAvailability?: RowAvailabilityCheck;
  firstRow: WrittenFirstRow;
}): CompiledChain {
  const written = !("auto" in params.use) && ("models" in params.use || "list" in params.use);
  return filterChain({
    chain: params.chain,
    report: !("role" in params.use),
    drop: (ref, key, index, profileId) => {
      const writtenFirst = written && index === 0 && key === params.chain.firstEntryKey;
      if (writtenFirst && params.firstRow === "chosen") {
        const unavailableReason = params.checkAvailability?.(ref, profileId);
        if (unavailableReason === "managed_only") {
          return { reason: "provider_not_connected" };
        }
        if (unavailableReason === "extension_not_installed" || unavailableReason === "not_in_pool") {
          return {
            reason: "account_not_routable",
            once: profileId ? `account:${ref.provider}:${profileId}` : `account:${ref.provider}`,
          };
        }
        return undefined;
      }
      return notRoutableDrop({
        judge: params.judge,
        chain: params.chain,
        ref,
        key,
        index,
        profileId,
        activePool: params.activePool,
        checkAvailability: params.checkAvailability,
        firstRowOnPurpose: written && params.firstRow === "blocked-only",
      });
    },
  });
}

/**
 * The connected providers in the order the implicit default tries them: the
 * operator's order first, then the subscription-preferred providers, then the
 * rest in discovery order. The need tier ranks in the same order, so a tie
 * between two providers breaks the way the default would.
 */
export function orderConnectedProviders(connectedIds: string[], providerOrder?: string[]): string[] {
  const connectedProviders = new Set(connectedIds);
  // The operator's order is explicit intent only for connected providers. A
  // stale order entry or a catalogue-only provider must not become routable.
  const operatorOrder = (providerOrder ?? []).filter((id) => connectedProviders.has(id));
  const remaining = (id: string) => !operatorOrder.includes(id);
  const preferred = IMPLICIT_DEFAULT_PREFERRED_PROVIDERS.filter(
    (id) => isProviderExtensionInstalled(id) && connectedProviders.has(id) && remaining(id),
  );
  const preferredSet = new Set<string>(preferred);
  return [...operatorOrder, ...preferred, ...connectedIds.filter((id) => remaining(id) && !preferredSet.has(id))];
}

/**
 * The rule's judge for chat as the router reads it for one resolution: the
 * providers kept out for chat among those connected (kept-out-providers.ts,
 * read only when a row asks), a row that names its account by that account's
 * own place, and the switches as of this compile.
 */
function routerChatJudge(compiled: CompiledRoutes, keptOut: () => KeptOutProviders): ChatRowJudge {
  const named = readChatAccountFacts();
  // One store and one answer per row for the whole judge: a resolution asks the same rows several times (the tier,
  // the last resort, the subscription step), and Auto asks every curated row of every connected provider.
  let store: AuthProfileStore | undefined;
  const perModel = new Map<string, ReturnType<typeof resolveKeptOutForModel>>();
  const perModelFor = (row: { provider: string; model: string }) => {
    const key = `${row.provider}\0${row.model}`;
    let answer = perModel.get(key);
    if (!answer) {
      try {
        store ??= ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      } catch {
        // resolveKeptOutForModel reads it again and fails open, as it always did.
      }
      answer = resolveKeptOutForModel({
        provider: row.provider,
        modelId: row.model,
        kind: "chat",
        ...(store ? { store } : {}),
      });
      perModel.set(key, answer);
    }
    return answer;
  };
  const keptOutFor = (row: { provider: string; model: string }) => {
    if (row.model) {
      const answer = perModelFor(row);
      if (answer.hasModelOverride) {
        return answer.keptOut;
      }
    }
    return keptOut().get(row.provider);
  };
  // Every account of the provider is off in Arc, by the one decider (`accountUseRefusal`), whatever places the store
  // holds: such a row serves nothing, so it is never the route's choice, also on a store with no place and no yes kept,
  // where the kept-out providers keep nothing out (Use in Arc, T-1206). The kept-out reading itself is unchanged.
  const offInArc = new Map<string, boolean>();
  const allOffInArc = (provider: string): boolean => {
    let off = offInArc.get(provider);
    if (off === undefined) {
      try {
        store ??= ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
        off = providerAccountsAllOffInArc(store, provider);
      } catch {
        // A store that cannot be read keeps nothing out here, as the kept-out reading fails open.
        off = false;
      }
      offInArc.set(provider, off);
    }
    return off;
  };
  return chatRowJudge({
    accountReason: (row) =>
      named.hasNamedAccount?.(row)
        ? named.accountReason(row)
        : (keptOutFor(row)?.reason ?? (allOffInArc(row.provider) ? "placed_not_routable" : undefined)),
    accountNotUsedInArc: (row) =>
      named.hasNamedAccount?.(row)
        ? named.accountNotUsedInArc?.(row) === true
        : keptOutFor(row)?.notUsedInArc === true || allOffInArc(row.provider),
    accountCanBill: (row) =>
      named.hasNamedAccount?.(row)
        ? named.accountCanBill(row)
        : allOffInArc(row.provider) || (keptOutFor(row)?.canBill ?? true),
    allowed: compiled.allowedModels,
    blocked: compiled.notRoutableModels,
    noteNeedsOk: noteChatNeedsOk,
  });
}

/**
 * What Auto may offer, in routing's order (orderConnectedProviders, the order
 * the implicit default and the need tier try the connected providers), so a
 * choice's first row is the one routing would try first. Auto chooses by
 * itself: it offers a row only when the rule says it may serve without being
 * asked (`routable`), so a kept-out provider offers only the models the
 * operator allowed one by one, as the implicit default does.
 */
export type AutoRowQuery = {
  provider: string;
  model: string;
  /** Optional `@profileId` payer-affinity subset when an Auto list pins specific accounts. */
  allowedProfileIds?: readonly string[];
};

export type AutoProvidersOrderResult = {
  providers: string[];
  routable: (row: AutoRowQuery) => boolean;
  /** Ready profiles in active pool order for this `(provider, model, allowedProfileIds?)` row. */
  readyProfiles: (row: AutoRowQuery) => readonly string[];
  /** Active account pool metadata, when resolved. */
  pool?: { id: string; name: string; isDefault: boolean };
  /** Effective provider order derived from the active pool's accountOrder (with legacy fallback). */
  effectiveProviderOrder?: readonly string[];
};

function isTemporaryAvailabilityReason(reason: AvailabilityReasonCode): boolean {
  return reason === "cooldown_account" || reason === "cooldown_account_model" || reason === "connection_unreachable";
}

export function autoProvidersInRoutingOrder(
  cfg: PlayerOneConfig,
  opts?: {
    resolvedPool?: RoutingContext["resolvedPool"];
    poolId?: string;
    agentId?: string;
    projectId?: string;
    /** "live" (default) excludes cooling/unreachable accounts; "structural" keeps temporary holds eligible for UI availability. */
    availability?: "live" | "structural";
  },
): AutoProvidersOrderResult {
  return withAuthProfileStoreReadScope(() => autoProvidersInRoutingOrderInScope(cfg, opts));
}

function autoProvidersInRoutingOrderInScope(
  cfg: PlayerOneConfig,
  opts?: {
    resolvedPool?: RoutingContext["resolvedPool"];
    poolId?: string;
    agentId?: string;
    projectId?: string;
    availability?: "live" | "structural";
  },
): AutoProvidersOrderResult {
  const activePool =
    opts &&
    (opts.resolvedPool !== undefined ||
      opts.poolId !== undefined ||
      opts.agentId !== undefined ||
      opts.projectId !== undefined)
      ? resolveEffectivePoolWithMeta(opts).pool
      : (() => {
          try {
            const def = readDefaultAccountPool();
            if (def) {
              return def;
            }
            if (!isRoutingStoreAvailable()) {
              if (isPoolFenceSeen()) {
                return emptyDefaultFailClosedPool();
              }
              warnRoutingDbDegraded();
            }
            return undefined;
          } catch {
            if (isPoolFenceSeen()) {
              return emptyDefaultFailClosedPool();
            }
            warnRoutingDbDegraded();
            return undefined;
          }
        })();
  const poolMeta = activePool
    ? { id: activePool.id, name: activePool.name, isDefault: activePool.isDefault }
    : undefined;
  if (activePool?.disabledKinds?.chat === true || (activePool && poolAllowedHarnessesRefusal(activePool, "arc"))) {
    return {
      providers: [],
      routable: () => false,
      readyProfiles: () => [],
      ...(poolMeta ? { pool: poolMeta } : {}),
    };
  }
  const ids = resolveProviderConnectivity(cfg).ids;
  const compiled = compileRoutes(cfg);
  const store = (() => {
    try {
      return ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    } catch {
      return null;
    }
  })();
  const scopedIds = ids.filter((id) => providerServesChatInPool(id, activePool, store));
  const poolProviderOrder = effectiveProviderOrderForPool(activePool, compiled.providerOrder, store);
  const providersWithProfiles = new Set<string>();
  if (store?.profiles) {
    for (const cred of Object.values(store.profiles)) {
      if (isManagedInfrastructureCredential(cred) || cred.type === "machine") {
        continue;
      }
      providersWithProfiles.add(normalizeProviderIdForAuth(cred.provider));
    }
  }
  const evaluateRow = createBatchAvailabilityEvaluator({
    kind: "chat",
    ...(activePool ? { poolId: activePool.id } : {}),
    caller: "automatic",
    deps: {
      store,
      readPool: (id) => (activePool && id === activePool.id ? activePool : readAccountPool(id)),
    },
  });
  const verdictCache = new Map<string, AvailabilityVerdict | null>();
  const verdictFor = (row: AutoRowQuery): AvailabilityVerdict | null => {
    const normProvider = normalizeProviderIdForAuth(row.provider);
    if (!providersWithProfiles.has(normProvider) && row.allowedProfileIds === undefined) {
      if (!providerServesChatInPool(row.provider, activePool, store)) {
        return evaluateRow({ provider: row.provider, model: row.model });
      }
      return null;
    }
    const allowedKey = row.allowedProfileIds ? row.allowedProfileIds.join("\0") : "";
    const cacheKey = `${row.provider}\0${row.model}\0${allowedKey}`;
    let verdict = verdictCache.get(cacheKey);
    if (verdict === undefined) {
      verdict = evaluateRow(
        { provider: row.provider, model: row.model },
        row.allowedProfileIds !== undefined ? { allowedProfileIds: row.allowedProfileIds } : undefined,
      );
      verdictCache.set(cacheKey, verdict);
    }
    return verdict;
  };
  const mode = opts?.availability ?? "live";
  let keptOut: KeptOutProviders | undefined;
  const judge = routerChatJudge(compiled, () => (keptOut ??= resolveKeptOutProviders({ connectedIds: scopedIds })));
  return {
    providers: orderConnectedProviders(scopedIds, poolProviderOrder),
    ...(poolMeta ? { pool: poolMeta } : {}),
    ...(poolProviderOrder ? { effectiveProviderOrder: poolProviderOrder } : {}),
    routable: (row) => {
      if (!judge({ provider: row.provider, model: row.model }).routable) {
        return false;
      }
      const verdict = verdictFor(row);
      if (!verdict) {
        return true;
      }
      if (verdict.automatic) {
        return true;
      }
      if (mode === "structural") {
        const key = modelKey(row.provider, row.model);
        const explicitlyAllowed = compiled.allowedModels.has(key);
        return verdict.accounts.some(
          (account) =>
            isTemporaryAvailabilityReason(account.status) &&
            (explicitlyAllowed ||
              !store ||
              readAccountPlace(store, account.profileId, "chat", row.model, row.provider) === "routable"),
        );
      }
      return false;
    },
    readyProfiles: (row) => {
      if (!judge({ provider: row.provider, model: row.model }).routable) {
        return [];
      }
      const verdict = verdictFor(row);
      return verdict?.automatic ? verdict.readyProfiles : [];
    },
  };
}

/**
 * The implicit default: each connected provider's flagship, in routing's
 * order, capped. An automatic choice, so every row asks the rule: a provider
 * whose flagship may not serve without being asked leads with its next model
 * that may (on a kept-out account, one the operator allowed), and the
 * passed-over flagship is reported so Simulate can say why. When that leaves
 * no provider, the route has no model and the chat reads "Select a model":
 * routing does not fall back to a row kept out.
 */
function resolveEffectivePoolWithMeta(
  ctx: Pick<
    RoutingContext,
    | "resolvedPool"
    | "poolId"
    | "sessionPoolAssignedBy"
    | "sessionPoolInheritedFromOperator"
    | "sessionPoolProofUnreadable"
    | "agentId"
    | "projectId"
  >,
): ResolvedActivePool {
  const explicitPoolId = (ctx.resolvedPool?.poolId ?? ctx.poolId)?.trim().toLowerCase();
  try {
    return resolveActivePoolForContext(
      {
        ...(ctx.resolvedPool ? { resolvedPool: ctx.resolvedPool } : {}),
        sessionPoolId: ctx.poolId,
        sessionPoolAssignedBy: ctx.sessionPoolAssignedBy,
        ...(ctx.sessionPoolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
        ...(ctx.sessionPoolProofUnreadable ? { sessionPoolProofUnreadable: true as const } : {}),
        agentId: ctx.agentId,
        projectId: ctx.projectId,
      },
      {
        readPool: readAccountPool,
        readDefaultPool: readDefaultAccountPool,
      },
    );
  } catch {
    const sessionSource: ActivePoolSource =
      ctx.sessionPoolAssignedBy === "inherited" ? "session_inherited" : "session_explicit";
    const poolSource: ActivePoolSource = ctx.resolvedPool?.source ?? (explicitPoolId ? sessionSource : "default");
    if (explicitPoolId && explicitPoolId !== DEFAULT_ACCOUNT_POOL_ID) {
      return {
        poolId: UNREADABLE_ACTIVE_POOL_ID,
        pool: emptyFailClosedPool(UNREADABLE_ACTIVE_POOL_ID),
        source: poolSource,
        exists: false,
        storeUnavailableFenced: true,
      };
    }
    if (isPoolFenceSeen()) {
      return {
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        pool: emptyDefaultFailClosedPool(),
        source: poolSource,
        exists: true,
        storeUnavailableFenced: true,
      };
    }
    warnRoutingDbDegraded();
    return {
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      pool: undefined,
      source: poolSource,
      exists: true,
    };
  }
}

function routingTargetHarness(scope: string | undefined): ChainEntryHarness | null {
  const normalized = scope?.trim().toLowerCase();
  if (!normalized || !normalized.startsWith(HARNESS_SCOPE_PREFIX)) {
    return "arc";
  }
  const raw = normalized.slice(HARNESS_SCOPE_PREFIX.length);
  return isChainEntryHarness(raw) ? raw : null;
}

function poolAllowedHarnessesRefusal(pool: AccountPool, harness: ChainEntryHarness): string | undefined {
  const policy = resolvePoolAllowedHarnessesPolicy(pool);
  if (policy.mode === "invalid") {
    return `Account pool "${pool.name}" has an invalid allowed harnesses setting. Update the pool's Allowed harnesses setting or choose another pool.`;
  }
  if (policy.mode === "restricted" && !policy.harnesses.includes(harness)) {
    return `${poolHarnessNotAllowed(pool.name, harness, policy.harnesses)} ${POOL_HARNESS_NOT_ALLOWED_FIX}`;
  }
  return undefined;
}

/** What a chat is told when its pool gives it no account that can chat, and what to do about it. */
export function noChatAccountInPool(pool: Pick<AccountPool, "id" | "name">): { why: string; fix: string } {
  // A list that can't be read gives no accounts either: the pool is not empty, so adding one is not the fix.
  return isAccountPoolListUnreadable(pool.id)
    ? accountPoolListUnread(pool.name)
    : {
        why: `Account pool "${pool.name}" has no accounts configured for chat.`,
        fix: "Add an account to that pool or choose another pool.",
      };
}

export function formatPoolRefusalReason(
  resolved: ResolvedActivePool,
  harness: ChainEntryHarness | null = "arc",
): string | undefined {
  const pool = resolved.pool;
  if (!pool) {
    return undefined;
  }
  if (pool.disabledKinds?.chat === true) {
    return `Chat is turned off for ${pool.name}. Turn chat back on for that pool or choose another pool.`;
  }
  if (pool.id === UNREADABLE_ACTIVE_POOL_ID) {
    return ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL;
  }
  if (isHardPoolFenceId(pool.id) && !resolved.exists) {
    if (resolved.storeUnavailableFenced || !isRoutingStoreAvailable()) {
      return ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL;
    }
    return `Account pool "${pool.name}" could not be found, so chat paused instead of falling back to another payer's accounts. Choose an active pool or restore it under Admin → Routing.`;
  }
  if (harness !== null) {
    const harnessRefusal = poolAllowedHarnessesRefusal(pool, harness);
    if (harnessRefusal) {
      return harnessRefusal;
    }
  }
  // Default's empty list may still serve a keyless provider (no stored profile) through its payer policy.
  if (isHardPoolFenceId(pool.id) && pool.accountOrder.length === 0) {
    const { why, fix } = noChatAccountInPool(pool);
    return `${why} ${fix}`;
  }
  return undefined;
}

/** Neutral refusal sent to outside contacts so a pool's name or id is never exposed. */
export const OUTSIDE_POOL_REFUSAL_MESSAGE = CONTACT_FAILURE_TEXT;

/**
 * Format a pool refusal for the turn's audience: outsiders receive a neutral sentence with no
 * pool name or id, while the owner receives the full refusal.
 */
export function poolRefusalMessageForAudience(reason: string, outside: boolean): string {
  return outside ? OUTSIDE_POOL_REFUSAL_MESSAGE : reason;
}

/**
 * Whether a provider with no stored account serves in `pool` (D-1207 review P2-6). Its config-defined account
 * (`<provider>:config`, an Accounts row) is a real member: once that row sits in some pool, the provider serves only
 * the pools that list it. A keyless provider with no such row anywhere (a fixture, the test harness) keeps the payer
 * policy: outside a hard fence only.
 */
export function keylessProviderInPool(providerId: string, pool: AccountPool | undefined): boolean {
  if (isPlayerOnePlanProvider(providerId)) {
    return false;
  }
  if (!pool) {
    return true;
  }
  const configIds = new Set([`${providerId}:config`, `${normalizeProviderIdForAuth(providerId)}:config`]);
  if (pool.accountOrder.some((id) => configIds.has(id))) {
    return true;
  }
  let listedElsewhere = false;
  try {
    listedElsewhere = listAccountPools().some((other) => other.accountOrder.some((id) => configIds.has(id)));
  } catch {
    listedElsewhere = true;
  }
  return !listedElsewhere && !isHardPoolFenceId(pool.id);
}

function providerServesChatInPool(
  providerId: string,
  pool: AccountPool | undefined,
  store: AuthProfileStore | null,
): boolean {
  if (pool?.disabledKinds?.chat === true) {
    return false;
  }
  // Payer policy, not membership (D-1207): outside a hard fence a provider with no stored profile at all (keyless,
  // fixture, custom endpoint) may serve, as env keys and managed infrastructure may. A stored profile is reached only
  // through the active pool's own list, Default's included.
  const payerFallback = !isHardPoolFenceId(pool?.id);
  if (!store?.profiles) {
    return payerFallback && !isPlayerOnePlanProvider(providerId) && isProviderExtensionAvailableForRouter(providerId);
  }
  const normalizedTarget = normalizeProviderIdForAuth(providerId);
  const matchingIds: string[] = [];
  let sawProviderProfile = false;
  for (const [id, cred] of Object.entries(store.profiles)) {
    if (normalizeProviderIdForAuth(cred.provider) !== normalizedTarget) {
      continue;
    }
    sawProviderProfile = true;
    if (cred.type === "machine" || isManagedInfrastructureCredential(cred)) {
      continue;
    }
    if (!pool || pool.accountOrder.includes(id)) {
      matchingIds.push(id);
    }
  }
  if (matchingIds.length === 0) {
    if (sawProviderProfile) {
      // Stored profiles exist for this provider, but none are eligible operator chat accounts
      // (e.g. machine-only, platform-managed infrastructure, or outside a named pool).
      return false;
    }
    // Keyless, fixture, or custom operator-defined provider without stored credentials:
    // rely on catalogue chat capability once the provider extension is available.
    if (!isProviderExtensionAvailableForRouter(providerId)) {
      return false;
    }
    return keylessProviderInPool(providerId, pool);
  }
  return matchingIds.some((id) => {
    const cred = store.profiles[id];
    return Boolean(cred) && mayCredentialExtensionServe(cred) && servedKindsOfStoredProfile(store, id).includes("chat");
  });
}

/**
 * Whether a connected provider with no stored account serves chat from `pool`, as a keyless one does. Never for a
 * model that names an account: a chain drops an entry whose account isn't stored.
 */
export function keylessProviderServesChat(params: {
  cfg: PlayerOneConfig;
  provider: string;
  profileId?: string;
  pool: AccountPool;
  store: AuthProfileStore;
}): boolean {
  const { provider, profileId, pool, store } = params;
  const target = normalizeProviderIdForAuth(provider);
  return (
    !profileId &&
    !Object.values(store.profiles).some((cred) => normalizeProviderIdForAuth(cred.provider) === target) &&
    connectedProviderIds(params.cfg).some((id) => normalizeProviderId(id) === normalizeProviderId(provider)) &&
    providerServesChatInPool(provider, pool, store)
  );
}

function effectiveProviderOrderForPool(
  activePool: AccountPool | undefined,
  legacyProviderOrder: readonly string[] | undefined,
  store: AuthProfileStore | null,
): string[] | undefined {
  if (!activePool || activePool.accountOrder.length === 0) {
    return legacyProviderOrder ? [...legacyProviderOrder] : undefined;
  }
  const fromPool = deriveProviderOrderFromPool(
    activePool.accountOrder,
    (profileId) => store?.profiles?.[profileId]?.provider,
  );
  if (fromPool.length === 0) {
    return legacyProviderOrder ? [...legacyProviderOrder] : undefined;
  }
  const seen = new Set(fromPool);
  const merged = [...fromPool];
  for (const provider of legacyProviderOrder ?? []) {
    if (!seen.has(provider)) {
      seen.add(provider);
      merged.push(provider);
    }
  }
  return merged;
}

/**
 * Whether the kept catalogue can't say yet what a provider would lead with: the provider was connected after it was
 * loaded. One that had no row when it was connected at the load is passed over, as at any other time.
 */
function leadNotKnownYet(providerId: string): boolean {
  return primedCatalogOutdated && !isLiveDiscoveredChatProvider(providerId) && connectedSinceLoad(providerId);
}

/** Whether a provider can't pay for the default: its accounts are kept out, and no model the operator allowed lifts that. */
function nothingRunsByItself(providerId: string, allowed: ReadonlySet<string>, judge: ChatRowJudge): boolean {
  const wanted = normalizeProviderIdForAuth(providerId);
  return (
    !judge({ provider: providerId, model: "" }).routable &&
    ![...allowed].some(
      (key) =>
        connectedIdOfKey(key) === wanted &&
        judge({ provider: key.slice(0, key.indexOf("/")), model: key.slice(key.indexOf("/") + 1) }).routable,
    )
  );
}

function implicitDefaultChain(params: {
  cfg: PlayerOneConfig;
  connectedIds: string[];
  providerOrder?: string[];
  unavailable?: ReadonlySet<string>;
  judge?: ChatRowJudge;
  activePool?: AccountPool;
  chatAccount?: string;
}): CompiledChain {
  const { cfg, judge, activePool, chatAccount } = params;
  if (activePool?.disabledKinds?.chat === true) {
    return { refs: [], raw: [], dropped: [] };
  }
  let store: AuthProfileStore | null = null;
  try {
    store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  } catch {
    store = null;
  }
  const unavailable = params.unavailable ?? NO_MODELS;
  const refusedAtDispatch = compileRoutes(cfg).retryableUnavailable;
  const effectiveOrder = effectiveProviderOrderForPool(activePool, params.providerOrder, store);
  // Providers the active pool's own list holds, Default's included (D-1207). Outside a hard payer fence a provider
  // with no stored profile at all (keyless) also counts, as `providerServesChatInPool` says.
  const poolProviderSet = activePool
    ? new Set(
        deriveProviderOrderFromPool(activePool.accountOrder, (profileId) => store?.profiles?.[profileId]?.provider).map(
          (id) => normalizeProviderIdForAuth(id),
        ),
      )
    : undefined;
  const storedProviders = new Set(
    Object.values(store?.profiles ?? {}).map((cred) => normalizeProviderIdForAuth(cred.provider)),
  );
  const candidateIds = poolProviderSet
    ? params.connectedIds.filter((id) => {
        const key = normalizeProviderIdForAuth(id);
        return poolProviderSet.has(key) || (!storedProviders.has(key) && keylessProviderInPool(id, activePool));
      })
    : params.connectedIds;
  const orderedIds = orderConnectedProviders(candidateIds, effectiveOrder);
  const refs: ModelRef[] = [];
  const dropped: RouteDroppedModel[] = [];
  for (const providerId of orderedIds) {
    if (refs.length >= IMPLICIT_DEFAULT_CHAIN_CAP) {
      break;
    }
    // Skip non-chat providers/accounts (e.g. ElevenLabs, Voyage, Brave) so they never break chat routing.
    if (!providerServesChatInPool(providerId, activePool, store)) {
      continue;
    }
    const top = flagshipForProvider(cfg, providerId);
    // No provider behind it answers in its place, or another account would pay, and a chat moved to the default now
    // would stay there.
    if (!top && leadNotKnownYet(providerId)) {
      if (judge && nothingRunsByItself(providerId, compileRoutes(cfg).allowedModels, judge)) {
        continue;
      }
      break;
    }
    const topVerdict = top && judge ? judge({ provider: providerId, model: top }) : undefined;
    if (top && topVerdict && !topVerdict.routable) {
      dropped.push({
        ref: modelKey(providerId, top),
        reason: rowDropReason(topVerdict),
        ...(topVerdict.level === "account" && topVerdict.needsOk ? { needsOk: true as const } : {}),
      });
    }
    const lead =
      topVerdict && !topVerdict.routable && judge
        ? flagshipForProvider(cfg, providerId, (model) => !judge({ provider: providerId, model }).routable)
        : top;
    // The provider refused its lead, or no account of it offers the model: its next model answers instead, before any
    // other provider is asked. A model the operator ignored still rests the provider.
    const declines = (model: string): boolean =>
      connectionDeclinesModel({ cfg, store, provider: providerId, model, poolId: activePool?.id, chatAccount });
    const leadDeclined = lead !== undefined && declines(lead);
    const flagship =
      lead && leadDeclined
        ? (nextModelBelow(
            providerId,
            lead,
            (model) =>
              unavailable.has(modelKey(providerId, model)) ||
              declines(model) ||
              judge?.({ provider: providerId, model }).routable === false,
          ) ?? lead)
        : lead;
    if (!flagship) {
      continue;
    }
    // A refusal more than a day old no longer holds the lead back: this turn asks for it again.
    const askAgain = flagship === lead && !leadDeclined && refusedAtDispatch.has(modelKey(providerId, flagship));
    if (unavailable.has(modelKey(providerId, flagship)) && !askAgain) {
      continue;
    }
    refs.push({ provider: providerId, model: flagship });
  }
  return { refs, raw: refs.map((ref) => modelKey(ref.provider, ref.model)), dropped };
}

/**
 * Whether the provider refused the model within the last day, no account a chat may use by itself offers it, or taking
 * it as the new default would move work onto a bill.
 */
function connectionDeclinesModel(params: {
  cfg: PlayerOneConfig;
  store: AuthProfileStore | null;
  poolId?: string;
  provider: string;
  model: string;
  /** The account the entry names: it answers for itself, with the siblings it may rotate to. */
  profileId?: string;
  /** The account the chat is on (`RoutingContext.chatAccount`). */
  chatAccount?: string;
}): boolean {
  const key = modelKey(params.provider, params.model);
  return (
    (compileRoutes(params.cfg).retryableUnavailable.has(key) &&
      modelRefusedSince(key, Date.now() - RECOMMENDATION_RETRY_MS)) ||
    accountsDeclineModel(params)
  );
}

function accountsDeclineModel(params: {
  cfg: PlayerOneConfig;
  store: AuthProfileStore | null;
  poolId?: string;
  provider: string;
  model: string;
  profileId?: string;
  chatAccount?: string;
}): boolean {
  const { cfg, store, poolId, provider, model, profileId, chatAccount } = params;
  const asked = { cfg, store, provider, modelId: model, poolId };
  if (chatAccount && newDefaultWouldMoveChat({ ...asked, chatAccount })) {
    return true;
  }
  if (!profileId || !store?.profiles?.[profileId]) {
    return everyAccountDeclinesModel(asked) || newDefaultWouldBill(asked);
  }
  if (newDefaultWouldBill({ ...asked, onAccount: profileId })) {
    return true;
  }
  return resolvePayerAffinityProfiles({
    store,
    profileId,
    provider,
    includeSameConnectionSiblings: true,
    ...(poolId ? { poolId } : {}),
  }).every((id) => accountDeclinesModel({ store, provider, modelId: model, profileId: id }));
}

/** Whether an account declines the model a route leads with: the route may then differ for a chat that is on it. */
export function routeAsksMoreThanAccountOffers(route: ResolvedRoute, profileId: string | undefined): boolean {
  const store = profileId && route.primary ? readAccountsOrNull() : null;
  return (
    store !== null &&
    profileId !== undefined &&
    route.primary !== undefined &&
    accountDeclinesModel({ store, provider: route.primary.provider, modelId: route.primary.model, profileId })
  );
}

/**
 * The recommended model that `ref` answers for, when the turn follows the recommendation and its connection doesn't
 * offer that model: what the chat tells the person, once. Undefined when `ref` is the recommendation itself, or
 * anyone's choice.
 */
export function recommendationNotOffered(params: {
  cfg: PlayerOneConfig | undefined;
  context: RoutingContext;
  ref: { provider: string; model: string };
}): ModelRef | undefined {
  const { context, ref } = params;
  const cfg = params.cfg ?? {};
  const route = resolveRoute({ cfg, context });
  if (!route.primary || modelKey(route.primary.provider, route.primary.model) !== modelKey(ref.provider, ref.model)) {
    return undefined;
  }
  if (route.source !== "platform") {
    return route.primaryStandsInFor;
  }
  const { provider } = route.primary;
  const store = readAccountsOrNull();
  // The operator's switches alone: an account that doesn't list the lead is the very thing asked about.
  const judge = modelSwitchJudge(compileRoutes(cfg));
  const lead = flagshipForProvider(cfg, provider, (model) => !judge({ provider, model }).routable);
  return lead &&
    lead !== route.primary.model &&
    connectionDeclinesModel({
      cfg,
      store,
      poolId: route.poolId,
      provider,
      model: lead,
      chatAccount: context.chatAccount,
    })
    ? { provider, model: lead }
    : undefined;
}

/**
 * The provider's model to use when its lead cannot serve: the most capable one that costs no more than the lead, the
 * newer of two equals. Read from the catalogue's own grades and prices, never from the order of its rows. A model with
 * no grade, no known price or no agent use is never picked for the operator.
 */
function nextModelBelow(providerId: string, lead: string, exclude: (model: string) => boolean): string | undefined {
  const limit = primedCatalog?.prices?.get(modelKey(providerId, lead));
  let best: { model: string; power: number; releasedAt: string } | undefined;
  for (const model of primedCatalog?.rankedModelsByProvider?.get(providerId) ?? []) {
    const key = modelKey(providerId, model);
    const standing = primedCatalog?.standings?.get(key);
    const price = primedCatalog?.prices?.get(key);
    const capabilities = primedCatalog?.capabilities.get(key);
    if (
      model === lead ||
      !standing ||
      price === undefined ||
      limit === undefined ||
      price > limit ||
      isNonAgentic(capabilities) ||
      capabilities?.chat === "unsupported" ||
      isCuratedChatUnsupported(providerId, model) ||
      exclude(model)
    ) {
      continue;
    }
    if (
      !best ||
      standing.power > best.power ||
      (standing.power === best.power && standing.releasedAt > best.releasedAt)
    ) {
      best = { model, ...standing };
    }
  }
  return best?.model;
}

function readAccountsOrNull(): AuthProfileStore | null {
  try {
    return ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  } catch {
    return null;
  }
}

/**
 * The nearest model the same provider's accounts do offer, for a pick none of them lists: as capable as can be had for
 * no more money. Undefined when there is none, or the catalogue no longer prices the picked model.
 */
export function nearestOfferedModel(params: {
  cfg: PlayerOneConfig | undefined;
  store: AuthProfileStore | null;
  poolId?: string;
  provider: string;
  model: string;
  /** The account the pick names. */
  profileId?: string;
  /** The account the chat is on. */
  chatAccount?: string;
  /** The only models (`provider/model`) that may answer. */
  only?: ReadonlySet<string>;
}): ModelRef | undefined {
  const { store, provider, poolId, profileId, chatAccount, only } = params;
  const cfg = params.cfg ?? {};
  const unavailable = compileRoutes(cfg).unavailable;
  const judge = readChatRowJudge({ store });
  const model = nextModelBelow(
    provider,
    params.model,
    (id) =>
      unavailable.has(modelKey(provider, id)) ||
      (only !== undefined && !only.has(modelKey(provider, id))) ||
      !judge({ provider, model: id }).routable ||
      accountsDeclineModel({ cfg, store, provider, model: id, poolId, profileId, chatAccount }),
  );
  return model ? { provider, model } : undefined;
}

type StandInScope = {
  cfg: PlayerOneConfig | undefined;
  poolId?: string;
  profileId?: string;
  chatAccount?: string;
  only?: ReadonlySet<string>;
};

/** The provider's next model after `ref` is refused: read after the refusal is recorded. */
export function modelAfterRefusal(params: StandInScope & { ref: ModelRef }): () => ModelRef | undefined {
  const { ref, ...scope } = params;
  return () => nearestOfferedModel({ ...scope, store: readAccountsOrNull(), ...ref });
}

/** `ref`, or its provider's next model when the connection already declines it, and what follows that one. */
function servingOrNext(params: StandInScope & { ref: ModelRef }): { ref: ModelRef; next: () => ModelRef | undefined } {
  const { ref, ...scope } = params;
  const declined = connectionDeclinesModel({ ...scope, cfg: scope.cfg ?? {}, store: readAccountsOrNull(), ...ref });
  const serving = (declined ? modelAfterRefusal(params)() : undefined) ?? ref;
  return { ref: serving, next: modelAfterRefusal({ ...scope, ref: serving }) };
}

/** How Auto came to the model it pinned on a chat (`SessionEntry.autoModelChoice`). */
export type AutoPickOrigin = {
  /** `auto`: its own choice. Otherwise the operator's route for this kind of work, whose first model it pinned. */
  via: "auto" | "classified" | "route";
  /** That kind of work. */
  scope?: string;
  /** The rule whose models it chose from. */
  ruleId?: string;
  /** The account the pin names. */
  profileId?: string;
  /** The pin is the parent chat's: the run's own chat, a thread of it, has none. */
  ofParent?: true;
};

/**
 * What answers when a model Auto pinned is refused. Its own choice moves within the models it may choose from. One it
 * took from the operator's route is that route's: an exact model there is their choice and stays, a name may move.
 */
export function autoModelAfterRefusal(params: {
  cfg: PlayerOneConfig | undefined;
  context: RoutingContext;
  poolId?: string;
  ref: ModelRef;
  origin: AutoPickOrigin;
}): (() => ModelRef | undefined) | undefined {
  const { cfg, poolId, ref } = params;
  const { chatAccount } = params.context;
  const scope = autoPickScope(params);
  return scope ? modelAfterRefusal({ cfg, poolId, ref, chatAccount, ...scope }) : undefined;
}

/** The models an Auto pick is narrowed to, refused ones included, or undefined when it may choose any. */
function autoChoices(
  cfg: PlayerOneConfig | undefined,
  pick: Pick<NonNullable<RoutedRoute["autoPick"]>, "models" | "written"> | undefined,
): ReadonlySet<string> | undefined {
  const listed = pick?.written ?? pick?.models ?? [];
  if (listed.length === 0) {
    return undefined;
  }
  const { aliasIndex } = compileRoutes(cfg ?? {});
  return new Set(
    listed.flatMap((entry) => {
      const ref = resolveModelRefFromString({ raw: splitTrailingThinkingLevel(entry).ref, aliasIndex })?.ref;
      return ref ? [modelKey(ref.provider, ref.model)] : [];
    }),
  );
}

/**
 * The chain of the rule that answers for a model Auto pinned: the one it chose from, while that rule is there. With none
 * recorded, the first that matches; a rule whose listed models were all skipped left the choice to the rules after it,
 * so it answers only for a pin on its own list. `skipped` is the first one passed over.
 */
function chainOfAutoPin(
  cfg: PlayerOneConfig | undefined,
  ctx: RoutingContext,
  ref: ModelRef,
  ruleId: string | undefined,
): { chain?: CompiledChain; skipped?: CompiledChain; ruleId?: string } {
  const chosenFrom = ruleId ? compileRoutesFor(cfg ?? {}, ctx).rules.find((rule) => rule.id === ruleId) : undefined;
  if (chosenFrom) {
    return { chain: chosenFrom.chain, ruleId };
  }
  let skipped: CompiledChain | undefined;
  for (const { chain } of compileRoutesFor(cfg ?? {}, ctx).rules.filter((rule) => ruleMatches(rule, ctx))) {
    const listsPin = () => autoChoices(cfg, autoPickOf(chain))?.has(modelKey(ref.provider, ref.model));
    if (!everyListedModelSkipped(chain) || listsPin()) {
      return { chain, skipped };
    }
    skipped ??= chain;
  }
  return { skipped };
}

/**
 * Where a model Auto pinned may move, or undefined when it may not. A pin from a rule is answered by that rule alone,
 * read as it was written: what the route falls through to when the rule has nothing left is not what the rule says.
 */
function autoPickScope(params: {
  cfg: PlayerOneConfig | undefined;
  context: RoutingContext;
  ref: ModelRef;
  origin: AutoPickOrigin;
}): Pick<StandInScope, "only" | "profileId"> | undefined {
  const { cfg, ref, origin } = params;
  const { profileId } = origin;
  const context = origin.via !== "auto" && origin.scope ? { ...params.context, scope: origin.scope } : params.context;
  const { chain, skipped, ruleId } = chainOfAutoPin(cfg, context, ref, origin.ruleId);
  if (chain?.auto) {
    return { profileId, only: autoChoices(cfg, autoPickOf(chain)) };
  }
  if (origin.via === "auto") {
    if (ruleId) {
      // The rule it chose from is no Auto pick any more: its list is walked in its own order (`routeOfAutoPin`).
      return undefined;
    }
    const pick = resolveRoute({ cfg, context }).autoPick ?? (skipped ? autoPickOf(skipped) : undefined);
    return { profileId, only: autoChoices(cfg, pick) };
  }
  const index = chain?.refs.findIndex((entry, at) => chain.unpicked?.[at] === true && sameModel(entry, ref)) ?? -1;
  if (!chain || index < 0) {
    return undefined;
  }
  return {
    profileId: chain.profiles?.[index] ?? profileId,
    ...(chain.ofRole ? { only: new Set(chain.refs.map((entry) => modelKey(entry.provider, entry.model))) } : {}),
  };
}

/**
 * The route of the rule Auto chose a pin from, as that rule gives it by itself: a walk that leaves the pin goes on with
 * that rule's list, whichever rule matches the chat now, as a turn in this context reads it (`entries-on-arc.ts`).
 * Undefined when none is recorded, the rule is gone, or it lists no models of its own, and while the chat's pool refuses
 * the turn: the route as it is now answers.
 */
export function routeOfAutoPin(params: {
  cfg: PlayerOneConfig | undefined;
  context: RoutingContext;
  origin: AutoPickOrigin | undefined;
}): ResolvedRoute | undefined {
  const cfg = params.cfg ?? {};
  const compiled = compileRoutesFor(cfg, params.context);
  const ruleId = params.origin?.ruleId;
  const rule = ruleId ? compiled.rules.find((entry) => entry.id === ruleId) : undefined;
  if (!rule || rule.chain.need || (rule.chain.auto && !rule.chain.written)) {
    return undefined;
  }
  return withAuthProfileStoreReadScope(() => {
    const resolvedPool = resolveEffectivePoolWithMeta(params.context);
    if (formatPoolRefusalReason(resolvedPool, routingTargetHarness(params.context.scope))) {
      return undefined;
    }
    const activePool = resolvedPool.pool;
    const { connected, judge, checkAvailability } = resolutionFacts(cfg, compiled, activePool);
    if (rule.chain.removedPrimary) {
      return noRoute(rule.chain.dropped, "the rule's first model names a removed account");
    }
    const chain = restrictToConnectedProviders({
      chain: withStandIns({
        cfg,
        chain: rule.chain,
        compiled,
        judge,
        poolId: activePool?.id,
        chatAccount: params.context.chatAccount,
      }),
      connected: connected().set,
      disabled: connected().disabled,
      report: false,
      judge,
      activePool,
      checkAvailability,
    });
    const route =
      chain.refs.length > 0
        ? toResolved({ chain, source: "rule", matchedRuleId: rule.id, quiet: true })
        : noRoute(chain.dropped, "none of the rule's models can serve now");
    // As for any route: a model of the list once flagged as not found is tried last, unless the pool can't be read.
    return resolvedPool.storeUnavailableFenced
      ? route
      : appendLastResortQuarantined({
          route,
          retryable: compiled.retryableUnavailable,
          cacheKey: compiled.cacheKey,
          cfg,
          judge,
        });
  });
}

/**
 * What a walk tries after a model Auto pinned from a rule: that rule's whole list in its order, its first model
 * included, without the pin where it leads. Undefined where `routeOfAutoPin` is: the chat's route says what follows.
 */
export function fallbacksOfAutoPin(
  params: Parameters<typeof routeOfAutoPin>[0] & {
    primaryProvider?: string;
    primaryModel?: string;
    primaryAllowedProfileIds?: readonly string[];
  },
): string[] | undefined {
  const route = routeOfAutoPin(params);
  const first = formatRoutePrimaryEntry(route);
  if (!route?.primary || !first) {
    return route?.fallbacks;
  }
  const { primaryProvider, primaryModel, primaryAllowedProfileIds: allowed } = params;
  const pinLeads =
    Boolean(primaryProvider && primaryModel) &&
    sameModel(route.primary, { provider: primaryProvider!, model: primaryModel! }) &&
    (!route.primaryProfileId || !allowed?.length || allowed.includes(route.primaryProfileId));
  return pinLeads ? route.fallbacks : [first, ...route.fallbacks];
}

/** `autoModelAfterRefusal` for a run that starts on the pin, such as a scheduled job aimed at the chat. */
export function resolveAutoPickedModel(params: Parameters<typeof autoModelAfterRefusal>[0]): {
  ref: ModelRef;
  next?: () => ModelRef | undefined;
} {
  const { cfg, poolId, ref } = params;
  const { chatAccount } = params.context;
  const scope = autoPickScope(params);
  return scope ? servingOrNext({ cfg, poolId, ref, chatAccount, ...scope }) : { ref };
}

function sameModel(a: ModelRef, b: ModelRef): boolean {
  return modelKey(a.provider, a.model) === modelKey(b.provider, b.model);
}

/**
 * A model written as a name such as `opus`, outside any chain (a scheduled job's own model): the model the name means
 * now, or its provider's next one when the connection doesn't offer that. Undefined for an exact id, and for an alias
 * the operator set, which are choices.
 */
export function resolveNamedModel(params: {
  cfg: PlayerOneConfig | undefined;
  poolId?: string;
  /** The account it names. */
  profileId?: string;
  /** The account the chat is on. */
  chatAccount?: string;
  /** As it was written. */
  name: string;
  /** What it resolves to now. */
  ref: ModelRef;
}): { ref: ModelRef; next: () => ModelRef | undefined } | undefined {
  const { cfg, poolId, profileId, chatAccount, name, ref } = params;
  return isCatalogueName(name, ref) ? servingOrNext({ cfg, poolId, profileId, chatAccount, ref }) : undefined;
}

/**
 * The model that takes over when a turn followed the recommendation (the
 * implicit default, a role's lead, or an entry written as a name such as
 * `opus`) and `ref`, its provider's lead, is refused. Undefined when the
 * route's first entry or the turn's model is anyone's exact choice; or when
 * the provider has no other model to give. The
 * answer is read after the refusal is recorded, so it is the same model the next
 * turn's route leads with; it never names another provider.
 */
export function recommendedModelAfterRefusal(params: {
  cfg: PlayerOneConfig | undefined;
  context: RoutingContext;
  ref: { provider: string; model: string };
}): (() => ModelRef | undefined) | undefined {
  const { cfg, context, ref } = params;
  const lead = (): (ModelRef & { poolId?: string }) | undefined => {
    const route = resolveRoute({ cfg, context });
    return route.primary && (route.source === "platform" || route.primaryUnpicked)
      ? { ...route.primary, poolId: route.poolId }
      : undefined;
  };
  const first = lead();
  if (!first || !sameModel(first, ref)) {
    return undefined;
  }
  const store = readAccountsOrNull();
  if (!nearestOfferedModel({ cfg, store, poolId: first.poolId, provider: first.provider, model: first.model })) {
    return undefined;
  }
  return () => {
    const next = lead();
    return next?.provider === first.provider && next.model !== first.model
      ? { provider: next.provider, model: next.model }
      : undefined;
  };
}

/**
 * A provider's flagship as the implicit default would pick it, in order of
 * preference: the row marked `recommended` (the catalogue sets exactly one
 * per provider), else the first NON-SPECIALISED models[] config row (grades
 * from the row itself or the primed catalogue; a provider of only
 * specialists falls back to row 0), else for catalogue-only providers the
 * primed equivalent.
 */
function flagshipForProvider(
  cfg: PlayerOneConfig,
  providerId: string,
  /** Models never to answer with (rows the rule keeps out); the next best row answers instead. */
  exclude?: (model: string) => boolean,
): string | undefined {
  // Built-in uncurated live-discovery providers (e.g. Groq) mix audio/TTS/guard
  // models into their live `/models` list with no chat-capability grading, so
  // automatic flagship selection must never guess a default chat model for them.
  // Their chat models run only where the operator explicitly names them (chain,
  // rule, fallback, or pin).
  if (isLiveDiscoveredChatProvider(providerId)) {
    return undefined;
  }
  const configured = cfg.models?.providers?.[providerId]?.models;
  const models =
    exclude && Array.isArray(configured)
      ? configured.filter((m) => !(typeof m?.id === "string" && exclude(m.id.trim())))
      : configured;
  if (Array.isArray(models) && models.length > 0) {
    let bestId: string | undefined;
    let bestTier = Number.POSITIVE_INFINITY;
    for (const m of models) {
      const id = typeof m?.id === "string" ? m.id.trim() : "";
      if (!id) {
        continue;
      }
      const key = modelKey(providerId, id);
      if (
        (m as { manualOnly?: boolean }).manualOnly === true ||
        primedCatalog?.manualOnlyKeys?.has(key) === true ||
        isDelegatedManualOnly({
          provider: providerId,
          modelId: id,
          canonicalRef: (m as { canonicalRef?: string }).canonicalRef,
          cfg,
        })
      ) {
        continue;
      }
      const caps =
        (m as { capabilities?: Record<string, ModelCapabilityGrade> }).capabilities ??
        primedCatalog?.capabilities.get(key);
      if (caps?.chat === "unsupported" || isCuratedChatUnsupported(providerId, id)) {
        continue;
      }
      const costUnknown =
        (m as { costUnknown?: boolean }).costUnknown === true || primedCatalog?.costUnknownKeys?.has(key) === true;
      const tier = flagshipTier({
        recommended: (m as { recommended?: boolean }).recommended === true,
        capabilities: caps,
        graded: primedCatalog?.gradedKeys?.has(key) === true,
        costUnknown,
      });
      if (tier < bestTier) {
        bestTier = tier;
        bestId = id;
        if (tier === 0) {
          break;
        }
      }
    }
    if (bestId) {
      return bestId;
    }
  }
  const isManualOnly = (id: string) =>
    primedCatalog?.manualOnlyKeys?.has(modelKey(providerId, id)) === true ||
    isDelegatedManualOnly({ provider: providerId, modelId: id, cfg }) ||
    isCuratedChatUnsupported(providerId, id) ||
    primedCatalog?.capabilities.get(modelKey(providerId, id))?.chat === "unsupported";
  const ranked = primedCatalog?.rankedModelsByProvider?.get(providerId);
  if (ranked) {
    const eligible = ranked.filter((id) => !isManualOnly(id) && (!exclude || !exclude(id)));
    if (eligible.length > 0) {
      return eligible[0];
    }
  }
  const catalogueFirst = primedCatalog?.firstModelByProvider.get(providerId);
  return catalogueFirst && !isManualOnly(catalogueFirst) && !exclude?.(catalogueFirst) ? catalogueFirst : undefined;
}

/**
 * The rule asked of the models' switches alone, with no account level: for
 * the two readers that answer about routing's configuration rather than about
 * the credentials (the Providers list's flagship, the picker's `routed`).
 */
function modelSwitchJudge(compiled: CompiledRoutes): ChatRowJudge {
  return chatRowJudge({
    accountReason: () => undefined,
    allowed: compiled.allowedModels,
    blocked: compiled.notRoutableModels,
  });
}

/**
 * Every known provider's implicit-default pick, for display (the Providers
 * list shows what each provider would lead with). Keys are provider ids;
 * values bare model ids.
 */
export function resolveProviderFlagships(cfg: PlayerOneConfig): Record<string, string> {
  const out: Record<string, string> = {};
  // What a provider leads with, its accounts aside: the rule asked of the models' switches alone.
  const judge = modelSwitchJudge(compileRoutes(cfg));
  const ids = new Set<string>([
    ...Object.keys(cfg.models?.providers ?? {}),
    ...(primedCatalog?.firstModelByProvider.keys() ?? []),
  ]);
  for (const id of ids) {
    const flagship = flagshipForProvider(cfg, id, (model) => !judge({ provider: id, model }).routable);
    if (flagship) {
      out[id] = flagship;
    }
  }
  return out;
}

/**
 * Every modelKey the router can currently reach: the compiled chains of all
 * enabled rules, the catch-all default, and — when no catch-all is configured —
 * the implicit-default provider flagships. Per-chat session overrides are
 * deliberately excluded (they are ephemeral, per-session state, not routing
 * configuration).
 *
 * Feeds the models.list `routed` annotation so pickers can show that a model
 * excluded from every chain is still manually selectable (old tracker #181:
 * operators read "removed from routing" as "gone", then report a bug when the
 * picker still offers it). Uses the same compiled cache as resolution, so it
 * stays consistent with what resolveRoute would actually pick.
 */
export function collectRoutedModelKeys(cfg: PlayerOneConfig): Set<string> {
  const compiled = compileRoutes(cfg);
  const keys = new Set<string>();
  // A `{ need }` ref names no model: what it reaches is what it picks now on
  // each connected account (a pick stays on the job's account), as the
  // implicit default's flagships below are.
  let connections: { ids: string[]; set: ReadonlySet<string>; disabled: ReadonlySet<string> } | undefined;
  const reachable = (chain: CompiledChain): string[] => {
    const need = chain.need;
    if (!need) {
      return chain.raw;
    }
    if (!connections) {
      const connectivity = resolveProviderConnectivity(cfg);
      connections = { ids: connectivity.ids, set: new Set(connectivity.ids), disabled: connectivity.disabled };
    }
    const connected = connections;
    return connected.ids.flatMap(
      (provider) =>
        resolveNeedChain({
          cfg,
          need,
          compiled,
          connected,
          account: { provider },
          attended: true,
          base: () => noRoute([], "the job names its account"),
          judge,
        }).chain.raw,
    );
  };
  // A blocked model is reachable only as the first row of a rule the operator
  // wrote (a choice on purpose); the picker reads `routed` as "an automatic
  // choice can reach it". The models' switches alone, as before: this answers
  // about routing's configuration, not about the credentials.
  const judge = modelSwitchJudge(compiled);
  const routedRow = (key: string, onPurpose: boolean): boolean => {
    const bare = splitTrailingAuthProfile(key).model;
    const slash = bare.indexOf("/");
    const verdict = judge({ provider: bare.slice(0, slash), model: bare.slice(slash + 1) });
    return verdict.routable || onPurpose;
  };
  for (const rule of compiled.rules) {
    for (const [index, key] of reachable(rule.chain).entries()) {
      const writtenFirst = index === 0 && key === rule.chain.firstEntryKey;
      if (routedRow(key, writtenFirst && !rule.catalogueDerived && !rule.chain.auto)) {
        keys.add(splitTrailingAuthProfile(key).model);
      }
    }
  }
  const defaultKeys = compiled.defaultChain ? reachable(compiled.defaultChain) : [];
  if (defaultKeys.length > 0) {
    for (const key of defaultKeys) {
      if (routedRow(key, false)) {
        keys.add(splitTrailingAuthProfile(key).model);
      }
    }
  } else {
    // Deliberately NOT credential-filtered, unlike resolution: `routed` answers
    // "can a compiled chain reach this model", a question about routing config,
    // not about credentials. Narrowing it to connected providers was part of the
    // package the operator rejected on 2026-07-22; keep the two separate.
    const implicit = implicitDefaultChain({
      cfg,
      connectedIds: connectedProviderIds(cfg),
      providerOrder: compiled.providerOrder,
      unavailable: compiled.unavailable,
      judge,
    });
    for (const key of implicit.raw) {
      keys.add(key);
    }
  }
  return keys;
}

// ── Resolution ──────────────────────────────────────────────────────────────

/**
 * A need's chain for one job: `pickFor` on the job's account (the context's
 * `account` when its caller names one, else the provider of the route the
 * context gets without its need), compiled like any configured chain (so each
 * entry's level rides it, and a flagged or ignored model drops out), kept to
 * connected providers, and capped. Catalogue-derived, so its drops are
 * expected filtering and stay unreported, as a role ref's do. The pick comes
 * back too: it says which account, where the model came from, and, when the
 * job must not run, why.
 *
 * The catalogue's picks are automatic, so each asks the rule for the job's
 * account (its own place when the job names it, else its provider's): a job of
 * a chat pinned to a kept-out key never picks a cheap or fast model on that key
 * by itself. The operator's `modelPicks` row and the session's own model are
 * not automatic choices and stay.
 */
function resolveNeedChain(params: {
  cfg: PlayerOneConfig;
  need: RoutingNeed;
  compiled: CompiledRoutes;
  connected: { ids: string[]; set: ReadonlySet<string>; disabled: ReadonlySet<string> };
  account: RoutingContext["account"];
  attended: boolean;
  /** The route the context gets without its need: its primary is the job's account and own model. */
  base: () => ResolvedRoute;
  judge: ChatRowJudge;
  activePool?: AccountPool;
  checkAvailability?: RowAvailabilityCheck;
}): { chain: CompiledChain; pick?: NeedPick } {
  const empty: CompiledChain = { refs: [], raw: [], dropped: [] };
  const named = params.account?.provider?.trim() ? params.account : undefined;
  const base = named ? undefined : params.base();
  const primary = base?.primary;
  const provider = named?.provider ?? primary?.provider;
  if (!provider) {
    return { chain: empty };
  }
  const namedThinking = named?.thinking ? splitTrailingThinkingLevel(`m[${named.thinking}]`).thinking : undefined;
  const sessionModel = named
    ? named.model?.trim()
      ? {
          ref: { provider: named.provider, model: named.model.trim() },
          ...(namedThinking ? { thinking: namedThinking } : {}),
        }
      : undefined
    : primary
      ? (() => {
          const thinking = base?.thinking?.[modelKey(primary.provider, primary.model)];
          return { ref: primary, ...(thinking ? { thinking } : {}) };
        })()
      : undefined;
  // An account outside the pool's connected set has nothing to pick from, whichever pool and however few are
  // connected: say why, not that its models miss the need. The set is the pool's, so a provider connected on the
  // instance but with no account in this pool is told that. With a model of its own, the job keeps it as before.
  const account = normalizeProviderId(provider);
  if (!sessionModel && !params.connected.set.has(account)) {
    const connectedElsewhere =
      params.activePool !== undefined &&
      resolveProviderConnectivity(params.cfg).ids.some((id) => normalizeProviderId(id) === account);
    return {
      chain: empty,
      pick: {
        need: params.need,
        account: { provider: account, ...(named?.profileId ? { profileId: named.profileId } : {}) },
        source: "none",
        refused: connectedElsewhere
          ? `${account} has no account in ${params.activePool?.name ?? "this pool"}`
          : `${account} is not connected`,
        refusedBy: "no-model",
      },
    };
  }
  const pick = pickFor(params.need, {
    cfg: params.cfg,
    account: { provider, ...(named?.profileId ? { profileId: named.profileId } : {}) },
    ...(sessionModel ? { sessionModel } : {}),
    attended: params.attended,
    usable: (ref) =>
      params.connected.set.has(ref.provider) && !params.compiled.unavailable.has(modelKey(ref.provider, ref.model)),
    // A need is a choice Player One makes by itself: the rule, on the job's own account.
    routable: (ref) =>
      params.judge({
        ...ref,
        ...(named?.profileId && normalizeProviderId(ref.provider) === normalizeProviderId(named.provider)
          ? { profileId: named.profileId }
          : {}),
      }).routable,
  });
  if (!pick.ref) {
    return { chain: empty, pick };
  }
  const compiled = compileChain({
    models: pickChainEntries(pick),
    cacheKey: params.compiled.cacheKey,
    where: `need "${params.need}"`,
    aliasIndex: params.compiled.aliasIndex,
    unavailable: params.compiled.unavailable,
    operatorIgnored: params.compiled.operatorIgnored,
    connectedProviders: params.compiled.connectedProviders,
    disabledProviders: params.compiled.disabledProviders,
    chainAccounts: params.compiled.chainAccounts,
  });
  const chain = restrictToConnectedProviders({
    chain: { ...compiled, dropped: [] },
    connected: params.connected.set,
    disabled: params.connected.disabled,
    report: false,
    ...(params.activePool ? { activePool: params.activePool } : {}),
    ...(params.checkAvailability ? { checkAvailability: params.checkAvailability } : {}),
  });
  return {
    chain: {
      refs: chain.refs.slice(0, NEED_CHAIN_CAP),
      raw: chain.raw.slice(0, NEED_CHAIN_CAP),
      ...(chain.profiles ? { profiles: chain.profiles.slice(0, NEED_CHAIN_CAP) } : {}),
      ...(chain.harnesses ? { harnesses: chain.harnesses.slice(0, NEED_CHAIN_CAP) } : {}),
      dropped: [],
      ...(chain.thinking ? { thinking: chain.thinking } : {}),
    },
    pick,
  };
}

/**
 * The need's pick on one account, below any rule: the need tier's own answer,
 * asked the same way, for a caller that asked the operator's rules first
 * (`resolveModelForJob`'s `pickOnly`). Its chain is the tier's: connected,
 * unflagged, each row the rule lets run by itself, capped.
 */
export function resolveNeedPickOnAccount(params: {
  cfg: PlayerOneConfig;
  need: RoutingNeed;
  account: NonNullable<RoutingContext["account"]>;
  attended: boolean;
  resolvedPool?: RoutingContext["resolvedPool"];
  poolId?: string;
  agentId?: string;
  projectId?: string;
}): { pick?: NeedPick; refs: ModelRef[]; thinking?: Record<string, ThinkLevel> } {
  return withAuthProfileStoreReadScope(() => resolveNeedPickOnAccountInScope(params));
}

function resolveNeedPickOnAccountInScope(params: Parameters<typeof resolveNeedPickOnAccount>[0]): {
  pick?: NeedPick;
  refs: ModelRef[];
  thinking?: Record<string, ThinkLevel>;
} {
  const hasPoolScope = Boolean(params.resolvedPool || params.poolId || params.agentId || params.projectId);
  const resolvedPool = hasPoolScope
    ? resolveActivePoolForContext({
        ...(params.resolvedPool ? { resolvedPool: params.resolvedPool } : {}),
        ...(params.poolId ? { sessionPoolId: params.poolId } : {}),
        ...(params.agentId ? { agentId: params.agentId } : {}),
        ...(params.projectId ? { projectId: params.projectId } : {}),
      })
    : undefined;
  if (resolvedPool && formatPoolRefusalReason(resolvedPool)) {
    return { refs: [] };
  }
  const compiled = compileRoutes(params.cfg);
  const connectivity = resolveProviderConnectivity(params.cfg);
  const connected = { ids: connectivity.ids, set: new Set(connectivity.ids), disabled: connectivity.disabled };
  let keptOut: KeptOutProviders | undefined;
  const { chain, pick } = resolveNeedChain({
    cfg: params.cfg,
    need: params.need,
    compiled,
    connected,
    account: params.account,
    attended: params.attended,
    base: () => noRoute([], "the job names its account"),
    judge: routerChatJudge(
      compiled,
      () =>
        (keptOut ??= resolveKeptOutProviders({
          connectedIds: connected.ids,
          ...(resolvedPool ? { poolId: resolvedPool.poolId } : {}),
        })),
    ),
    ...(resolvedPool?.pool ? { activePool: resolvedPool.pool } : {}),
  });
  return {
    ...(pick ? { pick } : {}),
    refs: chain.refs,
    ...(chain.thinking && chain.thinking.size > 0 ? { thinking: Object.fromEntries(chain.thinking) } : {}),
  };
}

function toResolved(params: {
  /** Non-empty at every call site: each tier checks before it resolves. */
  chain: CompiledChain;
  source: RoutedRoute["source"];
  role?: string;
  matchedRuleId?: string;
  poolId?: string;
  poolName?: string;
  voiceSpecific?: boolean;
  sessionId?: string;
  needPick?: NeedPicked;
  /** Resolve without emitting route events: a job's base route, read only for its account. */
  quiet?: boolean;
}): RoutedRoute {
  // No cooldown filter here: a cooldown is a per-ACCOUNT fact, and the account
  // is chosen below the router during auth-profile rotation. A cooled account is
  // skipped there (isProfileInCooldown); the provider is only sidelined to the
  // next model when EVERY account is cooled. See agents/cooldown + auth-profiles.
  const chain = params.chain;
  const primary = chain.refs[0];
  const primaryProfileId = chain.profiles?.[0];
  const primaryHarness = chain.harnesses?.[0];
  const standsInFor = chain.standsInFor?.[0];
  const written = standsInFor ?? primary;
  const standInThinking = chain.unpicked?.[0]
    ? chain.thinking?.get(modelKey(written.provider, written.model))
    : undefined;
  const entryHarnesses = chain.harnesses?.some(Boolean) ? chain.harnesses : undefined;
  const route: RoutedRoute = {
    primary,
    fallbacks: chain.raw.slice(1),
    role: params.role,
    source: params.source,
    matchedRuleId: params.matchedRuleId,
    ...(params.poolId ? { poolId: params.poolId } : {}),
    ...(params.poolName ? { poolName: params.poolName } : {}),
    ...(params.voiceSpecific ? { voiceSpecific: true } : {}),
    ...(chain.dropped.length > 0 ? { dropped: chain.dropped } : {}),
    ...(chain.thinking && chain.thinking.size > 0 ? { thinking: Object.fromEntries(chain.thinking) } : {}),
    ...(primaryProfileId ? { primaryProfileId } : {}),
    ...(chain.unpicked?.[0] ? { primaryUnpicked: true as const } : {}),
    ...(standsInFor ? { primaryStandsInFor: standsInFor } : {}),
    ...(standInThinking ? { standInThinking } : {}),
    ...(primaryHarness ? { primaryHarness } : {}),
    ...(entryHarnesses ? { entryHarnesses } : {}),
    ...(params.needPick
      ? {
          needPick: {
            account: params.needPick.account,
            source: params.needPick.source,
            ...(params.needPick.fellBack ? { fellBack: params.needPick.fellBack } : {}),
          },
          ...(params.needPick.account.profileId && primary.provider === params.needPick.account.provider
            ? { authProfile: params.needPick.account.profileId }
            : {}),
        }
      : primaryProfileId
        ? { authProfile: primaryProfileId }
        : {}),
  };
  if (params.quiet) {
    return route;
  }
  if (route.role) {
    const grade = assessModelForRole(getPrimedCapabilities(primary.provider, primary.model), route.role);
    if (grade === "limited" || grade === "unsupported") {
      emitRouteEvent({
        type: "route.capability_warning",
        model: modelKey(primary.provider, primary.model),
        role: route.role,
        grade,
        ruleId: params.matchedRuleId,
      });
    }
  }
  emitRouteEvent({
    type: "route.resolved",
    sessionId: params.sessionId,
    ruleId: params.matchedRuleId,
    source: params.source,
    primary: modelKey(primary.provider, primary.model),
  });
  return route;
}

/**
 * Resolve the model chain for one run. Sync, cached, never throws: with no
 * usable routing data the implicit chain of connected providers answers
 * (fail-open), and with no provider connected the answer is a route with no
 * model (`source: "none"`), which the caller must handle.
 */
export function resolveRoute(params: { cfg: PlayerOneConfig | undefined; context: RoutingContext }): ResolvedRoute {
  // One accounts-store load for the whole resolution, however many rows it judges (whole-scan audit, row 3).
  return withAuthProfileStoreReadScope(() => resolveRouteInScope(params));
}

/** The reasons an entry on a router's own name is skipped with, which say nothing of the router. */
const ROUTER_NAME_SKIPS: ReadonlySet<RouteDroppedModel["reason"]> = new Set([
  "provider_not_connected",
  "account_not_routable",
  "not_in_catalog",
]);

/** The route with each skipped entry that is written on a router's own name saying so. */
function withRouterNameReasons(route: ResolvedRoute, pools: boolean): ResolvedRoute {
  if (!route.dropped?.some((row) => ROUTER_NAME_SKIPS.has(row.reason))) {
    return route;
  }
  const isRouterName = readRouterNameCheck({ pools });
  return {
    ...route,
    dropped: route.dropped.map((row) =>
      ROUTER_NAME_SKIPS.has(row.reason) && isRouterName(row.ref.slice(0, Math.max(0, row.ref.indexOf("/"))))
        ? { ref: row.ref, reason: "router_name" as const, ...(row.wasPrimary ? { wasPrimary: true as const } : {}) }
        : row,
    ),
  };
}

function resolveRouteInScope(params: { cfg: PlayerOneConfig | undefined; context: RoutingContext }): ResolvedRoute {
  const cfg = params.cfg ?? {};
  const compiled = compileRoutesFor(cfg, params.context);
  const resolvedPool = resolveEffectivePoolWithMeta(params.context);
  const activePool = resolvedPool.pool;
  const facts = resolutionFacts(cfg, compiled, activePool);
  const route = resolveRouteTier({ cfg, context: params.context, compiled, facts, resolvedPool });
  // Two routes get nothing back from the last resort, which would put a flagged model on another account. One stopped for
  // a removed account stays stopped. And while the pool can't be read, no stored account serves, but the last resort
  // asks the install's connections, not the pool's.
  const answered =
    resolvedPool.storeUnavailableFenced || (route.source === "none" && route.removedAccountRefused)
      ? route
      : appendLastResortQuarantined({
          route,
          retryable: compiled.retryableUnavailable,
          cacheKey: compiled.cacheKey,
          cfg,
          judge: facts.judge,
        });
  // While the pools cannot be read, every entry is skipped for that, a router's too.
  const restored = resolvedPool.storeUnavailableFenced
    ? answered
    : withRouterNameReasons(answered, activePool !== undefined);
  // Which tier chose the pool and whether it exists, kept beside poolId so a caller can say why this pool is in force
  // and tell a deleted pool from Default. Reported only: nothing here decides a route.
  const poolMeta = {
    poolSource: resolvedPool.source,
    poolExists: resolvedPool.exists,
    ...(resolvedPool.storeUnavailableFenced ? { poolStoreUnavailableFenced: true as const } : {}),
  };
  if (!restored.primary) {
    return activePool
      ? {
          ...restored,
          poolId: restored.poolId ?? activePool.id,
          poolName: restored.poolName ?? activePool.name,
          ...poolMeta,
        }
      : { ...restored, ...poolMeta };
  }
  const autoPick = autoPickFor(compiled, params.context, restored.source, activePool);
  const withPool: RoutedRoute = {
    ...restored,
    ...(autoPick ? { autoPick } : {}),
    ...(activePool ? { poolId: restored.poolId ?? activePool.id, poolName: restored.poolName ?? activePool.name } : {}),
    ...poolMeta,
  };
  const routeDecision = buildRouteDecisionFromRoute({
    route: withPool,
    rules: compiled.rules,
    poolName: withPool.poolName,
  });
  return routeDecision ? { ...withPool, routeDecision } : withPool;
}

/** What one resolution reads lazily and shares between its tiers. */
type ResolutionFacts = {
  /** The connected providers, read on first ask. */
  connected: () => {
    ids: string[];
    set: ReadonlySet<string>;
    disabled: ReadonlySet<string>;
  };
  /** The providers kept out for chat among them, read on first ask. */
  keptOut: () => KeptOutProviders;
  /** The one rule for a chat row (routerChatJudge). */
  judge: ChatRowJudge;
  /** Unified availability check for absent extensions and pool membership across all pools. */
  checkAvailability: RowAvailabilityCheck;
};

function resolutionFacts(cfg: PlayerOneConfig, compiled: CompiledRoutes, activePool?: AccountPool): ResolutionFacts {
  // Resolved lazily and reused: the activation and session tiers return before
  // any connection check, and this reads the providers store. Deliberately NOT
  // folded into compileRoutes -- that cache keys on the routing-store revision
  // and the catalogue signature, and a provider connect bumps neither, so a
  // compile-time filter would ignore a provider until an unrelated routing
  // write (the same reason the implicit chain is computed per call).
  let storeMemo: AuthProfileStore | null | undefined;
  const readStoreOnce = (): AuthProfileStore | null => {
    if (storeMemo === undefined) {
      try {
        storeMemo = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
      } catch {
        storeMemo = null;
      }
    }
    return storeMemo;
  };
  let connections: { ids: string[]; set: ReadonlySet<string>; disabled: ReadonlySet<string> } | undefined;
  const connected = () => {
    if (!connections) {
      const connectivity = resolveProviderConnectivity(cfg);
      const store = readStoreOnce();
      const ids = connectivity.ids.filter((id) => providerServesChatInPool(id, activePool, store));
      connections = { ids, set: new Set(ids), disabled: connectivity.disabled };
    }
    return connections;
  };
  // The providers whose every account is kept out of automatic use, read once
  // and only when a row asks.
  let keptOutMemo: KeptOutProviders | undefined;
  const keptOut = (): KeptOutProviders => (keptOutMemo ??= resolveKeptOutProviders({ connectedIds: connected().ids }));
  let batchEvaluator: ReturnType<typeof createBatchAvailabilityEvaluator> | undefined;
  let providersWithProfilesMemo: ReadonlySet<string> | undefined;
  let managedOnlyProvidersMemo: ReadonlySet<string> | undefined;
  const checkAvailability: RowAvailabilityCheck = (ref, profileId) => {
    const store = readStoreOnce();
    if (!store?.profiles) {
      return undefined;
    }
    if (!providersWithProfilesMemo || !managedOnlyProvidersMemo) {
      const operatorProviders = new Set<string>();
      const managedProviders = new Set<string>();
      for (const cred of Object.values(store.profiles)) {
        if (cred.type === "machine") {
          continue;
        }
        const normalized = normalizeProviderIdForAuth(cred.provider);
        if (isManagedInfrastructureCredential(cred)) {
          managedProviders.add(normalized);
          continue;
        }
        operatorProviders.add(normalized);
      }
      providersWithProfilesMemo = operatorProviders;
      managedOnlyProvidersMemo = new Set([...managedProviders].filter((provider) => !operatorProviders.has(provider)));
    }
    if (profileId) {
      const pinnedCred = store.profiles[profileId];
      if (!pinnedCred) {
        return undefined;
      }
      if (isManagedInfrastructureCredential(pinnedCred)) {
        return "managed_only";
      }
    }
    const normProvider = normalizeProviderIdForAuth(ref.provider);
    if (!profileId && managedOnlyProvidersMemo.has(normProvider)) {
      return "managed_only";
    }
    if (!profileId && !providersWithProfilesMemo.has(normProvider)) {
      return undefined;
    }
    batchEvaluator ??= createBatchAvailabilityEvaluator({
      kind: "chat",
      ...(activePool ? { poolId: activePool.id } : {}),
      caller: "automatic",
      deps: {
        store,
        readPool: (id) => (activePool && id === activePool.id ? activePool : readAccountPool(id)),
      },
    });
    const verdict = batchEvaluator(ref, profileId ? { profileId } : undefined);
    return verdict.reason === "extension_not_installed" || verdict.reason === "not_in_pool"
      ? verdict.reason
      : undefined;
  };
  return { connected, keptOut, judge: routerChatJudge(compiled, keptOut), checkAvailability };
}

/** `provider/model` as a reference, split at the first slash, or undefined when either half is missing. */
function splitRouteKey(raw: string): ModelRef | undefined {
  const slash = raw.indexOf("/");
  return slash > 0 && slash < raw.length - 1
    ? { provider: raw.slice(0, slash), model: raw.slice(slash + 1) }
    : undefined;
}

/** Whether a rule speaks for this context. */
function ruleMatches(rule: CompiledRule, ctx: RoutingContext): boolean {
  return (
    rule.predicates.every((pred) => matchesPredicate(pred, ctx)) &&
    !(explicitlyTargetsVoice(rule.predicates, ctx) && !liveVoiceRouteHasPriority(ctx))
  );
}

/** An Auto pick that lists models and lost them all: it leaves the answer to the next matching rule or the default. */
function everyListedModelSkipped(chain: CompiledChain): boolean {
  return chain.auto === true && chain.written !== undefined && chain.raw.length === 0;
}

/** What an Auto pick narrows the choice to: its usable models, else its list as written, so a limit stays one. */
function autoPickOf(chain: CompiledChain): Pick<NonNullable<RoutedRoute["autoPick"]>, "models" | "written"> {
  return everyListedModelSkipped(chain)
    ? { models: [...(chain.written ?? [])] }
    : { models: chain.raw, ...writtenWhenShorter(chain) };
}

/**
 * Whether the routing that serves this context is an Auto pick: the first
 * rule it matches, else the default. Only a route from the rules, the default
 * or the implicit default can be one: an activation, a per-chat route, a pick
 * by need and a capability route are their own answers.
 *
 * A rule whose listed models were all skipped leaves the answer to the next
 * matching rule or the default, as its chain does. Its limit is handed on only
 * when neither is an Auto pick, so a chat an agent started on Auto keeps to it.
 */
function autoPickFor(
  compiled: CompiledRoutes,
  ctx: RoutingContext,
  source: RoutedRoute["source"],
  activePool?: AccountPool,
): RoutedRoute["autoPick"] {
  if (source !== "rule" && source !== "pool_strategy" && source !== "default" && source !== "platform") {
    return undefined;
  }
  let skippedLimit: RoutedRoute["autoPick"];
  for (const rule of compiled.rules) {
    if (!ruleMatches(rule, ctx)) {
      continue;
    }
    if (!rule.chain.auto) {
      return source === "rule" ? undefined : skippedLimit;
    }
    const pick = { ...autoPickOf(rule.chain), ruleId: rule.id };
    if (!everyListedModelSkipped(rule.chain)) {
      return pick;
    }
    skippedLimit ??= pick;
  }
  if (activePool?.strategy.kind === "auto") {
    return { models: activePool.strategy.models ?? [] };
  }
  if (source === "pool_strategy") {
    return skippedLimit;
  }
  return compiled.defaultChain?.auto ? autoPickOf(compiled.defaultChain) : skippedLimit;
}

function writtenWhenShorter(chain: CompiledChain): { written?: readonly string[] } {
  return chain.written && chain.dropped.length > 0 ? { written: chain.written } : {};
}

/**
 * Give an automatically quarantined model one more chance, at the BACK.
 *
 * The precedence tiers drop a flagged model and fall through, so a chain that
 * loses every entry lands on a lower tier's healthy models -- which is the
 * right outcome when the flag is correct, and must not change. But it leaves a
 * run whose healthy models all fail with nothing else to try, and that is how
 * a stale flag becomes "No working model is configured": the flag is a cache
 * of one past dispatch (`model_not_found`), it clears itself on a TTL sweep or
 * catalogue change, and it has been wrong before -- until 2026-07-29 it matched
 * on model id alone and benched healthy flagships on other providers.
 *
 * So the dropped-but-retryable models are appended after the healthy chain.
 * Healthy models are still preferred and tried first, so the correct-flag case
 * behaves exactly as before; when they are exhausted the flagged model is
 * attempted rather than the run dying, and if it really is gone that attempt
 * simply re-writes the flag. This also keeps the chain from collapsing to a
 * single entry.
 *
 * Only `model_not_found` rows qualify (`readRetryableUnavailableModelKeys`):
 * `operator_ignored` is deliberate intent and stays a hard block, and a model
 * the catalogue does not know cannot be dispatched at all.
 */
function appendLastResortQuarantined(params: {
  route: ResolvedRoute;
  retryable: ReadonlySet<string>;
  cacheKey: string;
  cfg: PlayerOneConfig;
  /**
   * The one rule: a restored row is an automatic choice, a fallback or, with
   * nothing healthy, the first model, so one the rule keeps out (an account
   * kept out for chat, a blocked model) is never restored. That includes a
   * blocked model a rule names first on purpose: its flag says the provider did
   * not find it, and the rule's next rows or the tiers below serve.
   */
  judge: ChatRowJudge;
}): ResolvedRoute {
  const route = params.route;
  if (params.retryable.size === 0 || !route.dropped?.length) {
    return route;
  }
  const inChainRaw = new Set([
    ...(route.primary
      ? [
          route.primaryProfileId
            ? `${modelKey(route.primary.provider, route.primary.model)}@${route.primaryProfileId}`
            : modelKey(route.primary.provider, route.primary.model),
        ]
      : []),
    ...route.fallbacks,
  ]);
  const inChainBare = new Set([
    ...(route.primary && !route.primaryProfileId ? [modelKey(route.primary.provider, route.primary.model)] : []),
    ...route.fallbacks.filter((fb) => !splitTrailingAuthProfile(fb).profile),
  ]);
  const candidates: string[] = [];
  for (const entry of route.dropped) {
    const { model: bareKey, profile: entryProfileId } = splitTrailingAuthProfile(entry.ref);
    if (entry.reason !== "flagged_unavailable" || !params.retryable.has(bareKey)) {
      continue;
    }
    if (inChainRaw.has(entry.ref) || (!entryProfileId && inChainBare.has(bareKey))) {
      continue;
    }
    inChainRaw.add(entry.ref);
    if (!entryProfileId) {
      inChainBare.add(bareKey);
    }
    candidates.push(entry.ref);
  }
  if (candidates.length === 0) {
    return route;
  }
  // Reached only when there is something to restore, so the providers read
  // stays off the per-message path. Provider connectivity is a hard fact
  // rather than a cached guess: retrying a model whose provider is not
  // connected cannot succeed, and an empty set means nothing is: nothing is
  // restored.
  const connected = new Set(connectedProviderIds(params.cfg));
  const restored = candidates.filter((entryRef) => {
    const { model: bareKey, profile: profileId } = splitTrailingAuthProfile(entryRef);
    const ref = splitRouteKey(bareKey);
    return (
      ref !== undefined && connected.has(ref.provider) && params.judge(profileId ? { ...ref, profileId } : ref).routable
    );
  });
  if (restored.length === 0) {
    return route;
  }
  // Resolution runs on EVERY message, so this must not narrate itself once a
  // turn. Dedupe on the compiled cache key, which changes whenever the routing
  // table, the catalogue or the flags themselves move -- exactly when an
  // operator wants to hear about it again.
  const announceKey = `${params.cacheKey}|${restored.join(",")}`;
  if (!announcedQuarantineFailOpen.has(announceKey)) {
    announcedQuarantineFailOpen.add(announceKey);
    if (announcedQuarantineFailOpen.size > 512) {
      announcedQuarantineFailOpen.clear();
    }
    emitRouteEvent({
      type: "route.quarantine_fail_open",
      models: restored,
      where: `route:${route.source}`,
    });
  }
  if (!route.primary) {
    // Nothing healthy answered at all, so the restored models are the whole
    // chain: the first leads and the rest follow, as they would have trailed a
    // healthy primary.
    const [first, ...rest] = restored;
    const { model: firstBare, profile: firstProfileId } = splitTrailingAuthProfile(first);
    const slash = firstBare.indexOf("/");
    return {
      primary: { provider: firstBare.slice(0, slash), model: firstBare.slice(slash + 1) },
      fallbacks: rest,
      ...(firstProfileId ? { primaryProfileId: firstProfileId, authProfile: firstProfileId } : {}),
      source: "platform",
      ...(route.dropped ? { dropped: route.dropped } : {}),
      restoredQuarantined: restored,
    };
  }
  return {
    ...route,
    fallbacks: [...route.fallbacks, ...restored],
    restoredQuarantined: restored,
  };
}

function resolveRouteTier(params: {
  cfg: PlayerOneConfig;
  context: RoutingContext;
  compiled: CompiledRoutes;
  facts: ResolutionFacts;
  resolvedPool: ResolvedActivePool;
}): ResolvedRoute {
  const { cfg, compiled, facts, resolvedPool } = params;
  const activePool = resolvedPool.pool;
  const ctx = params.context;
  const { connected, judge, checkAvailability } = facts;

  const poolRefusal = formatPoolRefusalReason(resolvedPool, routingTargetHarness(ctx.scope));
  if (poolRefusal) {
    return { ...noRoute([], poolRefusal), poolRefused: true as const };
  }

  // Drops carried down from higher-precedence tiers that FULLY collapsed
  // (e.g. a per-chat /model pin whose model got flagged): the fall-through is
  // allowed, but the winning route must still report what was replaced.
  const bypassed: RouteDroppedModel[] = [];
  const withBypassed = (chain: CompiledChain): CompiledChain =>
    bypassed.length > 0 ? { ...chain, dropped: [...bypassed, ...chain.dropped] } : chain;

  // A pick by need stays on the job's account: the context's `account` when
  // the caller names it, else the provider of the route this context gets
  // without its need (the tiers below the need tier, resolved quietly and at
  // most once). The built-in table says whether a job it names is attended.
  const job = builtInJob(ctx);
  const attended = ctx.attended ?? job?.attended ?? false;
  let baseRoute: ResolvedRoute | undefined;
  const base = (): ResolvedRoute =>
    (baseRoute ??= resolveBelowNeedTiers({
      cfg,
      ctx,
      compiled,
      connected,
      judge,
      checkAvailability,
      withBypassed: (chain) => chain,
      bypassed: [],
      liveNeedDefault: () => null,
      activePool,
      quiet: true,
    }));
  const needChain = (need: RoutingNeed) =>
    resolveNeedChain({
      cfg,
      need,
      compiled,
      connected: connected(),
      account: ctx.account,
      attended,
      base,
      judge,
      activePool,
      checkAvailability,
    });
  const standIns = (chain: CompiledChain): CompiledChain =>
    withStandIns({ cfg, chain, compiled, judge, poolId: activePool?.id, chatAccount: ctx.chatAccount });
  // A `{ need }` ref's chain, resolved for this call (it already keeps to the
  // connected providers); any other chain as it was compiled.
  const liveChain = (chain: CompiledChain | null): CompiledChain | null =>
    chain?.need ? needChain(chain.need).chain : chain;
  // A route written for this chat or this activation: a need's chain, or the
  // written chain asked of the rule (judgeWrittenRoute), so Simulate names what
  // a run would skip and a role, a list or an Auto pick yields no row the rule
  // keeps out.
  const writtenRoute = (
    written: RoutingListRef,
    where: string,
    firstRow: WrittenFirstRow,
  ): { raw: CompiledChain; chain: CompiledChain | null } | null => {
    const use = routingTargetHarness(ctx.scope) === "arc" ? listRefOnArc(written) : written;
    const raw = resolveListRef({ use, compiled, where });
    if (!raw) {
      return null;
    }
    if (raw.removedPrimary) {
      return { raw, chain: null };
    }
    const chain = raw.need
      ? needChain(raw.need).chain
      : judgeWrittenRoute({ chain: standIns(raw), use, judge, activePool, checkAvailability, firstRow });
    return { raw, chain };
  };

  const activation = getRouteActivation(ctx.sessionId);
  if (activation) {
    const isLiveVoiceActivation = activation.owner === "voice" && (ctx.voiceMode === true || ctx.surface === "voice");
    // A model picked after this call instance started takes control for the
    // rest of the call. Skip the temporary voice activation so the ordinary
    // per-chat/rule/default chain resolves and the caller can apply the sticky
    // session selection on top of it.
    if (!isLiveVoiceActivation || liveVoiceRouteHasPriority(ctx)) {
      // Activations are short-lived and never rewritten in the store, so a
      // superseded model in one is replaced in memory only.
      const resolvedActivation = writtenRoute(
        supersedeListRef(activation.use) ?? activation.use,
        "activation",
        "blocked-only",
      );
      if (resolvedActivation?.raw.removedPrimary) {
        const message = formatRemovedRoutingPrimaryRefusal({
          record: resolvedActivation.raw.removedPrimary,
          target: { kind: "activation" },
        });
        return {
          ...noRoute([...bypassed, ...resolvedActivation.raw.dropped], message),
          removedAccountRefused: true as const,
        };
      }
      const chain = resolvedActivation?.chain ?? null;
      if (chain && chain.refs.length > 0) {
        notifyRemovedFallbacks(resolvedActivation?.raw.removedFallbacks, { kind: "activation" });
        return toResolved({
          chain,
          source: "activation",
          role: activation.role,
          voiceSpecific: isLiveVoiceActivation,
          sessionId: ctx.sessionId,
        });
      }
      if (chain) {
        bypassed.push(...chain.dropped);
      }
    }
  }

  // A per-chat route naming a superseded model resolves to the successor at
  // once; a stored one is also repaired for this chat alone, by point write off
  // the turn's path. The routing table itself is rewritten at re-prime.
  const storedSessionEntry = ctx.sessionRouting ? undefined : getSessionRouteEntry(ctx.sessionId);
  const storedSessionRoute = storedSessionEntry?.use;
  const sessionRoute = ctx.sessionRouting
    ? (supersedeListRef(ctx.sessionRouting) ?? ctx.sessionRouting)
    : storedSessionRoute && ctx.sessionId
      ? (persistSupersededSessionRoute(ctx.sessionId, storedSessionRoute) ?? storedSessionRoute)
      : storedSessionRoute;
  if (sessionRoute) {
    // The operator's own route, one they confirmed, or one an agent set from their instruction runs its first row
    // as a pin does; one an agent set otherwise runs nothing outside routing (canon/agent-model-choice.ts).
    const firstRow: WrittenFirstRow = ctx.sessionRouting
      ? "blocked-only"
      : storedSessionEntry?.setBy
        ? "chosen"
        : "judged";
    const resolvedSession = writtenRoute(sessionRoute, "session", firstRow);
    if (resolvedSession?.raw.removedPrimary) {
      const message = formatRemovedRoutingPrimaryRefusal({
        record: resolvedSession.raw.removedPrimary,
        target: { kind: "session" },
      });
      return {
        ...noRoute([...bypassed, ...resolvedSession.raw.dropped], message),
        removedAccountRefused: true as const,
      };
    }
    const chain = resolvedSession?.chain ?? null;
    if (chain && chain.refs.length > 0) {
      notifyRemovedFallbacks(resolvedSession?.raw.removedFallbacks, { kind: "session" });
      return toResolved({
        chain: withBypassed(chain),
        source: "session",
        sessionId: ctx.sessionId,
      });
    }
    if (chain) {
      bypassed.push(...chain.dropped);
    }
  }

  for (const rule of compiled.rules) {
    if (rule.predicates.every((pred) => matchesPredicate(pred, ctx))) {
      const voiceSpecific = explicitlyTargetsVoice(rule.predicates, ctx);
      if (voiceSpecific && !liveVoiceRouteHasPriority(ctx)) {
        continue;
      }
      if (rule.chain.removedPrimary) {
        const message = formatRemovedRoutingPrimaryRefusal({
          record: rule.chain.removedPrimary,
          target: { kind: "rule", ruleId: rule.id },
        });
        return {
          ...noRoute([...bypassed, ...rule.chain.dropped], message),
          removedAccountRefused: true as const,
        };
      }
      const chain =
        liveChain(rule.chain.need ? rule.chain : null) ??
        restrictToConnectedProviders({
          chain: standIns(rule.chain),
          connected: connected().set,
          disabled: connected().disabled,
          report: !rule.catalogueDerived,
          judge,
          activePool,
          checkAvailability,
          // The first model of a rule the operator wrote is a choice on purpose.
          firstRowOnPurpose: !rule.catalogueDerived && !rule.chain.auto,
        });
      if (chain.refs.length > 0) {
        notifyRemovedFallbacks(rule.chain.removedFallbacks, { kind: "rule", ruleId: rule.id });
        return toResolved({
          chain: withBypassed(chain),
          source: "rule",
          role: rule.role,
          matchedRuleId: rule.id,
          voiceSpecific,
          sessionId: ctx.sessionId,
        });
      }
      bypassed.push(...chain.dropped);
    }
  }

  // The need tier: a job that asked for `fast` or `cheap` and matched no
  // operator rule gets its account's best graded rows for it, each carrying
  // its effort (agents/model-picks.ts, `pickFor`). Computed per call like the
  // implicit chain (it depends on who is connected, which neither compile
  // cache key tracks); the ranking itself is memoised in the catalogue module.
  // A job whose caller cannot say its need (Fold, a chat title, a file
  // summary, search ranking) is read from the built-in table by its surface
  // or scope (needs.ts). A job no person watches, on an account whose terms
  // rule out background use, gets no route and the reason; it never moves to
  // another account.
  const need = ctx.need ?? job?.need;
  if (need === "fast" || need === "cheap") {
    // Kept to the connected providers: pickFor's `usable` and
    // restrictToConnectedProviders inside resolveNeedChain (#345).
    const { chain, pick } = resolveNeedChain({
      cfg,
      need,
      compiled,
      connected: connected(),
      account: ctx.account,
      attended,
      base,
      judge,
      activePool,
      checkAvailability,
    });
    if (pick?.source === "none") {
      const label = job?.label ?? "this background job";
      const message =
        pick.refusedBy === "background-use"
          ? `This account's terms don't allow background use, so ${label} has no model. Add a routing rule for ${label} to choose one.`
          : `${label.charAt(0).toUpperCase()}${label.slice(1)} has no model: ${pick.refused}. Name the model it runs beside, or add a routing rule for ${label} to choose one.`;
      return noRoute(bypassed, pick.refused, {
        need,
        provider: pick.account?.provider,
        reason: pick.refused,
        message,
      });
    }
    if (chain.refs.length > 0) {
      return toResolved({
        chain: withBypassed(chain),
        source: "need",
        sessionId: ctx.sessionId,
        ...(pick?.ref ? { needPick: pick } : {}),
      });
    }
  }

  const below = resolveBelowNeedTiers({
    cfg,
    ctx,
    compiled,
    connected,
    judge,
    checkAvailability,
    withBypassed,
    bypassed,
    liveNeedDefault: (chain) => liveChain(chain),
    activePool,
  });
  if (below.source === "none" && resolvedPool.storeUnavailableFenced) {
    return { ...noRoute(below.dropped ?? [], ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL), poolRefused: true as const };
  }
  return below;
}

/**
 * The tiers below the need tier: the built-in capability fallback, the active
 * pool's strategy (D-1203 step 6), the configured default chain (step 7), and
 * the implicit default from the active pool's account order (step 8). The need
 * tier reads the same answer quietly for a job's base route, whose primary is
 * the account a pick by need stays on; a default chain written by need is then
 * skipped (`liveNeedDefault` answers null), because a need cannot name its own
 * account.
 */
function resolveBelowNeedTiers(params: {
  cfg: PlayerOneConfig;
  ctx: RoutingContext;
  compiled: CompiledRoutes;
  connected: () => {
    ids: string[];
    set: ReadonlySet<string>;
    disabled: ReadonlySet<string>;
  };
  judge: ChatRowJudge;
  checkAvailability: RowAvailabilityCheck;
  withBypassed: (chain: CompiledChain) => CompiledChain;
  bypassed: RouteDroppedModel[];
  liveNeedDefault: (chain: CompiledChain) => CompiledChain | null;
  activePool?: AccountPool;
  quiet?: boolean;
}): ResolvedRoute {
  const { cfg, ctx, compiled, connected, judge, checkAvailability, withBypassed, bypassed, activePool } = params;
  const quiet = params.quiet ? { quiet: true } : {};
  if (activePool?.disabledKinds?.chat === true) {
    return noRoute(bypassed, `Chat is disabled in ${activePool.name}.`);
  }
  // Built-in capability fallback: a run scoped to a capability the catalogue
  // knows (e.g. routingScope "coding"/"reasoning") routes to that role's
  // graded, agentic-filtered models WITHOUT any seeded rule — model-agnostic,
  // provider-adaptive. Sits BELOW operator rules (an operator's own scope rule
  // wins) and ABOVE the default chain (so a coding worker prefers a coding
  // model over the generic default). Resolves empty -> falls through to default.
  const standIns = (chain: CompiledChain): CompiledChain =>
    withStandIns({ cfg, chain, compiled, judge, poolId: activePool?.id, chatAccount: ctx.chatAccount });
  if (ctx.scope && isKnownRole(ctx.scope)) {
    const resolved = resolveListRef({ use: { role: ctx.scope }, compiled, where: "capability" });
    // The catalogue grades models, it does not know who is connected, so this
    // is where a coding/reasoning worker would otherwise be handed a provider
    // it has no credentials for and fail to start (old tracker #345).
    const chain =
      resolved &&
      restrictToConnectedProviders({
        chain: standIns(resolved),
        connected: connected().set,
        disabled: connected().disabled,
        report: false,
        judge,
        activePool,
        checkAvailability,
      });
    if (chain && chain.refs.length > 0) {
      return toResolved({
        chain: withBypassed(chain),
        source: "capability",
        role: ctx.scope,
        sessionId: ctx.sessionId,
        ...quiet,
      });
    }
    if (chain) {
      bypassed.push(...chain.dropped);
    }
  }

  // Step 6: Active pool's optional strategy (profile or Auto) sits between Advanced Routing rules and default strategy.
  if (activePool && activePool.strategy.kind !== "inherit") {
    const poolUse: RoutingListRef =
      activePool.strategy.kind === "profile"
        ? { list: activePool.strategy.profileId }
        : { auto: true, ...(activePool.strategy.models?.length ? { models: activePool.strategy.models } : {}) };
    const resolvedPoolChain = resolveListRef({ use: poolUse, compiled, where: `pool:${activePool.id}` });
    if (resolvedPoolChain?.removedPrimary) {
      const message = formatRemovedRoutingPrimaryRefusal({
        record: resolvedPoolChain.removedPrimary,
        target: { kind: "pool", poolName: activePool.name },
      });
      return {
        ...noRoute([...bypassed, ...resolvedPoolChain.dropped], message),
        removedAccountRefused: true as const,
      };
    }
    const poolChain =
      resolvedPoolChain && resolvedPoolChain.refs.length > 0
        ? restrictToConnectedProviders({
            chain: standIns(resolvedPoolChain),
            connected: connected().set,
            disabled: connected().disabled,
            report: true,
            judge,
            activePool,
            checkAvailability,
          })
        : null;
    if (poolChain && poolChain.refs.length > 0) {
      notifyRemovedFallbacks(resolvedPoolChain?.removedFallbacks, { kind: "pool", poolName: activePool.name });
      return toResolved({
        chain: withBypassed(poolChain),
        source: "pool_strategy",
        poolId: activePool.id,
        poolName: activePool.name,
        sessionId: ctx.sessionId,
        ...quiet,
      });
    }
    if (poolChain) {
      bypassed.push(...poolChain.dropped);
    }
  }

  if (compiled.defaultChain?.removedPrimary) {
    const message = formatRemovedRoutingPrimaryRefusal({
      record: compiled.defaultChain.removedPrimary,
      target: { kind: "default" },
    });
    return {
      ...noRoute([...bypassed, ...compiled.defaultChain.dropped], message),
      removedAccountRefused: true as const,
    };
  }
  const defaultChain = compiled.defaultChain?.need
    ? params.liveNeedDefault(compiled.defaultChain)
    : compiled.defaultChain
      ? restrictToConnectedProviders({
          chain: standIns(compiled.defaultChain),
          connected: connected().set,
          disabled: connected().disabled,
          report: true,
          judge,
          activePool,
          checkAvailability,
        })
      : null;
  if (defaultChain && defaultChain.refs.length > 0) {
    notifyRemovedFallbacks(compiled.defaultChain?.removedFallbacks, { kind: "default" });
    return toResolved({
      chain: withBypassed(defaultChain),
      source: "default",
      ...(activePool ? { poolId: activePool.id, poolName: activePool.name } : {}),
      sessionId: ctx.sessionId,
      ...quiet,
    });
  }

  // No catch-all configured: latest frontier from connected providers.
  // Computed per call, NOT cached in CompiledRoutes -- it depends on cfg
  // (models.providers), which can change without a store-revision bump (hot
  // config reload), and the compiled cache keys only on revision + catalogue.
  const implicit = implicitDefaultChain({
    cfg,
    connectedIds: connected().ids,
    providerOrder: compiled.providerOrder,
    unavailable: compiled.unavailable,
    judge,
    activePool,
    chatAccount: ctx.chatAccount,
  });
  // A configured default chain that lost EVERY entry lands here; keep its
  // dropped report so the collapse stays visible on the resolved route.
  const defaultDropped = defaultChain?.dropped ?? [];
  if (implicit.refs.length === 0) {
    // No connected provider has a model to lead with: the route names none.
    // `implicit.dropped` says when that is because every account is kept out.
    const dropped = [...bypassed, ...defaultDropped, ...implicit.dropped];
    return noRoute(
      dropped,
      connected().ids.length === 0
        ? "no provider is connected"
        : dropped.length > 0
          ? "every model this context could use was passed over (dropped says why)"
          : "no connected provider has a model to lead with",
    );
  }
  return toResolved({
    chain: withBypassed(
      defaultDropped.length > 0 ? { ...implicit, dropped: [...defaultDropped, ...implicit.dropped] } : implicit,
    ),
    source: "platform",
    sessionId: ctx.sessionId,
    ...quiet,
  });
}

/** @internal -- unit tests only */
export const _routerInternals = {
  compileRoutes,
  formatPoolRefusalReason,
  get compiledCache() {
    return compiledCache;
  },
  get primedCatalog() {
    return primedCatalog;
  },
  get lastReprimeDurationMs() {
    return lastReprimeDurationMs;
  },
  get reprimeRunCount() {
    return reprimeRunCount;
  },
  resetReprimeStatsForTests() {
    lastReprimeDurationMs = undefined;
    reprimeRunCount = 0;
  },
  set primedCatalogForTests(value: PrimedCatalog | null) {
    primedCatalog = value;
  },
};
