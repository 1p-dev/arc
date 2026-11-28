import { clampPercent } from "./provider-usage.shared.js";
import type { ProviderUsageBalance, ProviderUsageSnapshot, UsageSummary, UsageWindow } from "./provider-usage.types.js";

function formatBalance(balance: ProviderUsageBalance): string {
  const amount =
    balance.currency === "USD"
      ? `$${balance.amount}`
      : balance.currency === "CNY"
        ? `CN¥${balance.amount}`
        : `${balance.currency} ${balance.amount}`;
  return `${balance.label} ${amount}`;
}

/** Time left to a reset, or its date (in `timeZone`, else this host's) when it is a week or more away. */
function formatResetRemaining(targetMs?: number, now?: number, timeZone?: string): string | null {
  if (!targetMs) {
    return null;
  }
  const base = now ?? Date.now();
  const diffMs = targetMs - base;
  if (diffMs <= 0) {
    return "now";
  }

  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 60) {
    return `${diffMins}m`;
  }

  const hours = Math.floor(diffMins / 60);
  const mins = diffMins % 60;
  if (hours < 24) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }

  const days = Math.floor(hours / 24);
  if (days < 7) {
    return `${days}d ${hours % 24}h`;
  }

  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    month: "short",
    day: "numeric",
  }).format(new Date(targetMs));
}

function formatWindowShort(window: UsageWindow, now?: number): string {
  const targetMs = window.blocked ? (window.retryAt ?? window.resetAt) : window.resetAt;
  const reset = formatResetRemaining(targetMs, now);
  const resetSuffix = reset ? ` ⏱${reset}` : "";
  if (window.blocked) {
    return `Blocked (${window.label}${resetSuffix})`;
  }
  const remaining = clampPercent(100 - window.usedPercent);
  return `${remaining.toFixed(0)}% left (${window.label}${resetSuffix})`;
}

export function formatUsageWindowSummary(
  snapshot: ProviderUsageSnapshot,
  opts?: {
    now?: number;
    maxWindows?: number;
    includeResets?: boolean;
    /** The zone a reset's date is given in. A reader that is a model passes one: never the host's. */
    timeZone?: string;
  },
): string | null {
  if (snapshot.error) {
    return null;
  }
  if (snapshot.windows.length === 0 && !snapshot.balance) {
    return null;
  }
  const now = opts?.now ?? Date.now();
  const maxWindows =
    typeof opts?.maxWindows === "number" && opts.maxWindows > 0
      ? Math.min(opts.maxWindows, snapshot.windows.length)
      : snapshot.windows.length;
  const includeResets = opts?.includeResets ?? false;
  const windows = snapshot.windows.slice(0, maxWindows);
  const parts = windows.map((window) => {
    const targetMs = window.blocked ? (window.retryAt ?? window.resetAt) : window.resetAt;
    const reset = includeResets ? formatResetRemaining(targetMs, now, opts?.timeZone) : null;
    const resetSuffix = reset ? ` ⏱${reset}` : "";
    if (window.blocked) {
      return `${window.label} Blocked${resetSuffix}`;
    }
    const remaining = clampPercent(100 - window.usedPercent);
    return `${window.label} ${remaining.toFixed(0)}% left${resetSuffix}`;
  });
  if (snapshot.balance) {
    parts.push(formatBalance(snapshot.balance));
  }
  return parts.join(" · ");
}

export function formatUsageSummaryLine(
  summary: UsageSummary,
  opts?: { now?: number; maxProviders?: number },
): string | null {
  const providers = summary.providers
    .filter((entry) => (entry.windows.length > 0 || entry.balance) && !entry.error)
    .slice(0, opts?.maxProviders ?? summary.providers.length);
  if (providers.length === 0) {
    return null;
  }

  const parts = providers.map((entry) => {
    if (entry.windows.length === 0 && entry.balance) {
      return `${entry.displayName} ${formatBalance(entry.balance)}`;
    }
    const window = entry.windows.reduce((best, next) => (next.usedPercent > best.usedPercent ? next : best));
    const balanceSuffix = entry.balance ? ` · ${formatBalance(entry.balance)}` : "";
    return `${entry.displayName} ${formatWindowShort(window, opts?.now)}${balanceSuffix}`;
  });
  return `📊 Usage: ${parts.join(" · ")}`;
}

export function formatUsageReportLines(summary: UsageSummary, opts?: { now?: number }): string[] {
  if (summary.providers.length === 0) {
    return ["Usage: no provider usage available."];
  }

  const lines: string[] = ["Usage:"];
  for (const entry of summary.providers) {
    const planSuffix = entry.plan ? ` (${entry.plan})` : "";
    if (entry.error) {
      lines.push(`  ${entry.displayName}${planSuffix}: ${entry.error}`);
      continue;
    }
    if (entry.windows.length === 0 && entry.balance) {
      lines.push(`  ${entry.displayName}${planSuffix}: ${formatBalance(entry.balance)}`);
      continue;
    }
    if (entry.windows.length === 0) {
      lines.push(`  ${entry.displayName}${planSuffix}: no data`);
      continue;
    }
    lines.push(`  ${entry.displayName}${planSuffix}`);
    for (const window of entry.windows) {
      const remaining = clampPercent(100 - window.usedPercent);
      const reset = formatResetRemaining(window.resetAt, opts?.now);
      const resetSuffix = reset ? ` · resets ${reset}` : "";
      lines.push(`    ${window.label}: ${remaining.toFixed(0)}% left${resetSuffix}`);
    }
    if (entry.balance) {
      lines.push(`    ${formatBalance(entry.balance)}`);
    }
  }
  return lines;
}
