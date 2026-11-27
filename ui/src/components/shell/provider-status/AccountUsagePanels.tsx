/**
 * The meters in the provider panel's detail: the shared `UsageBar` for each limit, the extra usage and the balance,
 * or, for a provider counted from the local session index (Ollama, or xAI before a sign-in's usage is read), its
 * tokens over three windows.
 */
import type { ProviderUsageSnapshot } from "@/gateway/jobsApi";
import { formatProviderUsageBalance, providerUsageAccountIssue } from "@/gateway/providerUsage";
import { ExtraUsageRow } from "@/components/ExtraUsageRow";
import { UsageBar } from "@/components/UsageBar";
import { cn } from "@/lib/utils";
import { formatTokenCount, type SessionTokenUsage } from "./header-chips";
import { MACHINE_SIGN_IN_NO_QUOTA_LINE } from "@/lib/machineSignIn";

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
  if (provider.windows.length === 0 && !provider.balance) {
    // A sign-in held on a computer (Google Antigravity) has no reading to wait for: Google shares none.
    if (provider.signIn) {
      return (
        <p className="px-4 py-3 text-[13px] text-muted-foreground" data-machine-usage-unshared>
          {MACHINE_SIGN_IN_NO_QUOTA_LINE}
        </p>
      );
    }
    const reason =
      provider.refreshIssue || actionableIssue || legacyError
        ? (actionableIssue?.message ??
          provider.refreshIssue?.issue?.message ??
          provider.refreshIssue?.message ??
          legacyError ??
          "Usage information is temporarily unavailable.")
        : provider.lastSuccessAt !== undefined || provider.observedAt !== undefined
          ? "No usage limits reported for this account."
          : "Waiting for the first usage reading.";
    return <p className="px-4 py-3 text-[13px] text-muted-foreground">{reason}</p>;
  }
  return (
    <div className="space-y-3 px-4 pb-1 pt-3" data-provider-usage>
      {provider.windows.map((w, i) => (
        <UsageBar key={`${w.label}-${i}`} label={w.label} percent={w.usedPercent} resetAt={w.resetAt} />
      ))}
      <ExtraUsageRow snapshot={provider} />
      {provider.balance ? (
        <div className={cn("flex items-center justify-between gap-3 pb-2", provider.windows.length > 0 && "border-t border-border pt-2")}>
          <span className="text-[13px] font-medium text-foreground">{provider.balance.label}</span>
          <span className="text-[13px] font-semibold tabular-nums text-foreground">{formatProviderUsageBalance(provider.balance)}</span>
        </div>
      ) : null}
    </div>
  );
}
