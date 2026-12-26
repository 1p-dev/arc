/**
 * An agent saved a new key or sign-in for a provider or account that is switched off, and Arc asks whether to turn it
 * back on: the facts of that take-on card (`turnOn`), and what the entry after the answer says came of it.
 */
export type TurnOnAsk = {
  target: "provider" | "account" | "both";
  provider: string;
  providerName: string;
  account: string;
  saved: "key" | "sign_in";
  /** The runtime's own sentences under the question. */
  body: string;
  /** Who can add to a bill, a line each. The words are the runtime's. */
  bills: TurnOnBill[];
};
export type TurnOnBill = { account: string; how: string };

const OUTCOMES = [
  "turned_on",
  "already_on",
  "on_account_still_off",
  "kept_off",
  "not_turned_on",
  "unknown",
  "expired",
  "restarted",
] as const;
export type TurnOnAskOutcome = (typeof OUTCOMES)[number];
/** `yes` and `no`: answered, and what came of it isn't told yet. */
export type TurnOnAskState = TurnOnAskOutcome | "yes" | "no";

const REASONS = ["missing", "billing_changed", "changed", "failed"] as const;
export type TurnOnAskReason = (typeof REASONS)[number];

const words = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

function readBill(value: unknown): TurnOnBill | undefined {
  const raw = record(value);
  const account = words(raw?.account);
  const how = words(raw?.how);
  return account && how ? { account, how } : undefined;
}

/**
 * The ask, or undefined when any of it is missing or can't be read. The card then shows the runtime's own sentence,
 * which says everything, so an account that can bill is never left out unseen.
 */
export function readTurnOnAsk(value: unknown): TurnOnAsk | undefined {
  const raw = record(value);
  const target = raw?.target;
  const saved = raw?.saved;
  const provider = words(raw?.provider);
  const providerName = words(raw?.providerName);
  const account = words(raw?.account);
  const body = words(raw?.body);
  if (target !== "provider" && target !== "account" && target !== "both") return undefined;
  if (saved !== "key" && saved !== "sign_in") return undefined;
  if (!provider || !providerName || !account || !body || !Array.isArray(raw?.bills)) return undefined;
  const bills = raw.bills.flatMap((entry: unknown) => readBill(entry) ?? []);
  if (bills.length !== raw.bills.length) return undefined;
  return { target, provider, providerName, account, saved, body, bills };
}

export const readTurnOnAskOutcome = (value: unknown): TurnOnAskOutcome | undefined =>
  OUTCOMES.find((known) => known === value);
export const readTurnOnAskReason = (value: unknown): TurnOnAskReason | undefined =>
  REASONS.find((known) => known === value);

/** "OpenAI", "the account Work", or both. */
function subjectOf(ask: TurnOnAsk): string {
  if (ask.target === "provider") return ask.providerName;
  const account = `the account ${ask.account}`;
  return ask.target === "both" ? `${ask.providerName} and ${account}` : account;
}

export function turnOnAskTitle(ask: TurnOnAsk): string {
  return `Turn ${subjectOf(ask)} back on?`;
}

/** The chat's line after the answer: what happened, then why or what else is so. */
export function turnOnAnsweredWords(
  ask: TurnOnAsk,
  outcome: TurnOnAskState,
  reason?: TurnOnAskReason,
): { lead: string; rest: string } {
  const both = ask.target === "both";
  const subject = subjectOf(ask);
  const Subject = ask.target === "account" ? `The account ${ask.account}` : subject;
  const saved = `The new ${ask.saved === "sign_in" ? "sign-in" : "key"} was saved.`;
  const staysOff = `${Subject} ${both ? "stay" : "stays"} off.`;
  switch (outcome) {
    case "yes":
      return { lead: "Answered:", rest: `turn ${subject} back on` };
    case "no":
      return { lead: "Answered:", rest: `keep ${subject} off` };
    case "turned_on":
      return { lead: `${Subject} ${both ? "are" : "is"} back on.`, rest: "" };
    case "already_on":
      return {
        lead: `${Subject} ${both ? "are" : "is"} on.`,
        rest: `${both ? "They were" : "It was"} turned on while this question waited.`,
      };
    case "on_account_still_off":
      return {
        lead:
          ask.target === "account"
            ? `${Subject} is no longer turned off, but it is still off under Use in Arc.`
            : `${ask.providerName} is back on, but the account ${ask.account} is still off under Use in Arc.`,
        rest: "",
      };
    case "kept_off":
      return { lead: staysOff, rest: saved };
    case "expired":
      return { lead: "Nobody answered in time, so nothing was turned on.", rest: saved };
    case "restarted":
      return { lead: "Arc restarted before you answered, so nothing was turned on.", rest: saved };
    case "unknown":
      return {
        lead: `${Subject} may be back on.`,
        rest: "Arc couldn't confirm it: check Accounts & Pools.",
      };
    case "not_turned_on":
      break;
  }
  const nothing = "so nothing was turned on.";
  switch (reason) {
    case "missing":
      return {
        lead: "Nothing was turned on.",
        rest: `${both ? `${ask.providerName} or the account ${ask.account}` : Subject} is no longer connected.`,
      };
    case "billing_changed":
      return { lead: staysOff, rest: `What can bill there changed after the question, ${nothing} ${saved}` };
    case "changed":
      return {
        lead: staysOff,
        rest: `${both ? "Their" : "Its"} settings changed after the question, ${nothing} ${saved}`,
      };
    default:
      return { lead: staysOff, rest: `${both ? "They" : "It"} couldn't be turned on. ${saved}` };
  }
}
