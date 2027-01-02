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
 *  - back to its plan: a session that fell over from a plan to an account that bills per use goes back as a turn starts,
 *    once the plan can serve, and once it has left a plan twice, only when that plan's limit has really reset. From
 *    any other account it fell over to, it never goes back by itself;
 *  - placed: a conversation with no account yet, at its first request, is given one by the account placer
 *    (`place.ts`), among its harness's own list;
 *  - picked: a chat a person named an account for goes to that account first (`picked-account.ts`), ahead of both;
 *  - held: for a provider that allows no moving between accounts, the account that first served the chat, or met its
 *    limit on the chat's request, is its whole list from then on (`one-account.ts`);
 *  - named: a session on a routing entry that names an account is held to it until its limit (`entry-account.ts`), and
 *    then stays on the account it moved to, unless that one bills per use in place of a plan;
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
 * since a key that bills reaches a harness only while it is on for chat, or with the operator's yes.
 *
 * Past 300 lines on purpose (code-shape): what the pin reads lives in its siblings (`conversation.ts`, `place.ts`,
 * `session-pin.ts`, `sticky.ts`), and what is left is one request's state that every callback below shares.
 */

import { readHarnessTurnOrigin } from "../../acp/control-plane/harness-turn-origin.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { isAccountResting } from "../../agents/auth-profiles/account-rest.js";
import { accountUseRefusal } from "../../agents/auth-profiles/account-use-refusal.js";
import { agentsMayUseAccount } from "../../agents/auth-profiles/agent-use.js";
import { resolveAuthProfileOrderForUse, virtualProfileServesModel } from "../../agents/auth-profiles/order.js";
import { accountMoveFacts, billsInPlaceOfPlan } from "../../agents/auth-profiles/plan-reset.js";
import { openPlanOf, plansPassedOver, plansToGoTo } from "../../agents/auth-profiles/return-to-plan.js";
import { storedProfileCanBillEitherWay } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isProfileInCooldown } from "../../agents/auth-profiles/usage.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { switchedOffRouterOf } from "../../agents/providers/switched-off.js";
import { isAccountPoolListUnreadable, UNREADABLE_ACCOUNT_POOL_ID } from "../../agents/routing/pools-store.js";
import { accountPoolListUnread, CHAT_PAYER_UNREAD } from "../../canon/account-pools-unreadable.js";
import { isProviderStatedUsageWindowReason } from "../../canon/availability.js";
import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { plansStartedInPlaceOf, withPlanLeft } from "../../config/sessions/account-move.js";
import { DEFAULT_ON_LIMIT, type RoutingOnLimit } from "../../config/types.model-routing.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { harnessSessionModelsOfKey } from "../../seat-keys/harness-session-registry.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import { ProtocolRequestError } from "../protocol-proxy-errors.js";
import { POOL_CHAT_OFF_NOTICE, type PoolLimit } from "./answer.js";
import { resolveApiKeyPolicy } from "./api-key-policy.js";
import { type HarnessCaller, resolveHarnessCaller } from "./caller.js";
import { harnessConversationOf, type HarnessRequestView } from "./conversation.js";
import {
  accountConsentedForHarnessPool,
  agentRowHarnessOf,
  type EffectiveHarnessPoolResult,
  harnessPoolScopeOf,
  type HarnessPoolScope,
  listedAccountsWithNoPool,
  resolveEffectiveHarnessPool,
} from "./effective-pool.js";
import {
  accountAtLimit,
  type EntryHold,
  type EntryProblem,
  entryProblemOf,
  entryHoldOf,
  modelIdOfEntry,
  type NamedEntry,
  NamedEntryStop,
  restsAtNoLimit,
} from "./entry-account.js";
import { unheldKeyTurnContext } from "./key-turn-context.js";
import { limitMovesOf } from "./limit-move.js";
import { readHarnessOnLimit } from "./limit-option.js";
import { usableListedAccounts } from "./list.js";
import {
  accountsOnCard,
  accountsWaitingForModelYes,
  askForModelYes,
  isPersonsModel,
  modelWaitsText,
} from "./model-yes.js";
import { poolStopOf, stopForReader } from "./no-account-why.js";
import { keepsOneAccount } from "./one-account.js";
import { keptForPick } from "./only-when-picked.js";
import {
  announcePickYield,
  leadingAccount,
  pickedFor,
  pickedList,
  pickExtensionStopReason,
  pickStopReason,
  turnPickOf,
} from "./picked-account.js";
import { placeHarnessAccount } from "./place.js";
import type { AccountRest } from "./resting.js";
import { samePayerAs } from "./same-payer.js";
import { clearSessionAccount, recordSessionAccount } from "./session-pin.js";
import {
  entriesOfKey,
  entryLeftAtLimitOfKey,
  personNamedAccountsOfKey,
  pinnedAccountsOfKey,
} from "./session-serving.js";
import { HarnessSettingsUnreadableError } from "./settings-fault.js";
import { firstToReturn, readPoolStanding, type PoolStanding } from "./standing.js";
import {
  admitConversation,
  entryStandInOf,
  forgetStickyAccount,
  keepPassedOverPlans,
  passedOverPlansOf,
  rememberStickyAccount,
  setEntryStandIn,
  stickyAccountOf,
} from "./sticky.js";
import { clearSessionWaiting, recordSessionWaiting } from "./waiting.js";
import {
  announceYesElsewhere,
  forgetUntoldMove,
  keepUntoldMove,
  LeftAccountStop,
  untoldMoveOf,
  yesElsewhereStopReason,
} from "./yes-elsewhere.js";

const log = createSubsystemLogger("gateway/harness-pool");
const UNREADABLE_HARNESS_POOL_ID = "__unreadable__";
/** The sticky slot of the account a chat is held to, whichever of the harness's conversations asks. */
const HELD_SLOT = "(held)";

