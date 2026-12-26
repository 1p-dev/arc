/**
 * Who can bill once a provider or account is back on, as the approval card lists it (`provider-turn-on-card.ts`): one
 * account per line, its name and what makes it bill. The words are written here once; the page only lays them out.
 */
import { phraseCanBill, type BillingPhrase } from "../../canon/billing-phrase.js";
import { visibleOnCard } from "./policy/card-text.js";

export type TurnOnAfterConnectBillingEntry = {
  profileId: string;
  accountName: string;
  phrase: BillingPhrase;
  automaticKinds: string[];
  /** Coding harnesses whose own account list holds a valid billing yes for this account. */
  automaticHarnesses?: string[];
  pickOnlyKinds: string[];
  /** Present when a sibling account is under a timed operator disable and will activate when it expires. */
  parkedUntil?: number;
  /** Models that bill per use on an account that doesn't bill so as a whole (a plan, Flat rate, Free). */
  perUseModels?: string[];
  /** A plan known to charge for use beyond it. */
  chargesPastPlan?: true;
  /** A plan, and nothing says whether use beyond it is charged (`auth-profiles/may-bill.ts`). */
  unknownPastPlan?: true;
};

/** One line of the list: the account, and what stands after the colon. */
export type TurnOnBill = { account: string; how: string };

const MAX_NAMED_MODELS = 5;

/** "a", "a and b", "a, b and c". */
function inWords(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function modelsInWords(models: readonly string[]): string {
  const shown = models.slice(0, MAX_NAMED_MODELS).map(visibleOnCard);
  const more = models.length - shown.length;
  return inWords(more > 0 ? [...shown, `${more} more`] : shown);
}

function localDayKey(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(ms));
}

function pausedUntil(untilMs: number, nowMs: number, timeZone: string): string {
  try {
    const time = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(untilMs));
    if (localDayKey(untilMs, timeZone) === localDayKey(nowMs, timeZone)) {
      return `paused until ${time}`;
    }
    const day = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      day: "numeric",
      month: "short",
    }).format(new Date(untilMs));
    return `paused until ${day} ${time}`;
  } catch {
    return `paused until ${new Date(untilMs).toISOString()}`;
  }
}

const usesByItself = (entry: TurnOnAfterConnectBillingEntry): string[] => [
  ...entry.automaticKinds,
  ...(entry.automaticHarnesses ?? []),
];

/** What makes the account bill, before any pause. */
function howItBills(entry: TurnOnAfterConnectBillingEntry): string {
  const uses = usesByItself(entry);
  const byItself = uses.length > 0 ? `Arc uses it by itself for ${inWords(uses)}` : undefined;
  const models = entry.perUseModels?.length ? modelsInWords(entry.perUseModels) : undefined;
  if (entry.unknownPastPlan) {
    return [
      "Arc doesn't know whether it charges extra beyond your plan",
      ...(models ? [`It bills per use with ${models}`] : []),
      ...(byItself ? [byItself] : []),
    ].join(". ");
  }
  if (entry.chargesPastPlan) {
    const extra = "can charge extra beyond your plan";
    const when = byItself
      ? `${extra}. ${byItself}`
      : entry.pickOnlyKinds.length > 0
        ? `${extra}, only when you pick it`
        : extra;
    return models ? `${when}. It bills per use with ${models}` : when;
  }
  if (models) {
    return `only with ${models}${byItself ? `. ${byItself}` : ""}`;
  }
  return byItself ?? (entry.pickOnlyKinds.length > 0 ? "only when you pick it" : "bills per use");
}

/** The list, the accounts Arc uses by itself first. */
export function turnOnBills(
  entries: readonly TurnOnAfterConnectBillingEntry[],
  now: number,
  timeZone: string,
): TurnOnBill[] {
  const byItself = entries.filter((entry) => usesByItself(entry).length > 0);
  const others = entries.filter((entry) => usesByItself(entry).length === 0);
  return [...byItself, ...others].map((entry) => {
    const how = howItBills(entry);
    if (entry.parkedUntil === undefined) {
      return { account: visibleOnCard(entry.accountName), how };
    }
    const paused = pausedUntil(entry.parkedUntil, now, timeZone);
    return {
      account: visibleOnCard(entry.accountName),
      how: entry.unknownPastPlan ? `${paused}. ${how}` : `${paused}, then ${how}`,
    };
  });
}

/**
 * The same as plain text, for a chat channel and the agent: the list under its heading, one line per account.
 * `anotherCanBill`: an account of the provider that isn't listed, since it stays off, can bill.
 */
export function turnOnBillsText(bills: readonly TurnOnBill[], anotherCanBill = false): string {
  if (bills.length === 0) {
    return anotherCanBill ? "Nothing this turns on can bill per use." : "No account here can bill per use.";
  }
  const heading = bills.length === 1 ? "This can add to your bill:" : "These can add to your bill:";
  return [heading, ...bills.map((bill) => `${bill.account}: ${bill.how}`)].join("\n");
}

/** Whether `current` says of an account the card already listed that it could bill in a way the card didn't show. */
export function billsMoreWays(current: TurnOnAfterConnectBillingEntry, shown: TurnOnAfterConnectBillingEntry): boolean {
  const listed = new Set(shown.perUseModels ?? []);
  return (
    (current.perUseModels ?? []).some((model) => !listed.has(model)) ||
    (current.chargesPastPlan === true && !shown.chargesPastPlan && !phraseCanBill(shown.phrase)) ||
    (current.unknownPastPlan === true &&
      !shown.unknownPastPlan &&
      !shown.chargesPastPlan &&
      !phraseCanBill(shown.phrase))
  );
}
