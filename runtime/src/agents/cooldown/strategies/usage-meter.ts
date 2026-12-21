import type { ProviderUsageSnapshot, UsageWindow } from "../../../infra/provider-usage.types.js";
import type { CooldownContext, CooldownDecision, CooldownStrategy } from "../types.js";

/**
 * The strategy for providers that expose a real usage meter (such as Claude,
 * ChatGPT (Codex), and xAI). It reads the SAME normalised `UsageWindow[]` each
 * provider extension's `fetchUsageSnapshot` hook already produces (e.g.
 * `extensions/anthropic/usage.ts`, `extensions/openai/usage.ts`), so there is
 * no second code path that talks to a provider usage endpoint.
 *
 * Trip condition: a maxed window AND nothing else can serve. A usage window at
 * 100% utilisation cools the account down until that window resets
 * (`window.resetAt`): a weekly window maxed out gives a multi-day cooldown, a
 * 5-hour window a few hours, and when more than one window is maxed the latest
 * reset wins (you are blocked until the longest one lifts). But an Anthropic
 * subscription with extra usage (usage credits) keeps being served past 100%,
 * so `usage.extraUsage.canServe` cancels the trip outright -- benching an
 * account the provider is happily serving costs the user their own credits.
 *
 * Supplemental model or feature windows are ignored even when they expose a
 * reset time: exhausting Fable 5, Spark, or code review still leaves the main
 * account usable. Other windows without a `resetAt` are also ignored because
 * their cooldown cannot be bounded.
 */

/** Utilisation that counts as "over the limit". `usedPercent` is clamped 0..100. */
export const FULL_UTILIZATION = 100;

/**
 * A blocked window counts against capacity only while it is account-wide and has a time still ahead. An untimed block
 * is what CLIProxyAPI reports when one model is blocked (its `quota_blocked` is true for any blocked model, with no
 * `next_retry_after`), and a supplemental window blocks only its own model: neither may bench the whole account, or
 * the account's other models fall through to pay per use (review-739-billing P1).
 */
function windowBlockedUntilLater(window: UsageWindow, now: number): boolean {
  if (window.blocked !== true || window.accountWide === false) {
    return false;
  }
  return [window.retryAt, window.resetAt].some((at) => typeof at === "number" && Number.isFinite(at) && at > now);
}

/**
 * Group windows for a multi-group account where every window belongs to a model
 * group rather than the whole account (Antigravity: "Gemini Models · …" beside
 * "Claude and GPT models · …"). Returns null when any window is account-wide or
 * fewer than two groups are reported, so a lone supplemental window ("Fable 5")
 * is never mistaken for a multi-group meter.
 */
function groupMultiGroupWindows(windows: readonly UsageWindow[]): Map<string, UsageWindow[]> | null {
  if (windows.length === 0 || windows.some((window) => window.accountWide !== false)) {
    return null;
  }
  const groups = new Map<string, UsageWindow[]>();
  for (const window of windows) {
    const sep = window.label.indexOf(" · ");
    if (sep <= 0) {
      return null;
    }
    const group = window.label.slice(0, sep).trim();
    if (!group) {
      return null;
    }
    const list = groups.get(group);
    if (list) {
      list.push(window);
    } else {
      groups.set(group, [window]);
    }
  }
  return groups.size >= 2 ? groups : null;
}

function isWindowExpired(window: Pick<UsageWindow, "resetAt" | "retryAt">, now: number): boolean {
  if (typeof window.resetAt === "number" && Number.isFinite(window.resetAt)) {
    return window.resetAt <= now;
  }
  if (typeof window.retryAt === "number" && Number.isFinite(window.retryAt)) {
    return window.retryAt <= now;
  }
  return false;
}

function isWindowBlockingAt(window: UsageWindow, now: number): boolean {
  return !isWindowExpired(window, now) && (window.usedPercent >= FULL_UTILIZATION || window.blocked === true);
}

/**
 * Whether a fresh usage reading's own windows or account-wide `limitsReached` block the account at `now`.
 * Stale readings, readings retained behind a `refreshIssue`, expired windows (`resetAt <= now`, or `retryAt <= now`
 * when `resetAt` is absent), supplemental `accountWide: false` windows, and accounts with `extraUsage.canServe` never
 * trip a block. Multi-group readings (Antigravity, `>= 2` `" · "`-separated groups) block only when every group has an
 * active blocking window, sharing `groupMultiGroupWindows` with the cooldown strategy so the two cannot drift.
 */
