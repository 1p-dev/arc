/**
 * The selected account's detail in the provider panel (redrawn 2026-11-14, in the account window's language:
 * `components/provider-detail/`). The account's logo, its name by the one rule, the plan tag and how it bills, and its
 * status, as the account window's header draws them; then any alert as one red line, never a bordered box (B61:
 * "an alert is a red value and red meter bars"), with "Clear cooldown" as a quiet action at the end of the sentence;
 * then the meters, the shared `UsageBar`; then the provider's service status page.
 */
import { Activity, Check, ChevronRight, ExternalLink, Volume2, VolumeX } from "lucide-react";
import type { ProviderAccount } from "@/gateway/jobsApi";
import type { ProviderAccountCooldown, ProviderAccountIssue } from "@/gateway/providerUsage";
import type { UsedForRow } from "@/gateway/accountUsedFor";
import { ProviderLogo } from "@/components/ProviderLogo";
import { providerStatusUrl } from "@/components/ProviderDetailModal";
import { PlanTag } from "@/components/provider-detail/PlanTag";
import { billingLines } from "@/components/provider-detail/billing-lines";
import { BillingChip } from "@/components/routing-list/BillingChip";
import type { ProviderAlertMuteMode } from "@/lib/provider-alert-mutes";
import { cn } from "@/lib/utils";
import { ShellTouchReach } from "../corner-segments";
import { headerChipProviderId, type HeaderChip, type HeaderStatusTab } from "./header-chips";
import { detailFlag, detailString, planTierLabel } from "./account-plan";
import { AccountAlertLine } from "./AccountAlertLine";
import { ProviderUsagePanel, TokenUsagePanel } from "./AccountUsagePanels";
import { QUIET_ACTION_CLASS } from "./panel-classes";
import type { HeaderTileState } from "./tile-state";

/** The provider id a chip's service status page is published under. */
function providerStatusId(chip: HeaderChip): string | undefined {
  return (
    chip.provider?.provider ??
    chip.account?.provider ??
    (chip.family === "Claude"
      ? "anthropic"
      : chip.family === "ChatGPT"
        ? "openai-codex"
        : chip.family === "Kimi Code"
          ? "kimi"
          : chip.family === "Kimi API"
            ? "moonshot"
            : chip.family === "Grok"
              ? "xai"
              : undefined)
  );
}

/** An account the details window can say something about: one with a name, an email or a plan. */
export function accountHasDetails(account: ProviderAccount | null): account is ProviderAccount {
  return Boolean(account && (account.customName || account.email || account.planLabel));
}

/**
 * The provider's alert mute (B61): a toggle in the selected account's header, one per account. Three looks: a muted
 * speaker normally; the speaker in the alert red while an alert is current (seen included); pressed on the Active
 * tone when muted for good. The visible word starts the accessible name (WCAG 2.5.3).
 */
function ProviderAlertMuteControl({
  providerName,
  alertStateKey,
  muteMode,
  onMuteForever,
  onUnmute,
}: {
  providerName: string;
  alertStateKey: string | null;
  muteMode: ProviderAlertMuteMode;
  onMuteForever: () => void;
  onUnmute: () => void;
}) {
  const permanentlyMuted = muteMode === "forever";
  const label = permanentlyMuted ? `Unmute ${providerName} alerts` : `Mute ${providerName} alerts permanently`;
  return (
    <button
      type="button"
      onClick={permanentlyMuted ? onUnmute : onMuteForever}
      className={cn(
        QUIET_ACTION_CLASS,
        "pl-2",
        permanentlyMuted && "bg-sidebar-primary text-foreground hover:bg-sidebar-primary dark:hover:bg-sidebar-primary",
      )}
      aria-label={label}
      aria-pressed={permanentlyMuted}
      title={label}
    >
      {permanentlyMuted ? (
        <VolumeX className="h-[15px] w-[15px] shrink-0" strokeWidth={1.75} aria-hidden />
      ) : (
        <Volume2
          className={cn("h-[15px] w-[15px] shrink-0", alertStateKey && "text-red-700 dark:text-red-400")}
          strokeWidth={1.75}
          aria-hidden
        />
      )}
      <span>{permanentlyMuted ? "Unmute" : "Mute"}</span>
      <ShellTouchReach />
    </button>
  );
}

/** Subscription status and extra usage, from a Claude account's `details`; nothing for providers without them. */
function AccountStatusLine({ account }: { account: ProviderAccount }) {
  const status = detailString(account, "subscriptionStatus");
  const extraUsage = detailFlag(account, "hasExtraUsageEnabled");
  if (!status && !extraUsage) return null;
  const active = status === "active";
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
      {status && (
        <span className="inline-flex items-center gap-1">
          <span
            aria-hidden
            className={cn(
              "h-1.5 w-1.5 rounded-full [corner-shape:round]",
              active ? "bg-[hsl(var(--status-done))]" : "bg-[hsl(var(--status-warn))]",
            )}
          />
          {active ? "Active" : status.replace(/_/g, " ")}
        </span>
      )}
      {status && extraUsage && <span aria-hidden>·</span>}
      {extraUsage && <span>Extra usage on</span>}
    </div>
  );
}

/**
 * The header: the logo, the name, and under it who the account is, its plan and how it bills, then its status. The
 * provider leads the line under the name only when the name is the operator's own or an email, so it never repeats
 * the title (the account window's rule). With an account to show, the block opens the account window.
 */
