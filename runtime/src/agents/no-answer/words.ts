/**
 * The no-answer card in plain text, for a channel without buttons and for whoever reads the entry as text: which
 * account, why, until when, and the next step as a sentence. Times are full UTC clocks, since the text is stored and
 * read again later.
 */

import { type NoAnswerAccount, type NoAnswerCard, OWNERS_SETTINGS } from "./types.js";

/** More accounts than this are counted, not named. */
const MAX_NAMED = 3;

/** Where the owner changes an account. A channel has no button that opens it. */
const ACCOUNTS_PAGE = "under Admin → Accounts & Pools";

const LIMIT_WORDS = { weekly: "weekly limit", five_hour: "5-hour limit", daily: "daily limit" } as const;

function clock(at: number, now: number): string {
  const iso = new Date(at).toISOString();
  const time = `at ${iso.slice(11, 16)} UTC`;
  return iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? time : `on ${iso.slice(0, 10)} ${time}`;
}

function limitReason(account: NoAnswerAccount, now: number): string {
  const limit = account.limit ? LIMIT_WORDS[account.limit] : "usage limit";
  const back = account.resetAt === undefined ? "" : `, back ${clock(account.resetAt, now)}`;
  return `${limit}${account.scope === "model" ? " for this model" : ""} reached${back}`;
}

function reasonWords(account: NoAnswerAccount, now: number): string {
  const { provider } = account;
  const router = account.router ?? "its router";
  switch (account.reason) {
    case "usage_limit":
      return limitReason(account, now);
    case "limited_no_time":
      return `${provider} is limiting this account and didn't say until when`;
    case "too_many_requests":
      return `${account.router ?? provider} takes no more requests at once on this key`;
    case "overloaded":
      return `${provider} couldn't take the message right now`;
    case "timeout":
      return `${provider} didn't answer in time`;
    case "router_unreachable":
      return `Arc can't reach ${router}, the router this account uses`;
    case "unknown":
      return `${provider} sent an error that Arc doesn't recognize`;
    case "sign_in_expired":
      return `its sign-in no longer works. Sign in again ${ACCOUNTS_PAGE}`;
    case "key_refused":
      return `${provider} doesn't accept this API key. Replace it ${ACCOUNTS_PAGE}`;
    case "suspended":
      return (
        `${provider} suspended this account. Signing in again won't help. ` +
        `Its owner can appeal ${account.appealUrl ? `at ${account.appealUrl}` : `with ${provider}`}`
      );
    case "no_credit":
      return `${provider} reports no credit left, or a billing problem`;
    case "router_key_refused":
      return `${router}, the router this account uses, doesn't accept Arc's key. Replace that key ${ACCOUNTS_PAGE}`;
    case "organization_blocked":
      return `its organization doesn't allow signing in with this ${account.product} plan`;
    case "model_not_offered":
      // A router that refused the model answers for itself, not for the provider behind it.
      return `${account.router ?? provider} doesn't offer this model on this account`;
    case "not_listed_by_router":
      return "its router doesn't offer this account right now";
    case "turned_off":
      return `you turned this account off. Turn it on again ${ACCOUNTS_PAGE}`;
    case "not_used_in_arc":
      return `${account.setByOwner ? "you chose not to use this account in Arc" : "not used in Arc"}. Change that ${ACCOUNTS_PAGE}`;
    case "paused_in_router":
      return `paused in its router${account.router ? `, ${account.router}` : ""}. Open the account ${ACCOUNTS_PAGE}`;
    case "not_for_unattended":
      return `not used for unattended work. Change that ${ACCOUNTS_PAGE}`;
    case "not_for_others":
      return `not used for other people's work. Change that ${ACCOUNTS_PAGE}`;
    case "only_when_picked":
      return "used for chat only when you pick it";
    case "waits_for_billing_answer":
      return `it can bill, so Arc waits for your OK before using it. Answer ${ACCOUNTS_PAGE}`;
    case "waits_for_answer":
      return `Arc waits for your answer before using it. Answer ${ACCOUNTS_PAGE}`;
    case "extension_missing":
      return account.extensionUnknown
        ? "Arc can't check whether the extension this account needs is installed"
        : "the extension this account needs isn't installed";
  }
}

function nameOf(account: NoAnswerAccount): string {
  return account.name ?? `Your ${account.product} account`;
}

/** Three accounts or more at one limit are said once. Who is back first is known only when every time is. */
function sameLimit(accounts: readonly NoAnswerAccount[], now: number): string | undefined {
  const [first] = accounts;
  const same = accounts.every(
    ({ reason, scope, product }) => reason === "usage_limit" && scope !== "model" && product === first?.product,
  );
  if (!first || accounts.length < MAX_NAMED || !same) {
    return undefined;
  }
  const timed = accounts.flatMap((account) =>
    account.resetAt === undefined ? [] : [{ account, at: account.resetAt }],
  );
  const [soonest] = timed.toSorted((x, y) => x.at - y.at);
  const back =
    soonest && timed.length === accounts.length
      ? ` ${nameOf(soonest.account)} is back first, ${clock(soonest.at, now)}.`
      : "";
  return `The ${accounts.length} ${first.product} accounts Arc may use for this chat are at their limit.${back}`;
}

