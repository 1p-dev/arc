import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { backfillAccountProfiles } from "../../agents/auth-profiles/account-identity.js";
import { virtualAccountProfilesOf } from "../../agents/auth-profiles/adapter-sync.js";
import { handleOnboardOAuthRefresh } from "../../agents/auth-profiles/auth-refresh.js";
import {
  handleOnboardAuthRemove,
  readProviderConfigEntries,
  removeProviderConfigEntries,
} from "../../agents/auth-profiles/auth-remove.js";
import {
  configEntriesRemoveConfirmError,
  matchesConfirmedConfigEntries,
} from "../../agents/auth-profiles/config-profile-references.js";
import { handleOnboardOAuthCallback } from "../../agents/auth-profiles/oauth-callback.js";
import { oauthConnectFailure } from "../../agents/auth-profiles/oauth-connect-common.js";
import {
  type LastSignInAttempt,
  readLastSignInAttempts,
} from "../../agents/auth-profiles/oauth-connect-last-attempt.js";
import { recordOAuthConnectResult } from "../../agents/auth-profiles/oauth-connect-trail.js";
import { handleOnboardOAuthStart } from "../../agents/auth-profiles/oauth-start.js";
import {
  checkOnboardStatus,
  type OnboardAccountTraining,
  type OnboardStatus,
} from "../../agents/auth-profiles/onboard-status.js";
import { beginProviderPoolRemoval } from "../../agents/auth-profiles/pool-members.js";
import { listProfilesForProvider } from "../../agents/auth-profiles/profiles.js";
import { getAuthStoreLoadError, loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { formatVirtualAccountPlanLabel } from "../../agents/auth-profiles/virtual-account-fields.js";
import { flushModelProviderCaches } from "../../agents/model-provider-cache.js";
import { removeProviderFromModelsJson } from "../../agents/models-config.js";
import { normalizeProviderId, normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { managedAccountsConnectionProblem } from "../../agents/providers/connect-checks.js";
import { forgetProviderDiscovery, maybeRefreshProviderDiscovery } from "../../agents/providers/discovery-cache.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import {
  hasStoredPlayerOneTrial,
  type OwnChatContext,
  readSwitchedOffProviderIds,
  reconnectAccountEndsTrial,
} from "../../agents/providers/player-one-plans-own-chat.js";
import { recordRemovedPlayerOnePlan } from "../../agents/providers/player-one-plans.js";
import type { RouterUpstream } from "../../agents/providers/router-provider.types.js";
import { deleteProvider, getProvider } from "../../agents/providers/store.js";
import {
  matchesConfirmedPools,
  poolDisconnectConfirmError,
  poolsContainingProfiles,
} from "../../agents/routing/pool-membership.js";
import { removeProfilesFromAccountPools } from "../../agents/routing/pools-store.js";
import {
  cleanRoutingAfterProviderRemoved,
  upstreamProvidersOfVirtualProfiles,
} from "../../agents/routing/removed-account-entries.js";
import { appCannotRestoreBeforeAccount } from "../../apps/permissions/index.js";
import { impliedBilling } from "../../canon/account-kind.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import {
  isPlayerOnePlanAccount,
  isPlayerOnePlanProvider,
  PLAYER_ONE_PLAN_REMOVE_CONFIRM_CODE,
  PLAYER_ONE_PLAN_REMOVE_CONFIRM_TEXT,
} from "../../canon/player-one-plans.js";
import {
  curatedProviderAccount,
  curatedProviderBillingFacts,
  curatedProviderPageLinks,
  isCuratedProvider,
} from "../../catalog/curated-models.js";
import { curatedProviderOffers, routerAccountCatalogueProviderId } from "../../catalog/provider-offers.js";
import { peekProviderUsageSnapshots } from "../../infra/provider-usage.load.js";
import { resolveUsageProviderLabel } from "../../infra/provider-usage.shared.js";
import { notifyFoldFirstModelWatcher } from "../../knowledge/fold-first-model-reindex.js";
import { resolveProviderDeviceSignInWithPlugin } from "../../plugins/provider-runtime.runtime.js";
import { resolveProviderUsageMetadataFromManifests } from "../../plugins/providers.js";
import { afterChatUseMayHaveStarted } from "../player-one-plans-own-account.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { buildVirtualAccountUpstreams } from "../router-panel/accounts.js";
import { isCliProxyProviderRecord, isLinkedRouterProvider } from "../router-panel/config.js";
import { isAuthoritativeRouterOperator } from "../router-panel/rpc.js";
import { forgetRouterPanelSessions } from "../router-panel/signin.js";
import { invalidateHelloOnboardingCache } from "../server/ws-connection/hello-onboarding-cache.js";
import { resolvePreAccountRestoreFields } from "../server/ws-connection/hello-onboarding.js";
import { isInternalLoopbackToolCaller, isOwnerOperatorCaller } from "./agent-config-writer.js";
import {
  accountDependentsGate,
  disconnectGate,
  lastAccountProvider,
  leavesNoAccount,
} from "./disconnect-references.js";
import { withAccountUses } from "./onboard-account-use.js";
import { withAgentUse } from "./onboard-agent-use.js";
import { deviceSignInStarter, readProviderDeviceSignIn, startProviderDeviceSignIn } from "./onboard-device-sign-in.js";
import type { GatewayRequestHandlers } from "./types.js";

