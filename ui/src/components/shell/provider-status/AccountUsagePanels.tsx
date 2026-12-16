/**
 * The meters in the provider panel's detail: the shared `UsageBar` for each limit, the extra usage and the balance,
 * or, for a provider counted from the local session index (Ollama, or xAI before a sign-in's usage is read), its
 * tokens over three windows.
 */
import type { ProviderUsageSnapshot } from "@/gateway/jobsApi";
import {
  formatProviderUsageBalance,
  providerUsageAccountIssue,
  type ProviderUsageWindowDimension,
} from "@/gateway/providerUsage";
import { ExtraUsageRow } from "@/components/ExtraUsageRow";
import { UsageBar } from "@/components/UsageBar";
import { cn } from "@/lib/utils";
import { formatTokenCount, isCpaKeyBillingUsage, type SessionTokenUsage } from "./header-chips";
import { machineUsageGroups } from "@/lib/machineSignIn";

const CPA_KEY_BILLING_PER_KEY_NOTE = "Plan limits apply per key, not as a shared team budget.";

function formatDimensionAmount(raw: string, currency?: string): string {
  const num = Number(raw);
  if (!Number.isFinite(num)) return currency ? `${raw} ${currency}` : raw;
  if (currency) {
    try {
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency,
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(num);
    } catch {
      return `${num.toFixed(2)} ${currency}`;
    }
  }
  return num.toLocaleString("en-US");
}

function formatDimensionDetail(dim: ProviderUsageWindowDimension): { label: string; value: string } {
  if (dim.blocked) {
    const label =
      dim.metric === "amount"
        ? dim.currency
          ? `Spend (${dim.currency})`
          : "Spend"
        : dim.metric === "tokens"
          ? "Tokens"
          : "Requests";
    return { label, value: "Blocked" };
  }
  if (dim.metric === "amount") {
    return {
      label: dim.currency ? `Spend (${dim.currency})` : "Spend",
      value: `${formatDimensionAmount(dim.remaining, dim.currency)} / ${formatDimensionAmount(dim.limit, dim.currency)} left`,
    };
  }
  const remainingNum = Number(dim.remaining);
  const limitNum = Number(dim.limit);
  if (dim.metric === "tokens") {
    const remainingText = Number.isFinite(remainingNum) ? formatTokenCount(remainingNum) : dim.remaining;
    const limitText = Number.isFinite(limitNum) ? formatTokenCount(limitNum) : dim.limit;
    return { label: "Tokens", value: `${remainingText} / ${limitText} left` };
  }
  const remainingText = Number.isFinite(remainingNum) ? remainingNum.toLocaleString("en-US") : dim.remaining;
  const limitText = Number.isFinite(limitNum) ? limitNum.toLocaleString("en-US") : dim.limit;
  return { label: "Requests", value: `${remainingText} / ${limitText} left` };
}

export function TokenUsagePanel({ name, tokenUsage }: { name: string; tokenUsage: SessionTokenUsage | null }) {
  if (!tokenUsage || tokenUsage.week.totalTokens === 0) {
    return (
      <p className="px-4 py-3 text-[13px] text-muted-foreground">
        Idle: no usage tracked yet. Once {name} runs a request through the runtime, usage will appear here.
      </p>
    );
  }
  return (
    <div className="space-y-2.5 px-4 py-3">
      {(
        [
          { label: "Last hour", bucket: tokenUsage.hour },
          { label: "Last 24 hours", bucket: tokenUsage.day },
          { label: "Last 7 days", bucket: tokenUsage.week },
        ] as const
      ).map(({ label, bucket }) => (
        <div key={label} className="flex flex-col gap-0.5">
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-medium text-foreground">{label}</span>
            <span className="text-[13px] font-semibold tabular-nums text-foreground">
              {bucket.totalTokens > 0 ? formatTokenCount(bucket.totalTokens) : "None"}
            </span>
          </div>
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>tokens</span>
            <span className="tabular-nums">
              {bucket.sessionCount} session{bucket.sessionCount === 1 ? "" : "s"}
            </span>
          </div>
        </div>
      ))}
      <p className="border-t border-border pt-2 text-xs text-muted-foreground">
        Counted from the local session index, because {name} reports no usage limits here.
      </p>
    </div>
  );
}

