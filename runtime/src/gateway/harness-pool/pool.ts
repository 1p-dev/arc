/**
 * One harness request's view of its pool of accounts.
 *
 * The pool is the harness's own list of accounts (`list.ts`), with the runtime's own cooldown (`standing.ts`), read
 * for the harness the request's key names; a seat's key that is not a harness session's reads the routing system's
 * placement for chat. What this module adds is only what a harness needs on top of a chat turn's choice:
 *
 *  - sticky: the key keeps the account it is on while that account is in the pool and usable (`sticky.ts`), and the
 *    session's row records it (`session-pin.ts`), so a restart or a key renewal does not move the session. The pin is
 *    the key plus the harness's own conversation id where its definition declares one (`conversation.ts`; Claude
 *    Code's session id), else the key alone (Codex, and every harness whose id is not proven);
 *  - placed: a conversation with no account yet, at its first request, is given one by the account placer
 *    (`place.ts`), among its harness's own list;
 *  - at a limit, the option on the rule for scope `harness:<name>` (`limit-option.ts`): `fallover` walks on to the next
 *    account, `wait` stays on the account, and answers a window its provider stated with that window's reset;
 *  - when no account can serve until one returns, a clean limit answer (`answer.ts`), and the session recorded as
 *    waiting (`waiting.ts`) for the heartbeat that resumes it;
 *  - for any turn but a person's own chat, only the accounts agents may use (`agents/auth-profiles/agent-use.ts`): the
 *    delivering door refuses a turn when none is left (`harness-permissions/agent-use.ts`), so an empty list here is
 *    only a switch turned off mid-turn, answered as any pool with no account.
 *
 * A request whose key is not a harness's (an ordinary completions key) gets the inactive pool: no preference, no
 * answer of its own, the endpoint as it was. A harness's key is held to its harness's list whatever goes wrong: a list
 * that cannot be read is its family's plan accounts alone, and a pool that cannot be opened at all offers no account,
 * since a key that bills reaches a harness only with the operator's yes.
 *
 * Past 300 lines on purpose (code-shape): what the pin reads lives in its siblings (`conversation.ts`, `place.ts`,
 * `session-pin.ts`, `sticky.ts`), and what is left is one request's state that every callback below shares.
 */

import { readHarnessTurnOrigin } from "../../acp/control-plane/harness-turn-origin.js";
import { getAgentHarness } from "../../agents/agent-harness/store.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { accountUseRefusal } from "../../agents/auth-profiles/account-use-refusal.js";
import { agentsMayUseAccount } from "../../agents/auth-profiles/agent-use.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { UNREADABLE_ACCOUNT_POOL_ID } from "../../agents/routing/pools-store.js";
import { isProviderStatedUsageWindowReason } from "../../canon/availability.js";
import { harnessDefinitionOf, isHarnessId } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { DEFAULT_ON_LIMIT, type RoutingOnLimit } from "../../config/types.model-routing.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { harnessSessionModelsOfKey } from "../../seat-keys/harness-session-registry.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import { checkPoolAllowsHarness } from "./allowed-harnesses.js";
import type { PoolLimit } from "./answer.js";
import { resolveApiKeyPolicy } from "./api-key-policy.js";
import { type HarnessCaller, resolveHarnessCaller } from "./caller.js";
import { harnessConversationOf, type HarnessRequestView } from "./conversation.js";
import {
  accountConsentedForHarnessPool,
  type HarnessPoolScope,
  resolveEffectiveHarnessPool,
} from "./effective-pool.js";
import { unheldKeyTurnContext } from "./key-turn-context.js";
import { readHarnessOnLimit } from "./limit-option.js";
import { readHarnessPoolList } from "./list-store.js";
import { usableListedAccounts } from "./list.js";
import { legacyListOnDefaultSide } from "./other-pools.js";
import { placeHarnessAccount } from "./place.js";
import type { AccountRest } from "./resting.js";
import { clearSessionAccount, recordSessionAccount } from "./session-pin.js";
import { pinnedAccountsOfKey } from "./session-serving.js";
import { firstToReturn, readPoolStanding, type PoolStanding } from "./standing.js";
import { admitConversation, forgetStickyAccount, rememberStickyAccount, stickyAccountOf } from "./sticky.js";
import { clearSessionWaiting, recordSessionWaiting } from "./waiting.js";

