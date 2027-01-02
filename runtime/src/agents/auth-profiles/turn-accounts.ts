/**
 * The account a turn has used at each provider that allows no move between accounts (`stays-on-account.ts`). A turn can
 * come to such a provider with no account of its own, as a fallback from another provider, and go on to a second model
 * there: that one is asked on the same account. Kept for one walk over the turn's models.
 *
 * A lane starts its tasks from whatever context drained it, so a run and a compaction read this at their call and enter
 * it again inside their lane's task.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { providerKeepsOneAccount, staysOnItsAccount } from "./stays-on-account.js";
import type { AuthProfileStore } from "./types.js";

export type TurnAccounts = Map<string, string>;

const scope = resolveGlobalSingleton(
  Symbol.for("player-one.turnAccounts"),
  () => new AsyncLocalStorage<TurnAccounts | undefined>(),
);

/** Runs one walk over a turn's models, remembering its accounts. */
export function withTurnAccounts<T>(walk: () => T): T {
  return scope.run(new Map(), walk);
}

/** Enters what was read at the call, none included, so a lane's task never reads another turn's. */
export function underTurnAccounts<T>(accounts: TurnAccounts | undefined, task: () => T): T {
  return scope.run(accounts, task);
}

export function currentTurnAccounts(): TurnAccounts | undefined {
  return scope.getStore();
}

/** Notes the account a request goes out on, where its provider allows no move to another. */
export function noteTurnAccount(accounts: TurnAccounts | undefined, provider: string, profileId?: string): void {
  if (accounts && profileId && providerKeepsOneAccount(provider)) {
    accounts.set(normalizeProviderIdForAuth(provider), profileId);
  }
}

/** The account this turn is held to at the provider. Undefined when it used none there, or that one can't be used. */
export function heldTurnAccount(
  accounts: TurnAccounts | undefined,
  params: { store: AuthProfileStore; provider: string; modelId?: string },
): string | undefined {
  const profileId = accounts?.get(normalizeProviderIdForAuth(params.provider));
  return staysOnItsAccount({ ...params, profileId }) ? profileId : undefined;
}
