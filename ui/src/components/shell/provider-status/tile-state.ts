/**
 * What one tile of the provider panel's strip says (private-repo/1p/plans/ui-shell/ B61, redrawn 2026-11-14):
 * one clear state per account, in words, instead of the slash-joined figures ("4/56/22", "35/13") and the "·" the
 * tiles used to carry. Frank asked for a panel a person can read: a tile names the account and gives its most-used
 * limit as a meter with its percentage, or that it is paused and when it is back, or that it is idle, signed out or
 * in trouble. The words come from the same alert resolution the panel's detail uses (`resolveHeaderProviderAlert`),
 * so a tile and its detail never disagree. Pure, so each state is tested directly.
 */
import {
  formatProviderUsageBalance,
  type ProviderAccountCooldown,
  type ProviderAccountIssue,
  type ProviderUsageWindow,
} from "@/gateway/providerUsage";
import { isAccountNotUsedInArc } from "@/lib/accountUse";
import { isModelScopedCooldown, isOneOffAllowanceUsedUp } from "@/lib/cooldown-copy";
import {
  formatRemaining,
  formatTokenCount,
  headerChipSuppliesUsage,
  isCpaKeyBillingUsage,
  resolveHeaderProviderAlert,
  type HeaderChip,
} from "./header-chips";

export type HeaderTileState =
  /** The most-used limit, as a meter with its percentage. */
  | { kind: "meter"; percent: number; label: string; reads?: "used" | "left" }
  /** Explicitly blocked window reported by the provider (e.g. cpa-key-billing). */
  | { kind: "blocked"; label: string; retryAt?: number }
  /** On a cooldown: paused until `until`, or for good when a one-off allowance is used up. */
  | { kind: "paused"; until: number; usedUp?: true }
  | { kind: "signed-out" }
  /** Any other problem the account reports, by its own title. */
  | { kind: "problem"; title: string }
  /** Nothing used in its windows, or no tokens in the last day. */
  | { kind: "idle" }
  /** A local or keyless provider's token count over the last 24 hours. */
  | { kind: "tokens"; count: number }
  /** A prepaid balance, for a provider that reports one instead of limits. */
  | { kind: "balance"; amount: string }
  /** Read, but the provider reports no limits for it (optional provider label such as "No plan"). */
  | { kind: "no-limits"; label?: string }
  /** A subscription whose usage has not been read yet. */
  | { kind: "waiting" }
  /** A sign-in held on a computer whose CLI has not reported quota yet (e.g. agy < 1.5.30 or offline). */
  | { kind: "not-reported"; plan?: string }
  /** Account has Use in Arc switched off: usage is not read. */
  | { kind: "not-used-in-arc" };

/** The providers counted from the local session index rather than a provider's own limits: those with no usage reader. */
function isTokenChip(chip: HeaderChip): boolean {
  return !headerChipSuppliesUsage(chip);
}

/** The window with the most used, so a tile shows the limit closest to running out (a blocked window wins first). */
function mostUsedWindowOf(all: readonly ProviderUsageWindow[]): {
  percent: number;
  label: string;
  blocked?: boolean;
  retryAt?: number;
} | null {
  // A spent model group (`accountWide: false`, Antigravity's "Claude and GPT models") leaves the account serving its
  // other groups: the tile follows those, and the spent group shows in the detail (4.0.47 soak, A-1201-10).
  const serving = all.filter((window) => !(window.accountWide === false && (window.blocked || window.usedPercent >= 100)));
  const windows = serving.length > 0 ? serving : all;
  let best: { percent: number; label: string; blocked?: boolean; retryAt?: number } | null = null;
  for (const window of windows) {
    const percent = window.blocked ? 100 : Math.round(Math.max(0, Math.min(100, window.usedPercent)));
    const retryAt = window.retryAt ?? window.resetAt;
    if (!best) {
      best = { percent, label: window.label, blocked: window.blocked, retryAt };
      continue;
    }
    if (Boolean(window.blocked) !== Boolean(best.blocked)) {
      if (window.blocked) {
        best = { percent, label: window.label, blocked: window.blocked, retryAt };
      }
      continue;
    }
    if (percent > best.percent) {
      best = { percent, label: window.label, blocked: window.blocked, retryAt };
    }
  }
  return best;
}

