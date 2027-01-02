/**
 * Why an account, or no account at all, could answer: one sentence for each code of the runtime's. Passed for who pays
 * on 24 Dec 2026 (T-1224). "You" stands only where Arc's record says that the person set it.
 */

import { formatResetPhrase } from "@/lib/modelAvailability";
import type { NoAnswerAccount, NoAnswerCause } from "./types";

const LIMITS: Readonly<Record<string, string>> = { weekly: "weekly limit", five_hour: "5-hour limit", daily: "daily limit" };

/** "Sunday at 12:48", "at 16:30": the reader's own time. */
export function clock(at: number, now: number): string {
  const { prefix, timeText } = formatResetPhrase(at, now);
  return `${prefix}${timeText}`;
}

function limitLine(a: NoAnswerAccount, now: number): string {
  const which = (a.limit && LIMITS[a.limit]) || "usage limit";
  const reached = `${which}${a.scope === "model" ? " for this model" : ""} reached`;
  return a.resetAt !== undefined && a.resetAt > now ? `${reached}, back ${clock(a.resetAt, now)}.` : `${reached}.`;
}

const router = (a: { router?: string }) => a.router ?? "the router";
const own = (a: NoAnswerAccount, yes: string, no: string) => (a.setByOwner ? yes : no);

const ACCOUNT_LINES: Readonly<Record<string, (a: NoAnswerAccount) => string>> = {
  limited_no_time: (a) => `${a.provider} is limiting this account and didn't say until when.`,
  // Not "this is not your usage limit": a busy router key can look the same.
  overloaded: (a) => `${a.provider} couldn't take the message right now.`,
  too_many_requests: () => "too many requests at once on the router's key.",
  timeout: (a) => `${a.provider} didn't answer in time.`,
  router_unreachable: (a) => `Arc can't reach ${a.router ? `${a.router}, ` : ""}the router this account uses.`,
  unknown: (a) => `${a.provider} sent an error that Arc doesn't recognise.`,
  sign_in_expired: (a) => `${a.provider} doesn't accept its sign-in any more.`,
  key_refused: (a) => `${a.provider} doesn't accept this API key any more.`,
  suspended: (a) => `${a.provider} suspended this account. Signing in again won't help.`,
  no_credit: (a) => `${a.provider} reports no credit left, or a billing problem.`,
  router_key_refused: (a) =>
    a.router
      ? `${a.router}, the router this account uses, doesn't accept Arc's key.`
      : "the router this account uses doesn't accept Arc's key.",
  organization_blocked: (a) => `its organisation doesn't allow signing in with this ${a.product ?? a.provider} plan.`,
  // A router that refused the model answers for itself, not for the provider behind it.
  model_not_offered: (a) => `${a.router ?? a.provider} doesn't offer this model on this account.`,
  not_listed_by_router: (a) => `${router(a)} doesn't offer this account right now.`,
  turned_off: (a) => own(a, "you turned this account off.", "this account is turned off."),
  not_used_in_arc: (a) => own(a, "you chose not to use this account in Arc.", "this account isn't used in Arc."),
  paused_in_router: (a) => (a.router ? `paused in its router, ${a.router}.` : "paused in its router."),
  not_for_unattended: (a) =>
    own(a, "you chose not to use this account when nobody is there.", "not used for unattended work."),
  not_for_others: () => "not used for other people's work.",
  only_when_picked: () => "used for chat only when you pick it.",
  waits_for_billing_answer: () => "it can bill, so Arc waits for your OK before using it.",
  waits_for_answer: () => "Arc waits for your answer before it uses this account.",
  extension_missing: (a) =>
    a.extensionUnknown
      ? "Arc can't check whether the extension this account needs is installed."
      : "the extension this account needs isn't installed.",
};

/** What the person set, or was asked. Beside a real fault it is no news, so it is no step to lead with either. */
export const OWNERS_SETTINGS: ReadonlySet<string> = new Set([
  "turned_off",
  "not_used_in_arc",
  "paused_in_router",
  "not_for_unattended",
  "not_for_others",
  "only_when_picked",
  "waits_for_billing_answer",
  "waits_for_answer",
]);

/** Failures that may simply have passed. For these the runtime looks for a second try, not for another account. */
export const MAY_HAVE_PASSED: ReadonlySet<string> = new Set([
  "overloaded",
  "timeout",
  "unknown",
  "router_unreachable",
  "too_many_requests",
]);

/** Why this account couldn't answer. A code this build doesn't know says no more than that. */
export function accountReason(account: NoAnswerAccount, now: number): string {
  if (account.reason === "usage_limit") return limitLine(account, now);
  return ACCOUNT_LINES[account.reason]?.(account) ?? "couldn't answer.";
}

const capital = (sentence: string) => sentence.charAt(0).toUpperCase() + sentence.slice(1);

/** The same for an account without a name the person would know: a sentence of its own. */
export function unnamedAccountReason(account: NoAnswerAccount, now: number): string {
  if (account.reason === "not_listed_by_router") {
    return `${capital(router(account))} doesn't offer the account picked for this chat right now.`;
  }
  return capital(ACCOUNT_LINES[account.reason] || account.reason === "usage_limit"
    ? accountReason(account, now)
    : `the ${account.product ?? account.provider} account couldn't answer.`);
}

const removed = (at: number | undefined) =>
  at === undefined
    ? "was removed"
    : `was removed on ${new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "long" })}`;
const poolNamed = (c: NoAnswerCause) => (c.pool ? `The account pool ${c.pool}` : "This chat's account pool");

const CAUSE_LINES: Readonly<Record<string, (c: NoAnswerCause) => string>> = {
  overloaded: (c) => `${c.provider ?? "The provider"} couldn't take the message right now.`,
  timeout: (c) => `${c.provider ?? "The provider"} didn't answer in time.`,
  model_unknown: (c) => `${c.provider ?? "The provider"} doesn't offer this model.`,
  // Arc's records don't say who switched either off, so neither line says "you".
  provider_off: (c) => `${c.provider ?? "This provider"} is switched off in Arc.`,
  model_off: () => "This model is switched off in Arc.",
  not_in_pool: (c) => `${poolNamed(c)} has no ${c.product ?? c.provider ?? "matching"} account.`,
  pool_no_chat_account: (c) =>
    c.poolState === "gone"
      ? "This chat's account pool no longer exists."
      : c.poolState === "chat_off"
        ? `Chat is switched off in ${c.pool ? `the account pool ${c.pool}` : "this chat's account pool"}.`
        : `${poolNamed(c)} has no account for chat.`,
  pools_unreadable: () => "Arc can't read its account pools.",
  nothing_connected: () => "Arc needs one to answer you.",
  all_only_when_picked: () => "Arc uses your accounts or their models for chat only when you pick them.",
  all_off_in_arc: () => "Arc can't answer you until one is switched on.",
  picked_account_removed: (c) => `The account picked for this chat ${removed(c.removedAt)}.`,
  route_account_removed: (c) => `The account your routing names ${removed(c.removedAt)}.`,
};

/** Why no account was at fault. Undefined for a code this build doesn't know. */
export function causeReason(cause: NoAnswerCause): string | undefined {
  return CAUSE_LINES[cause.reason]?.(cause);
}
