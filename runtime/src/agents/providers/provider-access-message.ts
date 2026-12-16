import { type AccountUseRefusalAudience, accountUseRefusalSentence } from "../../canon/account-use.js";
import { type TurnContextInput, effectiveTurnUseContext } from "../turn-use-scope.js";
import { getKnownProvider } from "./known-providers.js";
import type { ProviderAccessReason } from "./provider-access.js";

/**
 * The one sentence for a provider whose connection cannot serve a part, for
 * an agent or an operator: what is missing and where to fix it. Every part on
 * the provider access seam (web search and the web tools, image generation,
 * media understanding) says it this way, so the words are the same wherever
 * they are read. The reason is the value a caller decides on; the sentence is
 * only shown.
 */

/** The provider's name on the Accounts page, else its id. */
export function connectionProviderName(provider: string): string {
  return getKnownProvider(provider)?.displayName ?? provider;
}

/**
 * The plain sentence for a reason the seam gave: what is missing and where to fix it. A turn refusal
 * (`not-for-others`, `not-for-unattended`) is worded for whoever reads it: the turn the call answers, its explicit
 * context `turn` joined with the run's scope (`effectiveTurnUseContext`, as the doors judge it), so an outsider is told
 * the reason only (T-1207).
 */
export function describeConnectionUnavailable(
  provider: string,
  reason: ProviderAccessReason,
  turn?: TurnContextInput,
): string {
  const name = connectionProviderName(provider);
  switch (reason) {
    case "not-connected":
      return `${name} is not connected. Connect ${name} on the Accounts page (Admin → Accounts).`;
    case "switched-off":
      return `${name} is switched off on the Accounts page. Switch it on there (Admin → Accounts).`;
    case "unavailable":
      return `${name} has no account that can serve right now. Check its accounts on the Accounts page (Admin → Accounts).`;
    case "needs-api-key":
      return `${name} is connected by a sign-in, and this needs an API key. Add an API key to ${name} on the Accounts page (Admin → Accounts).`;
    case "kept-out":
      return `${name} is used for this only when it is picked: its accounts are not used automatically for it. Switch the use on in the account's Used for panel on the Accounts page (Admin → Accounts), or pick ${name} on purpose.`;
    case "not-for-others":
      return accountUseRefusalSentence("not_for_others", name, turnAudience(turn));
    case "not-for-unattended":
      return accountUseRefusalSentence("not_for_unattended", name, turnAudience(turn));
    case "not-in-pool":
      return describeNotInPool({ provider, outside: turnAudience(turn).outside });
    case "only-when-picked":
      // An outsider is told the reason only: the picker and the Used for panel are the operator's (T-1207).
      if (turnAudience(turn).outside) {
        return "This isn't used automatically in this chat.";
      }
      return `${name}'s account for this can't serve, and its other accounts are used only when you pick them, so Arc won't fall back to them. Pick one of them, or switch the use on in its Used for panel on the Accounts page (Admin → Accounts).`;
  }
}

/**
 * The sentence for a provider the turn's account pool does not hold (`not-in-pool`): the account and the pool for the
 * turn's own person ("Brave (work) isn't in this chat's account pool, G1."), the reason only for an outsider, who is told
 * nothing of the operator's accounts or pools. With no pool name (a caller that read the reason alone) it says "this
 * chat's account pool". It never points at another pool: a call stays on its chat's own.
 */
export function describeNotInPool(params: {
  provider: string;
  /** The pool's name, as the Accounts page shows it. */
  poolName?: string;
  /** The account as a refusal names it (`accountUseSubject`); absent: the provider's name. */
  account?: string;
  /** The turn is an outsider's: the reason only. */
  outside?: boolean;
  /** The pool holds the provider's account but has this kind switched off. */
  lacksKind?: boolean;
  kind?: string;
}): string {
  if (params.outside === true) {
    return "This isn't in this chat's account pool.";
  }
  const pool = params.poolName ? `this chat's account pool, ${params.poolName}` : "this chat's account pool";
  const name = connectionProviderName(params.provider);
  if (params.lacksKind) {
    return `${params.poolName ? `This chat's account pool, ${params.poolName},` : "This chat's account pool"} has ${params.kind ?? "this use"} switched off, so ${name} is not used for it in this chat.`;
  }
  return `${params.account?.trim() || name} isn't in ${pool}. Add it to that pool on the Accounts page (Admin → Accounts); this chat does not use another pool's accounts.`;
}

/** Who reads a refusal: the turn it answers, `turn` joined with the run's scope, as the doors judge it. */
function turnAudience(turn: TurnContextInput | undefined): AccountUseRefusalAudience {
  return { outside: effectiveTurnUseContext(turn).outside };
}

/**
 * The sentence for a refusal the seam gave, as a part shows it: the seam's own when it has one (a turn refusal, worded
 * for the turn: the account and its switch for the operator, the reason only for an outsider, T-1207), else the
 * reason's sentence for the provider, worded the same way.
 */
export function describeAccessRefusal(
  refused: {
    provider: string;
    reason: ProviderAccessReason;
    message?: string;
  },
  turn?: TurnContextInput,
): string {
  return refused.message ?? describeConnectionUnavailable(refused.provider, refused.reason, turn);
}
