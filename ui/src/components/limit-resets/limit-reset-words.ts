import type { ProviderRefusal, RefusedAttempt, UnconfirmedAttempt, UsedAttempt } from "@/gateway/limitResetAttempts";
import type { LimitReset, LimitResets } from "@/gateway/limitResets";
import { usableResetCount } from "@/gateway/limitResets";
import type { ProviderUsageWindow } from "@/gateway/providerUsage";
import { formatLocalDateTime, formatLocalDayAtTime, formatTimeUntil } from "@/lib/duration";

/** Every sentence about a limit reset, so the accounts list, the account window and the confirm say the same thing. */

const NAMES = new Intl.ListFormat("en-GB", { type: "conjunction" });

const resetsWord = (count: number): string => (count === 1 ? "reset" : "resets");

/** The provider's own name for the reset, or a plain one. */
export function resetName(reset: Pick<LimitReset, "label">): string {
  return reset.label ?? "Limit reset";
}

/** "1 reset", "3 resets". */
export function resetCountWords(count: number): string {
  return `${count} ${resetsWord(count)}`;
}

/** The mark on an account's row: "1 reset ready", "1 of 3 resets ready", or "1 reset" when none can be used yet. */
export function resetMarkWords(limitResets: LimitResets): string {
  const { count } = limitResets;
  const usable = usableResetCount(limitResets);
  if (usable === 0) return resetCountWords(count);
  return usable === count ? `${resetCountWords(count)} ready` : `${usable} of ${count} resets ready`;
}

/** The service and its plan, naming the service once: some plans already start with its name, others are only a tier. */
export function serviceAndPlan(service: string, plan: string): string {
  return `${plan} `.toLowerCase().startsWith(`${service} `.toLowerCase()) ? plan : `${service} ${plan}`;
}

export function resetsAvailableWords(count: number): string {
  return `${count} ${resetsWord(count)} available`;
}

export function resetsIntro(count: number, providerName: string): string {
  return count === 1
    ? `A one-off from ${providerName} that refills this account now.`
    : `One-offs from ${providerName} that refill this account now.`;
}

/** A usage window's label inside a list: the meters' short "5h" and "Week" read as "5-hour" and "week". */
function windowInWords(label: string): string {
  const hours = /^(\d+)h$/i.exec(label);
  if (hours) return `${hours[1]}-hour`;
  return /^(day|week|month)$/i.test(label) ? label.toLowerCase() : label;
}

/** A usage window as the subject of a sentence: "the week", "the 5-hour limit". */
function windowAsSubject(label: string): string {
  const words = windowInWords(label);
  return /^(day|week|month)$|\blimit\b/i.test(words) ? `the ${words}` : `the ${words} limit`;
}

/** "Refills 5-hour and week", or undefined when the provider doesn't say what it refills. */
export function refillsWords(refills: readonly string[]): string | undefined {
  return refills.length > 0 ? `Refills ${NAMES.format(refills.map(windowInWords))}` : undefined;
}

export function expiryWords(reset: Pick<LimitReset, "expiresAt">): string {
  return reset.expiresAt === undefined ? "No expiry date" : `Expires ${formatLocalDateTime(reset.expiresAt)}`;
}

/** Why a reset can't be used, with the words that lead it. No lead where the reason isn't known. */
export function notUsableWords(
  reset: Pick<LimitReset, "reason" | "waitUntil">,
  providerName: string,
  now: number,
): { lead?: string; text: string } {
  switch (reset.reason) {
    case "not_at_limit":
      return {
        lead: "Not usable yet:",
        text: `this account isn't at a limit. ${providerName} allows it once a limit is full.`,
      };
    case "paused":
      return { lead: "Not usable now:", text: `${providerName} has paused it.` };
    case "wait":
      return reset.waitUntil !== undefined && reset.waitUntil > now
        ? { lead: "Not usable yet:", text: `${providerName} allows it ${formatLocalDayAtTime(reset.waitUntil, now)}.` }
        : { text: "Can't be used right now." };
    case "not_eligible":
      return { lead: "Not usable:", text: `${providerName} doesn't allow it on this account.` };
    default:
      return { text: "Can't be used right now." };
  }
}

/**
 * The full limit that would come back by itself last, among the ones the reset refills (`refilled`). A limit of one
 * model counts only when no limit of the whole account is full. Pass no limits when the provider doesn't say which it
 * refills: naming one would claim the reset refills it.
 */
export function fullWindowRefill(
  refilled: readonly ProviderUsageWindow[],
  now: number,
): { label: string; at: number } | undefined {
  const full = refilled.filter(
    (window) =>
      (window.blocked === true || window.usedPercent >= 100) && window.resetAt !== undefined && window.resetAt > now,
  );
  const wholeAccount = full.filter((window) => window.accountWide !== false);
  const last = (wholeAccount.length > 0 ? wholeAccount : full).sort((a, b) => (b.resetAt ?? 0) - (a.resetAt ?? 0))[0];
  return last?.resetAt === undefined ? undefined : { label: last.label, at: last.resetAt };
}