export function isUsageSnapshotBlockedByWindows(
  snapshot: Pick<
    ProviderUsageSnapshot,
    "displayName" | "windows" | "extraUsage" | "limitsReached" | "stale" | "refreshIssue"
  >,
  now: number,
): boolean {
  if (snapshot.stale === true || snapshot.refreshIssue !== undefined || snapshot.extraUsage?.canServe === true) {
    return false;
  }
  if (snapshot.windows.some((window) => window.accountWide !== false && isWindowBlockingAt(window, now))) {
    return true;
  }
  if (snapshot.limitsReached && snapshot.limitsReached.length > 0) {
    const providerLabel = snapshot.displayName?.trim().toLowerCase();
    const accountWideLabels = new Set(
      snapshot.windows
        .filter((window) => window.accountWide !== false)
        .map((window) => window.label.trim().toLowerCase()),
    );
    const hasAccountWideLimit = snapshot.limitsReached.some((limit) => {
      if (typeof limit.resetAt === "number" && Number.isFinite(limit.resetAt) && limit.resetAt <= now) {
        return false;
      }
      const label = limit.label.trim().toLowerCase();
      if (!label) {
        return false;
      }
      const matchesSupplemental = snapshot.windows.some(
        (window) =>
          window.accountWide === false &&
          (window.label.trim().toLowerCase() === label || window.label.trim().toLowerCase().startsWith(`${label} · `)),
      );
      if (matchesSupplemental) {
        return false;
      }
      return (providerLabel !== undefined && label === providerLabel) || accountWideLabels.has(label);
    });
    if (hasAccountWideLimit) {
      return true;
    }
  }
  const groups = groupMultiGroupWindows(snapshot.windows);
  if (!groups) {
    return false;
  }
  return [...groups.values()].every((groupWindows) => groupWindows.some((window) => isWindowBlockingAt(window, now)));
}

/** A multi-group meter read as the model groups that serve now and the ones that are spent. */
export interface ServingModelGroups {
  serving: readonly string[];
  spent: readonly string[];
}

/**
 * The model groups of a multi-group account (Antigravity) while at least one of them still serves. A group serves when
 * it has a window still in force and none of its windows is blocked or at 100%. Null unless the reading is fresh and
 * clean (not stale, no error or refresh issue) and the account itself reads active (or reports no status), with no
 * rest or outside cooldown in force, and some group serves: anything else proves nothing, so every hold stays.
 *
 * A group that serves is the provider's own word that the account is usable for that group's models, so a usage
 * cooldown or model hold written while that group was spent ends here, even when the provider reset the group before
 * the deadline it gave (D1, 6 Dec 2026: the Gemini week restarted two days early while the Claude week stayed spent).
 */
export function usageSnapshotServingModelGroups(
  snapshot: ProviderUsageSnapshot | null,
  now: number,
): ServingModelGroups | null {
  if (
    !snapshot ||
    snapshot.stale === true ||
    snapshot.error ||
    snapshot.refreshIssue ||
    (snapshot.status !== undefined && snapshot.status !== "active") ||
    (snapshot.resting && snapshot.resting.until > now) ||
    (snapshot.externalCooldown && snapshot.externalCooldown.until > now)
  ) {
    return null;
  }
  const groups = groupMultiGroupWindows(snapshot.windows);
  if (!groups) {
    return null;
  }
  const serving: string[] = [];
  const spent: string[] = [];
  for (const [group, windows] of groups) {
    const atLimit = windows.some((window) => window.blocked === true || window.usedPercent >= FULL_UTILIZATION);
    if (atLimit) {
      spent.push(group);
      continue;
    }
    if (windows.some((window) => typeof window.resetAt === "number" && window.resetAt > now)) {
      serving.push(group);
    }
  }
  return serving.length > 0 ? { serving, spent } : null;
}

function familyWords(label: string): Set<string> {
  return new Set(
    label
      .toLowerCase()
      .split(/[^a-z0-9]+/u)
      .filter(Boolean),
  );
}

/**
 * The group a model belongs to, by its family: the first word of its id (`gemini-4-neon-xhigh` → `gemini`,
 * `claude-opus-5-5` → `claude`) named in exactly one group's label ("Gemini Models", "Claude and GPT models"). These
 * are the provider's family names, not prose. Undefined when no group or more than one names it, or when another word
 * of the id names a different group's family (a router alias such as `gemini-claude-opus` serves Claude): such a model
 * is never placed in a serving group, so its own hold stands until its deadline.
 */
export function modelGroupOf(groups: readonly string[], modelId: string): string | undefined {
  const words = modelId
    .trim()
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
  const family = words[0];
  if (!family) {
    return undefined;
  }
  const named = groups.filter((group) => familyWords(group).has(family));
  if (named.length !== 1) {
    return undefined;
  }
  const others = groups.filter((group) => group !== named[0]).map(familyWords);
  const namesAnother = words.some((word) => /^[a-z]{3,}$/u.test(word) && others.some((other) => other.has(word)));
  return namesAnother ? undefined : named[0];
}