function AccountHeader({
  tab,
  uses,
  onOpenDetails,
}: {
  tab: HeaderStatusTab;
  uses: ReadonlyArray<Pick<UsedForRow, "kind" | "phrase">> | undefined;
  onOpenDetails: () => void;
}) {
  const { chip, label } = tab;
  const account = chip.account;
  const hasDetails = accountHasDetails(account);
  const named = Boolean(account?.customName?.trim());
  const subtitle = [
    label.startsWith(chip.family) ? undefined : chip.family,
    named ? account?.email : undefined,
    account?.orgName,
  ].filter((part): part is string => Boolean(part));
  const lines = billingLines(uses);
  const verified = Boolean(account?.email) && account !== null && detailFlag(account, "emailVerified");

  const body = (
    <span className="flex min-w-0 items-start gap-3">
      <ProviderLogo providerId={headerChipProviderId(chip)} name={chip.family} className="mt-0.5 h-9 w-9 rounded-[10px]" />
      <span className="block min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[15px] font-semibold leading-5 text-foreground" title={label} data-account-name>
            {label}
          </span>
          {verified ? <Check className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--status-done))]" aria-label="Email verified" /> : null}
          {hasDetails ? (
            <ChevronRight
              aria-hidden
              className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60 transition-colors group-hover:text-muted-foreground"
            />
          ) : null}
        </span>
        {subtitle.length > 0 || (account && planTierLabel(account)) || lines.length > 0 ? (
          <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
            {subtitle.map((part, index) => (
              <span key={index} className="flex min-w-0 items-center gap-1.5">
                {index > 0 ? <span aria-hidden>·</span> : null}
                <span className="min-w-0 truncate">{part}</span>
              </span>
            ))}
            <PlanTag plan={account ? planTierLabel(account) : undefined} />
            {lines.map((line) => (
              <BillingChip key={line.phrase} phrase={line.phrase} />
            ))}
          </span>
        ) : null}
        {account ? <AccountStatusLine account={account} /> : null}
      </span>
    </span>
  );

  if (!hasDetails) return <div className="min-w-0 flex-1 px-2 py-1.5">{body}</div>;
  return (
    <button
      type="button"
      onClick={onOpenDetails}
      title="View full account details"
      className={cn(
        "group min-w-0 flex-1 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-accent dark:hover:bg-sidebar-primary",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-popover",
      )}
    >
      {body}
    </button>
  );
}

export function AccountStatusDetail({
  tab,
  state,
  cooled,
  healthIssue,
  alertStateKey,
  muteMode,
  uses,
  now,
  onClose,
  onOpenDetails,
  onStatusRefresh,
  onMuteForever,
  onUnmute,
}: {
  tab: HeaderStatusTab;
  state: HeaderTileState;
  cooled: ProviderAccountCooldown | null;
  healthIssue: ProviderAccountIssue | null;
  alertStateKey: string | null;
  muteMode: ProviderAlertMuteMode;
  /** The account's Used for answer, for its billing chips; undefined until read, or for a provider with none. */
  uses: ReadonlyArray<Pick<UsedForRow, "kind" | "phrase">> | undefined;
  now: number;
  onClose: () => void;
  onOpenDetails: () => void;
  onStatusRefresh: () => void;
  onMuteForever: () => void;
  onUnmute: () => void;
}) {
  const { chip } = tab;
  const statusId = providerStatusId(chip);
  const statusUrl = statusId ? providerStatusUrl(statusId) : undefined;
  return (
    <div data-account-detail>
      <div className="flex items-start gap-1 px-2 pb-1.5 pt-2.5">
        <AccountHeader tab={tab} uses={uses} onOpenDetails={onOpenDetails} />
        <span className="shrink-0 pr-0.5 pt-1.5">
          <ProviderAlertMuteControl
            providerName={tab.title}
            alertStateKey={alertStateKey}
            muteMode={muteMode}
            onMuteForever={onMuteForever}
            onUnmute={onUnmute}
          />
        </span>
      </div>

      <AccountAlertLine
        chip={chip}
        name={tab.label}
        state={state}
        cooled={cooled}
        healthIssue={healthIssue}
        now={now}
        onStatusRefresh={onStatusRefresh}
      />

      <div className="border-t border-border">
        {chip.provider ? (
          <ProviderUsagePanel provider={chip.provider} />
        ) : chip.family === "Ollama" || chip.family === "Grok" ? (
          <TokenUsagePanel name={chip.family} tokenUsage={chip.tokenUsage} />
        ) : (
          <p className="px-4 py-3 text-[13px] text-muted-foreground">Usage information is not available yet.</p>
        )}
      </div>

      {statusUrl && (
        <a
          href={statusUrl}
          target="_blank"
          rel="noreferrer noopener"
          onClick={onClose}
          className={cn(
            "flex min-h-10 items-center justify-between gap-2 border-t border-border px-4 text-[13px] text-muted-foreground transition-colors",
            "hover:bg-accent hover:text-foreground dark:hover:bg-sidebar-primary [@media(pointer:coarse)]:min-h-11",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          )}
          title="Service status"
        >
          <span className="flex items-center gap-1.5">
            <Activity aria-hidden className="h-3.5 w-3.5" />
            Service status
          </span>
          <ExternalLink aria-hidden className="h-3 w-3" />
        </a>
      )}
    </div>
  );
}