/** What the account walk takes from the pool. */
export type PoolWalkOptions = {
  /** The account the key is on: used while it is usable. */
  preferredProfile?: string;
  /** Wait mode: the only account to try. A walk that cannot serve from it ends rather than moving on. */
  restrictTo?: string;
  /** The account a routing entry names: the only one to try until it is at its limit (`entry-account.ts`). */
  holdTo?: string;
  /** The accounts that pay as that one does, itself included (`same-payer.ts`). */
  holdWith?: readonly string[];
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
  /** An account was named with the chat's model: no other model is served in its place. */
  readonly keepsModel?: true;
  /** The routing entry the request is on, when it names an account (`entry-account.ts`). */
  readonly namedEntry?: NamedEntry;
  /** Whether that account is at its usage limit for this model, else the one asked for, and could serve but for it. */
  entryAtLimit?: (modelId?: string) => boolean;
  /** Whether nothing but a rest keeps that account from serving. */
  entryUsable?: () => boolean;
  /** Why that account can't be used. */
  entryProblem?: (modelId?: string) => EntryProblem;
  /** The request was served on the profile's next model, since that account is at its limit: the chat is told. */
  movedToModel?: (profileId: string | undefined, model: string) => void;
  /** The one account the chat may use, for a provider that allows no moving between accounts (`one-account.ts`). */
  readonly onlyAccount?: string;
  /** An account that could serve now was left out because it is used only when picked: said when none can serve. */
  readonly keptForPick?: true;
  /** Each such account is a sign-in, which the endpoint can't carry to every model (`none-serves.ts`). */
  readonly keptSignInsOnly?: true;
  /**
   * Why no account serves at all, in a person's words: what pays can't be read, or its pool is deleted, damaged, has Chat
   * off or doesn't allow the harness. Shown through `stopForReader` (`no-account-why.ts`).
   */
  readonly noAccountWhy?: string;
  /** With no pool set, the harness whose list pays, when it is another than the one the chat runs on. */
  readonly listOf?: string;
  /**
   * An account was left out because the request's model waits for the operator's yes on it (`model-yes.ts`): what to
   * answer when no other serves. `ask` puts it to them on a card first. Undefined when the request is held to an account
   * that waits for nothing (`entry-account.ts`, `one-account.ts`): a yes to another would not serve it.
   */
  readonly modelWaits?: (ask: boolean) => Promise<string | undefined>;
  /** The chat's account no longer pays (`yes-elsewhere.ts`): said when no other in its list serves, and no model stands in. */
  readonly leftAccountStop?: string;
  readonly walkOptions: PoolWalkOptions;
  /** The accounts' store the pool read, for the walk to read the same one. Absent on the inactive pool. */
  readonly store?: AuthProfileStore;
  /** A pool-bound API key's: what to add when no account answers, while a pay-per-use one of the pool is off for Chat. */
  readonly chatOffNotice?: string;
  /**
   * An account met a limit. In wait mode the session stays on it: the walk ends here, with the answer to give. So does a
   * new chat's where the provider allows no moving between accounts. `paused`: no limit, its router rests it for a while.
   */
  limitMet: (profileId: string, rest: AccountRest | undefined, why?: "paused") => PoolStay | undefined;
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
  /**
   * The model the request is served with, as resolved: every route that sends a harness's request names it. A routing
   * entry of its own says which account goes first (`entriesOfKey`), and it may wait for the operator's yes.
   */
  modelId?: string;
  /** Only a question about the accounts: nothing is placed, remembered or left. */
  asksOnly?: true;
  cfg?: PlayerOneConfig;
  /** The accounts' store; read only for a harness's key. Defaults to the instance's own. */
  store?: () => AuthProfileStore;
  caller?: HarnessCaller;
  /** What pays for a harness's chat, when the request's first check has read it (`api-key-policy.ts`): not read again. */
  effectivePool?: EffectiveHarnessPoolResult;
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
        // The pool's accounts that are on for Chat, by the one rule a key without a pool is served by.
        const { order, keptOut = [] } = resolveAuthProfileOrderForUse({
          cfg: params.cfg,
          store,
          provider: params.provider,
          poolId: policy.pool.poolId,
          routableFor: "chat",
          turnContext,
          // The walk leaves these out, or refuses the key naming the router when there is no other.
          keepSwitchedOffRouters: true,
        });
        const chatWouldHelp = keptOut.some(
          (id) =>
            listed.includes(id) &&
            storedProfileCanBillEitherWay(store, id, undefined, params.provider) &&
            !isProfileInCooldown(store, id),
        );
        return {
          ...INACTIVE,
          store,
          ...(chatWouldHelp ? { chatOffNotice: POOL_CHAT_OFF_NOTICE } : {}),
          walkOptions: {
            probeStatedRest: true,
            listed: listed.filter((id) => order.includes(id)),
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
    const turn = turnPickOf(caller.sessionKey, readHarnessTurnOrigin(caller.sessionKey).runId, caller.picked);
    const picked = pickedFor(turn, provider);
    // The person's pick is the chat's own; the accounts its routing profile names are for a chat without one.
    const pinnedAccounts = picked ? undefined : pinnedAccountsOfKey(caller.keyId, provider);
    const onLimit = readHarnessOnLimit(caller.harness, cfg, harnessSessionModelsOfKey(caller.keyId)?.profile);
    const waits = onLimit === "wait";
    const personNamed = personNamedAccountsOfKey(caller.keyId);
    let hold: EntryHold | undefined;
    let entryAccount: string | undefined;
    let listed: string[] | undefined;
    let boundPoolId: string | undefined;
    let kept: true | undefined;
    let keptSignInsOnly: true | undefined;
    let waiting: string[] = [];
    let waitingOn: ((model: { provider: string; modelId: string }) => string[]) | undefined;
    let yesElsewhere: readonly string[] | undefined;
    let noAccountWhy: string | undefined;
    let listOf: string | undefined;
    if (caller.harness) {
      const scope = harnessPoolScopeOf(caller);
      const { harness } = caller;
      const read = {
        harness,
        ...(caller.ordinaryAgentHarnessSession ? { ordinaryAgentHarnessSession: true as const } : {}),
        scope,
        store,
        cfg,
        ownChat,
        turnContext,
        personNamed,
        ...(params.effectivePool ? { effectivePool: params.effectivePool } : {}),
      };
      const model = params.modelId ? { provider, modelId: params.modelId } : undefined;
      const judged = model && !isPersonsModel(caller, model) ? { modelId: model.modelId } : {};
      // An entry a person wrote may name an account used only when picked; one an agent wrote may not.
      const pickOf = (account: string | undefined) =>
        picked ?? (account && personNamed.includes(account) ? account : undefined);
      const bindingFor = (account?: string) =>
        readHarnessListedAndPool({
          ...read,
          provider,
          pinnedAccounts,
          picked: pickOf(account),
          ...judged,
          ...(params.modelId ? { askedModelId: params.modelId } : {}),
        });
      waitingOn = (other) => {
        const found = readHarnessListedAndPool({
          ...read,
          ...other,
          pinnedAccounts: pinnedAccountsOfKey(caller.keyId, other.provider),
          picked: undefined,
        });
        return found.unreadable ? [] : (found.waiting ?? []);
      };
      if (!picked && !pinnedAccounts) {
        hold = entryHoldOf({
          entries: entriesOfKey(caller.keyId, provider, params.modelId),
          ...(params.modelId ? { modelId: params.modelId } : {}),
          provider,
          store,
          waits,
          usable: ({ profileId }) => {
            const binding = bindingFor(profileId);
            return !binding.unreadable && restsAtMost({ store, provider, cfg, listed: binding.listed, profileId });
          },
        });
        entryAccount = hold?.entry.profileId;
      }
      const resolvedBinding = bindingFor(entryAccount);
      if (resolvedBinding.unreadable) {
        return {
          ...INACTIVE,
          caller,
          store,
          noAccountWhy: resolvedBinding.words,
          walkOptions: {
            probeStatedRest: false,
            listed: [],
            poolId: resolvedBinding.poolId ?? UNREADABLE_HARNESS_POOL_ID,
          },
        };
      }
      if (picked && resolvedBinding.holdsPicked === false) {
        const stop = new ProtocolRequestError(403, pickStopReason(store, picked));
        const { why } = resolvedBinding;
        // Of a pool that is gone or can't be read, no other account can be named either.
        throw why ? stopForReader({ error: stop, pool: { caller, noAccountWhy: why }, ...(cfg ? { cfg } : {}) }) : stop;
      }
      const goesFirst = picked ?? entryAccount;
      const extensionStop = goesFirst ? pickExtensionStopReason(store, goesFirst, cfg) : undefined;
      if (extensionStop) {
        throw hold && !picked
          ? new NamedEntryStop(hold.entry, {
              why: "needs an extension or router adapter that isn't there",
              mayPass: true,
            })
          : new ProtocolRequestError(403, extensionStop);
      }
      listed = goesFirst
        ? pickedList({ store, provider, ...(cfg ? { cfg } : {}), listed: resolvedBinding.listed, picked: goesFirst })
        : resolvedBinding.listed;
      boundPoolId = resolvedBinding.poolId;
      noAccountWhy = resolvedBinding.why;
      listOf = resolvedBinding.listOf;
      waiting = resolvedBinding.waiting ?? [];
      // Held to a named account, another one kept for a pick is not why none serves.
      keptSignInsOnly = resolvedBinding.keptSignInsOnly;
      kept = !entryAccount || keptForPick(store, entryAccount) ? resolvedBinding.keptForPick : undefined;
      // With an account named, by a person or an entry, the one the row was on before is not what the chat is told of.
      yesElsewhere = goesFirst ? undefined : resolvedBinding.yesElsewhere;
    }
    /** What to remember of a session on an entry's account, once `served` has answered it. */
    const entryStandInAfter = (served: string, named: string) => {
      const before = entryStandInOf(caller.sessionKey, slot);
      if (served === named) {
        return before?.plans ? { plans: before.plans } : undefined;
      }
      if (before?.profileId === served) {
        return before;
      }
      const model = params.modelId ? { modelId: params.modelId } : {};
      const { leftPlan } = accountMoveFacts({ store, from: before?.profileId ?? named, to: served, ...model });
      const plans = leftPlan ? withPlanLeft(before?.plans, leftPlan, Date.now()) : before?.plans;
      return { profileId: served, ...(plans ? { plans } : {}) };
    };
    const standing = (): PoolStanding | undefined => {
      try {
        return readPoolStanding({ store, provider, cfg, now: Date.now(), ...(listed ? { listed } : {}) });
      } catch (error) {
        log.warn(`evt=harness-pool-standing-unread provider=${provider} error=${String(error)}`);
        return undefined;
      }
    };
    // A non-limit refusal takes an account out of this walk. Only its standing says whether it is resting.
    const refusedHere = new Set<string>();
    // The harness's own conversation, where its definition declares where to find one: the pin is the key plus it.
    const named = caller.harness ? harnessConversationOf(caller.harness, params.request) : undefined;
    const conversation = named ? admitConversation(caller.keyId, provider, named) : undefined;
    // The account this conversation, or the chat's row, is on, when it no longer pays for want of a yes for this harness.
    const moveKey = `${caller.keyId}\u0000${provider.toLowerCase()}\u0000${conversation ?? ""}`;
    const movedFrom = [
      untoldMoveOf(moveKey),
      stickyAccountOf(caller.keyId, provider, conversation),
      caller.accounts?.[provider.toLowerCase()],
    ].find((account) => account !== undefined && yesElsewhere?.includes(account));
    if (movedFrom && !params.asksOnly) {
      // No other account may take over from the one the chat is held to, unless its entry or its models name that other.
      const staysHere =
        keepsOneAccount(provider) && entryAccount === undefined && pinnedAccounts?.includes(movedFrom) !== false;
      const noneLeft = (listed?.length === 0 && waiting.length === 0) || staysHere;
      if (noneLeft || !turn.runId) {
        throw new LeftAccountStop(yesElsewhereStopReason(store, movedFrom, noneLeft ? "none" : "untold"));
      }
      keepUntoldMove(moveKey, movedFrom);
    }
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
    let leftBefore = pinned ? caller.accountsLeft?.[key] : passedOverPlansOf(moveKey);
    let plansLeft = pinned ? caller.plansLeft?.[key] : plansStartedInPlaceOf(leftBefore, Date.now());
    const oneAccount = listed !== undefined && keepsOneAccount(provider);
    const heldAtOpen = oneAccount ? stickyAccountOf(caller.keyId, provider, HELD_SLOT) : undefined;
    // The chat's account for all the harness's conversations (a new one is no reason to move): the one named for it, else
    // the one that served it or met its limit on it. One the session's models don't name is no longer its own. Until then
    // the chat is held to none, so an account that can't answer its first request for another reason binds nobody.
    const held = oneAccount
      ? (picked ??
        entryAccount ??
        [caller.accounts?.[key], heldAtOpen].find(
          (profileId) => profileId !== undefined && (!pinnedAccounts || pinnedAccounts.includes(profileId)),
        ))
      : undefined;
    if (held) {
      listed = listed?.filter((profileId) => profileId === held);
    }
    // By entry and by the model asked for too: each of a turn's models keeps to its own account, and one that moved at
    // its limit moves no other.
    const heldSlot = hold ? `${hold.first.model}@${hold.first.profileId}\u0000${params.modelId ?? ""}` : "";
    const slot = `${key}\u0000${conversation ?? ""}\u0000${heldSlot}`;
    const first = picked ?? entryAccount;
    // The account the session moved to from its entry's, while nothing but a rest keeps the entry's from serving.
    const standInNow = hold && !waits ? entryStandInOf(caller.sessionKey, slot) : undefined;
    const movedTo = standInNow?.profileId;
    /** The plan the session may go to now from an account that bills per use, of those it left and its list's others. */
    const planFor = (
      standIn: string,
      left: readonly string[],
      plans: typeof plansLeft,
      named?: string,
    ): string | undefined => {
      const asked = { ...(cfg ? { cfg } : {}), provider, ...(params.modelId ? { modelId: params.modelId } : {}) };
      const accounts = standing()?.accounts.filter((account) => account.restingUntil === undefined) ?? [];
      const ready = plansToGoTo({
        ...asked,
        store,
        ...(boundPoolId ? { poolId: boundPoolId } : {}),
        ...(listed ? { listed } : {}),
        mayUseReserved: caller.position?.role === "manager",
        standIn,
        left,
        ...(named ? { namedByRoute: named } : {}),
      }).filter(
        (plan) =>
          accounts.some((account) => account.profileId === plan) &&
          switchedOffRouterOf(store, plan) === undefined &&
          !accountAtLimit(store, plan, params.modelId) &&
          !isAccountResting(plan, params.modelId) &&
          virtualProfileServesModel(store, plan, params.modelId),
      );
      return params.asksOnly ? undefined : openPlanOf({ ...asked, ready, plans });
    };
    const onEntry = hold;
    const canStay =
      onEntry &&
      movedTo &&
      listed &&
      restsAtMost({ store, provider, cfg, listed, profileId: onEntry.entry.profileId }) &&
      !accountAtLimit(store, movedTo, params.modelId);
    const goesTo =
      canStay && !turn.serving.has(slot)
        ? planFor(movedTo, [onEntry.first.profileId], standInNow?.plans, onEntry.first.profileId)
        : undefined;
    // The entry's own account leads by itself once it may take the session back.
    const stoodIn = canStay && goesTo !== onEntry.first.profileId ? (goesTo ?? movedTo) : undefined;
    const leading =
      first && listed
        ? leadingAccount({
            picked: first,
            serving: turn.serving.get(slot) ?? stoodIn,
            listed,
            standing: standing(),
            waits,
          })
        : undefined;
    const holdWith = hold
      ? samePayerAs({
          store,
          profileId: hold.entry.profileId,
          provider,
          ...(boundPoolId ? { poolId: boundPoolId } : {}),
        })
      : [];
    const entryAtLimit = (modelId?: string): boolean => {
      if (!hold || !listed) {
        return false;
      }
      const { profileId } = hold.entry;
      return (
        accountAtLimit(store, profileId, modelId ?? params.modelId ?? modelIdOfEntry(hold.entry)) &&
        restsAtMost({ store, provider, cfg, listed, profileId })
      );
    };
    /** The accounts whose yes would let this request be served, as it is held now. */
    const waitingHere = (): string[] =>
      waiting.filter(
        (id) => (!held || id === held) && (holdTo === undefined || holdWith.includes(id) || entryAtLimit()),
      );
    const entryUsable = () =>
      listed !== undefined &&
      holdWith.some((profileId) => restsAtMost({ store, provider, cfg, listed: listed ?? [], profileId }));
    const entryProblem = (modelId?: string): EntryProblem =>
      hold && waiting.includes(hold.entry.profileId)
        ? { why: "waits for the operator's yes to this model" }
        : entryProblemOf({
            store,
            profileId: hold?.entry.profileId ?? "",
            listed: listed ?? [],
            ...((modelId ?? params.modelId) ? { modelId: modelId ?? params.modelId } : {}),
            turnContext,
            forAgents: !ownChat,
          });
    /** Another account of the same payer serves after a refusal that is no limit, and the chat's line says no limit then. */
    const outForNoLimit = ({ model, profileId }: { model: string; profileId: string }): boolean =>
      refusedHere.has(profileId) ||
      standing()?.accounts.some((account) => account.profileId === profileId) !== true ||
      restsAtNoLimit(store, profileId, params.modelId ?? modelIdOfEntry({ model }));
    // A turn that moved to another account at the limit stays there; any other request is held to the entry's.
    // Set to wait, the session is held at the limit too.
    const holdTo =
      hold && (waits || ((leading === undefined || holdWith.includes(leading)) && !entryAtLimit()))
        ? entryAccount
        : undefined;
    const lead = leading ?? holdTo;
    let sticky =
      lead ??
      stickyAccountOf(caller.keyId, provider, conversation) ??
      pinned ??
      // Placed for another conversation of a chat still to be served: requests in flight together ask one account.
      (oneAccount && !held ? stickyAccountOf(caller.keyId, provider) : undefined);
    // On an account that bills per use in place of its plan: back to the plan at a turn's first request, never within
    // one, since what one account encrypts another can't read. Not for a model that waits for a yes on that account: it
    // moves no chat.
    if (sticky && !waiting.includes(sticky) && !lead && !held && turn.runId && !turn.serving.has(slot)) {
      sticky = planFor(sticky, leftBefore ?? [], plansLeft) ?? sticky;
    }
    // The session's own account, switched off for this kind of turn (unattended, from outside): this request does not
    // use it, and it stays the session's, so its next turn of another kind is back on it (T-1206). Nothing is placed in
    // its stead: the walk takes the next account the list offers, for this request only.
    const stickyOffForTurn = sticky !== undefined && accountUseRefusal(store, sticky, turnContext) !== undefined;
    // Nor does it use the session's account for a model that waits for the operator's yes there: the session stays on
    // it for its other models.
    const stickyWaits = sticky !== undefined && waiting.includes(sticky);
    if (stickyOffForTurn || stickyWaits) {
      sticky = undefined;
    }
    // A chat with an account named for it has a line of its own for a move.
    const limitMoves =
      caller.harness && listed && !picked && !hold
        ? limitMovesOf({
            ...(cfg ? { cfg } : {}),
            store,
            sessionKey: caller.sessionKey,
            provider,
            ...(params.modelId ? { modelId: params.modelId } : {}),
            moveKey,
            ...(sticky ? { startedOn: sticky } : {}),
            listed,
          })
        : undefined;
    // The row's newest pin is another provider's: the session is back on this one, and the row says so once.
    let otherServedLast = caller.lastServedProvider !== undefined && caller.lastServedProvider !== key;
    const tellOfMove = (profileId: string) => {
      if (movedFrom && profileId !== movedFrom) {
        announceYesElsewhere({
          ...(cfg ? { cfg } : {}),
          turn,
          sessionKey: caller.sessionKey,
          store,
          from: movedFrom,
          served: profileId,
        });
        forgetUntoldMove(moveKey);
      }
    };
    // The session is on this account: the key keeps it in memory, and the row says so when it changed.
    const stayOn = (profileId: string) => {
      tellOfMove(profileId);
      if (oneAccount) {
        const heldNow = stickyAccountOf(caller.keyId, provider, HELD_SLOT);
        if (!held && heldNow !== undefined && heldNow !== heldAtOpen && heldNow !== profileId) {
          // Another request of the chat was served first, on another account: that one is the chat's.
          return;
        }
        rememberStickyAccount(caller.keyId, provider, profileId, HELD_SLOT);
      }
      rememberStickyAccount(caller.keyId, provider, profileId, conversation);
      if (recordsRow() && (pinned !== profileId || rowConversation !== conversation || otherServedLast)) {
        otherServedLast = false;
        const from = sticky && sticky !== profileId ? sticky : pinned;
        const facts =
          from && from !== profileId
            ? accountMoveFacts({ store, from, to: profileId, ...(params.modelId ? { modelId: params.modelId } : {}) })
            : undefined;
        pinned = profileId;
        rowConversation = conversation;
        void recordSessionAccount({
          sessionKey: caller.sessionKey,
          provider,
          profileId,
          ...(conversation ? { conversation } : {}),
          ...(sticky && sticky !== profileId ? { fellFrom: sticky } : {}),
          ...(leftBefore ? { leftBefore } : {}),
          ...(plansLeft ? { plansBefore: plansLeft } : {}),
          ...(facts ? { facts } : {}),
        });
        keepPassedOverPlans(moveKey, undefined);
      }
    };
    // The session leaves this account: the next request is placed again.
    const leave = (profileId: string) => {
      if (held) {
        return;
      }
      forgetStickyAccount(caller.keyId, provider, conversation);
      if (oneAccount) {
        forgetStickyAccount(caller.keyId, provider);
      }
      if (recordsRow() && pinned === profileId) {
        pinned = undefined;
        void clearSessionAccount({ sessionKey: caller.sessionKey, provider, profileId });
      }
    };
    const askPassedOver = async () => {
      if (waitingOn) {
        await askForPassedOverModels({ store, caller, waitingOn });
      }
    };
    // An account that left the pool (the operator parked it, its sign-in is dead, it was removed) does not come back
    // with time: the key does not stay on it, and a waiting harness does not wait for it. A standing that cannot be
    // read says nothing of the kind: this request prefers no account, as before, and the row's record stays.
    const inPool = sticky ? standing()?.accounts.some((account) => account.profileId === sticky) : undefined;
    // Whether this conversation has an account to keep. With none, or one that left the pool, it is placed below; a
    // standing that cannot be read places nothing, as it moves nothing.
    // One held to a routing entry's account is never placed on another.
    const unplaced = holdTo === undefined && !stickyOffForTurn && !stickyWaits && (!sticky || inPool === false);
    if (sticky && inPool !== true && !lead && !params.asksOnly) {
      // The row keeps an account the chat is still to be told it left, so a request that fails first loses no line.
      if (inPool === false && sticky !== movedFrom) {
        leave(sticky);
      } else {
        forgetStickyAccount(caller.keyId, provider, conversation);
      }
      sticky = undefined;
    }
    // A conversation with no account yet is placed: once, at its first request. The placement is held in memory at
    // once, so the conversation's other requests in flight take the same account; the row is written when it serves.
    if (unplaced && listed && listed.length > 0 && !params.asksOnly) {
      const placed = placeHarnessAccount({
        store,
        provider,
        ...(cfg ? { cfg } : {}),
        // Never behind a switched-off router. The list itself keeps those accounts: a session already on one is
        // refused there, and is not moved to another payer.
        listed: listed.filter((profileId) => switchedOffRouterOf(store, profileId) === undefined),
        ...(boundPoolId ? { poolId: boundPoolId } : {}),
        now: Date.now(),
        ...(caller.position?.role ? { role: caller.position.role } : {}),
        sessionKey: caller.sessionKey,
      });
      if (placed) {
        rememberStickyAccount(caller.keyId, provider, placed, conversation);
        limitMoves?.placed(placed);
        sticky = placed;
        // Started on an account that bills per use while a plan of its list can't serve: it goes to that plan later.
        const passedOver = plansPassedOver({
          ...(cfg ? { cfg } : {}),
          store,
          provider,
          ...(params.modelId ? { modelId: params.modelId } : {}),
          ...(boundPoolId ? { poolId: boundPoolId } : {}),
          listed,
          placed,
          mayUseReserved: caller.position?.role === "manager",
        });
        keepPassedOverPlans(moveKey, passedOver);
        plansLeft = plansStartedInPlaceOf(passedOver, Date.now()) ?? plansLeft;
        leftBefore = passedOver.length > 0 ? passedOver : leftBefore;
      }
    }
    if (oneAccount && !held && sticky && !params.asksOnly) {
      rememberStickyAccount(caller.keyId, provider, sticky);
    }
    return {
      caller,
      onLimit,
      ...(turn.pick || caller.named ? { keepsModel: true as const } : {}),
      ...(held ? { onlyAccount: held } : {}),
      // Of a chat held to one account, another one kept for a pick is not why none serves.
      ...(kept && (!held || keptForPick(store, held)) ? { keptForPick: kept } : {}),
      ...(keptSignInsOnly ? { keptSignInsOnly } : {}),
      ...(noAccountWhy ? { noAccountWhy } : {}),
      ...(listOf ? { listOf } : {}),
      ...(hold ? { namedEntry: hold.entry, entryAtLimit, entryUsable, entryProblem } : {}),
      movedToModel: (profileId, model) => {
        if (hold && profileId) {
          announcePickYield({
            ...(cfg ? { cfg } : {}),
            turn,
            sessionKey: caller.sessionKey,
            store,
            picked: hold.first.profileId,
            served: profileId,
            unavailable: false,
            entryModel: hold.first.model,
            servedModel: model,
          });
        }
      },
      ...(movedFrom ? { leftAccountStop: yesElsewhereStopReason(store, movedFrom, "resting") } : {}),
      // A session that waits at a limit stays on its own account, so another one's yes is not asked for.
      ...(waiting.length > 0 && params.modelId && !(waits && sticky)
        ? {
            modelWaits: modelWaitsOf({
              store,
              caller,
              model: { provider, modelId: params.modelId },
              waiting: waitingHere,
            }),
          }
        : {}),
      store,
      walkOptions: {
        ...(sticky ? { preferredProfile: sticky } : {}),
        ...(waits && sticky ? { restrictTo: sticky } : {}),
        ...(holdTo ? { holdTo, holdWith } : {}),
        probeStatedRest: false,
        // Its list is the whole pool, in the order the operator set: a key that bills is in it only while it is on, or with their yes.
        ...(listed ? { listed } : {}),
        ...(boundPoolId ? { poolId: boundPoolId } : {}),
        turnContext,
      },
      limitMet: (profileId, rest, why) => {
        if (why !== "paused") {
          limitMoves?.met(profileId, rest);
        }
        // A limit moves no chat to another account of such a provider, not even one that nothing has served yet.
        const firstLimit =
          oneAccount && !held && why !== "paused" && !restsAtNoLimit(store, profileId, rest?.modelId ?? params.modelId);
        if (!waits && !firstLimit) {
          return undefined;
        }
        // The session stays on this account. Resting until a reset its provider stated, its next request is answered
        // without a call; resting on the runtime's inference, or not at all, the provider's own refusal is the answer.
        if (!stickyWaits) {
          stayOn(profileId);
        }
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
        // Another account serves the one model that waits, and the chat stays on its own. A chat that keeps one account
        // and has none yet is on the one that served it, whatever the model.
        const forThisModelOnly = stickyWaits && !(oneAccount && !held);
        if (forThisModelOnly) {
          tellOfMove(profileId);
        } else {
          stayOn(profileId);
          turn.serving.set(slot, profileId);
        }
        if (hold) {
          // Any other account, one of the same router or of a later entry too: its cache holds the chat now.
          setEntryStandIn(caller.sessionKey, slot, entryStandInAfter(profileId, hold.first.profileId));
        }
        if (!forThisModelOnly) {
          limitMoves?.served(profileId, turn);
        }
        await askPassedOver();
        if (picked && profileId !== picked) {
          announcePickYield({
            ...(cfg ? { cfg } : {}),
            turn,
            sessionKey: caller.sessionKey,
            store,
            picked,
            served: profileId,
            ...(boundPoolId ? { poolId: boundPoolId } : {}),
            unavailable: refusedHere.has(picked) || listed?.includes(picked) !== true,
          });
        }
        // Said when the session moves, not on every turn it stays there.
        if (hold && profileId !== hold.first.profileId && !(stoodIn && profileId === movedTo)) {
          announcePickYield({
            ...(cfg ? { cfg } : {}),
            turn,
            sessionKey: caller.sessionKey,
            store,
            picked: hold.first.profileId,
            served: profileId,
            ...(boundPoolId ? { poolId: boundPoolId } : {}),
            unavailable: outForNoLimit(hold.first),
            entryModel: hold.first.model,
            ...(billsInPlaceOfPlan(store, profileId, hold.first.profileId, params.modelId)
              ? {}
              : { stays: true as const }),
          });
        }
        const left = picked ? undefined : entryLeftAtLimitOfKey(caller.keyId);
        // path-comparison-allow: a model name, `provider/model`, and its provider, not a filesystem path
        if (left?.to.startsWith(`${key}/`)) {
          announcePickYield({
            ...(cfg ? { cfg } : {}),
            turn,
            sessionKey: caller.sessionKey,
            store,
            picked: left.from.profileId,
            served: profileId,
            unavailable: false,
            entryModel: left.from.model,
            servedModel: left.to,
            atStart: true,
          });
        }
        if (caller.waitingUntil !== undefined) {
          await clearSessionWaiting({ sessionKey: caller.sessionKey, until: caller.waitingUntil, cfg });
        }
      },
      limitAtEnd: (last, modelCall) => {
        const now = last === "other" ? undefined : standing();
        if (!now) {
          return undefined;
        }
        const heldTo = holdTo !== undefined && !entryAtLimit() ? holdTo : undefined;
        const accounts = now.accounts.filter(
          (account) =>
            !refusedHere.has(account.profileId) && (heldTo === undefined || holdWith.includes(account.profileId)),
        );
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
        await askPassedOver();
        // Only a harness session has the record. And the endpoint answers every retry the harness makes: only a
        // change of reset writes.
        if (!caller.harness || caller.waitingUntil === limit.until) {
          return;
        }
        await recordSessionWaiting({ sessionKey: caller.sessionKey, limit, now, cfg });
      },
    };
  } catch (error) {
    if (error instanceof ProtocolRequestError) {
      throw error;
    }
    log.warn(`evt=harness-pool-unopened provider=${provider} session=${caller.sessionKey} error=${String(error)}`);
    // A harness's key is never handed the plain walk, which offers keys that bill placed for chat.
    return caller.harness
      ? {
          ...INACTIVE,
          caller,
          noAccountWhy: CHAT_PAYER_UNREAD,
          walkOptions: { probeStatedRest: false, listed: [] },
        }
      : INACTIVE;
  }
}

function modelWaitsOf(params: {
  store: AuthProfileStore;
  caller: HarnessCaller;
  model: { provider: string; modelId: string };
  waiting: () => readonly string[];
}): (ask: boolean) => Promise<string | undefined> {
  const { waiting, ...rest } = params;
  return async (ask) => {
    const profileIds = waiting();
    if (profileIds.length === 0) {
      return undefined;
    }
    return ask
      ? await askForModelYes({ ...rest, profileIds })
      : modelWaitsText(params.model, accountsOnCard(params.store, profileIds, params.model.modelId));
  };
}

/** The keys whose passed-over models were asked about, each with the models. */
const askedAtStart = new Map<string, string>();

/**
 * The models ahead of the session's own that its start passed over for want of the operator's yes
 * (`served-models.ts`), asked about once, when the session's first request is served or meets a limit: its chat is
 * there by then.
 */
async function askForPassedOverModels(params: {
  store: AuthProfileStore;
  caller: HarnessCaller;
  waitingOn: (model: { provider: string; modelId: string }) => string[];
}): Promise<void> {
  const { store, caller, waitingOn } = params;
  const refs = harnessSessionModelsOfKey(caller.keyId)?.waitForYes ?? [];
  const slot = refs.join(" ");
  if (!slot || askedAtStart.get(caller.keyId) === slot) {
    return;
  }
  askedAtStart.set(caller.keyId, slot);
  pruneMapToMaxSize(askedAtStart, 512);
  try {
    for (const ref of refs) {
      const slash = ref.indexOf("/");
      const model = { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
      const profileIds = waitingOn(model);
      if (profileIds.length > 0) {
        await askForModelYes({ store, caller, model, profileIds });
      }
    }
  } catch (error) {
    // The request has its answer: a card that could not be raised never costs it that.
    log.warn(`evt=harness-model-yes-not-asked session=${caller.sessionKey} error=${String(error)}`);
  }
}

/** Whether the pool lists the account and nothing but a rest keeps it from serving; no when that can't be read. */
function restsAtMost(params: {
  store: AuthProfileStore;
  provider: string;
  cfg: PlayerOneConfig | undefined;
  listed: readonly string[];
  profileId: string;
}): boolean {
  const { profileId, ...read } = params;
  if (!read.listed.includes(profileId)) {
    return false;
  }
  try {
    return readPoolStanding({ ...read, now: Date.now() }).accounts.some((account) => account.profileId === profileId);
  } catch (error) {
    log.warn(`evt=harness-pool-entry-standing-unread provider=${params.provider} error=${String(error)}`);
    return false;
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
 *   by provider, billing consent, the only-when-picked rule, and the agent-use switch.
 * - Absent binding -> legacy harness list filtered by consent (`usableListedAccounts`) and the agent-use switch;
 *   read faults fail closed rather than falling back to family-plan accounts.
 */
function readHarnessListedAndPool(params: {
  harness: string;
  ordinaryAgentHarnessSession?: true;
  scope?: HarnessPoolScope;
  store: AuthProfileStore;
  provider: string;
  cfg: PlayerOneConfig | undefined;
  ownChat: boolean;
  /** The session's current turn (`sessions/turn-use-context.ts`): an account switched off for it leaves the list. */
  turnContext: TurnUseContext;
  pinnedAccounts: readonly string[] | undefined;
  /** Of those, the ones a person named (`HarnessEndpointModels.personNamedAccounts`). */
  personNamed: readonly string[];
  /** The account a person named for the chat; `holdsPicked` says whether it is still one of the pool's. */
  picked: string | undefined;
  /** The request's model, to be judged for the operator's yes; absent for one a person picked. */
  modelId?: string;
  /** The request's model, whoever picked it. */
  askedModelId?: string;
  /** Read here when left out. */
  effectivePool?: EffectiveHarnessPoolResult;
}):
  | { unreadable: true; poolId?: string; words: string }
  | {
      unreadable: false;
      listed: string[];
      poolId?: string;
      holdsPicked?: boolean;
      keptForPick?: true;
      keptSignInsOnly?: true;
      /** Left out for want of the operator's yes to the model alone. */
      waiting?: string[];
      /** The accounts left out because their yes is for another harness (`listedAccountsWithNoPool`). */
      yesElsewhere?: string[];
      /** Why the pool lets none serve, when it is the pool as a whole (`HarnessPool.noAccountWhy`). */
      why?: string;
      /** The harness whose list was read, when it is another than `harness`. */
      listOf?: string;
    } {
  const { harness, ordinaryAgentHarnessSession, scope, store, provider, cfg, ownChat, turnContext, pinnedAccounts } =
    params;
  const holdsPicked = (members: readonly string[]) =>
    params.picked ? { holdsPicked: members.includes(params.picked) && Boolean(store.profiles[params.picked]) } : {};
  // Named by a person, for the chat or in the session's own models: used though it is used only when picked. An account
  // an agent named still holds the session to it (`pinnedAccounts`), and is left out here when only a person may pick it.
  const named = new Set([
    ...(params.picked ? [params.picked] : []),
    ...(pinnedAccounts ?? []).filter((profileId) => params.personNamed.includes(profileId)),
  ]);
  const kept: string[] = [];
  /** Asked last, so an account left out here is one no other rule of the pool keeps out. */
  const servesByItself = (profileId: string): boolean => {
    if (named.has(profileId) || !keptForPick(store, profileId)) {
      return true;
    }
    kept.push(profileId);
    return false;
  };
  /**
   * Said only of an account that could serve now: one signed out, switched off or resting is not why none does. It is
   * only for the answer's words, so a standing that cannot be read leaves it out and never the request's accounts.
   */
  const keptOut = (): { keptForPick?: true; keptSignInsOnly?: true } => {
    if (kept.length === 0) {
      return {};
    }
    try {
      const { accounts } = readPoolStanding({ store, provider, cfg, now: Date.now(), listed: kept });
      const could = accounts.filter(
        ({ profileId, restingUntil }) =>
          restingUntil === undefined && virtualProfileServesModel(store, profileId, params.askedModelId),
      );
      if (could.length === 0) {
        return {};
      }
      const hasKey = could.some(({ profileId }) => store.profiles[profileId]?.type === "api_key");
      return { keptForPick: true, ...(hasKey ? {} : { keptSignInsOnly: true as const }) };
    } catch (error) {
      log.warn(`evt=harness-pool-kept-standing-unread provider=${provider} error=${String(error)}`);
      return {};
    }
  };
  /** The accounts that may serve the request's model, and those on which it waits for the operator's yes. */
  const byModelYes = (listed: string[]): { listed: string[]; waiting?: string[] } => {
    const waiting = params.modelId
      ? accountsWaitingForModelYes(store, listed, { provider, modelId: params.modelId })
      : [];
    return waiting.length > 0 ? { listed: listed.filter((id) => !waiting.includes(id)), waiting } : { listed };
  };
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
  const effective =
    params.effectivePool ??
    resolveEffectiveHarnessPool({
      harness,
      ...(ordinaryAgentHarnessSession ? { poolHarness: "arc" } : {}),
      ...(scope ? { scope } : {}),
      store,
      ...(cfg ? { cfg } : {}),
    });
  const stop = poolStopOf(effective, {
    harness,
    ordinaryAgent: ordinaryAgentHarnessSession === true,
    ...(scope?.agentId ? { agentId: scope.agentId } : {}),
  });
  if (effective.unreadable) {
    return {
      unreadable: true,
      ...(effective.poolId ? { poolId: effective.poolId } : {}),
      words: stop?.why ?? CHAT_PAYER_UNREAD,
    };
  }
  if (effective.source !== "legacy") {
    const { pool, poolId, record } = effective;
    if (stop?.state === "damaged-setting") {
      return { unreadable: true, poolId, words: stop.why };
    }
    // Nothing of it serves, whatever is asked for.
    if (stop) {
      const keepsAccounts = stop.state === "chat-off" || stop.state === "not-allowed";
      return {
        unreadable: false,
        listed: [],
        poolId,
        why: stop.why,
        ...(keepsAccounts ? {} : holdsPicked(pool.accountOrder)),
      };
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
      if (!accountConsentedForHarnessPool({ store, profileId, record, provider })) {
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
      if (!servesByItself(profileId)) {
        continue;
      }
      listed.push(profileId);
    }
    // Damaged in part: the accounts it doesn't give may be the ones for this provider.
    const unread =
      listed.length === 0 && isAccountPoolListUnreadable(poolId) ? accountPoolListUnread(pool.name) : undefined;
    return loggedOffForTurn({
      unreadable: false as const,
      ...byModelYes(listed),
      poolId,
      ...(unread ? { why: `${unread.why} ${unread.fix}` } : {}),
      ...holdsPicked(pool.accountOrder),
      ...keptOut(),
    });
  }

  try {
    // With no pool bound, the walk serves Default's side only (D-1214): never another pool's stored entry.
    const listHarness = agentRowHarnessOf(scope?.agentId) || harness;
    const boundedLegacy = listedAccountsWithNoPool({
      harness,
      listHarness,
      ...(scope ? { scope } : {}),
      record: effective.record,
      store,
      ...(cfg ? { cfg } : {}),
    });
    const everyId = boundedLegacy.map((account) => account.profileId);
    const listed = usableListedAccounts(boundedLegacy, provider, store, everyId).filter(
      (profileId) =>
        !accountUseRefusal(store, profileId) &&
        (ownChat || agentsMayUseAccount(store, profileId)) &&
        (!pinnedAccounts || pinnedAccounts.includes(profileId)) &&
        servesTurn(profileId) &&
        servesByItself(profileId),
    );
    return loggedOffForTurn({
      unreadable: false as const,
      ...byModelYes(listed),
      ...holdsPicked(everyId),
      ...(listHarness.toLowerCase() === harness.trim().toLowerCase() ? {} : { listOf: listHarness }),
      yesElsewhere: boundedLegacy.filter((account) => account.yesElsewhere).map((account) => account.profileId),
      ...keptOut(),
    });
  } catch (error) {
    log.warn(`evt=harness-pool-list-unread harness=${harness} error=${String(error)}`);
    const words = error instanceof HarnessSettingsUnreadableError ? error.message : CHAT_PAYER_UNREAD;
    return { unreadable: true, words };
  }
}