function windowResetAhead(window: UsageWindow, now: number): number | undefined {
  for (const at of [window.resetAt, window.retryAt]) {
    if (typeof at === "number" && Number.isFinite(at) && at > now) {
      return at;
    }
  }
  return undefined;
}

/**
 * Positive proof that a live meter has usable capacity again. At least one
 * bounded window must be readable, and then either extra usage can pay for the
 * next request or every bounded window still in force is below the limit.
 * Unbounded and expired windows are inconclusive rather than evidence of
 * recovery.
 */
export function usageSnapshotShowsAvailableCapacity(snapshot: ProviderUsageSnapshot | null, now: number): boolean {
  if (
    !snapshot ||
    (snapshot.resting && snapshot.resting.until > now) ||
    (snapshot.externalCooldown && snapshot.externalCooldown.until > now)
  ) {
    return false;
  }
  const activeBoundedWindows = snapshot.windows.filter(
    (window) =>
      window.accountWide !== false &&
      ((typeof window.resetAt === "number" && window.resetAt > now) ||
        // cpa-key-billing one-off trial windows have no resetAt (they do not reset),
        // yet carry authoritative usedPercent/blocked capacity so a top-up clears cooldown.
        (snapshot.usageKind === "cpa-key-billing" &&
          window.resetAt === undefined &&
          Number.isFinite(window.usedPercent))),
  );
  if (activeBoundedWindows.length === 0) {
    // Multi-group accounts (Antigravity) carry only group-scoped windows. Only
    // prove full recovery when the account is active and every active bounded
    // group window is below 100% and unblocked, so a still-blocked model group's
    // per-model cooldown is never cleared early.
    const groups = groupMultiGroupWindows(snapshot.windows);
    if (!groups || snapshot.status === "blocked") {
      return false;
    }
    const activeGroupWindows = snapshot.windows.filter(
      (window) => typeof window.resetAt === "number" && window.resetAt > now,
    );
    if (activeGroupWindows.length === 0) {
      return false;
    }
    if (snapshot.windows.some((window) => window.blocked === true)) {
      return false;
    }
    return activeGroupWindows.every((window) => window.usedPercent < FULL_UTILIZATION);
  }
  if (snapshot.extraUsage?.canServe === true) {
    return true;
  }
  if (
    snapshot.windows.some(
      (window) =>
        windowBlockedUntilLater(window, now) ||
        (snapshot.usageKind === "cpa-key-billing" && window.accountWide !== false && window.blocked === true),
    )
  ) {
    return false;
  }
  return activeBoundedWindows.every((window) => window.usedPercent < FULL_UTILIZATION);
}

function reasonForWindow(label: string): string {
  const sep = label.lastIndexOf(" · ");
  const raw = sep >= 0 ? label.slice(sep + 3) : label;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "week" || normalized === "weekly") {
    return "weekly-limit";
  }
  return `${normalized || "usage"}-limit`;
}

export const usageMeterStrategy: CooldownStrategy = {
  id: "usage-meter",
  evaluate(ctx: CooldownContext): CooldownDecision | null {
    // Extra usage pays past a maxed window, so there is nothing to cool down.
    if (ctx.usage?.extraUsage?.canServe === true) {
      return null;
    }
    const windows = ctx.usage?.windows ?? [];
    let best: CooldownDecision | null = null;
    for (const window of windows) {
      if (window.accountWide === false) {
        continue;
      }
      if (window.usedPercent < FULL_UTILIZATION) {
        continue;
      }
      if (typeof window.resetAt !== "number" || window.resetAt <= ctx.now) {
        continue;
      }
      if (!best || window.resetAt > best.until) {
        best = {
          until: window.resetAt,
          reason: reasonForWindow(window.label),
        };
      }
    }
    if (best) {
      return best;
    }
    // Multi-group accounts (Antigravity) stay active while any group still serves;
    // when every reported group is blocked (`status: "blocked"`), cool the account
    // until the earliest group recovers.
    if (ctx.usage?.status === "blocked") {
      const groups = groupMultiGroupWindows(windows);
      if (groups) {
        let earliestGroupRecovery: CooldownDecision | null = null;
        for (const groupWindows of groups.values()) {
          let groupBlock: CooldownDecision | null = null;
          for (const window of groupWindows) {
            if (window.usedPercent < FULL_UTILIZATION && window.blocked !== true) {
              continue;
            }
            const until = windowResetAhead(window, ctx.now);
            if (until === undefined) {
              continue;
            }
            if (!groupBlock || until > groupBlock.until) {
              groupBlock = { until, reason: reasonForWindow(window.label) };
            }
          }
          if (!groupBlock) {
            return null;
          }
          if (!earliestGroupRecovery || groupBlock.until < earliestGroupRecovery.until) {
            earliestGroupRecovery = groupBlock;
          }
        }
        return earliestGroupRecovery;
      }
    }
    return null;
  },
};