type Known = {
  /** Another account would be asked first for the suggested model, so picking the model alone isn't enough. */
  anotherMayAnswer?: boolean;
  /** Accounts not known to add to a bill. */
  notKnownToBill?: ReadonlySet<string>;
};

function accountSentences(card: NoAnswerCard, now: number, notKnownToBill?: ReadonlySet<string>): string[] {
  const faults = card.accounts.filter(({ reason }) => !OWNERS_SETTINGS.has(reason));
  const shown = faults.length > 0 ? faults : card.accounts;
  // One kept for when it is picked can answer: said beside a fault too, but never of one that is known to bill.
  const kept = card.accounts.filter(
    ({ reason, profileId }) =>
      faults.length > 0 && reason === "only_when_picked" && profileId !== undefined && notKnownToBill?.has(profileId),
  );
  const alsoKept = kept.map((account) => `${nameOf(account)} can answer, but is used for chat only when you pick it.`);
  const together = sameLimit(shown, now);
  if (together) {
    return [together, ...alsoKept];
  }
  const named = shown.slice(0, MAX_NAMED).map((account) => `${nameOf(account)}: ${reasonWords(account, now)}.`);
  const more = shown.length - named.length;
  return more > 0
    ? [...named, `${more} more ${more === 1 ? "account" : "accounts"} can't answer either.`, ...alsoKept]
    : [...named, ...alsoKept];
}

function causeSentence(card: NoAnswerCard): string | undefined {
  const { cause } = card;
  const provider = cause?.provider ?? "The provider";
  switch (cause?.reason) {
    case "overloaded":
      return `${provider} couldn't take the message right now.`;
    case "timeout":
      return `${provider} didn't answer in time.`;
    case "model_unknown":
      return `${provider} doesn't offer this model.`;
    case "provider_off":
      return `${provider} is switched off in Arc.`;
    case "model_off":
      return "This model is switched off in Arc.";
    case "not_in_pool":
      return `The account pool${cause.pool ? ` ${cause.pool}` : ""} has no ${cause.product ?? provider} account.`;
    default:
      return undefined;
  }
}

function nextStep(card: NoAnswerCard, anotherMayAnswer: boolean): string | undefined {
  if (card.mayHaveActed) {
    return "Check what's already done before you try again.";
  }
  const thenSend = card.ownMessage ? ", then send your message again" : "";
  if (card.again) {
    return card.ownMessage ? "Send your message again in a moment." : undefined;
  }
  if (card.use) {
    if (anotherMayAnswer) {
      const { name, account } = card.use;
      return `${name} can answer now on ${account}. Pick it in the web app: picked here, another account may answer and bill.`;
    }
    // No account is named: a model picked in a channel doesn't hold the chat to one.
    const credits =
      card.use.bill === "plan_credits"
        ? ` Past its limit, the ${card.use.provider} plan can use credits you bought.`
        : "";
    return `${card.use.name} can answer now: pick it for this chat${thenSend}.${credits}`;
  }
  if (card.paid) {
    const { account, billing, name, provider } = card.paid;
    const bill = billing === "plan_can_cost_extra" ? "can cost extra" : "bills per use";
    const twice = card.accounts.some((other) => other.name === account && other.provider !== provider);
    return (
      `${account}${twice ? ` at ${provider}` : ""} can answer with ${name}, but it ${bill}. ` +
      `If you pick it, this chat stays on it until you choose another model.`
    );
  }
  if (!card.ownMessage) {
    return undefined;
  }
  return card.accounts.some((account) => account.resetAt !== undefined)
    ? "Send your message again after that, or pick another model."
    : "Pick another model for this chat to go on now.";
}

export function noAnswerTitle(card: NoAnswerCard): string {
  const model = card.model?.name ?? "The model";
  if (card.mayHaveActed) {
    return `${model} stopped before it finished`;
  }
  if (card.cause?.reason === "timeout" || (card.accounts.length === 1 && card.accounts[0].reason === "unknown")) {
    return `${model} didn't answer`;
  }
  return card.cause?.reason === "model_unknown" ? `${model} can't answer` : `${model} can't answer right now`;
}

export function noAnswerMessage(card: NoAnswerCard, now: number, known: Known = {}): string {
  return [
    causeSentence(card),
    ...accountSentences(card, now, known.notKnownToBill),
    nextStep(card, known.anotherMayAnswer === true),
  ]
    .filter(Boolean)
    .join(" ");
}