const log = createSubsystemLogger("gateway/harness-pool");
const UNREADABLE_HARNESS_POOL_ID = "__unreadable__";

/** What the account walk takes from the pool. */
export type PoolWalkOptions = {
  /** The account the key is on: used while it is usable. */
  preferredProfile?: string;
  /** Wait mode: the only account to try. A walk that cannot serve from it ends rather than moving on. */
  restrictTo?: string;
  /**
   * Whether an account resting until a reset its provider stated may be called as the walk's one probe. A harness's is
   * not: the pool says when it returns instead. A rest the runtime only inferred is probed for any caller.
   */
  probeStatedRest: boolean;
  /** A harness session's own list: the only accounts the walk offers, in its order (`protocol-proxy-account-walk.ts`). */
  listed?: readonly string[];
  /** Bound Account Pool ID for `evaluateAvailability` candidate filtering (Mode 1 endpoint-routed harnesses). */
  poolId?: string;
  /**
   * The session's current turn, for the accounts it may use (`sessions/turn-use-context.ts`): the walk never offers
   * one its switches keep from such a turn (`accountUseRefusal`; Use in Arc, T-1206).
   */
  turnContext?: TurnUseContext;
};

/** How the pool ends a walk that found no account to serve. */
export type PoolEnd =
  /** The pool is out until one returns: the endpoint answers 429 with the reset. */
  | { limit: PoolLimit }
  /**
   * Every account still in the walk rests, so the pool would have answered with the first reset, but an account that
   * refused the request for something that is not a limit is not resting: the pool is not out, and that refusal is the
   * answer. Only this case, and only for a harness's model call: any other caller (one that names no harness, a token
   * count) keeps the pool's limit, as it had before. A passing throttle rests nothing, so the pool is not out and the
   * walk's last refusal (the throttle, which the harness rides out) stays the answer.
   */
  | { refusedReady: true };

/** What the endpoint does when a harness's account met a limit and the harness stays on it. */
export type PoolStay = {
  /** The pool's own answer, when the account rests until a reset its provider stated; otherwise the provider's refusal is relayed. */
  answer?: PoolLimit;
};

export type HarnessPool = {
  readonly caller: HarnessCaller | undefined;
  readonly onLimit: RoutingOnLimit;
  readonly walkOptions: PoolWalkOptions;
  /** The accounts' store the pool read, for the walk to read the same one. Absent on the inactive pool. */
  readonly store?: AuthProfileStore;
  /** An account met a limit. In wait mode the session stays on it: the walk ends here, with the answer to give. */
  limitMet: (profileId: string, rest: AccountRest | undefined) => PoolStay | undefined;
  /** An account refused the request for something that is not a limit and that another account may not share: the key leaves it. */
  accountRefused: (profileId: string) => void;
  /** An account served the request: the key stays on it, and a session that was waiting is running again. */
  served: (profileId: string | undefined) => Promise<void>;
  /**
   * The walk ended with no account to serve: how the pool ends it (`PoolEnd`), or undefined when the walk's own last
   * refusal is the answer. `last` is what the walk's last call came back with: `limit`, `other` (a refusal that is not
   * a limit, relayed as it is), or `none` when no account was called at all. `modelCall` is false for a token count.
   */
  limitAtEnd: (last: "limit" | "other" | "none", modelCall: boolean) => PoolEnd | undefined;
  /** The limit is being answered: the session is waiting for it. */
  announce: (limit: PoolLimit, now: number) => Promise<void>;
};

const INACTIVE: HarnessPool = {
  caller: undefined,
  onLimit: DEFAULT_ON_LIMIT,
  walkOptions: { probeStatedRest: true },
  limitMet: () => undefined,
  accountRefused: () => {},
  served: async () => {},
  limitAtEnd: () => undefined,
  announce: async () => {},
};

