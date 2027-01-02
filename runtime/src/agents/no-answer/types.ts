/**
 * What a chat's card says when no account could answer: which account, why, until when, and the next step. The web app
 * writes its sentences from these codes (`ui/src/lib/llm-error-classifier.ts` mirrors the type), so times are in the
 * reader's own time; a channel without buttons reads `words.ts`.
 */

import type { BillingPhrase } from "../../canon/billing-phrase.js";
import type { StoredProfileBill } from "../auth-profiles/may-bill.js";

/** What is known of a step's bill. `plan_credits`: past the plan's limit, use draws on credits the owner bought. */
export type NoAnswerBill = StoredProfileBill | "plan_credits";

/** Why one account can't answer with the model that was asked for. */
export type NoAnswerAccountReason =
  | "usage_limit"
  /** The provider limits the account and gave no time: `retryAt` is Arc's own next try. */
  | "limited_no_time"
  /** Too many requests at once on a router's key: no limit of the account's, and no overload. */
  | "too_many_requests"
  | "overloaded"
  | "timeout"
  | "router_unreachable"
  | "unknown"
  | "sign_in_expired"
  | "key_refused"
  | "suspended"
  | "no_credit"
  | "router_key_refused"
  | "organization_blocked"
  | "model_not_offered"
  | "not_listed_by_router"
  | "turned_off"
  | "not_used_in_arc"
  | "paused_in_router"
  | "not_for_unattended"
  | "not_for_others"
  | "only_when_picked"
  | "waits_for_billing_answer"
  /** Arc waits for the owner's answer before any use, for another reason than a bill. */
  | "waits_for_answer"
  | "extension_missing";

/** Reasons that are the owner's own settings: no news beside a real fault. */
export const OWNERS_SETTINGS: ReadonlySet<NoAnswerAccountReason> = new Set([
  "turned_off",
  "not_used_in_arc",
  "paused_in_router",
  "not_for_unattended",
  "not_for_others",
  "only_when_picked",
  "waits_for_billing_answer",
  "waits_for_answer",
]);

/** Why nothing could answer, where no single account is the reason. */
export type NoAnswerCauseReason =
  | "overloaded"
  | "timeout"
  | "model_unknown"
  | "provider_off"
  | "model_off"
  | "not_in_pool"
  | "pool_no_chat_account"
  | "pools_unreadable"
  | "nothing_connected"
  | "all_only_when_picked"
  | "all_off_in_arc"
  | "picked_account_removed"
  | "route_account_removed"
  | "trial_busy"
  | "trial_unknown"
  | "trial_ended";

/** What the person can do for one account. */
export type NoAnswerFix =
  | "sign_in"
  | "replace_key"
  | "fix_router_key"
  | "open_account"
  | "add_credit"
  | "answer_billing"
  | "appeal"
  | "wait";

export type NoAnswerAccount = {
  /** Absent when there is none the person would know. An id, in a sandboxed agent's chat. */
  name?: string;
  /** The company: "OpenAI". */
  provider: string;
  /** What the account is an account of: "ChatGPT". */
  product: string;
  reason: NoAnswerAccountReason;
  /** Which limit, when the provider's reading names it. */
  limit?: "weekly" | "five_hour" | "daily";
  /** Whether the limit is the asked model's alone or the whole account's. */
  scope?: "model" | "account";
  /** Epoch ms, only when the provider gave it. */
  resetAt?: number;
  /** Epoch ms of Arc's own next try, or of the end the owner set. Never a promise of the provider's. */
  retryAt?: number;
  /** The owner's own setting, where the record says so. */
  setByOwner?: true;
  /** The router the account is behind. */
  router?: string;
  fix?: NoAnswerFix;
  /** Where the account's owner appeals a suspension (https), when the provider named it. */
  appealUrl?: string;
  /** With `extension_missing`: Arc can't read whether the extension is installed. */
  extensionUnknown?: true;
  /** For the button that opens this account. Absent in a sandboxed agent's chat. */
  profileId?: string;
};

/** A step that asks one model on one account. Whoever runs it checks both again: the card can be hours old. */
export type NoAnswerWay = {
  /** `provider/model`. */
  ref: string;
  name: string;
  /** The account that would answer, as the card names it. */
  account: string;
  profileId: string;
  /** The company, as in `NoAnswerAccount.provider`. */
  provider: string;
  /** What was known of its bill when the card was made. */
  bill: NoAnswerBill;
  billing: BillingPhrase;
};

export type NoAnswerCause = {
  reason: NoAnswerCauseReason;
  provider?: string;
  product?: string;
  pool?: string;
  poolId?: string;
  /** With `pool_no_chat_account`: chat is switched off in the pool, or the pool no longer exists. */
  poolState?: "chat_off" | "gone";
  /** Epoch ms, when a removed account is the reason. */
  removedAt?: number;
  /** Epoch ms when the provider/router stated a busy trial's reset time; paired with `untilGiven`. */
  resetAt?: number;
  /** True only when the router really gave `resetAt` (never Arc's own fallback cooldown). */
  untilGiven?: true;
  /** True only when the viewer is the owner who may connect their own AI under Accounts. */
  canConnectOwnAi?: true;
};

/** Free-trial no-answer cards: busy, unknown, or ended. */
export const isTrialNoAnswerCause = (cause: NoAnswerCause | undefined): boolean =>
  cause?.reason === "trial_busy" || cause?.reason === "trial_unknown" || cause?.reason === "trial_ended";

export type NoAnswerCard = {
  /** The model that was asked for. */
  model?: { ref: string; name: string };
  /** In the order to show. */
  accounts: NoAnswerAccount[];
  /** Why nothing answered, where it is no single account's doing. */
  cause?: NoAnswerCause;
  /**
   * The next step the card may lead with: a model an account of this chat's own pool can serve now, never one known to
   * bill. Like `again` and `paid`, absent in a sandboxed agent's chat, where no account may be named.
   */
  use?: NoAnswerWay;
  /**
   * The same model on the same account once more, where the failure may simply have passed. Never beside `use`, which
   * takes its place when this one bills.
   */
  again?: NoAnswerWay;
  /** A way known to bill or to cost extra, only when no other can answer. Never the main button. */
  paid?: NoAnswerWay;
  /** Whether the failed turn may have done something already. "Can't tell" is true: no button runs it again. */
  mayHaveActed: boolean;
  /** Whether the failed message was the owner's own. "Can't tell" is false: no button answers it. */
  ownMessage: boolean;
};
