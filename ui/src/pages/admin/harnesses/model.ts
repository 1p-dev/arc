import { acpHarnessDisplayName } from "@/lib/acp-harness";
import { accountDisplayName } from "@/lib/accountName";
import { accountCooldownDescription, isOneOffAllowanceUsedUp, ONE_OFF_ALLOWANCE_USED_UP } from "@/lib/cooldown-copy";
import { formatExactInstant, formatTimeUntil } from "@/lib/duration";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import { providerDisplayName } from "@/lib/provider-display";
import {
  HARNESS_NAME,
  type HarnessOnLimit,
  type HarnessPoolAccount,
  type HarnessPoolListEntry,
  type HarnessPoolSession,
  type HarnessPoolView,
  type HarnessReadyAccount,
  type HarnessTransportMode,
} from "@/gateway/harnessPool";
import type { RoutingListRef } from "@/gateway/routing";
import { catalogueRouteLabel } from "@/gateway/routing";

/**
 * Pure presentation and routing helpers for Admin > Harnesses.
 *
 * Splits harnesses cleanly by technical transport mode:
 * - Mode 1 (`endpoint-routed`): consumes an Account Pool + Routing Profile.
 * - Mode 2 (`machine-signed-in`): runs on paired Sidekick machines (Antigravity).
 */

/** The harness the bare `/admin/harnesses` opens. */
export const DEFAULT_HARNESS = "claude";

/**
 * The endpoint-routed harnesses the page always offers (held to runtime
 * `ENDPOINT_HARNESS_IDS` by `runtime/src/canon/harnesses/harnesses.ui-parity.test.ts`).
 */
export const ALWAYS_HARNESSES = ["claude", "codex", "kimi", "opencode", "copilot"] as const;

/** Harnesses that technically run using a paired machine's own sign-in (Mode 2). */
export const MACHINE_HARNESSES = ["antigravity"] as const;

export const HARNESSES_ROUTE = "/admin/harnesses";

/** Top-level tabs on Admin > Harnesses (Coders first, then Machines, Harnesses, LLM Endpoints). */
export type HarnessesTopTab = "coders" | "machines" | "harnesses" | "endpoints";

/** The shared Profiles tab's canonical address under Routing & Models (P5-1). */
export const PROFILES_PATH = "/admin/routing/profiles";

/** Top-level tab paths inside Admin > Harnesses. */
export const CODERS_TAB_PATH = HARNESSES_ROUTE;
export const MACHINES_TAB_PATH = `${HARNESSES_ROUTE}?tab=machines`;
export const HARNESSES_TAB_PATH = `${HARNESSES_ROUTE}?tab=harnesses`;
export const ENDPOINTS_TAB_PATH = `${HARNESSES_ROUTE}?tab=endpoints`;

export function isProfilesPath(pathname: string): boolean {
  const normalized = pathname.replace(/\/+$/, "");
  return normalized === PROFILES_PATH || normalized === `${HARNESSES_ROUTE}/profiles`;
}

export function isEndpointsTab(search: string): boolean {
  try {
    return new URLSearchParams(search).get("tab") === "endpoints";
  } catch {
    return false;
  }
}

/** The explicit harness named in `/admin/harnesses/<name>`, or `null` at the bare `/admin/harnesses` route. */
export function explicitHarnessFromPath(pathname: string): string | null {
  const segment = pathname.replace(/^\/admin\/harnesses\/?/, "").split("/").filter(Boolean)[0]?.toLowerCase() ?? "";
  return HARNESS_NAME.test(segment) ? segment : null;
}

/** The harness `/admin/harnesses[/<name>]` names: the default at the bare path. */
export function harnessFromPath(pathname: string): string {
  return explicitHarnessFromPath(pathname) ?? DEFAULT_HARNESS;
}

/** Resolve which top tab and optional per-harness configure view `/admin/harnesses*` opens. */
export function resolveHarnessesRoute(
  pathname: string,
  search: string,
): { tab: HarnessesTopTab; detailHarness: string | null } {
  const detailHarness = explicitHarnessFromPath(pathname);
  if (detailHarness) {
    return { tab: "harnesses", detailHarness };
  }
  try {
    const raw = new URLSearchParams(search).get("tab")?.trim().toLowerCase();
    if (raw === "endpoints") return { tab: "endpoints", detailHarness: null };
    if (raw === "machines") return { tab: "machines", detailHarness: null };
    if (raw === "harnesses") return { tab: "harnesses", detailHarness: null };
  } catch {
    /* ignore malformed query */
  }
  return { tab: "coders", detailHarness: null };
}

/** A harness's deep-link configure address (`/admin/harnesses/<name>`). */
export function harnessPath(harness: string): string {
  return `${HARNESSES_ROUTE}/${harness}`;
}

/** Resolve technical transport mode for a harness (wire answer wins; falls back to canon lists). */
export function harnessTransportMode(harness: string, view?: Pick<HarnessPoolView, "transportMode"> | null): HarnessTransportMode {
  if (view?.transportMode === "machine-signed-in" || view?.transportMode === "endpoint-routed") {
    return view.transportMode;
  }
  return (MACHINE_HARNESSES as readonly string[]).includes(harness.toLowerCase())
    ? "machine-signed-in"
    : "endpoint-routed";
}

