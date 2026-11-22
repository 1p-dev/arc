import { acpHarnessDisplayName } from "@/lib/acp-harness";
import { accountDisplayName } from "@/lib/accountName";
import { cooldownSentence } from "@/lib/cooldown-copy";
import { formatTimeUntil } from "@/lib/duration";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import { providerDisplayName } from "@/lib/provider-display";
import {
  HARNESS_NAME,
  type HarnessOnLimit,
  type HarnessPoolAccount,
  type HarnessPoolEntryState,
  type HarnessPoolListEntry,
  type HarnessPoolSession,
  type HarnessPoolView,
} from "@/gateway/harnessPool";
import type { RoutingListRef } from "@/gateway/routing";
import { catalogueRouteLabel } from "@/gateway/routing";

/**
 * What Admin > Harnesses says about a harness, a pool and a session, worked out from the one answer
 * `harnesses.pool.get` gives. Nothing here names a provider: the words come from the runtime's data and the product's
 * own tables (`providerDisplayName`, `acpHarnessDisplayName`).
 */

/** The harness the bare `/admin/harnesses` opens. */
export const DEFAULT_HARNESS = "claude";

/**
 * The harnesses the page always has a tab for: the ones Arc runs through its own endpoint, whose list and model are set
 * here (the runtime's `ENDPOINT_HARNESS_IDS`, held to it by `harnesses.ui-parity.test.ts`). Others appear once the
 * routing table has a rule for them.
 */
export const ALWAYS_HARNESSES = ["claude", "codex", "kimi", "opencode", "gemini", "copilot"] as const;

/**
 * The harnesses with no sign-in of their own in Arc (the runtime's login kind `none`, held to it by
 * `harnesses.ui-parity.test.ts`): they run only on an account of their list, so with none listed they cannot run.
 */
export const NO_OWN_LOGIN_HARNESSES: readonly string[] = ["gemini", "copilot"];

export const HARNESSES_ROUTE = "/admin/harnesses";

/** The Profiles tab's address: every routing profile, after the harnesses' tabs. */
export const PROFILES_PATH = `${HARNESSES_ROUTE}/profiles`;

/** Whether the address is the Profiles tab's, not a harness's. */
export function isProfilesPath(pathname: string): boolean {
  return pathname.replace(/\/+$/, "") === PROFILES_PATH;
}

/** The harness `/admin/harnesses[/<name>]` names: the default at the bare path. */
export function harnessFromPath(pathname: string): string {
  const segment = pathname.replace(/^\/admin\/harnesses\/?/, "").split("/").filter(Boolean)[0]?.toLowerCase() ?? "";
  return HARNESS_NAME.test(segment) ? segment : DEFAULT_HARNESS;
}

/** A harness's tab address: the default at the bare path, never a query. */
export function harnessPath(harness: string): string {
  return harness === DEFAULT_HARNESS ? HARNESSES_ROUTE : `${HARNESSES_ROUTE}/${harness}`;
}

/**
 * Every harness's tab, in order: the ones the page always has, then the harnesses the routing table names, then the open
 * one (none on the Profiles tab).
 */
export function harnessTabs(inTable: readonly string[], open?: string): string[] {
  const tabs: string[] = [...ALWAYS_HARNESSES];
  for (const name of [...inTable, ...(open ? [open] : [])]) if (!tabs.includes(name)) tabs.push(name);
  return tabs;
}

export function harnessLabel(harness: string): string {
  return acpHarnessDisplayName(harness);
}