/** The account's meters, its extra usage and its balance, or a line saying why there are none. */
export function ProviderUsagePanel({ provider }: { provider: ProviderUsageSnapshot }) {
  const actionableIssue = providerUsageAccountIssue(provider);
  const legacyError = provider.refreshIssue ? null : provider.error;
  const isCpaKeyBilling = isCpaKeyBillingUsage(provider);
  if (provider.windows.length === 0 && !provider.balance) {
    // A paired-computer sign-in whose computer has not reported quota yet.
    if (provider.signIn) {
      return (
        <p className="px-4 py-3 text-[13px] text-muted-foreground" data-machine-usage-unshared>
          Quota not reported by this computer yet.
        </p>
      );
    }
    const hasFailure = Boolean(provider.refreshIssue || actionableIssue || legacyError);
    if (!hasFailure && isCpaKeyBilling && (provider.plan === "No plan" || provider.plan === "Unlimited")) {
      return (
        <div className="space-y-2 px-4 py-3" data-player-one-no-plan>
          <p className="text-[13px] text-muted-foreground">
            {provider.plan === "Unlimited"
              ? "Unlimited plan assigned to this key (no usage limits)."
              : "No plan assigned to this key (no usage limits)."}
          </p>
          <p className="text-xs text-muted-foreground/80">{CPA_KEY_BILLING_PER_KEY_NOTE}</p>
        </div>
      );
    }
    if (!hasFailure && provider.resting) {
      return null;
    }
    const reason =
      hasFailure
        ? (actionableIssue?.message ??
          provider.refreshIssue?.issue?.message ??
          provider.refreshIssue?.message ??
          legacyError ??
          "Usage information is temporarily unavailable.")
        : provider.status === "active"
          ? "No usage limits observed yet."
          : provider.lastSuccessAt !== undefined || provider.observedAt !== undefined
            ? "No usage limits reported for this account."
            : "Waiting for the first usage reading.";
    return <p className="px-4 py-3 text-[13px] text-muted-foreground">{reason}</p>;
  }
  const extraDimensions = provider.windows.flatMap((w) =>
    (w.dimensions ?? []).map((dim, idx) => ({
      key: `${w.label}-${dim.metric}-${idx}`,
      windowLabel: w.label,
      blocked: dim.blocked === true,
      ...formatDimensionDetail(dim),
    })),
  );
  const machineGroups = provider.signIn ? machineUsageGroups(provider.windows) : [];
  const renderGroupedMachineUsage = Boolean(provider.signIn) && machineGroups.some((group) => Boolean(group.title));
  return (
    <div className="space-y-3 px-4 pb-1 pt-3" data-provider-usage>
      {renderGroupedMachineUsage ? (
        <div
          className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(220px,1fr))]"
          data-machine-usage
        >
          {machineGroups.map((group) => (
            <div key={group.title || "default"} className="min-w-0 space-y-2.5" data-machine-usage-group={group.title}>
              {group.title ? <p className="text-xs font-medium text-foreground">{group.title}</p> : null}
              {group.windows.map((w, i) => (
                <UsageBar
                  key={`${w.label}-${i}`}
                  label={w.span}
                  percent={w.usedPercent}
                  resetAt={w.resetAt}
                  reads="left"
                  blocked={w.blocked}
                  retryAt={w.retryAt}
                />
              ))}
            </div>
          ))}
        </div>
      ) : (
        provider.windows.map((w, i) => (
          <UsageBar
            key={`${w.label}-${i}`}
            label={w.label}
            percent={w.usedPercent}
            resetAt={w.resetAt}
            reads={isCpaKeyBilling || Boolean(provider.signIn) ? "left" : "used"}
            blocked={w.blocked}
            retryAt={w.retryAt}
          />
        ))
      )}
      {extraDimensions.length > 0 ? (
        <div className="space-y-1.5 border-t border-border pt-2" data-window-dimensions-detail>
          <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground/80">
            Other window limits
          </div>
          {extraDimensions.map((entry) => (
            <div key={entry.key} className="flex items-center justify-between gap-3 text-xs">
              <span className="truncate text-muted-foreground">
                {provider.windows.length > 1 ? `${entry.windowLabel} · ${entry.label}` : entry.label}
              </span>
              <span
                className={cn(
                  "shrink-0 tabular-nums font-medium",
                  entry.blocked ? "text-red-700 dark:text-red-400" : "text-foreground",
                )}
              >
                {entry.value}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      <ExtraUsageRow snapshot={provider} />
      {provider.balance ? (
        <div className={cn("flex items-center justify-between gap-3 pb-2", provider.windows.length > 0 && "border-t border-border pt-2")}>
          <span className="text-[13px] font-medium text-foreground">{provider.balance.label}</span>
          <span className="text-[13px] font-semibold tabular-nums text-foreground">{formatProviderUsageBalance(provider.balance)}</span>
        </div>
      ) : null}
      {isCpaKeyBilling ? (
        <p className="border-t border-border pb-2 pt-2 text-xs text-muted-foreground" data-player-one-per-key-note>
          {CPA_KEY_BILLING_PER_KEY_NOTE}
        </p>
      ) : null}
    </div>
  );
}
