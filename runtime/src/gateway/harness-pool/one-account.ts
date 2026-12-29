/**
 * A provider whose terms rule out moving between accounts by itself (its catalogue's `account.noAccountRotation`, Google
 * Antigravity's) gives a harness chat one account of its pool: the one named for it, else the first that serves it or
 * meets its limit on the chat's request. From then on no other steps in. At that account's limit the chat waits for it
 * or goes on to its next model, and when the account can't be used at all the chat stops and says what to do.
 */

import { getActiveModelCooldown } from "../../agents/auth-profiles/model-cooldowns.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { harnessTakesNamedAccount } from "../../canon/harnesses/index.js";
import { providerConsumerLabel } from "../../canon/provider-account-subject.js";
import { curatedProviderAccount } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { PoolLimit } from "./answer.js";
import type { HarnessPool } from "./pool.js";
import { readPoolStanding } from "./standing.js";

export function keepsOneAccount(provider: string): boolean {
  return curatedProviderAccount(normalizeProviderIdForAuth(provider))?.noAccountRotation === true;
}

/** Until when the chat's one account rests, for every model or for this one. Undefined when a rest isn't why it can't serve. */
export function onlyAccountLimit(params: {
  pool: Pick<HarnessPool, "onlyAccount" | "store" | "walkOptions">;
  provider: string;
  modelId: string;
  cfg?: PlayerOneConfig;
  now: number;
}): PoolLimit | undefined {
  const { pool, provider, modelId, cfg, now } = params;
  const { onlyAccount, store } = pool;
  if (!onlyAccount || !store || !pool.walkOptions.listed?.includes(onlyAccount)) {
    return undefined;
  }
  const [account] = readPoolStanding({ store, provider, ...(cfg ? { cfg } : {}), now, listed: [onlyAccount] }).accounts;
  if (!account) {
    return undefined;
  }
  const model = getActiveModelCooldown(store, onlyAccount, modelId, now);
  const rests = [
    ...(account.restingUntil ? [{ until: account.restingUntil, reason: account.reason }] : []),
    ...(model ? [{ until: model.until, reason: model.reason }] : []),
  ].toSorted((a, b) => b.until - a.until);
  const [last] = rests;
  return last && { provider, scope: "account", until: last.until, ...(last.reason ? { reason: last.reason } : {}) };
}

/**
 * Why a chat whose one account can't serve stops, and the ways on. It names the provider, never the account. `mayPass`:
 * what keeps the account from serving can be over in a moment (a rest after a failure, a router out of reach).
 */
export function onlyAccountStop(provider: string, harness: string | undefined, mayPass = false): string {
  const pick = harnessTakesNamedAccount(harness)
    ? ", name another account for it (/model <provider/model>@<account>)"
    : "";
  return `This chat stays on one ${providerConsumerLabel(provider)} account, and that account can't serve this request, so nothing was sent. ${mayPass ? "Try again in a moment. If that doesn't help, check" : "Check"} on Admin, Accounts & Pools that it is on and in this chat's account pool. Or switch the chat to another model${pick}, or start a new chat.`;
}
