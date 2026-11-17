/**
 * The `memory` permission request: a choice about a memory provider that can
 * add to the operator's bill, put to the operator on a card in the chat
 * (private-repo/1p/plans/memory-space-providers/sections/08-setup-from-an-agent-and-the-ui.md,
 * "Billing choices are cards"). Raised only by the `memory_accounts` tool,
 * whenever the operator asked for it, so it is not behind the switch for
 * models outside routing: the card is the operator's own yes on the terms.
 *
 * One kind, with an action:
 * - `place`: use a memory account automatically. Its spaces are then searched
 *   in every search of the projects they are connected to and offered for
 *   saves; approving writes exactly what the last step of adding it writes.
 * - `member`: give a person, a team or the whole organisation a level on a
 *   space the provider shares itself, or raise the level they hold (section
 *   07, "What Player One does"). The space's owner pays for what they do in
 *   it. Approving calls the provider's own member operation; lowering a
 *   level or removing a member needs no card.
 *
 * The card names what it is used for, how it bills and what leaves the
 * instance, in quantities and never money. A provider's facts are worked out
 * by the tool from what the provider declares; this module checks their shape
 * and words the card.
 */

import { isSpaceLevel, SPACE_LEVEL_LABELS, type SpaceLevel } from "../memory-providers/space-facts.js";
import { BILLING_PHRASE_LABELS, isBillingPhrase, type BillingPhrase } from "./billing-phrase.js";

export type MemoryPlaceChange = {
  kind: "memory";
  action: "place";
  /** The memory account's id. */
  account: string;
  /** The account's name, as the Accounts page names it. */
  label: string;
  /** How it bills: one of the canon's five billing phrases. */
  phrase: BillingPhrase;
  /** What it is then used for, one sentence. */
  uses: string;
  /** What leaves the instance, one sentence. */
  sends: string;
};

/** Who a member card gives a level to: as the provider takes it. */
export type MemoryMemberTarget = { person: string } | { email: string } | { team: string } | { organisation: true };

export type MemoryMemberChange = {
  kind: "memory";
  action: "member";
  /** The memory account whose key makes the change. */
  account: string;
  /** The space's id at the provider, and its name here. */
  space: string;
  spaceLabel: string;
  target: MemoryMemberTarget;
  /** The target in words. */
  who: string;
  level: SpaceLevel;
  /** Who pays for what they do in the space, one sentence. */
  pays: string;
};

export type MemoryRequestChange = MemoryPlaceChange | MemoryMemberChange;

/** A memory account's id as the store makes it: `<provider>:<uuid>`. */
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;

function line(raw: unknown, max: number): string | undefined {
  const text = typeof raw === "string" ? raw.trim() : "";
  return text && text.length <= max && !/[\r\n]/u.test(text) ? text : undefined;
}

/** A target as a card carries it: exactly one way to name who. */
function readTarget(raw: unknown): MemoryMemberTarget | undefined {
  const target = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const keys = Object.keys(target);
  if (keys.length !== 1) {
    return undefined;
  }
  if (target.organisation === true) {
    return { organisation: true };
  }
  const key = keys[0];
  const value = line(target[key as string], 320);
  if (!value || /[\s/\\]/u.test(value)) {
    return undefined;
  }
  return key === "person"
    ? { person: value }
    : key === "email"
      ? { email: value }
      : key === "team"
        ? { team: value }
        : undefined;
}

function normalizeMemberChange(
  raw: Record<string, unknown>,
): { ok: true; change: MemoryRequestChange } | { ok: false; reason: string } {
  const account = typeof raw.account === "string" ? raw.account.trim() : "";
  const space = typeof raw.space === "string" ? raw.space.trim() : "";
  if (!ACCOUNT_ID.test(account) || !ACCOUNT_ID.test(space)) {
    return { ok: false, reason: "account and space are a memory account's id and the space's id" };
  }
  const spaceLabel = line(raw.spaceLabel, 120);
  const who = line(raw.who, 200);
  const pays = line(raw.pays, 300);
  const target = readTarget(raw.target);
  if (!spaceLabel || !who || !pays || !target) {
    return { ok: false, reason: "a member card names the space, who, the target and who pays, each in one line" };
  }
  if (!isSpaceLevel(raw.level)) {
    return { ok: false, reason: "level is read, contribute, edit or admin" };
  }
  return {
    ok: true,
    change: { kind: "memory", action: "member", account, space, spaceLabel, target, who, level: raw.level, pays },
  };
}

/** A `memory` change as the tool raises it, or the reason it is refused. */
export function normalizeMemoryRequestChange(
  raw: Record<string, unknown>,
): { ok: true; change: MemoryRequestChange } | { ok: false; reason: string } {
  if (raw.action === "member") {
    return normalizeMemberChange(raw);
  }
  if (raw.action !== "place") {
    return { ok: false, reason: 'a memory request\'s action is "place" or "member"' };
  }
  const account = typeof raw.account === "string" ? raw.account.trim() : "";
  if (!ACCOUNT_ID.test(account)) {
    return { ok: false, reason: "account is a memory account's id" };
  }
  const label = line(raw.label, 120);
  if (!label) {
    return { ok: false, reason: "label is the account's name, one short line" };
  }
  if (!isBillingPhrase(raw.phrase)) {
    return { ok: false, reason: "phrase is how the account bills, one of the billing phrases" };
  }
  const uses = line(raw.uses, 400);
  const sends = line(raw.sends, 400);
  if (!uses || !sends) {
    return { ok: false, reason: "uses and sends are one sentence each: what it is used for, and what leaves" };
  }
  return { ok: true, change: { kind: "memory", action: "place", account, label, phrase: raw.phrase, uses, sends } };
}

/** How the account bills, as the end of "..., which <this>". */
function billingWords(phrase: BillingPhrase): string {
  return phrase === "pay_per_use" ? "bills per use" : `is ${BILLING_PHRASE_LABELS[phrase].toLowerCase()}`;
}

/** What the change does, as the end of "Nova asks to <this>". */
export function describeMemoryChangeAsked(change: MemoryRequestChange): string {
  if (change.action === "member") {
    return `give ${change.who} ${SPACE_LEVEL_LABELS[change.level]} on the memory space ${change.spaceLabel}`;
  }
  return `let Player One use the memory account ${change.label} by itself, which ${billingWords(change.phrase)}`;
}

/** What the asking agent is told once the card is settled. */
export function describeMemoryRequestOutcome(
  change: MemoryRequestChange,
  status: "approved" | "denied" | "expired",
): string {
  if (change.action === "member") {
    const what = `${change.who} ${SPACE_LEVEL_LABELS[change.level]} on ${change.spaceLabel}`;
    switch (status) {
      case "approved":
        return `The operator approved your request: ${what} is given. Tell them it is done. Continue the task.`;
      case "denied":
        return `The operator said no to giving ${what}. Nothing changed. Continue the task without it.`;
      case "expired":
        return `Nobody answered the request to give ${what} in time, so nothing changed. Ask again only if it is still needed.`;
    }
  }
  switch (status) {
    case "approved":
      return `The operator approved your request: Player One now uses the memory account ${change.label} by itself. ${change.uses} Continue the task.`;
    case "denied":
      return `The operator said no to using the memory account ${change.label} by itself. Nothing changed: it is used only when a search or a save names it. Continue the task without it.`;
    case "expired":
      return (
        `Nobody answered the request to use the memory account ${change.label} by itself in time, so nothing changed. ` +
        "Continue the task without it, and ask again only if you still need it."
      );
  }
}