function limitOf(
  provider: string,
  scope: PoolLimit["scope"],
  rest: { until: number; reason?: string | undefined },
): PoolLimit {
  return { provider, scope, until: rest.until, ...(rest.reason ? { reason: rest.reason } : {}) };
}

export function openHarnessPool(params: {
  apiKeyId: string | undefined;
  provider: string;
  cfg?: PlayerOneConfig;
  /** The accounts' store; read only for a harness's key. Defaults to the instance's own. */
  store?: () => AuthProfileStore;
  caller?: HarnessCaller;
  /** The request's headers and parsed body, where its harness names its own conversation (`conversation.ts`). */
  request?: HarnessRequestView;
  /**
   * Whether the session's current turn is a person's own message in its chat; what its delivering door held for it
   * (`harness-turn-origin.ts`) when left out.
   */
  personsOwnChat?: boolean;
  /**
   * What the session's current turn is for the accounts it may use (`sessions/turn-use-context.ts`); what its
   * delivering door held for it when left out, and when no turn is held, what the key's own caller is
   * (`unheldKeyTurnContext`).
   */
  turnContext?: TurnUseContext;
}): HarnessPool {
  const caller = params.caller ?? resolveHarnessCaller(params.apiKeyId);
  if (!caller) {
    // A plain completions key with no pool binding keeps the inactive pool (plus its turnContext).
    // One bound to an account pool walks only that pool's accounts and fails closed on missing,
    // chat-disabled, or unreadable pools — never falling through to Default Pool or env keys.
    const keyId = params.apiKeyId?.trim();
    if (!keyId) {
      return INACTIVE;
    }
    const turnContext = params.turnContext ?? unheldKeyTurnContext(keyId);
    const policy = resolveApiKeyPolicy(keyId, { caller: null });
    if (!policy.ok) {
      return {
        ...INACTIVE,
        walkOptions: {
          probeStatedRest: false,
          listed: [],
          poolId: UNREADABLE_ACCOUNT_POOL_ID,
          turnContext,
        },
      };
    }
    if (!policy.isHarness && policy.pool.bound) {
      if (policy.pool.status === "unreadable") {
        return {
          ...INACTIVE,
          walkOptions: {
            probeStatedRest: false,
            listed: [],
            poolId: UNREADABLE_ACCOUNT_POOL_ID,
            turnContext,
          },
        };
      }
      if (policy.pool.status === "missing" || policy.pool.status === "chat_disabled") {
        return {
          ...INACTIVE,
          walkOptions: {
            probeStatedRest: false,
            listed: [],
            poolId: policy.pool.poolId,
            turnContext,
          },
        };
      }
      if (policy.pool.status === "unseeded_default") {
        return {
          ...INACTIVE,
          walkOptions: {
            ...INACTIVE.walkOptions,
            poolId: policy.pool.poolId,
            turnContext,
          },
        };
      }
      try {
        const store = params.store ? params.store() : ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
        const targetProvider = normalizeProviderIdForAuth(params.provider);
        const seen = new Set<string>();
        const listed: string[] = [];
        for (const profileId of policy.pool.pool.accountOrder) {
          if (seen.has(profileId)) {
            continue;
          }
          seen.add(profileId);
          const cred = store.profiles[profileId];
          if (!cred || cred.type === "machine") {
            continue;
          }
          if (normalizeProviderIdForAuth(cred.provider) !== targetProvider) {
            continue;
          }
          if (accountUseRefusal(store, profileId, turnContext) !== undefined) {
            continue;
          }
          listed.push(profileId);
        }
        return {
          ...INACTIVE,
          store,
          walkOptions: {
            probeStatedRest: true,
            listed,
            poolId: policy.pool.poolId,
            turnContext,
          },
        };
      } catch (error) {
        log.warn(`evt=api-key-pool-store-unread key=${keyId} pool=${policy.pool.poolId} error=${String(error)}`);
        return {
          ...INACTIVE,
          walkOptions: {
            probeStatedRest: false,
            listed: [],
            poolId: policy.pool.poolId,
            turnContext,
          },
        };
      }
    }
    return {
      ...INACTIVE,
      walkOptions: { ...INACTIVE.walkOptions, turnContext },
    };
  }
  const { provider, cfg } = params;
  try {
    const store = params.store ? params.store() : ensureAuthProfileStore(resolvePlayerOneCodingAgentDir());
    // A harness session's pool is its bound Account Pool (when `poolId` is configured) or its legacy harness list
    // (when no `poolId` is stored). Distinguish an absent binding from an unreadable binding: any fault reading the
    // harness binding or bound pool fails closed (`listed: []`) so payer boundaries are never bypassed.
    const heldTurn =
      params.personsOwnChat === undefined || params.turnContext === undefined
        ? readHarnessTurnOrigin(caller.sessionKey)
        : undefined;
    const ownChat = params.personsOwnChat ?? heldTurn?.personsOwnChat === true;
    const turnContext = params.turnContext ?? heldTurn?.useContext ?? unheldKeyTurnContext(caller.keyId, caller);
    const pinnedAccounts = pinnedAccountsOfKey(caller.keyId, provider);
    let listed: string[] | undefined;
    let boundPoolId: string | undefined;
    if (caller.harness) {
      const scope: HarnessPoolScope = {
        ...(caller.sessionPoolId ? { sessionPoolId: caller.sessionPoolId } : {}),
        ...(caller.sessionPoolAssignedBy ? { sessionPoolAssignedBy: caller.sessionPoolAssignedBy } : {}),
        ...(caller.sessionPoolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
        ...(caller.projectId ? { projectId: caller.projectId } : {}),
        agentId: caller.agentId?.trim() || resolveAgentIdFromSessionKey(caller.sessionKey),
      };
      const resolvedBinding = readHarnessListedAndPool({
        harness: caller.harness,
        scope,
        store,
        provider,
        cfg,
        ownChat,
        turnContext,
        pinnedAccounts,
      });
      if (resolvedBinding.unreadable) {
        return {
          ...INACTIVE,
          caller,
          store,
          walkOptions: {
            probeStatedRest: false,
            listed: [],
            poolId: resolvedBinding.poolId ?? UNREADABLE_HARNESS_POOL_ID,
          },
        };
      }
      listed = resolvedBinding.listed;
      boundPoolId = resolvedBinding.poolId;
    }
    const standing = (): PoolStanding | undefined => {
      try {
        return readPoolStanding({ store, provider, cfg, now: Date.now(), ...(listed ? { listed } : {}) });
      } catch (error) {
        log.warn(`evt=harness-pool-standing-unread provider=${provider} error=${String(error)}`);
        return undefined;
      }
    };
    const onLimit = readHarnessOnLimit(caller.harness, cfg, harnessSessionModelsOfKey(caller.keyId)?.profile);
    const waits = onLimit === "wait";
    // A non-limit refusal takes an account out of this walk. Only its standing says whether it is resting.
    const refusedHere = new Set<string>();
    // The harness's own conversation, where its definition declares where to find one: the pin is the key plus it.
    const named = caller.harness ? harnessConversationOf(caller.harness, params.request) : undefined;
    const conversation = named ? admitConversation(caller.keyId, provider, named) : undefined;
    const declares = harnessDeclaresConversation(caller.harness);
    // The key's account in memory, else the one the session's row records: a restart and a key renewal lose the
    // first, never the second (`session-pin.ts`). The row's is the conversation's when made for it, or when made for
    // none: a pin part 3 wrote before conversations is adopted by the first that comes, which writes its id onto it.
    // `pinned` is what the row says: as the request read it, then as this request last wrote it.
    const key = provider.toLowerCase();
    let rowConversation = caller.accountConversations?.[key];
    // A request that names no conversation, from a harness that names one on its others (a probe, an older build),
    // reads the session's account, and writes it only while the row holds no conversation's pin, which it would move.
    const recordsRow = () => conversation !== undefined || !declares || rowConversation === undefined;
    let pinned =
      conversation === undefined || rowConversation === undefined || rowConversation === conversation
        ? caller.accounts?.[key]
        : undefined;
    let sticky = stickyAccountOf(caller.keyId, provider, conversation) ?? pinned;
    // The session's own account, switched off for this kind of turn (unattended, from outside): this request does not
    // use it, and it stays the session's, so its next turn of another kind is back on it (T-1206). Nothing is placed in
    // its stead: the walk takes the next account the list offers, for this request only.
    const stickyOffForTurn = sticky !== undefined && accountUseRefusal(store, sticky, turnContext) !== undefined;
    if (stickyOffForTurn) {
      sticky = undefined;
    }
    // The session is on this account: the key keeps it in memory, and the row says so when it changed.
    const stayOn = (profileId: string) => {
      rememberStickyAccount(caller.keyId, provider, profileId, conversation);
      if (recordsRow() && (pinned !== profileId || rowConversation !== conversation)) {
        pinned = profileId;
        rowConversation = conversation;
        void recordSessionAccount({
          sessionKey: caller.sessionKey,
          provider,
          profileId,
          ...(conversation ? { conversation } : {}),
        });
      }
    };
    // The session leaves this account: the next request is placed again.
    const leave = (profileId: string) => {
      forgetStickyAccount(caller.keyId, provider, conversation);
      if (recordsRow() && pinned === profileId) {
        pinned = undefined;
        void clearSessionAccount({ sessionKey: caller.sessionKey, provider, profileId });
      }
    };
    // An account that left the pool (the operator parked it, its sign-in is dead, it was removed) does not come back
    // with time: the key does not stay on it, and a waiting harness does not wait for it. A standing that cannot be
    // read says nothing of the kind: this request prefers no account, as before, and the row's record stays.
    const inPool = sticky ? standing()?.accounts.some((account) => account.profileId === sticky) : undefined;
    // Whether this conversation has an account to keep. With none, or one that left the pool, it is placed below; a
    // standing that cannot be read places nothing, as it moves nothing.
    const unplaced = !stickyOffForTurn && (!sticky || inPool === false);
    if (sticky && inPool !== true) {
      if (inPool === false) {
        leave(sticky);
      } else {
        forgetStickyAccount(caller.keyId, provider, conversation);
      }
      sticky = undefined;
    }
    // A conversation with no account yet is placed: once, at its first request. The placement is held in memory at
    // once, so the conversation's other requests in flight take the same account; the row is written when it serves.
    if (unplaced && listed && listed.length > 0) {
      const placed = placeHarnessAccount({
        store,
        provider,
        ...(cfg ? { cfg } : {}),
        listed,
        ...(boundPoolId ? { poolId: boundPoolId } : {}),
        now: Date.now(),
        ...(caller.position?.role ? { role: caller.position.role } : {}),
        sessionKey: caller.sessionKey,
      });
      if (placed) {
        rememberStickyAccount(caller.keyId, provider, placed, conversation);
        sticky = placed;
      }
    }
    return {
      caller,
      onLimit,
      store,
      walkOptions: {
        ...(sticky ? { preferredProfile: sticky } : {}),
        ...(waits && sticky ? { restrictTo: sticky } : {}),
        probeStatedRest: false,
        // Its list is the whole pool, in the order the operator set: a key that bills is in it only with their yes.
        ...(listed ? { listed } : {}),
        ...(boundPoolId ? { poolId: boundPoolId } : {}),
        turnContext,
      },
      limitMet: (profileId, rest) => {
        if (!waits) {
          return undefined;
        }
        // The session stays on this account. Resting until a reset its provider stated, its next request is answered
        // without a call; resting on the runtime's inference, or not at all, the provider's own refusal is the answer.
        stayOn(profileId);
        return rest && isProviderStatedUsageWindowReason(rest.reason)
          ? { answer: limitOf(provider, "account", rest) }
          : {};
      },
      accountRefused: (profileId) => {
        refusedHere.add(profileId);
        if ((stickyAccountOf(caller.keyId, provider, conversation) ?? pinned) === profileId) {
          leave(profileId);
        }
      },
      served: async (profileId) => {
        if (!profileId) {
          return;
        }
        stayOn(profileId);
        if (caller.waitingUntil !== undefined) {
          await clearSessionWaiting({ sessionKey: caller.sessionKey, until: caller.waitingUntil, cfg });
        }
      },
      limitAtEnd: (last, modelCall) => {
        const now = last === "other" ? undefined : standing();
        if (!now) {
          return undefined;
        }
        const accounts = now.accounts.filter((account) => !refusedHere.has(account.profileId));
        const own = waits && sticky ? accounts.find((account) => account.profileId === sticky) : undefined;
        const first = firstToReturn(accounts);
        const limit = own?.restingUntil
          ? limitOf(provider, "account", { until: own.restingUntil, reason: own.reason })
          : first && limitOf(provider, "pool", first);
        if (!limit) {
          return undefined;
        }
        // A rest the runtime only inferred is a guess. With the provider's own refusal in hand, that refusal is the
        // answer: the harness rides out a throttle inside its turn, as it would have without a pool.
        if (last === "limit" && !isProviderStatedUsageWindowReason(limit.reason)) {
          return undefined;
        }
        // The one place that decides who is answered with a ready account's refusal (`PoolEnd`).
        const readyRefused =
          modelCall &&
          caller.harness !== undefined &&
          now.accounts.some((account) => refusedHere.has(account.profileId) && account.restingUntil === undefined);
        return limit.scope === "pool" && readyRefused ? { refusedReady: true } : { limit };
      },
      announce: async (limit, now) => {
        // Only a harness session has the record. And the endpoint answers every retry the harness makes: only a
        // change of reset writes.
        if (!caller.harness || caller.waitingUntil === limit.until) {
          return;
        }
        await recordSessionWaiting({ sessionKey: caller.sessionKey, limit, now, cfg });
      },
    };
  } catch (error) {
    log.warn(`evt=harness-pool-unopened provider=${provider} session=${caller.sessionKey} error=${String(error)}`);
    // A harness's key is never handed the plain walk, which offers keys that bill placed for chat.
    return caller.harness ? { ...INACTIVE, caller, walkOptions: { probeStatedRest: false, listed: [] } } : INACTIVE;
  }
}

/** Whether the harness's definition says where its requests name its own conversation (`endpoint.sessionId`). */
function harnessDeclaresConversation(harness: string | undefined): boolean {
  return (harnessDefinitionOf(harness)?.endpoint?.sessionId?.length ?? 0) > 0;
}

/**
 * Resolve a harness's ordered eligible account list and bound pool ID for `provider`.
 * Resolution order: session pool -> project pool -> agent pool -> install-wide harness binding/list (T-1210).
 * - Unreadable binding or pool read fault -> `{ unreadable: true }` (caller fails closed).
 * - Bound Account Pool (from session, project, agent, or `record.poolId`) -> membership & order come directly
 *   from the bound pool's `accountOrder` (empty if deleted/missing or `disabledKinds.chat`), filtered independently
 *   by provider, billing consent, and the agent-use switch.
 * - Absent binding -> legacy harness list filtered by consent (`usableListedAccounts`) and the agent-use switch;
 *   read faults fail closed rather than falling back to family-plan accounts.
 */
function readHarnessListedAndPool(params: {
  harness: string;
  scope?: HarnessPoolScope;
  store: AuthProfileStore;
  provider: string;
  cfg: PlayerOneConfig | undefined;
  ownChat: boolean;
  /** The session's current turn (`sessions/turn-use-context.ts`): an account switched off for it leaves the list. */
  turnContext: TurnUseContext;
  pinnedAccounts: readonly string[] | undefined;
}): { unreadable: true; poolId?: string } | { unreadable: false; listed: string[]; poolId?: string } {
  const { harness, scope, store, provider, cfg, ownChat, turnContext, pinnedAccounts } = params;
  let offForTurn = 0;
  const servesTurn = (profileId: string): boolean => {
    if (accountUseRefusal(store, profileId, turnContext) === undefined) {
      return true;
    }
    offForTurn += 1;
    return false;
  };
  const loggedOffForTurn = <T>(result: T): T => {
    if (offForTurn > 0) {
      log.info(`evt=harness-pool-account-off-for-turn harness=${harness} provider=${provider} count=${offForTurn}`);
    }
    return result;
  };
  const poolHarness = (() => {
    const agentId = scope?.agentId?.trim();
    if (!agentId || isHarnessId(agentId)) {
      return undefined;
    }
    try {
      return getAgentHarness(agentId) === undefined ? "arc" : undefined;
    } catch {
      return undefined;
    }
  })();
  const effective = resolveEffectiveHarnessPool({
    harness,
    ...(poolHarness ? { poolHarness } : {}),
    ...(scope ? { scope } : {}),
    store,
    ...(cfg ? { cfg } : {}),
  });
  if (effective.unreadable) {
    return { unreadable: true, ...(effective.poolId ? { poolId: effective.poolId } : {}) };
  }
  if (isHarnessId(harness)) {
    const allowance = checkPoolAllowsHarness(effective, harness);
    if (!allowance.ok) {
      if (allowance.code === "pool_harness_not_allowed") {
        const poolId = effective.source !== "legacy" ? effective.poolId : undefined;
        return { unreadable: false, listed: [], ...(poolId ? { poolId } : {}) };
      }
      const poolId = effective.source !== "legacy" ? effective.poolId : undefined;
      return { unreadable: true, ...(poolId ? { poolId } : {}) };
    }
  }
  if (effective.source !== "legacy") {
    const { pool, poolId, record } = effective;
    if (pool.disabledKinds?.chat === true) {
      return { unreadable: false, listed: [], poolId };
    }
    const targetProvider = normalizeProviderIdForAuth(provider);
    const seen = new Set<string>();
    const listed: string[] = [];
    for (const profileId of pool.accountOrder) {
      if (seen.has(profileId)) {
        continue;
      }
      seen.add(profileId);
      const cred = store.profiles[profileId];
      if (!cred || cred.type === "machine") {
        continue;
      }
      // An account off in Arc is never served, pinned or not (Use in Arc, T-1206).
      if (accountUseRefusal(store, profileId)) {
        continue;
      }
      if (normalizeProviderIdForAuth(cred.provider) !== targetProvider) {
        continue;
      }
      if (!accountConsentedForHarnessPool({ store, profileId, record })) {
        continue;
      }
      if (!(ownChat || agentsMayUseAccount(store, profileId))) {
        continue;
      }
      if (!servesTurn(profileId)) {
        continue;
      }
      if (pinnedAccounts && !pinnedAccounts.includes(profileId)) {
        continue;
      }
      listed.push(profileId);
    }
    return loggedOffForTurn({ unreadable: false as const, listed, poolId });
  }

  try {
    const legacyAccounts = readHarnessPoolList({
      harness,
      store,
      ...(cfg ? { cfg } : {}),
      record: effective.record ?? null,
    });
    // With no pool bound, the walk serves Default's side only (D-1214): never another pool's stored entry.
    const boundedLegacy = legacyListOnDefaultSide(legacyAccounts, effective.record);
    const listed = usableListedAccounts(boundedLegacy, provider, store).filter(
      (profileId) =>
        !accountUseRefusal(store, profileId) &&
        (ownChat || agentsMayUseAccount(store, profileId)) &&
        (!pinnedAccounts || pinnedAccounts.includes(profileId)) &&
        servesTurn(profileId),
    );
    return loggedOffForTurn({ unreadable: false as const, listed });
  } catch (error) {
    log.warn(`evt=harness-pool-list-unread harness=${harness} error=${String(error)}`);
    return { unreadable: true };
  }
}