/** Above this, a status read is worth telling the operator about. */
const SLOW_STATUS_MS = 500;

/**
 * The row's training facts (`training`), from its catalogue file's `account.training`, chosen by the account's kind
 * (Use in Arc plan 02, "Training is chosen by account kind"): an API key reads `apiKey`, a subscription or sign-in
 * `subscription`. A router copy is a row of its upstream provider, so it reads the upstream's entry for its own kind
 * (a Pro/Max copy: `subscription`). Every kind is covered (Mai, 7 Dec 2026 06:53): a sign-in held on a computer
 * (Antigravity on the PC) is the person's own sign-in, so it reads `subscription`; an included account reads the
 * entry for the credential it holds, `apiKey` for a key and `subscription` for a sign-in or token. Only a kind the file
 * has no entry for gets none, so the window says "Not known": never a guess.
 */
export function trainingOfRow(
  row: OnboardStatus["providers"][number],
  account: ReturnType<typeof curatedProviderAccount>,
): OnboardAccountTraining | undefined {
  if (row.source !== "profile" || !account?.training) {
    return undefined;
  }
  const signIn = row.type === "oauth" || row.type === "token" || row.type === "machine";
  const byHeldType = row.type === "api_key" ? "api" : signIn ? "subscription" : undefined;
  // An included account's kind says who pays, not which terms apply, and a computer's sign-in is the person's own
  // subscription: both read the entry for the credential they hold.
  const kind = row.accountKind === "included" || row.type === "machine" ? byHeldType : (row.accountKind ?? byHeldType);
  const entry =
    kind === "api" ? account.training.apiKey : kind === "subscription" ? account.training.subscription : undefined;
  if (!entry) {
    return undefined;
  }
  return {
    trains: entry.trains,
    ...(entry.setting ? { setting: entry.setting } : {}),
    ...(entry.steps && entry.steps.length > 0 ? { steps: [...entry.steps] } : {}),
    ...(entry.link ? { link: entry.link } : {}),
    ...(account.termsCheckedAt ? { checkedAt: account.termsCheckedAt } : {}),
  };
}

/**
 * Each row with the account notes, the page links, the kinds of model and the
 * billing facts of the catalogue provider it belongs to.
 *
 * Resolved here, from the row's canonical id when it has one, so the provider
 * panel shows a provider's terms and billing notes and its pages (status,
 * pricing, terms and the rest) without re-deriving which catalogue file a
 * stored spelling belongs to. Read at call time, so a refreshed catalogue's
 * notes and links show on the next status read.
 *
 * `catalogueBilling` is on every row of a provider the catalogue has a file
 * for: the file's `billing`, or what its account block implies when it
 * declares none (a voice-only provider bills per token). With the account
 * block and the row's own credential it decides the account's kind, "API",
 * "Subscription" or "Included" (canon/account-kind.ts, and its UI copy the
 * labels read). A provider with no file gets none: its row's own credential
 * is then the only answer, "API" for an API key (a keyless config row, marked
 * `keyless`, holds none) and no kind for a sign-in or a token.
 */
export function withCatalogueAccounts(status: OnboardStatus): OnboardStatus {
  return {
    ...status,
    providers: status.providers.map((row) => {
      if (row.routerAccount) {
        const upstream = routerAccountCatalogueProviderId(row.routerAccount.type);
        if (!upstream) {
          return row;
        }
        const account = curatedProviderAccount(upstream);
        const links = curatedProviderPageLinks(upstream);
        const termsNote = account?.termsNote;
        if (!termsNote && !links) {
          return row;
        }
        // Display only: attach upstream links and termsNote, never billing, included, plan, or offered kinds.
        return {
          ...row,
          ...(termsNote ? { catalogueAccount: { termsNote } } : {}),
          ...(links ? { catalogueLinks: links } : {}),
        };
      }
      const provider = row.canonicalProvider ?? row.provider;
      const account = curatedProviderAccount(provider);
      const links = curatedProviderPageLinks(provider);
      const facts = curatedProviderBillingFacts(provider);
      // What the provider offers, from its catalogue file: the card lists it.
      const kinds = curatedProviderOffers(provider);
      // A Player One AI plan account comes with the plan: its row says Included, as the runtime's own kind for it
      // does (`account-plan-predicate.ts`), while an operator's own key of the provider keeps the file's answer.
      // Asked before the early return: Player One Trial has no catalogue file of its own while no plan holds a model.
      const isPlanAccountRow =
        row.source === "profile" && isPlayerOnePlanProvider(provider) && isPlayerOnePlanAccount(row.id);
      if (!account && !links && !facts && kinds.length === 0) {
        return isPlanAccountRow ? { ...row, catalogueIncluded: true as const } : row;
      }
      // On a provider whose accounts are on a plan unless declined, an account
      // never answered is on it, so the panel says so as it does for an "on".
      const onPlanUnlessDeclined =
        account?.planUnlessDeclined === true && row.source === "profile" && row.accountPlanDeclined !== true;
      const training = trainingOfRow(row, account);
      return {
        ...row,
        ...(account ? { catalogueAccount: account } : {}),
        ...(training ? { training } : {}),
        ...(links ? { catalogueLinks: links } : {}),
        ...(kinds.length > 0 ? { catalogueKinds: kinds } : {}),
        ...(facts ? { catalogueBilling: facts.billing ?? impliedBilling(facts.account) } : {}),
        ...(facts?.included === true || isPlanAccountRow ? { catalogueIncluded: true as const } : {}),
        ...(onPlanUnlessDeclined ? { accountPlan: true as const } : {}),
      };
    }),
  };
}