export function plural(count: number, one: string, many: string = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

// ── Accounts ────────────────────────────────────────────────────────────────

/** The account as Admin > Accounts names it: its own name, else the provider's. */
export function poolAccountName(account: Pick<HarnessPoolAccount, "label">, provider: string): string {
  return accountDisplayName({ accountName: account.label, providerName: providerDisplayName(provider) });
}

/**
 * Cooling now, which is Accounts' word for an account at its limit (the runtime's `restingUntil`). A cooldown whose time
 * has passed is spent: the runtime fires no event at the deadline (ui-design).
 */
export function isCooling(account: Pick<HarnessPoolAccount, "restingUntil">, now: number): boolean {
  return typeof account.restingUntil === "number" && account.restingUntil > now;
}

/**
 * Where a listed account stands now. The runtime says `cooling` while it holds a `restingUntil`, and fires no event when
 * it passes, so a cooldown whose time has gone reads Ready here until the next read (ui-design).
 */
export function standingOf(entry: HarnessPoolListEntry, now: number): HarnessPoolEntryState {
  if (entry.state !== "cooling") return entry.state;
  return isCooling(entry, now) ? "cooling" : "ready";
}

/** How many of the list's accounts are cooling now. */
export function coolingCount(view: HarnessPoolView, now: number): number {
  return view.list.filter((entry) => isCooling(entry, now)).length;
}

export function accountCount(view: HarnessPoolView): number {
  return view.list.length;
}

/** The listed account with this id, as the page draws it. */
export function listedAccount(view: HarnessPoolView, profileId: string): HarnessPoolListEntry | undefined {
  return view.list.find((entry) => entry.profileId === profileId);
}

/** The list in the order a drag or a menu move left it (ids the order does not name keep their place after). */
export function inOrder(list: readonly HarnessPoolListEntry[], order: readonly string[] | null): HarnessPoolListEntry[] {
  if (!order) return [...list];
  const named = order.flatMap((id) => list.find((entry) => entry.profileId === id) ?? []);
  return [...named, ...list.filter((entry) => !order.includes(entry.profileId))];
}

/** The chip's words on a cooling account: "Cooling 2h 44m". */
export function coolingChipText(until: number, now: number): string {
  // Spelled as the Accounts rows spell a cooldown (`formatCooldownRemaining`): the time left, or "expiring" for a
  // countdown that has run out.
  return `Cooling ${formatTimeUntil(until, now) || "expiring"}`;
}

/** Why an account is cooling, as a sentence: "Weekly usage limit reached. Back tomorrow at 10:00." */
export function coolingLine(account: HarnessPoolAccount, now: number): string {
  return cooldownSentence(account.reason, account.restingUntil ?? now, now);
}

/** The sessions the pool has on one account. */
export function sessionsOnAccount(view: HarnessPoolView, profileId: string): number {
  return view.sessions.filter((session) => session.accounts.some((on) => on.profileId === profileId)).length;
}

/** What a session's account is called, from the list's own rows; the provider's name when the list no longer holds it. */
export function sessionAccountNames(view: HarnessPoolView, session: HarnessPoolSession): string[] {
  return session.accounts.map((on) => poolAccountName(listedAccount(view, on.profileId) ?? {}, on.provider));
}

// ── The option at a limit ───────────────────────────────────────────────────

export const ON_LIMIT_OPTIONS: ReadonlyArray<{ value: HarnessOnLimit; label: string }> = [
  { value: "fallover", label: "Switch account" },
  { value: "wait", label: "Wait" },
];

export function onLimitHelp(onLimit: HarnessOnLimit, harness: string): string {
  const name = harnessLabel(harness);
  return onLimit === "wait"
    ? `${name} stays on its account and waits for it to come back, even when another account is free.`
    : `${name} moves to your next account that is free. When every account is cooling, it waits for the first to come back.`;
}

// ── Sessions ────────────────────────────────────────────────────────────────

export type SessionStanding = "waiting" | "error" | "cut-off" | "stopped" | "working" | "idle";

/** One state wins the slot: a wait for an account first, then a fault, then what the session is doing. */
export function sessionStanding(session: HarnessPoolSession): SessionStanding {
  if (session.waiting) return "waiting";
  if (session.state === "error") return "error";
  if (session.state === "running" && !session.liveTurn) return "cut-off";
  if (session.halted) return "stopped";
  if (session.state === "running") return "working";
  return "idle";
}

export const STANDING_WORDS: Record<SessionStanding, string> = {
  waiting: "Waiting for an account",
  error: "Needs attention",
  "cut-off": "Cut off",
  stopped: "Stopped",
  working: "Working",
  idle: "Idle",
};

export const STANDING_TITLES: Record<SessionStanding, string> = {
  waiting: "Every account it can use is cooling. It carries on when the first one comes back.",
  error: "The last turn ended with an error. Open the chat to see it.",
  "cut-off": "A turn was running when the runtime stopped, and nothing is running it now.",
  stopped: "This session was stopped.",
  working: "A turn is running now.",
  idle: "Nothing is running. It answers when it is next asked.",
};

// Opaque tints on the card, so the words never sit on a translucent fill (ui-tokens). A wait or a cut-off arrived on
// its own, so it wears the automatic tone; a fault the destructive tint, as a signed-out account does.
export const STANDING_CLASSES: Record<SessionStanding, string> = {
  waiting: availabilityToneClasses("automatic"),
  "cut-off": availabilityToneClasses("automatic"),
  error: "bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,hsl(var(--card)))] text-destructive",
  working: "bg-[color-mix(in_srgb,hsl(var(--tone-info))_14%,hsl(var(--card)))] text-[hsl(var(--tone-info-fg))]",
  stopped: "bg-[color-mix(in_srgb,hsl(var(--muted-foreground))_14%,hsl(var(--card)))] text-muted-foreground",
  idle: "bg-[color-mix(in_srgb,hsl(var(--muted-foreground))_14%,hsl(var(--card)))] text-muted-foreground",
};

export function waitingCount(view: HarnessPoolView): number {
  return view.sessions.filter((session) => session.waiting).length;
}

/** The earliest moment something on the page changes by the clock: a cooldown ending, or a wait's end. */
export function nextDeadline(view: HarnessPoolView, now: number): number | null {
  let nearest: number | null = null;
  const consider = (at: number | undefined) => {
    if (typeof at === "number" && at > now && (nearest === null || at < nearest)) nearest = at;
  };
  for (const entry of view.list) consider(entry.restingUntil);
  for (const session of view.sessions) consider(session.waiting?.until);
  return nearest;
}

// ── The model ───────────────────────────────────────────────────────────────

/**
 * How a rule that names no inline chain picks its model, as a phrase that follows "The rule for <harness>"; null for a
 * rule of models. The page reads such a rule and leaves its editing to Advanced Routing.
 */
export function ruleUseLine(use: RoutingListRef): string | null {
  if ("auto" in use) return "chooses its model with Auto pick";
  if ("models" in use) return null;
  if ("list" in use) return `takes its models from the list “${use.list}”`;
  if ("role" in use) return `chooses its model by the role “${use.role}”`;
  return `chooses its model as a ${catalogueRouteLabel(use)?.toLowerCase() ?? "pick by need"}`;
}
