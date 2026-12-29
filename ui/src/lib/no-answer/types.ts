/**
 * What the runtime says about a turn that no account could answer: `modelFailure.noAnswer`. It carries facts and codes,
 * never sentences, so the page can write the times in the reader's own time (`words.ts`). The runtime's half owns the
 * names; a code this build doesn't know gets a neutral line.
 */

import type { BillingPhrase } from "@/lib/billingPhrase";

export type NoAnswerAccount = {
  /** The name the person gave it. Absent when there is none they would know. */
  name?: string;
  /** Who runs the service, as in "OpenAI doesn't offer this model". */
  provider: string;
  /** What the person has there, as in "ChatGPT". */
  product?: string;
  reason: string;
  limit?: string;
  scope?: "model" | "account";
  /** The provider said when it is back. */
  resetAt?: number;
  /** Only when Arc asks again by itself: no promise of the provider's, so it stands in Details alone. */
  retryAt?: number;
  /** Arc's record says that the person set this. Without it, no line says "you". */
  setByOwner?: boolean;
  router?: string;
  /** Arc couldn't read whether the extension is there, so the line doesn't say that it is missing. */
  extensionUnknown?: boolean;
  profileId?: string;
  appealUrl?: string;
};

/**
 * Whether a use of the account adds to a bill. "plan_credits": use past the plan draws on credits the person bought.
 * "may_bill": nothing says whether use past the plan is charged.
 */
export const NO_ANSWER_BILLS = ["bills", "plan_credits", "may_bill", "cannot_bill"] as const;
export type NoAnswerBill = (typeof NO_ANSWER_BILLS)[number];

export type NoAnswerWay = {
  /** The model's name. Absent on `again`, which keeps the model. */
  name?: string;
  account: string;
  /** What tells two accounts of one name apart. */
  profileId?: string;
  provider?: string;
  bill: NoAnswerBill;
  billing?: BillingPhrase;
};

export type NoAnswerCause = {
  reason: string;
  provider?: string;
  product?: string;
  pool?: string;
  poolId?: string;
  /** Why the pool has no account for chat, where it is not simply empty. */
  poolState?: "chat_off" | "gone";
  removedAt?: number;
  /** Epoch ms when the router stated a busy trial's reset time; used only alongside `untilGiven`. */
  resetAt?: number;
  /** True only when the provider/router really stated `resetAt` (never Arc's own fallback pause). */
  untilGiven?: boolean;
  /** True only when the viewer is the owner who may connect their own AI under Accounts. */
  canConnectOwnAi?: boolean;
};

export type NoAnswerChoice = "use" | "paid" | "again";

/** What the first accepted press on a card did: a later one gets the same answer, whatever it asked for. */
export type NoAnswerPressed = {
  choice: NoAnswerChoice;
  name?: string;
  account?: string;
  /** The run that answers the message. Absent when the press only switched the chat. */
  runId?: string;
  /**
   * It is certain that the message never went out. "open": it still waited when the run ended, and the card can be
   * pressed again. "closed": the chat had gone on. Absent: it went out, or nobody can be sure that it didn't.
   */
  notSent?: "open" | "closed";
};

export type NoAnswer = {
  model?: { ref: string; name: string };
  accounts: NoAnswerAccount[];
  /** What no single account is the reason for. It can come with accounts: a busy provider, and another account's limit. */
  cause?: NoAnswerCause;
  use?: NoAnswerWay;
  paid?: NoAnswerWay;
  again?: NoAnswerWay;
  /** The runtime sent a way that can't be offered, since it names no account. The card may not say that none was found. */
  unnamedWay?: boolean;
  /** The turn may already have done something, so nothing on the card runs it again. */
  mayHaveActed: boolean;
  /** The message that failed was the owner's own, not a contact's. */
  ownMessage: boolean;
  /** A press on this card that the runtime accepted, in this window or another. */
  pressed?: NoAnswerPressed;
};