/**
 * Each provider row with the static `usageKind` and label declared in its plugin manifest
 * (`providerUsage[id].usageKind`), so the header can show a placeholder tile before `usage.status`
 * first answers without hardcoding provider names in the UI.
 *
 * A `"router-management"` router only carries `usageKind` when its management key is linked
 * (`row.routerKeyLinked`), along with the router's cached B-2/B-3 upstream families (no account
 * labels or secrets) so each family tile keeps its placeholder before `usage.status` answers.
 */
export function withUsageMetadata(
  status: OnboardStatus,
  deps: { getUpstreams?: (provider: string) => readonly RouterUpstream[] | undefined } = {},
): OnboardStatus {
  const readUpstreams = deps.getUpstreams ?? buildVirtualAccountUpstreams;
  return {
    ...status,
    providers: status.providers.map((row) => {
      const provider = row.canonicalProvider ?? row.provider;
      const meta = resolveProviderUsageMetadataFromManifests({ provider });
      const usageKind = meta?.usageKind;
      const isLinkedRouter = meta?.authMode === "router-management" && row.routerKeyLinked === true;
      if (!usageKind && !isLinkedRouter) {
        return row;
      }
      if (meta?.authMode === "router-management" && !row.routerKeyLinked) {
        return row;
      }
      const rawUpstreams = isLinkedRouter ? readUpstreams(provider) : undefined;
      const routerUpstreams =
        rawUpstreams && rawUpstreams.length > 0 && !rawUpstreams.every((u) => u.kind === "included")
          ? rawUpstreams.map(({ id, company, kind, label, plan }) => ({
              id,
              company,
              kind,
              label,
              ...(plan ? { plan } : {}),
            }))
          : undefined;
      return {
        ...row,
        ...(usageKind ? { usageKind } : {}),
        usageLabel: resolveUsageProviderLabel(provider),
        ...(routerUpstreams ? { routerUpstreams } : {}),
      };
    }),
  };
}

/**
 * Attach any in-memory observed plan tier from `ProviderUsageOrchestrator` onto virtual
 * account rows that have not yet persisted a `planLabel` in `auth-profiles.json`.
 * Never starts a network read and never fabricates a tier.
 */
export function withVirtualUsagePlans(status: OnboardStatus, snapshots = peekProviderUsageSnapshots()): OnboardStatus {
  if (snapshots.length === 0) {
    return status;
  }
  const planByProfile = new Map<string, { plan: string; viaRef: string; observedAt?: number }>();
  for (const snap of snapshots) {
    if (!snap.profileId || !snap.plan || !snap.viaRef || snap.stale || snap.error) {
      continue;
    }
    const formatted = formatVirtualAccountPlanLabel(snap.provider, snap.plan);
    if (formatted) {
      const observedAt =
        typeof snap.planObservedAt === "number" && Number.isFinite(snap.planObservedAt) && snap.planObservedAt > 0
          ? snap.planObservedAt
          : undefined;
      planByProfile.set(snap.profileId, {
        plan: formatted,
        viaRef: snap.viaRef,
        ...(observedAt !== undefined ? { observedAt } : {}),
      });
    }
  }
  if (planByProfile.size === 0) {
    return status;
  }
  return {
    ...status,
    providers: status.providers.map((row) => {
      if (!row.via || row.accountKind === "api") {
        return row;
      }
      const observed = planByProfile.get(row.id);
      if (!observed || observed.viaRef !== row.via.ref) {
        return row;
      }
      const existingPlan = row.account?.planLabel;
      const existingFetchedAt = row.account?.fetchedAt ?? 0;
      const observedAt = observed.observedAt;
      const fresherObservation = !existingPlan || (observedAt !== undefined && observedAt > existingFetchedAt);
      if (!fresherObservation) {
        return row;
      }
      const nextFetchedAt = observedAt !== undefined ? Math.max(existingFetchedAt, observedAt) : existingFetchedAt;
      return {
        ...row,
        account: {
          ...(row.account ?? {
            provider: row.provider,
            profileSource: "oauth" as const,
            fetchedAt: nextFetchedAt,
          }),
          plan: observed.plan !== existingPlan ? observed.plan : (row.account?.plan ?? observed.plan),
          planLabel: observed.plan,
          fetchedAt: nextFetchedAt,
        },
      };
    }),
  };
}

/**
 * Each account row with its last sign-in attempt that did not succeed, when
 * the trail holds one (oauth-connect-last-attempt.ts): what the card says
 * after the sign-in window that would have shown the error is gone.
 */
export function withLastSignInAttempts(
  status: OnboardStatus,
  attempts: ReadonlyMap<string, LastSignInAttempt> = readLastSignInAttempts(),
): OnboardStatus {
  if (attempts.size === 0) {
    return status;
  }
  return {
    ...status,
    providers: status.providers.map((row) => {
      const lastSignIn = row.source === "profile" ? attempts.get(row.id) : undefined;
      return lastSignIn ? { ...row, lastSignIn } : row;
    }),
  };
}

/**
 * Each stored profile row with whether reconnecting it via `providers.connect` (which lifts `operatorDisabled` and
 * runs `afterChatUseMayHaveStarted`) would end a stored free Player One AI trial — from the exact same own-chat rule.
 * When the auth store cannot be read, marks profile rows with `reconnectEndsTrialUnknown` instead of staying silent.
 */
