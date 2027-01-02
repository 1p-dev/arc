import type { AvailabilityContext } from "../canon/availability-verdict.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveSessionAccount } from "../sessions/session-account.js";
import { ensureAuthProfileStore } from "./auth-profiles.js";
import { agentsMayUseAccount } from "./auth-profiles/agent-use.js";
import { withoutAgentNamedAccount } from "./auth-profiles/drop-agent-named-account.js";
import { pinnedAccountMissingExtension } from "./auth-profiles/extension-ready.js";
import { chatAccountAt } from "./auth-profiles/kept-account.js";
import { isProfileModelInCooldown } from "./auth-profiles/model-cooldowns.js";
import { operatorRouterPick } from "./auth-profiles/operator-router-pick.js";
import { resolveAuthProfileOrder } from "./auth-profiles/order.js";
import { pickedAccountUnableToServe } from "./auth-profiles/picked-account-extension-failure.js";
import { pickedAccountToHold } from "./auth-profiles/picked-account-hold.js";
import { planOwnStopMatcher } from "./auth-profiles/plan-own-stop.js";
import { listProfilesForProvider } from "./auth-profiles/profiles.js";
import { staysOnItsAccount } from "./auth-profiles/stays-on-account.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { isProfileInCooldown } from "./auth-profiles/usage.js";
import { isVirtualAccountCredential } from "./auth-profiles/virtual-account-fields.js";
import { fixtureProviderPassesPoolFence } from "./fixture-pool-fence.js";
import { isHardPoolFenceId } from "./routing/pools-store.js";
import { removedDirectSessionPin } from "./routing/removed-account-refusal.js";

const log = createSubsystemLogger("agents/compaction-account");

export type CompactionAccountDecision =
  | {
      profileId?: string;
      /** The operator's router pick answers through the router's own connection (`CompactEmbeddedPiSessionParams`). */
      operatorPickedModel?: true;
      /** The operator's router pick is served by the router's synced accounts: the provider they belong to, and them. */
      provider?: string;
      allowedProfileIds?: readonly string[];
    }
  | { skip: "account_unavailable" };

/**
 * The account for a chat on a `<router>/<model>` the operator picked, as its turns choose it: a synced account that
 * serves the model, the one the chat is on first, else the router's own connection. With neither it is a skip, as the
 * turn is refused. It is a skip too while the account the chat is on rests and its provider allows no move to another
 * (`stays-on-account.ts`). Undefined for any other chat.
 */
function routerPickAccount(
  entry: SessionEntry,
  store: AuthProfileStore,
  params: Omit<Parameters<typeof operatorRouterPick>[1], "store"> & { personsOwnChat: boolean },
): CompactionAccountDecision | undefined {
  const pick = operatorRouterPick(entry, { ...params, store });
  if (!pick) {
    return undefined;
  }
  if (pick.by === "none") {
    return { skip: "account_unavailable" };
  }
  const mayUse = (id: string) => params.personsOwnChat || agentsMayUseAccount(store, id);
  if (pick.by === "connection") {
    // The connection can reach every account synced from it, so each of them has to allow the call.
    const behind = Object.entries(store.profiles).filter(
      ([, account]) => isVirtualAccountCredential(account) && account.via.connectionProfileId === pick.profileId,
    );
    return behind.every(([id]) => mayUse(id)) && !isProfileInCooldown(store, pick.profileId)
      ? { profileId: pick.profileId, operatorPickedModel: true }
      : { skip: "account_unavailable" };
  }
  const allowed = pick.profileIds.filter(mayUse);
  const ready = allowed.filter((id) => !isProfileInCooldown(store, id));
  const current = chatAccountAt(entry, pick.provider);
  if (
    current &&
    allowed.includes(current) &&
    (isProfileInCooldown(store, current) || isProfileModelInCooldown(store, current, params.modelId ?? "")) &&
    staysOnItsAccount({ store, profileId: current, provider: pick.provider, modelId: params.modelId })
  ) {
    return { skip: "account_unavailable" };
  }
  const profileId = current && ready.includes(current) ? current : ready[0];
  return profileId
    ? { profileId, provider: pick.provider, allowedProfileIds: allowed }
    : { skip: "account_unavailable" };
}

