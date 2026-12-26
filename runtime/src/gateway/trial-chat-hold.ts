import { writePlaceInStore } from "../agents/auth-profiles/account-place.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import {
  isRoutableOwnChatAccount,
  type OwnChatContext,
  readSwitchedOffProviderIds,
} from "../agents/providers/player-one-plans-own-chat.js";
import { isPlayerOneTrialAccount } from "../canon/player-one-plans.js";

/**
 * An account somebody other than the operator connects, where chat on it would end the operator's Player One free trial
 * (`player-one-plans-own-account.ts`): the account is saved, and chat on it is stored off until the operator allows it
 * on the card that says so. Judged on the store in hand, inside the write that saves the account, so nothing sees chat
 * on in between.
 */
export type TrialChatHold = {
  /** Called on the locked store before the account is written; what it returns is called after, before the save. */
  aroundWrite: (store: AuthProfileStore) => () => void;
  /** Whether chat was stored off. */
  held: () => boolean;
};

/** Store chat off on this account where it is on now and a free trial is stored. Returns whether it did. */
export function holdChatThatEndsTrial(
  store: AuthProfileStore,
  profileId: string,
  context: OwnChatContext = { switchedOffProviders: readSwitchedOffProviderIds(), now: Date.now() },
): boolean {
  if (
    !Object.keys(store.profiles).some((id) => isPlayerOneTrialAccount(id)) ||
    !isRoutableOwnChatAccount(store, profileId, context)
  ) {
    return false;
  }
  writePlaceInStore(store, profileId, "chat", "not_routable");
  return true;
}

/**
 * The hold for a write that adds an account or gives it a new key. An account already on for chat is left on: its write
 * ends no trial. `after`: how the provider reads once the connect is done, when that differs from now.
 */
export function trialChatHold(profileId: string, after?: Partial<OwnChatContext>): TrialChatHold {
  let held = false;
  return {
    aroundWrite: (store) => {
      const now = { switchedOffProviders: readSwitchedOffProviderIds(), now: Date.now() };
      const wasOn = isRoutableOwnChatAccount(store, profileId, now);
      return () => {
        held = !wasOn && holdChatThatEndsTrial(store, profileId, { ...now, ...after });
      };
    },
    held: () => held,
  };
}