/** One tile's state. The alert states lead, in the panel's own order: a problem, then a cooldown, then the usage. */
export function headerChipTileState(
  chip: HeaderChip,
  cooled: ProviderAccountCooldown | null,
  healthIssue: ProviderAccountIssue | null = null,
): HeaderTileState {
  if (isAccountNotUsedInArc(chip.account?.uses)) {
    return { kind: "not-used-in-arc" };
  }
  const alert = resolveHeaderProviderAlert(chip, cooled, healthIssue);
  if (alert?.kind === "issue") return { kind: "problem", title: alert.issue.title };
  if (alert?.kind === "error") {
    if (alert.error === "Signed out") return { kind: "signed-out" };
    if (alert.error === "Needs verifying") return { kind: "problem", title: "Needs verifying" };
    return { kind: "problem", title: "Error" };
  }
  if (alert?.kind === "cooldown" && !isModelScopedCooldown(alert.cooldown)) {
    return {
      kind: "paused",
      until: alert.cooldown.until,
      ...(isOneOffAllowanceUsedUp(alert.cooldown) ? { usedUp: true as const } : {}),
    };
  }

  if (isTokenChip(chip)) {
    const count = chip.tokenUsage?.day.totalTokens ?? 0;
    return count > 0 ? { kind: "tokens", count } : { kind: "idle" };
  }
  const provider = chip.provider;
  if (!provider) {
    return chip.account || chip.viaLabel || chip.usageKind ? { kind: "waiting" } : { kind: "idle" };
  }
  const window = mostUsedWindowOf(provider.windows ?? []);
  if (window) {
    if (window.blocked) {
      return { kind: "blocked", label: window.label, ...(window.retryAt ? { retryAt: window.retryAt } : {}) };
    }
    if (isCpaKeyBillingUsage(provider) || Boolean(provider.signIn)) {
      return { kind: "meter", percent: window.percent, label: window.label, reads: "left" };
    }
    return window.percent === 0 ? { kind: "idle" } : { kind: "meter", percent: window.percent, label: window.label };
  }
  if (provider.limitsReached === true) {
    return { kind: "blocked", label: "Usage" };
  }
  if (provider.signIn) return provider.plan ? { kind: "not-reported", plan: provider.plan } : { kind: "not-reported" };
  if (provider.balance) return { kind: "balance", amount: formatProviderUsageBalance(provider.balance) };
  if (isCpaKeyBillingUsage(provider) && (provider.plan === "No plan" || provider.plan === "Unlimited")) {
    return { kind: "no-limits", label: provider.plan };
  }
  // An active account with no observed windows yet reads Idle, matching direct accounts at 0%.
  if (provider.status === "active") {
    return { kind: "idle" };
  }
  const everRead = provider.lastSuccessAt !== undefined || provider.observedAt !== undefined;
  return everRead ? { kind: "no-limits" } : { kind: "waiting" };
}

/** "back in 1d 18h", or "back any moment" once the time has run out between reads. */
export function backIn(ms: number): string {
  return ms > 0 ? `back in ${formatRemaining(ms)}` : "back any moment";
}

/** The tile's value line: the one word or figure a glance takes in. */
export function tileValueText(state: HeaderTileState): string {
  switch (state.kind) {
    case "meter":
      return state.reads === "left" ? `${100 - state.percent}% left` : `${state.percent}%`;
    case "blocked":
      return "Blocked";
    case "paused":
      return "Paused";
    case "signed-out":
      return "Signed out";
    case "problem":
      return state.title;
    case "idle":
      return "Idle";
    case "tokens":
      return `${formatTokenCount(state.count)} tokens`;
    case "balance":
      return state.amount;
    case "no-limits":
      return state.label ?? "No limits";
    case "waiting":
      return "Not read yet";
    case "not-reported":
      return "Not reported";
    case "not-used-in-arc":
      return "Not used in Arc";
  }
}

/** The small line under the value, where a meter has none: when a pause ends, and what a figure counts. */
export function tileCaptionText(state: HeaderTileState, now: number): string | null {
  if (state.kind === "paused") return state.usedUp ? "used up" : backIn(state.until - now);
  if (state.kind === "blocked") return state.retryAt ? backIn(state.retryAt - now) : null;
  if (state.kind === "tokens") return "last 24 hours";
  if (state.kind === "balance") return "balance";
  return null;
}

/** A value that says nothing is wrong and nothing is happening, drawn quiet. */
export function tileValueIsQuiet(state: HeaderTileState): boolean {
  return (
    state.kind === "idle" ||
    state.kind === "no-limits" ||
    state.kind === "waiting" ||
    state.kind === "not-reported" ||
    state.kind === "not-used-in-arc"
  );
}

/** The whole state in words, for the tile's accessible name and the hidden tiles' menu. */
export function tileStateWords(state: HeaderTileState, now: number): string {
  switch (state.kind) {
    case "meter":
      return state.reads === "left"
        ? `${100 - state.percent}% of ${state.label} left`
        : `${state.percent}% of ${state.label} used`;
    case "blocked":
      return state.retryAt ? `blocked, ${backIn(state.retryAt - now)}` : "blocked";
    case "paused":
      return state.usedUp ? "paused, allowance used up" : `paused, ${backIn(state.until - now)}`;
    case "tokens":
      return `${formatTokenCount(state.count)} tokens in the last 24 hours`;
    case "balance":
      return `${state.amount} balance`;
    case "not-reported":
      return "not reported";
    case "problem":
      // The runtime's own title, kept as it is written ("API key rejected" must not become "aPI key rejected").
      return state.title;
    default: {
      const value = tileValueText(state);
      return value.charAt(0).toLowerCase() + value.slice(1);
    }
  }
}