/**
 * The account the separate compactor runs on (`chat.compact` and `/compact`): the session's own
 * (`sessions/session-account.ts`), so a spawned session, which has no override, does not compact on whichever account
 * is first free, and `/compact` never mutates or moves a session onto a sibling account.
 *
 * Compaction never moves a session to another account by itself (plan item 7; Otto, 24 Nov 2026: agents call it too,
 * not only the operator). So an account the session only recorded (its harness pin, its last request) that is resting
 * or out of the order is a skip, `account_unavailable`, as idle compaction skips (`run/compact-only.ts`): a named
 * account would skip the order and its cooldowns (`getApiKeyForModel`), and naming none would take a sibling with the
 * whole context uncached.
 *
 * Overrides are validated against the provider's chat order (keeping a user-chosen override via `named`): on a person's
 * own chat (`personsOwnChat: true`), a stale override (gone, wrong provider, or out of order) falls back to `{}` so the
 * compactor can pick for their own turn rather than failing on a deleted profile; on an agent turn (`personsOwnChat !==
 * true`, fail-closed default), an invalid or off-for-agents override skips with `account_unavailable`.
 *
 * When compaction runs for anything other than a person's own chat (`personsOwnChat !== true`, fail-closed default),
 * each sign-in account's "Let my agents use it" switch (`agents/auth-profiles/agent-use.ts`) is enforced on every path,
 * and an unplaced session always names the first ready account in the chat order that agents may use (never `{}`, so
 * the compactor cannot read a wider list), skipping with `account_unavailable` if none is left.
 */
