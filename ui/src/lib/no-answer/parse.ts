import { billingPhraseFromWire } from "../billingPhrase";
import {
  NO_ANSWER_BILLS,
  type NoAnswer,
  type NoAnswerAccount,
  type NoAnswerCause,
  type NoAnswerChoice,
  type NoAnswerPressed,
  type NoAnswerWay,
} from "./types";

type Wire = Record<string, unknown>;

const isRecord = (value: unknown): value is Wire => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
const time = (value: unknown): number | undefined =>
  typeof value === "number" && !Number.isNaN(new Date(value).getTime()) ? value : undefined;

/** Drops the keys without a value, so an absent fact stays absent. */
function known<T extends object>(facts: T): T {
  return Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined)) as unknown as T;
}

function httpsUrl(value: unknown): string | undefined {
  const url = text(value);
  return url && /^https:\/\/[^\s]+$/i.test(url) ? url : undefined;
}

function readAccount(value: unknown): NoAnswerAccount[] {
  if (!isRecord(value)) return [];
  return [
    known<NoAnswerAccount>({
      name: text(value.name),
      provider: text(value.provider) ?? "The provider",
      product: text(value.product),
      reason: text(value.reason) ?? "unknown",
      limit: text(value.limit),
      scope: value.scope === "model" || value.scope === "account" ? value.scope : undefined,
      resetAt: time(value.resetAt),
      retryAt: time(value.retryAt),
      setByOwner: value.setByOwner === true ? true : undefined,
      router: text(value.router),
      extensionUnknown: value.extensionUnknown === true ? true : undefined,
      profileId: text(value.profileId),
      appealUrl: httpsUrl(value.appealUrl),
    }),
  ];
}

/** A way without an account to name can't say who pays, so it is not offered. An unknown bill is read as one that bills. */
function readWay(value: unknown): NoAnswerWay | undefined {
  const account = isRecord(value) ? text(value.account) : undefined;
  if (!isRecord(value) || !account) return undefined;
  return known<NoAnswerWay>({
    name: text(value.name),
    account,
    profileId: text(value.profileId),
    provider: text(value.provider),
    bill: NO_ANSWER_BILLS.find((bill) => bill === value.bill) ?? "bills",
    billing: billingPhraseFromWire(value.billing),
  });
}

function readCause(value: unknown): NoAnswerCause | undefined {
  const reason = isRecord(value) ? text(value.reason) : undefined;
  if (!isRecord(value) || !reason) return undefined;
  return known<NoAnswerCause>({
    reason,
    provider: text(value.provider),
    product: text(value.product),
    pool: text(value.pool),
    poolId: text(value.poolId),
    poolState: value.poolState === "chat_off" || value.poolState === "gone" ? value.poolState : undefined,
    removedAt: time(value.removedAt),
    resetAt: time(value.resetAt),
    untilGiven: value.untilGiven === true ? true : undefined,
    canConnectOwnAi: value.canConnectOwnAi === true ? true : undefined,
  });
}

function readChoice(value: unknown): NoAnswerChoice | undefined {
  return value === "use" || value === "paid" || value === "again" ? value : undefined;
}

export function parsePressed(value: unknown): NoAnswerPressed | undefined {
  const choice = isRecord(value) ? readChoice(value.choice) : undefined;
  return isRecord(value) && choice
    ? known<NoAnswerPressed>({
        choice,
        name: text(value.name),
        account: text(value.account),
        runId: text(value.runId),
        notSent: value.notSent === "open" || value.notSent === "closed" ? value.notSent : undefined,
      })
    : undefined;
}

/** The runtime's `noAnswer`, or undefined when there is nothing in it that a card could say. */
export function parseNoAnswer(value: unknown): NoAnswer | undefined {
  if (!isRecord(value)) return undefined;
  const accounts = Array.isArray(value.accounts) ? value.accounts.flatMap(readAccount) : [];
  const cause = readCause(value.cause);
  if (accounts.length === 0 && !cause) return undefined;
  const model = isRecord(value.model) ? value.model : {};
  const ref = text(model.ref);
  const use = readWay(value.use);
  const paid = readWay(value.paid);
  const again = readWay(value.again);
  const offered = { use: use?.name ? use : undefined, paid: paid?.name ? paid : undefined, again };
  const dropped = (["use", "paid", "again"] as const).some((way) => isRecord(value[way]) && !offered[way]);
  return known<NoAnswer>({
    model: ref ? { ref, name: text(model.name) ?? ref } : undefined,
    accounts,
    cause,
    ...offered,
    unnamedWay: dropped ? true : undefined,
    // Not said counts as the answer that never runs a message twice, and never answers for somebody else.
    mayHaveActed: value.mayHaveActed !== false,
    ownMessage: value.ownMessage === true,
    pressed: parsePressed(value.pressed),
  });
}
