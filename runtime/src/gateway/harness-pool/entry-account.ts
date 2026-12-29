/**
 * The account a routing entry names, for the harness session that runs on the entry. The account goes first. At its
 * usage limit the pool's other accounts that chat may use by itself serve, and the chat says so. When it can't be used
 * for any other reason the request stops, so no other account pays in its place.
 */

import { accountUseRefusal } from "../../agents/auth-profiles/account-use-refusal.js";
import { agentsMayUseAccount } from "../../agents/auth-profiles/agent-use.js";
import { getActiveModelCooldown, isNoLimitReason } from "../../agents/auth-profiles/model-cooldowns.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isProfileInCooldown } from "../../agents/auth-profiles/usage.js";
import { removedAccountRecordIfSingleStore } from "../../agents/routing/removed-account-refusal.js";
import {
  hasTerminalOAuthRefreshEvidence,
  isOperatorDisableActive,
  isUsageCooldownActive,
} from "../../canon/availability.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import { ProtocolRequestError } from "../protocol-proxy-errors.js";
import { keepsOneAccount } from "./one-account.js";

/** The routing entry a session is on: its model as `provider/model`, and the account it names. */
export type NamedEntry = { model: string; profileId: string };

/**
 * Whether the account rests at a usage limit, its own or one on this model. One signed out, switched off or resting
 * after a failure is not at a limit.
 */
export function accountAtLimit(
  store: AuthProfileStore,
  profileId: string,
  modelId: string | undefined,
  now: number = Date.now(),
): boolean {
  if (isUsageCooldownActive(store.usageStats?.[profileId], now)) {
    return true;
  }
  const onModel = modelId === undefined ? undefined : getActiveModelCooldown(store, profileId, modelId, now);
  return onModel !== undefined && !isNoLimitReason(onModel.reason);
}

/** Whether the account rests, by itself or on this model, for something that is no usage limit: a refusal of its sign-in, say. */
export function restsAtNoLimit(
  store: AuthProfileStore,
  profileId: string,
  modelId: string | undefined,
  now: number = Date.now(),
): boolean {
  return (
    !accountAtLimit(store, profileId, modelId, now) &&
    (isProfileInCooldown(store, profileId, now) ||
      (modelId !== undefined && getActiveModelCooldown(store, profileId, modelId, now) !== undefined))
  );
}

/** Why an entry's account can't be used, in words that fit after "it"; `mayPass`: it can be over in a moment. */
export type EntryProblem = { why: string; mayPass?: true };

/** What keeps the account from serving, but for a usage limit. Without its id: the entry is named beside it. */
export function entryProblemOf(params: {
  store: AuthProfileStore;
  profileId: string;
  /** The pool's accounts that may serve. */
  listed: readonly string[];
  modelId?: string;
  turnContext?: TurnUseContext;
  /** Only the accounts agents may use serve the turn. */
  forAgents?: boolean;
  now?: number;
}): EntryProblem {
  const { store, profileId, listed, modelId, turnContext } = params;
  const now = params.now ?? Date.now();
  if (!store.profiles[profileId]) {
    return removedAccountRecordIfSingleStore(profileId, (id) => Boolean(store.profiles[id]))
      ? { why: "was removed" }
      : { why: "is not connected in Arc" };
  }
  if (isOperatorDisableActive(store.operatorDisabled?.[profileId], now) || accountUseRefusal(store, profileId)) {
    return { why: "is switched off" };
  }
  if (turnContext && accountUseRefusal(store, profileId, turnContext)) {
    return { why: "is switched off for this kind of turn" };
  }
  if (params.forAgents && !agentsMayUseAccount(store, profileId)) {
    return { why: "is switched off for agents" };
  }
  if (hasTerminalOAuthRefreshEvidence(store.usageStats?.[profileId]?.oauthRefreshFailure)) {
    return { why: "is signed out" };
  }
  if (!listed.includes(profileId)) {
    return { why: "is not one this chat's account pool can use" };
  }
  if (modelId && getActiveModelCooldown(store, profileId, modelId, now)) {
    return { why: "was refused for this model by its router", mayPass: true };
  }
  return isProfileInCooldown(store, profileId, now)
    ? { why: "is resting after a failure", mayPass: true }
    : { why: "can't serve this model" };
}

/**
 * The request stops at an entry whose named account can't be used: no later entry is served in its place. A 403, as for
 * an account a person picked, since a client may send a 503 again by itself.
 */
export class NamedEntryStop extends ProtocolRequestError {
  constructor(entry: Pick<NamedEntry, "model">, problem?: EntryProblem) {
    super(
      403,
      `The routing entry for ${entry.model} names an account that can't be used now${problem ? `: it ${problem.why}` : ""}. Nothing was sent. ${problem?.mayPass ? "Try again in a moment. If that doesn't help, make" : "Make"} that account usable on Admin, Accounts & Pools and in this chat's account pool, or take the account out of the entry.`,
    );
  }
}

/** The stop for a request no account served: undefined with no named account, or while that one is at its limit. */
export function namedEntryStop(
  pool: {
    namedEntry?: NamedEntry;
    entryAtLimit?: (modelId?: string) => boolean;
    entryProblem?: (modelId?: string) => EntryProblem;
  },
  modelId: string | undefined,
  options?: { routerUnreachable?: boolean },
): NamedEntryStop | undefined {
  if (!pool.namedEntry || pool.entryAtLimit?.(modelId)) {
    return undefined;
  }
  const problem = options?.routerUnreachable
    ? { why: "is behind a router that can't be reached", mayPass: true as const }
    : pool.entryProblem?.(modelId);
  return new NamedEntryStop(pool.namedEntry, problem);
}

/** The model id of an entry, as the provider knows it. */
export function modelIdOfEntry(entry: Pick<NamedEntry, "model">): string {
  return entry.model.slice(entry.model.indexOf("/") + 1);
}

export type EntryHold = {
  /** The entry whose account goes first. */
  first: NamedEntry;
  /** The entry whose account the request is held to: `first`, or the next one for its model while that is at its limit. */
  entry: NamedEntry;
};

/** The named account a request goes to; undefined when the session's entry names none and the pool chooses. */
export function entryHoldOf(params: {
  /** The session's entries for the provider, in order (`entriesOfKey`). */
  entries: readonly { model: string; profileId?: string }[];
  provider: string;
  /** The model asked for, whose limit counts: the entry's own when left out. */
  modelId?: string;
  store: AuthProfileStore;
  /** At a limit the session waits for its account. */
  waits: boolean;
  /**
   * Whether the pool holds the entry's account and nothing but a rest keeps it from serving. Asked of one with a limit
   * on it: an account that can't be used stops the request there, whatever limit it still carries.
   */
  usable: (entry: NamedEntry) => boolean;
}): EntryHold | undefined {
  const named: NamedEntry[] = [];
  for (const { model, profileId } of params.entries) {
    if (!profileId) {
      break;
    }
    named.push({ model, profileId });
  }
  const [first] = named;
  if (!first) {
    return undefined;
  }
  const next =
    params.waits || keepsOneAccount(params.provider)
      ? undefined
      : named.find(
          (entry) =>
            !(
              accountAtLimit(params.store, entry.profileId, params.modelId ?? modelIdOfEntry(entry)) &&
              params.usable(entry)
            ),
        );
  return { first, entry: next ?? first };
}