export function resolveCompactionAccount(params: {
  cfg: PlayerOneConfig;
  entry: SessionEntry;
  provider: string | undefined;
  modelId?: string;
  agentDir: string;
  /**
   * True only when a person asked directly in their own chat (or on an operator connection). Omitted or false enforces
   * the "Let my agents use it" switch (fail-closed).
   */
  personsOwnChat?: boolean;
  /** The account a person picked for the chat (`sessionPickedAccountId`): a thread's row doesn't hold its parent's. */
  pickedAccountId?: string;
  /** Active account pool ID (D-1203) to fence manual compaction strictly to the chat's pool. */
  poolId?: string;
  /**
   * What the turn asking for the compaction is (`sessions/turn-use-context.ts`, T-1206): an account its switches keep
   * from such a turn leaves every order here, the session's own included, so the compaction skips rather than use it.
   */
  turnContext?: AvailabilityContext;
}): CompactionAccountDecision {
  const provider = params.provider?.trim() || undefined;
  const modelId = params.modelId?.trim() || undefined;
  const personsOwnChat = params.personsOwnChat === true;
  const activePoolId = params.poolId?.trim() || undefined;
  // A fixture provider is passed over by the pool's fence (`fixture-pool-fence.ts`), as it is unfenced.
  const hasHardPoolFence = isHardPoolFenceId(activePoolId) && !fixtureProviderPassesPoolFence(provider, params.cfg);
  let held: string | undefined;
  let entry = params.entry;
  let routerPick: CompactionAccountDecision | undefined;
  try {
    const pinStore = ensureAuthProfileStore(params.agentDir);
    // As the chat's next turn reads it: an account no person named is not the chat's when only a person may pick it.
    entry = withoutAgentNamedAccount(params.entry, () => pinStore, {
      cfg: params.cfg,
      ...(modelId ? { modelId } : {}),
      ...(activePoolId ? { poolId: activePoolId } : {}),
      ...(params.turnContext ? { turnContext: params.turnContext } : {}),
    });
    if (
      removedDirectSessionPin(entry, (id) => Boolean(pinStore.profiles[id])) ||
      pinnedAccountMissingExtension(entry, pinStore) ||
      (provider &&
        pickedAccountUnableToServe({
          store: pinStore,
          pickedAccountId: params.pickedAccountId,
          provider,
          model: modelId ?? "",
          ...(activePoolId ? { poolId: activePoolId } : {}),
          config: params.cfg,
        }))
    ) {
      return { skip: "account_unavailable" };
    }
    held = pickedAccountToHold(entry, pinStore, provider, activePoolId, {
      cfg: params.cfg,
      modelId,
      ...(params.turnContext ? { turnContext: params.turnContext } : {}),
    });
    routerPick = held
      ? undefined
      : routerPickAccount(entry, pinStore, {
          cfg: params.cfg,
          provider,
          modelId,
          personsOwnChat,
          ...(activePoolId ? { poolId: activePoolId } : {}),
          ...(params.turnContext ? { turnContext: params.turnContext } : {}),
        });
  } catch {
    // Store-read errors fail closed below.
  }
  if (routerPick) {
    return routerPick;
  }
  const account = held ? { profileId: held, source: "override-user" as const } : resolveSessionAccount(entry, provider);

  if (!account) {
    if (personsOwnChat && !hasHardPoolFence) {
      return {};
    }
    if (!provider) {
      return { skip: "account_unavailable" };
    }
    try {
      const store = ensureAuthProfileStore(params.agentDir);
      const order = resolveAuthProfileOrder({
        cfg: params.cfg,
        store,
        provider,
        ...(modelId ? { modelId } : {}),
        ...(activePoolId ? { poolId: activePoolId } : {}),
        routableFor: "chat",
        ...(params.turnContext ? { turnContext: params.turnContext } : {}),
        isPastPlanStop: planOwnStopMatcher({ store, provider, cfg: params.cfg }),
      });
      const candidate = order.find(
        (profileId) =>
          (personsOwnChat || agentsMayUseAccount(store, profileId)) && !isProfileInCooldown(store, profileId),
      );
      if (candidate) {
        return { profileId: candidate };
      }
      if (hasHardPoolFence) {
        return { skip: "account_unavailable" };
      }
      // If the provider has any stored profiles (kept out of chat, off for agents, or cooling), never return {} to the
      // compactor (which could read a wider list). Only a provider with no stored accounts at all (local Ollama,
      // host-cloud Bedrock/Vertex, test harness) falls through to {} for keyless/ambient auth.
      return listProfilesForProvider(store, provider).length === 0 ? {} : { skip: "account_unavailable" };
    } catch (error) {
      log.warn(`evt=compaction_account_unread error=${error instanceof Error ? error.name : typeof error}`);
      return { skip: "account_unavailable" };
    }
  }

  if (account.source === "override-user" || account.source === "override-auto") {
    if (!provider) {
      return personsOwnChat && !hasHardPoolFence ? {} : { skip: "account_unavailable" };
    }
    try {
      const store = ensureAuthProfileStore(params.agentDir);
      // A user-chosen override may name a kept-out account (`named`), matching `resolveSessionAuthProfileOverride`;
      // an account that is gone, belongs to another provider, or is out of the chat order is invalid.
      const order = resolveAuthProfileOrder({
        cfg: params.cfg,
        store,
        provider,
        ...(modelId ? { modelId } : {}),
        ...(activePoolId ? { poolId: activePoolId } : {}),
        routableFor: "chat",
        ...(params.turnContext ? { turnContext: params.turnContext } : {}),
        ...(account.source === "override-user" ? { named: [account.profileId] } : {}),
        isPastPlanStop: planOwnStopMatcher({ store, provider, cfg: params.cfg }),
      });
      const inOrder = order.includes(account.profileId);
      if (personsOwnChat && (inOrder || !held)) {
        if (inOrder) {
          return { profileId: account.profileId };
        }
        if (hasHardPoolFence) {
          const inPoolFallback = order.find((profileId) => !isProfileInCooldown(store, profileId));
          return inPoolFallback ? { profileId: inPoolFallback } : { skip: "account_unavailable" };
        }
        return {};
      }
      return inOrder && agentsMayUseAccount(store, account.profileId)
        ? { profileId: account.profileId }
        : { skip: "account_unavailable" };
    } catch (error) {
      log.warn(`evt=compaction_account_unread error=${error instanceof Error ? error.name : typeof error}`);
      return { skip: "account_unavailable" };
    }
  }

  if (!provider) {
    return { skip: "account_unavailable" };
  }

  try {
    const store = ensureAuthProfileStore(params.agentDir);
    const order = resolveAuthProfileOrder({
      cfg: params.cfg,
      store,
      provider,
      ...(modelId ? { modelId } : {}),
      ...(activePoolId ? { poolId: activePoolId } : {}),
      routableFor: "chat",
      ...(params.turnContext ? { turnContext: params.turnContext } : {}),
    });
    const allowed = personsOwnChat || agentsMayUseAccount(store, account.profileId);
    return allowed && order.includes(account.profileId) && !isProfileInCooldown(store, account.profileId)
      ? { profileId: account.profileId }
      : { skip: "account_unavailable" };
  } catch (error) {
    log.warn(`evt=compaction_account_unread error=${error instanceof Error ? error.name : typeof error}`);
    return { skip: "account_unavailable" };
  }
}