const refillsByItself = (refill: { label: string; at: number }, now: number): string =>
  `${windowAsSubject(refill.label)} refills by itself ${formatLocalDayAtTime(refill.at, now)}`;

/** "Without it, the week refills by itself on Sat 26 Dec at 09:00." */
export function withoutItWords(refill: { label: string; at: number }, now: number): string {
  return `Without it, ${refillsByItself(refill, now)}.`;
}

/** The same as a fact on its own, with how long that is: "The week refills by itself on Sat 26 Dec at 09:00, in 3 days". */
export function ownRefillFact(refill: { label: string; at: number }, now: number): string {
  const words = refillsByItself(refill, now);
  const wait = formatTimeUntil(refill.at, now).replace(/^(\d+)d$/, "$1 days");
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}${wait ? `, in ${wait}` : ""}`;
}

/** "One-time reset, the only one left", from how many the account has. */
export function resetFact(label: string | undefined, count: number): string {
  return `${resetName({ label })}, ${count === 1 ? "the only one left" : `one of ${count} left`}`;
}

/** "5-hour (62% used), week (100%) and extra model (88%)". */
export function refillsFact(refills: ReadonlyArray<{ label: string; usedPercent?: number }>): string {
  if (refills.length === 0) return "The provider doesn't say which limits it refills";
  let explained = false;
  return NAMES.format(
    refills.map(({ label, usedPercent }) => {
      if (usedPercent === undefined) return windowInWords(label);
      const used = explained ? "" : " used";
      explained = true;
      return `${windowInWords(label)} (${Math.round(usedPercent)}%${used})`;
    }),
  );
}

/** "The usual weekly refill stays on Saturdays.", only where the provider's answer says so. */
export function refillDayStaysWords(
  reset: Pick<LimitReset, "keepsRefillDate">,
  windows: readonly ProviderUsageWindow[],
  now: number,
): string | undefined {
  const week = windows.find((window) => /^week$/i.test(window.label));
  if (!reset.keepsRefillDate || week?.resetAt === undefined || week.resetAt <= now) return undefined;
  return `The usual weekly refill stays on ${new Date(week.resetAt).toLocaleDateString("en-GB", { weekday: "long" })}s.`;
}

/** What using a reset may also do to an account behind a router. */
export const ROUTER_PAUSE_WORDS =
  "If the router has paused this account, it is switched off and on there for a moment, also for anyone else who uses that router.";

const AFTER_USE: Record<UsedAttempt["account"], string> = {
  free: "The limits below were just read again, and Arc can use this account again.",
  full: "The limits below were just read again, and one that stops the account still reads full. Arc reads it again in about a minute.",
  paused: "The limits below were just read again, but a pause on the account isn't lifted yet.",
  unread: "Arc couldn't read the limits again yet, so the figures below may be old.",
};

/** The line after a reset was used. It claims only what the answer said. */
export function usedWords(attempt: Pick<UsedAttempt, "account">): string {
  return `Reset used. ${AFTER_USE[attempt.account]}`;
}

const PROVIDER_SAYS: Record<ProviderRefusal, string> = {
  nothing_to_reset: "there is nothing to refill on this account",
  none_left: "no reset is left on this account",
  not_usable: "it can't be used right now",
};

/** Why no reset was used. */
export function refusedWords(attempt: Pick<RefusedAttempt, "why" | "message">, providerName: string): string {
  const { why, message } = attempt;
  if (why === "not_sent") return "The reset wasn't used: this page isn't connected to Arc.";
  // Another attempt holds the account and may use a reset, so this says nothing about whether one was used.
  if (why === "held") return message || "Another use of a reset on this account isn't settled yet.";
  if (why === "rejected") return `The reset wasn't used. ${message || "Arc refused the request."}`;
  return `The reset wasn't used: ${providerName} says ${PROVIDER_SAYS[why]}.`;
}

/** What to do about an attempt nobody could confirm. */
export function unconfirmedWords(
  attempt: Pick<UnconfirmedAttempt, "noAnswer" | "message">,
  providerName: string,
  canRepeat: boolean,
): string {
  const cause =
    attempt.message ??
    (attempt.noAnswer ? "Arc didn't get an answer in time." : `${providerName} didn't answer in time.`);
  return canRepeat
    ? `${cause} Check usage first: if the limits are down, it worked. Trying again repeats the same attempt, so it won't use a second reset.`
    : `${cause} Check usage: if the limits are down, it worked.`;
}

/**
 * The words of a link to the provider's own page: its host, then the page's path when that is plain words, so
 * `https://example.com/settings/usage` reads "Open example.com Settings, Usage".
 */
export function ownSiteLinkWords(url: string): string {
  const { hostname, pathname } = new URL(url);
  const parts = pathname.split("/").filter(Boolean);
  const plain = parts.length <= 3 && parts.every((part) => /^[a-z]{2,20}$/i.test(part));
  const path = plain ? parts.map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(", ") : "";
  return `Open ${hostname.replace(/^www\./, "")}${path ? ` ${path}` : ""}`;
}