export function withReconnectEndsTrial(status: OnboardStatus): OnboardStatus {
  const agentDir = resolvePlayerOneCodingAgentDir();
  const context: OwnChatContext = { switchedOffProviders: readSwitchedOffProviderIds(), now: Date.now() };
  let store: AuthProfileStore | undefined;
  let unknown = false;
  try {
    store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    if (getAuthStoreLoadError(agentDir)) {
      unknown = true;
    }
  } catch {
    unknown = true;
  }
  if (unknown) {
    return {
      ...status,
      providers: status.providers.map((row) =>
        row.source === "profile" ? { ...row, reconnectEndsTrialUnknown: true as const } : row,
      ),
    };
  }
  if (!store || !hasStoredPlayerOneTrial(store)) {
    return status;
  }
  return {
    ...status,
    providers: status.providers.map((row) => {
      if (row.source !== "profile") {
        return row;
      }
      const provider = row.canonicalProvider ?? row.provider;
      const account = curatedProviderAccount(provider);
      const asksPlan = Boolean(account?.accountPlan || (account?.plan === "always" && account?.planUnlessDeclined));
      if (asksPlan) {
        const endsWhenOff = reconnectAccountEndsTrial(store, row.id, { onPlan: false }, context);
        const endsWhenOn = reconnectAccountEndsTrial(store, row.id, { onPlan: true }, context);
        if (endsWhenOff) {
          return { ...row, reconnectEndsTrial: true as const };
        }
        if (endsWhenOn) {
          return { ...row, reconnectEndsTrialIfOnPlan: true as const };
        }
        return row;
      }
      return reconnectAccountEndsTrial(store, row.id, {}, context)
        ? { ...row, reconnectEndsTrial: true as const }
        : row;
    }),
  };
}

/**
 * The words a thrown sign-in handler answers with. The throw's own message is
 * kept, since it is the only specific thing there is, inside a sentence that
 * says what happened and what to do.
 */
function signInThrewMessage(stage: "start" | "finish", error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `The sign-in could not ${stage} because of an error in Arc (${reason}). Start the sign-in again.`;
}

/**
 * Tell every listening UI that provider auth changed.
 *
 * Swallows a throwing listener on purpose: by the time this runs the credential
 * is already durable, and a broken listener must not turn a successful write
 * into a reported failure the operator then retries. Retrying is not free --
 * for a connect it burns the pending session.
 */
function broadcastProviderAuthChanged(context: { broadcast?: (event: string, payload: unknown) => void }): void {
  invalidateHelloOnboardingCache();
  notifyFoldFirstModelWatcher("auth:providers.changed");
  try {
    context.broadcast?.("config.changed", { reasons: ["auth:providers.changed"] });
  } catch {
    // See above.
  }
}