/** Endpoint-routed harnesses in order: canon defaults, then any custom table harnesses (excluding Mode 2). */
export function endpointHarnessTabs(inTable: readonly string[], open?: string): string[] {
  const machineSet = new Set<string>(MACHINE_HARNESSES);
  const tabs: string[] = [...ALWAYS_HARNESSES];
  for (const name of [...inTable, ...(open ? [open] : [])]) {
    if (!machineSet.has(name) && !tabs.includes(name)) tabs.push(name);
  }
  return tabs;
}

/** Every harness tab in order (endpoint-routed + machine-signed-in). */
export function harnessTabs(inTable: readonly string[], open?: string): string[] {
  const tabs = endpointHarnessTabs(inTable, open);
  for (const name of MACHINE_HARNESSES) {
    if (!tabs.includes(name)) tabs.push(name);
  }
  return tabs;
}

export function harnessLabel(harness: string): string {
  return acpHarnessDisplayName(harness);
}

export function plural(count: number, one: string, many: string = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

// ── Cooldown & account display helpers ──────────────────────────────────────

export function isCooling(account: Pick<HarnessPoolAccount, "restingUntil">, now: number): boolean {
  return typeof account.restingUntil === "number" && account.restingUntil > now;
}

export type EffectivePoolStanding =
  | HarnessReadyAccount["state"];

export function standingOf(
  entry:
    | Pick<HarnessReadyAccount, "state" | "restingUntil" | "reason">
    | Pick<HarnessPoolListEntry, "state" | "restingUntil" | "reason" | "routerAccount">,
  now: number,
): EffectivePoolStanding {
  if (entry.state === "provider-switched-off") return "provider-switched-off";
  if (entry.state === "not-used-in-arc" || entry.reason === "not_used_in_arc") return "not-used-in-arc";
  if (entry.state === "needs-ok") return "needs-ok";
  if (entry.state === "parked") return "parked";
  if (entry.state === "extension-not-installed") return "extension-not-installed";
  if ("routerAccount" in entry && entry.routerAccount) {
    if (entry.routerAccount.disabledInRouter) return "disabled-in-router";
    if (entry.routerAccount.routerDown) return "router-down";
    if (entry.routerAccount.notServing) return "not-serving";
  }
  if (entry.state === "disabled-in-router" || entry.state === "router-down" || entry.state === "not-serving") {
    return entry.state;
  }
  if (entry.state !== "cooling") return entry.state;
  return isCooling(entry, now) ? "cooling" : "ready";
}

/**
 * The rows that decide a harness's standing pill, warning count, top notice, and ready numbers:
 * when the pool holds any account of this harness's own providers (`served === true` or
 * `view.poolHasOwnAccounts`), judge on those rows only so another provider's accounts never
 * mask an off, resting, or key-only own provider. A harness with no own account in the pool,
 * or no own provider (e.g. OpenCode without a rule), counts every row as before.
 */
export function harnessSummaryAccounts<T extends { served?: boolean }>(
  view: Pick<HarnessPoolView, "poolHasOwnAccounts"> | undefined,
  accounts: readonly T[],
): readonly T[] {
  const own = accounts.filter((entry) => entry.served === true);
  if (own.length > 0 || view?.poolHasOwnAccounts) {
    return own;
  }
  return accounts;
}

export function coolingChipText(until: number, now: number): string {
  return `Cooling ${formatTimeUntil(until, now) || "expiring"}`;
}

type CoolingAccount = Pick<HarnessPoolAccount, "reason" | "restingUntil"> & { profileId?: string };

export function coolingLine(account: CoolingAccount, now: number): string {
  return accountCooldownDescription({ ...account, until: account.restingUntil ?? now }, now);
}

/** A cooling account's chip and its tooltip: the time left and the exact time, or neither for a used-up one-off allowance. */
export function coolingChip(account: CoolingAccount, now: number): { text: string; title: string } {
  const line = coolingLine(account, now);
  if (isOneOffAllowanceUsedUp(account)) return { text: ONE_OFF_ALLOWANCE_USED_UP, title: line };
  const until = account.restingUntil ?? now;
  return { text: coolingChipText(until, now), title: `${line} ${formatExactInstant(until)}` };
}

export function listedAccount(view: HarnessPoolView, profileId: string): { label?: string; provider: string } | undefined {
  const fromReady = view.readyAccounts?.find((entry) => entry.profileId === profileId);
  if (fromReady) return fromReady;
  return view.list.find((entry) => entry.profileId === profileId);
}

export function sessionAccountNames(view: HarnessPoolView, session: HarnessPoolSession): string[] {
  return session.accounts.map((on) => {
    const found = listedAccount(view, on.profileId);
    return accountDisplayName({
      accountName: found?.label,
      providerName: providerDisplayName(on.provider),
    });
  });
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

export function nextDeadline(view: HarnessPoolView, now: number): number | null {
  let nearest: number | null = null;
  const consider = (at: number | undefined) => {
    if (typeof at === "number" && at > now && (nearest === null || at < nearest)) nearest = at;
  };
  for (const entry of view.readyAccounts ?? []) consider(entry.restingUntil);
  for (const entry of view.list) consider(entry.restingUntil);
  for (const session of view.sessions) consider(session.waiting?.until);
  return nearest;
}

// ── The model ───────────────────────────────────────────────────────────────

export function ruleUseLine(use: RoutingListRef): string | null {
  if ("auto" in use) return "chooses its model with Auto pick";
  if ("models" in use) return null;
  if ("list" in use) return `takes its models from the list “${use.list}”`;
  if ("role" in use) return `chooses its model by the role “${use.role}”`;
  return `chooses its model as a ${catalogueRouteLabel(use)?.toLowerCase() ?? "pick by need"}`;
}