export const onboardHandlers: GatewayRequestHandlers = {
  /** The state of an active device-code sign-in, by its session id (`onboard-device-sign-in.ts`). */
  "onboard.oauth.status": ({ params, respond, client }) => {
    readProviderDeviceSignIn(params, deviceSignInStarter(client, params), respond);
  },

  /**
   * Delete a stored credential and every persisted reference to it.
   *
   * Plugin-registered until chunk 11 unit 6. Fails closed between the two
   * stores: an unreadable auth store leaves config alone rather than stripping
   * references to a credential still on disk (#351).
   */
  "onboard.auth.remove": async ({ params, respond, context, client }) => {
    if (!isOwnerOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Disconnecting an account or provider is owner-only; non-owner callers cannot remove credentials or provider config.",
          { details: { code: "owner_only" } },
        ),
      );
      return;
    }
    try {
      const input = params as
        | {
            profileId?: unknown;
            removeDerivedCount?: unknown;
            acknowledgeReferences?: unknown;
            acknowledgeDependents?: unknown;
            confirmPlayerOnePlanRemove?: unknown;
            confirmPoolIds?: unknown;
            confirmConfigEntries?: unknown;
          }
        | undefined;
      const requestedProfileId = typeof input?.profileId === "string" ? input.profileId.trim() : "";
      const planProfileId =
        requestedProfileId && isPlayerOnePlanAccount(requestedProfileId) ? requestedProfileId : undefined;
      // What depends on this account (and the router accounts that go with it) is checked first, for every account:
      // anything but pinned chats refuses; pinned chats ask once (`disconnect-references.ts`).
      let goingWith: string[] = [];
      if (requestedProfileId) {
        try {
          goingWith = virtualAccountProfilesOf(
            loadAuthProfileStore({ mode: "canonical-no-external-sync" }),
            requestedProfileId,
          );
        } catch {
          goingWith = [];
        }
        const dependents = await accountDependentsGate(
          [requestedProfileId, ...goingWith],
          input?.acknowledgeDependents,
        );
        if (!dependents.go) {
          respond(false, dependents.payload, undefined);
          return;
        }
      }
      // Removing a provider's last account disconnects it: what still names the provider is checked too, and with
      // anything left the answer lists it (`disconnect-references.ts`).
      const last = requestedProfileId ? lastAccountProvider(requestedProfileId) : undefined;
      if (last) {
        const gate = await disconnectGate(last, input?.acknowledgeReferences, {
          noAccountLeft: leavesNoAccount([requestedProfileId, ...goingWith]),
        });
        if (!gate.go) {
          respond(false, gate.payload, undefined);
          return;
        }
      }
      // After the references check (so its dialog comes first and its answer is carried): a Player One AI plan account
      // goes only on a confirm (Frank: confirm, never refuse): it may be the only AI.
      if (planProfileId && input?.confirmPlayerOnePlanRemove !== true) {
        respond(false, undefined, {
          code: PLAYER_ONE_PLAN_REMOVE_CONFIRM_CODE,
          message: PLAYER_ONE_PLAN_REMOVE_CONFIRM_TEXT,
          details: { planProfiles: [planProfileId] },
        });
        return;
      }
      // Server guard (D-1207 / T-1208 P2-2 & P3-1): read live pools right before removal (after every async ask) for
      // both the account itself and any router-derived copies that disconnecting a router connection removes with it.
      let derivedProfiles: string[] = [];
      let preAuthProfiles: Record<string, unknown> | undefined;
      if (requestedProfileId) {
        try {
          const authStore = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
          preAuthProfiles = authStore.profiles;
          derivedProfiles = virtualAccountProfilesOf(authStore, requestedProfileId);
        } catch {
          derivedProfiles = [];
        }
        const livePools = poolsContainingProfiles([requestedProfileId, ...derivedProfiles]);
        if (livePools.length > 0 && !matchesConfirmedPools(livePools, input?.confirmPoolIds)) {
          respond(false, undefined, poolDisconnectConfirmError(livePools));
          return;
        }
      }
      let confirmedConfigEntries: string[] | undefined;
      let preRemoveTargetId: string | undefined;
      if (last) {
        const normalizedLast = normalizeProviderIdForAuth(last);
        const normalizedProviderLast = normalizeProviderId(last);
        const currentProvider =
          getProvider(last) ?? (normalizedProviderLast !== last ? getProvider(normalizedProviderLast) : undefined);
        const targetId = currentProvider?.id;
        preRemoveTargetId = targetId;
        const linkedRouterAllowed =
          !currentProvider || !isLinkedRouterProvider(currentProvider) || isAuthoritativeRouterOperator(client);
        const isPlanMarker =
          isPlayerOnePlanProvider(normalizedLast) ||
          (targetId !== undefined && isPlayerOnePlanProvider(normalizeProviderIdForAuth(targetId)));
        if (linkedRouterAllowed && !isPlanMarker) {
          const configScan = await readProviderConfigEntries({
            providerIds: [last, normalizedProviderLast, ...(targetId ? [targetId] : [])],
            profileIds: [requestedProfileId, ...derivedProfiles],
            includeProviderWide: true,
            ...(preAuthProfiles ? { storedProfiles: preAuthProfiles as never } : {}),
          });
          if (
            configScan.entries.length > 0 &&
            !matchesConfirmedConfigEntries(configScan.entries, input?.confirmConfigEntries)
          ) {
            respond(false, undefined, configEntriesRemoveConfirmError(last, configScan.entries));
            return;
          }
          confirmedConfigEntries = configScan.entries;
        }
      }
      // Guard the full last-account removal window so the 250 ms pool-membership watcher firing
      // after `deleteAuthProfile` and before `deleteProvider(rowId)` cannot place a transient
      // `<provider>:config` candidate into Default Pool.
      const releasePoolRemoval = last
        ? beginProviderPoolRemoval([
            last,
            normalizeProviderId(last),
            normalizeProviderIdForAuth(last),
            ...(preRemoveTargetId ? [preRemoveTargetId] : []),
          ])
        : undefined;
      let result: Awaited<ReturnType<typeof handleOnboardAuthRemove>>;
      let removedConfigEntries: string[] = [];
      let skippedConfigEntries: string[] = [];
      let configCleanupFailed = false;
      try {
        result = await handleOnboardAuthRemove({
          profileId: input?.profileId,
          removeDerivedCount: input?.removeDerivedCount,
          stateDir: resolvePlayerOneStateDir(),
          log: context.logGateway,
        });
        if (result.ok) {
          if (planProfileId) {
            // The removal holds: no later check adds the plan back by itself (the card offers it again).
            recordRemovedPlayerOnePlan(planProfileId);
          }
          configCleanupFailed = result.configCleanupFailed === true;
          // Removing a provider's last account disconnects its providers.db row, 1p.json entries, and models.json block
          // so no leftover `<provider>:config` row or config declaration comes back on the next status read, pool
          // reconcile, or models.json rebuild (D-1207 / T-1208 / T-1209). Re-check synchronously right before deleting:
          // a connect that landed during the awaits keeps its row (P3-2), a linked router's row is dropped only for an
          // authoritative operator so account removal matches main (P3-1), Player One plan rows keep their removal marker
          // (`player-one-plans.ts`), and a row cleanup error never fails an already-completed account removal or skips
          // the broadcast (P3-3).
          if (last) {
            try {
              const authStore = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
              const normalizedLast = normalizeProviderIdForAuth(last);
              const normalizedProviderLast = normalizeProviderId(last);
              const currentProvider =
                getProvider(last) ??
                (normalizedProviderLast !== last ? getProvider(normalizedProviderLast) : undefined);
              const targetId = currentProvider?.id;
              const hasNoStoredProfile =
                !getAuthStoreLoadError() &&
                listProfilesForProvider(authStore, last).length === 0 &&
                (!targetId || targetId === last || listProfilesForProvider(authStore, targetId).length === 0);
              const linkedRouterAllowed =
                !currentProvider || !isLinkedRouterProvider(currentProvider) || isAuthoritativeRouterOperator(client);
              const isPlanMarker =
                isPlayerOnePlanProvider(normalizedLast) ||
                (targetId !== undefined && isPlayerOnePlanProvider(normalizeProviderIdForAuth(targetId)));
              const isCurated =
                isCuratedProvider(last) ||
                isCuratedProvider(normalizedLast) ||
                isCuratedProvider(normalizedProviderLast) ||
                (targetId !== undefined &&
                  (isCuratedProvider(targetId) ||
                    isCuratedProvider(normalizeProviderIdForAuth(targetId)) ||
                    isCuratedProvider(normalizeProviderId(targetId))));
              const providerIds = [last, normalizedProviderLast, ...(targetId ? [targetId] : [])];
              const canDropProviderRow =
                currentProvider !== undefined && !isPlanMarker && linkedRouterAllowed && hasNoStoredProfile;
              let droppedAny = false;
              if (canDropProviderRow) {
                const rowId = currentProvider.id;
                deleteProvider(rowId);
                forgetProviderDiscovery(rowId);
                if (isCliProxyProviderRecord(currentProvider)) {
                  forgetRouterPanelSessions(rowId);
                }
                try {
                  removeProfilesFromAccountPools([`${rowId}:config`, `${normalizedLast}:config`]);
                } catch {
                  // best-effort pool cleanup; routing.db may be unavailable in unit tests
                }
                droppedAny = true;
              }
              let removedModelsProvider = false;
              if (!isPlanMarker && linkedRouterAllowed && hasNoStoredProfile) {
                const cleaned = await removeProviderConfigEntries({
                  providerIds,
                  profileIds: [requestedProfileId, ...derivedProfiles],
                  removeProviderWide: true,
                  storedProfiles: authStore.profiles,
                  ...(confirmedConfigEntries !== undefined ? { allowedEntries: confirmedConfigEntries } : {}),
                  stateDir: resolvePlayerOneStateDir(),
                  log: context.logGateway,
                });
                removedConfigEntries = cleaned.removedEntries;
                skippedConfigEntries = cleaned.skippedEntries;
                removedModelsProvider = cleaned.removedModelsProvider;
                if (cleaned.failed) {
                  configCleanupFailed = true;
                }
                if (removedConfigEntries.length > 0) {
                  droppedAny = true;
                }
              }
              // Remove from models.json AFTER 1p.json has been cleaned and refreshed so a rebuild cannot resurrect it.
              const canDropModelsJsonBlock =
                !isPlanMarker && (!isCurated || removedModelsProvider) && linkedRouterAllowed && hasNoStoredProfile;
              if (canDropModelsJsonBlock) {
                const { removedFrom } = await removeProviderFromModelsJson({
                  providerIds,
                  stateDir: resolvePlayerOneStateDir(),
                });
                if (removedFrom.length > 0) {
                  droppedAny = true;
                }
              }
              // Remove bare `<provider>/*` routing rows, per-model switches, and stale migration redirects
              // once the provider's last account is gone (T-1207-provider-delete-leaves-model-rows, T-1209),
              // including Player One providers whose providers.db marker row stays.
              if (hasNoStoredProfile && linkedRouterAllowed) {
                const removedProviderIds = [last, ...(targetId && targetId !== last ? [targetId] : [])];
                const cleaned = await cleanRoutingAfterProviderRemoved(removedProviderIds, {
                  verifiedEmpty: true,
                  removedProfileIds: [requestedProfileId, ...derivedProfiles],
                });
                if (cleaned) {
                  droppedAny = true;
                }
                // Removing a router connection also removes its derived `:via:` accounts under upstream
                // providers (e.g. `anthropic`, `openai-codex`). Clean bare `<upstream>/*` routing rows
                // for any upstream left with zero accounts — without `verifiedEmpty` so a direct account
                // or another router's `:via:` account fails closed and stays untouched.
                const removedProviderSet = new Set(removedProviderIds.map((id) => normalizeProviderId(id)));
                const derivedUpstreams = upstreamProvidersOfVirtualProfiles(derivedProfiles).filter(
                  (id) => !removedProviderSet.has(id),
                );
                if (derivedUpstreams.length > 0) {
                  const cleanedUpstreams = await cleanRoutingAfterProviderRemoved(derivedUpstreams);
                  if (cleanedUpstreams) {
                    droppedAny = true;
                  }
                }
              }
              if (droppedAny) {
                flushModelProviderCaches();
                emitCatalogChanged("providers.delete");
              }
            } catch (rowError) {
              context.logGateway.warn(
                `onboard.auth.remove: provider row cleanup failed for ${last}: ${
                  rowError instanceof Error ? rowError.message : String(rowError)
                }`,
              );
            }
          } else if (derivedProfiles.length > 0) {
            const derivedUpstreams = upstreamProvidersOfVirtualProfiles(derivedProfiles);
            if (derivedUpstreams.length > 0) {
              try {
                const cleanedUpstreams = await cleanRoutingAfterProviderRemoved(derivedUpstreams);
                if (cleanedUpstreams) {
                  flushModelProviderCaches();
                  emitCatalogChanged("providers.delete");
                }
              } catch (upstreamError) {
                context.logGateway.warn(
                  `onboard.auth.remove: derived upstream routing cleanup failed for ${requestedProfileId}: ${
                    upstreamError instanceof Error ? upstreamError.message : String(upstreamError)
                  }`,
                );
              }
            }
          }
        }
      } finally {
        releasePoolRemoval?.();
      }
      if (result.ok) {
        broadcastProviderAuthChanged(context);
        respond(true, {
          ok: true,
          ...(result.routerClientKeyLeftovers?.length
            ? { routerClientKeyLeftovers: result.routerClientKeyLeftovers }
            : {}),
          ...(removedConfigEntries.length > 0 ? { removedConfigEntries } : {}),
          ...(skippedConfigEntries.length > 0 ? { skippedConfigEntries } : {}),
          ...(configCleanupFailed ? { configCleanupFailed: true } : {}),
        });
      } else if (result.confirm) {
        // The router connection's own account: removing it takes its derived accounts too, on the operator's confirm.
        respond(false, undefined, {
          code: "onboard_auth_remove_confirm",
          message: result.error,
          details: result.confirm,
        });
      } else {
        respond(false, undefined, { code: "onboard_auth_remove_failed", message: result.error });
      }
    } catch (error) {
      respond(false, undefined, {
        code: "onboard_auth_remove_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  /**
   * Force a refresh of a stored OAuth credential.
   *
   * Plugin-registered until chunk 11 unit 6. An exact profile is required once
   * more than one account is connected; provider-only stays valid while there
   * is exactly one, which is the compatibility the UI relies on.
   */
  "onboard.oauth.refresh": async ({ params, respond, context, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may refresh OAuth credentials."),
      );
      return;
    }
    try {
      const input = params as { provider?: unknown; profileId?: unknown; profileName?: unknown } | undefined;
      const result = await handleOnboardOAuthRefresh({
        provider: input?.provider,
        profileId: input?.profileId,
        profileName: input?.profileName,
        stateDir: resolvePlayerOneStateDir(),
        log: context.logGateway,
      });
      if (result.ok) {
        broadcastProviderAuthChanged(context);
        respond(true, { ok: true, profileId: result.profileId, expiresAt: result.expiresAt });
      } else {
        respond(false, undefined, { code: "oauth_refresh_failed", message: result.error });
      }
    } catch (error) {
      respond(false, undefined, {
        code: "oauth_refresh_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },

  /**
   * Redeem a pending sign-in: exchange the code, allocate a profile row, store
   * the credential and register it in config.
   *
   * Plugin-registered until chunk 11 unit 5. The handler shape is the
   * plugin's, including the broadcast: a successful connect tells every
   * listening UI that config changed, and a broadcast that throws is swallowed
   * because the credential is already durable -- a broken listener must not
   * turn a successful write into a reported failure the operator then retries.
   * Only `profileId` and where it landed (`outcome`) are returned; the
   * credential never crosses the wire. A reconnect that signed in as another
   * account already connected is a failure with its own code,
   * `onboard_oauth_other_account`, whose message names both accounts.
   */
  "onboard.oauth.callback": async ({ params, respond, context, client }) => {
    if (!isOwnerOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only the operator can complete a browser sign-in."),
      );
      return;
    }
    try {
      const input = params as { sessionId?: unknown; callbackUrl?: unknown; profileId?: unknown } | undefined;
      const result = await handleOnboardOAuthCallback({
        sessionId: input?.sessionId,
        callbackUrl: input?.callbackUrl,
        profileId: input?.profileId,
        stateDir: resolvePlayerOneStateDir(),
        log: context.logGateway,
      });
      // A sign-in that landed on another connected account still wrote that
      // account's credential, so listening UIs hear about it even though the
      // reconnect itself failed.
      if (result.ok || result.wroteProfileId) {
        broadcastProviderAuthChanged(context);
      }
      if (result.ok) {
        // A new sign-in to an own AI removes Player One AI, in the background (never fails this sign-in). A sign-in has
        // no stored place, so a new one is routable for chat; one signed in again was already.
        afterChatUseMayHaveStarted({ profileId: result.profileId, wasRoutableForChat: !result.created });
        respond(true, { profileId: result.profileId, outcome: result.outcome });
      } else {
        respond(false, undefined, {
          code: result.code === "other_account" ? "onboard_oauth_other_account" : "onboard_oauth_failed",
          message: result.error,
          details: { reason: result.code },
        });
      }
    } catch (error) {
      respond(false, undefined, {
        code: "onboard_oauth_error",
        message: signInThrewMessage("finish", error),
        details: { reason: "internal_error" },
      });
    }
  },

  /**
   * Begin an interactive OAuth sign-in: build the provider's authorize URL and
   * remember the PKCE verifier under a sessionId the callback will redeem.
   *
   * Plugin-registered until chunk 11 unit 4. The handler shape is the
   * plugin's -- `ok:false` becomes `onboard_oauth_failed` and a throw becomes
   * `onboard_oauth_error`, and only the three named fields are returned, never
   * the whole result, because the verifier must not leave the process.
   *
   * The CALLBACK is still plugin-registered until unit 5, so the two halves of
   * one sign-in currently run in different module graphs. They share the
   * pending-session map because it is a global singleton; see oauth-start.ts.
   */
  "onboard.oauth.start": async ({ params, respond, context, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may start OAuth sign-in."),
      );
      return;
    }
    try {
      const input = params as { provider?: unknown; profileId?: unknown } | undefined;
      const provider = typeof input?.provider === "string" ? input.provider.trim() : "";
      // No sign-in makes an account of a provider whose accounts only its own service makes (Player One Trial).
      const managed = provider ? managedAccountsConnectionProblem({ id: provider }) : undefined;
      if (managed) {
        respond(false, undefined, { code: "managed_provider", message: managed });
        return;
      }
      let deviceSignIn: Awaited<ReturnType<typeof resolveProviderDeviceSignInWithPlugin>>;
      try {
        deviceSignIn = provider ? await resolveProviderDeviceSignInWithPlugin({ provider }) : undefined;
      } catch (error) {
        const rawProfileId = typeof input?.profileId === "string" ? input.profileId.trim() : "";
        const originProfileId = rawProfileId && rawProfileId.startsWith(`${provider}:`) ? rawProfileId : undefined;
        const message = signInThrewMessage("start", error);
        recordOAuthConnectResult({
          log: context.logGateway,
          provider: provider || "unknown",
          originProfileId,
          result: oauthConnectFailure("start_failed", message),
        });
        respond(false, undefined, {
          code: "onboard_oauth_error",
          message,
          details: { reason: "start_failed" },
        });
        return;
      }
      if (deviceSignIn) {
        const rawRunId =
          client?.internal?.allowCronCreatedBy && params && typeof params === "object"
            ? (params as { agentRunId?: unknown }).agentRunId
            : undefined;
        const runId = typeof rawRunId === "string" && rawRunId.trim() ? rawRunId.trim() : undefined;
        await startProviderDeviceSignIn({
          provider,
          deviceSignIn,
          profileId: input?.profileId,
          starter: deviceSignInStarter(client, params),
          isOperator: isOwnerOperatorCaller(client),
          ...(runId ? { runId } : {}),
          respond,
          log: context.logGateway,
          onAccountChanged: () => broadcastProviderAuthChanged(context),
        });
        return;
      }
      const result = await handleOnboardOAuthStart({
        provider: input?.provider,
        profileId: input?.profileId,
        log: context.logGateway,
      });
      if (result.ok) {
        respond(true, {
          authUrl: result.authUrl,
          sessionId: result.sessionId,
          flowType: result.flowType,
        });
      } else {
        respond(false, undefined, {
          code: "onboard_oauth_failed",
          message: result.error,
          details: { reason: "start_failed" },
        });
      }
    } catch (error) {
      respond(false, undefined, {
        code: "onboard_oauth_error",
        message: signInThrewMessage("start", error),
        details: { reason: "start_failed" },
      });
    }
  },

  /**
   * Has any provider been onboarded yet, and who is signed in behind each one.
   *
   * Plugin-registered until chunk 11 unit 3. The handler shape is the
   * plugin's: a thrown read becomes an `onboard_status_error` response rather
   * than a rejected promise, because this is the first-run path and the UI
   * shows the code.
   *
   * The backfill call is the reason this handler could not move before the
   * account-identity closure did. It fills in email/plan/org for OAuth
   * providers connected before account capture existed, and it is
   * cooldown-guarded inside, so once captured (or recently attempted) it is a
   * cheap no-op rather than a provider round-trip on every status read.
   */
  "onboard.status": async ({ respond, context, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalLoopbackToolCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may inspect provider onboarding status.", {
          details: { code: "owner_only" },
        }),
      );
      return;
    }
    const startedAt = Date.now();
    try {
      // Fire-and-forget discovery nudge so opening Accounts refreshes stale router/custom
      // discovery without waiting for an unrelated agent turn; respects the 5-minute TTL
      // and single-flight dedupe inside discovery-cache.
      maybeRefreshProviderDiscovery();
      const stateDir = resolvePlayerOneStateDir();
      const result = checkOnboardStatus(stateDir);
      await backfillAccountProfiles(stateDir, result, context.logGateway);
      const elapsed = Date.now() - startedAt;
      if (elapsed > SLOW_STATUS_MS) {
        context.logGateway.warn(
          `[onboard.status] slow: ${elapsed}ms hasCredentials=${result?.hasCredentials} sources=${result?.sources?.length ?? 0}`,
        );
      }
      const restoreFields = resolvePreAccountRestoreFields({
        hasCredentials: result.hasCredentials, // secret-scan-ok: boolean readiness flag
        providers: result.providers,
        role: typeof client?.connect?.role === "string" ? client.connect.role : "",
        scopes: Array.isArray(client?.connect?.scopes) ? client.connect.scopes : [],
        deviceId: client?.connect?.device?.id,
        isAppSession: appCannotRestoreBeforeAccount(client),
        isLocalRuntimeCapability: Boolean(client?.internal?.localRuntimeCapability),
        isPlatformToken: Boolean(client?.internal?.platformToken), // secret-scan-ok: boolean connection mark
        isPlatformCaller: Boolean(client?.internal?.platformCaller),
        isLocalHostOperator: Boolean(client?.internal?.localHostOperator),
        isApiKeyCaller: Boolean(client?.internal?.apiKeyCaller),
      });
      respond(true, {
        ...withUsageMetadata(
          withReconnectEndsTrial(
            withAccountUses(withAgentUse(withLastSignInAttempts(withCatalogueAccounts(withVirtualUsagePlans(result))))),
          ),
        ),
        ...restoreFields,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      context.logGateway.error(`[onboard.status] failed after ${Date.now() - startedAt}ms: ${message}`);
      respond(false, undefined, { code: "onboard_status_error", message });
    }
  },
};
