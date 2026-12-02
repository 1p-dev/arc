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
import {
  headerChipProviderId,
  isCpaKeyBillingUsage,
  isRouterUsage,
  type HeaderChip,
  type HeaderStatusTab,
} from "./header-chips";
import { accountHasDetails, detailFlag, detailString, planTierLabel } from "./account-plan";
import { AccountAlertLine } from "./AccountAlertLine";
import { ProviderUsagePanel, TokenUsagePanel } from "./AccountUsagePanels";
import { QUIET_ACTION_CLASS } from "./panel-classes";
import { RouterAccountsPanel } from "./RouterAccountsPanel";
import type { HeaderTileState } from "./tile-state";

/** The provider id a chip's service status page is published under. */
function providerStatusId(chip: HeaderChip): string | undefined {
  if (chip.provider?.provider) return chip.provider.provider.toLowerCase();
  if (chip.account?.provider) return chip.account.provider.toLowerCase();
  if (chip.family === "Ollama" || chip.family === "Google") return undefined;
  return headerChipProviderId(chip);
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

/**
 * The account's tags in one wrapping row under its name: the plan tag, how it bills (the routing list's billing
 * chips, from the account's Used for answer) and, for a Claude account, its subscription's status and extra usage.
 */
function AccountTags({
  plan,
  uses,
  account,
}: {
  plan: string | undefined;
  uses: ReadonlyArray<Pick<UsedForRow, "kind" | "phrase">> | undefined;
  account: ProviderAccount | null;
}) {
  const lines = billingLines(uses);
  const status = account ? detailString(account, "subscriptionStatus") : undefined;
  const extraUsage = account ? detailFlag(account, "hasExtraUsageEnabled") : false;
  if (!plan && lines.length === 0 && !status && !extraUsage) return null;
  const active = status === "active";
  return (
    <span className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
      {/* In dark the tag's muted fill is the popover's own colour; the Active tone, the chips' dark tone, keeps it a tag. */}
      <PlanTag plan={plan} className="dark:bg-sidebar-primary" />
      {lines.map((line) => (
        <BillingChip key={line.phrase} phrase={line.phrase} />
      ))}
      {status ? (
        <span className="inline-flex items-center gap-1 pl-0.5">
          <span
            aria-hidden
            className={cn(
              "h-1.5 w-1.5 rounded-full [corner-shape:round]",
              active ? "bg-[hsl(var(--status-done))]" : "bg-[hsl(var(--status-warn))]",
            )}
          />
          {active ? "Active" : status.replace(/_/g, " ")}
        </span>
      ) : null}
      {status && extraUsage ? <span aria-hidden>·</span> : null}
      {extraUsage ? <span>Extra usage on</span> : null}
    </span>
  );
}

/**
 * The header: the logo, the name, and under it who the account is, then its plan, how it bills and its status. The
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
  const subtitle = chip.routerFamily
    ? [
        chip.routerAccountRef && !label.startsWith(chip.routerFamily.label) ? chip.routerFamily.label : undefined,
        `via ${chip.routerFamily.routerLabel}`,
      ].filter((part): part is string => Boolean(part))
    : chip.routerAccount
      ? [
          chip.routerAccount.familyLabel && !label.startsWith(chip.routerAccount.familyLabel)
            ? chip.routerAccount.familyLabel
            : undefined,
          named && account?.routerAccount?.label && account.routerAccount.label !== label
            ? account.routerAccount.label
            : undefined,
          `via ${chip.routerAccount.routerLabel}`,
        ].filter((part): part is string => Boolean(part))
      : [
          label.startsWith(chip.family) ? undefined : chip.family,
          named ? account?.email : undefined,
          account?.orgName,
        ].filter((part): part is string => Boolean(part));
  const verified = Boolean(account?.email) && account !== null && detailFlag(account, "emailVerified");

  const body = (
    <span className="flex min-w-0 items-start gap-3">
      <ProviderLogo
        providerId={
          chip.routerFamily?.company ??
          chip.routerAccount?.company ??
          (chip.family === "Google" ? "google" : headerChipProviderId(chip))
        }
        name={chip.routerFamily?.label ?? chip.routerAccount?.familyLabel ?? chip.family}
        className="mt-0.5 h-9 w-9 rounded-[10px]"
      />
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
        {subtitle.length > 0 ? (
          // One run of text, each dot held to the word before it, so a wrapped line never starts with a dot.
          <span className="mt-0.5 block text-xs leading-[18px] text-muted-foreground [overflow-wrap:anywhere]">
            {subtitle.join("\u00a0· ")}
          </span>
        ) : null}
        {/* A harness sign-in's plan (or a cpa-key-billing / router-family plan) comes directly from its usage snapshot. */}
        <AccountTags
          plan={
            chip.routerAccount
              ? chip.routerAccount.planName
              : chip.provider?.signIn || isCpaKeyBillingUsage(chip.provider) || chip.routerFamily
                ? chip.provider?.plan
                : account
                  ? planTierLabel(account)
                  : undefined
          }
          uses={uses}
          account={account}
        />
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

      {(() => {
        if (!chip.provider) {
          return (
            <div className="border-t border-border">
              {chip.countsTokens ? (
                <TokenUsagePanel name={chip.family} tokenUsage={chip.tokenUsage} />
              ) : chip.routerFamily || chip.routerAccount ? (
                <p className="px-4 py-3 text-[13px] text-muted-foreground">
                  Waiting for the first usage reading from {(chip.routerFamily ?? chip.routerAccount)!.routerLabel}.
                </p>
              ) : (
                <p className="px-4 py-3 text-[13px] text-muted-foreground">Usage information is not available yet.</p>
              )}
            </div>
          );
        }
        const router = isRouterUsage(chip.provider);
        const hasRouterAccounts = (chip.provider.routerAccounts?.length ?? 0) > 0;
        const hasFailure = Boolean(chip.provider.error || chip.provider.issue || chip.provider.refreshIssue);
        // One account's tile behind a router: its own row (state, windows, requests) and, when the router's read
        // failed, only the reason; its windows are in its row already.
        if (chip.routerAccountRef && hasRouterAccounts) {
          return (
            <div className="border-t border-border">
              {hasFailure ? <ProviderUsagePanel provider={{ ...chip.provider, windows: [] }} /> : null}
              <div className={hasFailure ? "border-t border-border" : undefined}>
                <RouterAccountsPanel accounts={chip.provider.routerAccounts ?? []} single now={now} />
              </div>
            </div>
          );
        }
        const restingOnly = !router && Boolean(chip.provider.resting) && chip.provider.windows.length === 0 && !chip.provider.balance && !hasFailure;
        if (restingOnly) return null;
        const showUsagePanel = !router || chip.provider.windows.length > 0 || hasFailure || !hasRouterAccounts;
        const showRouterPanel = router && (hasRouterAccounts || (!hasFailure && !chip.provider.refreshing));
        return (
          <div className="border-t border-border">
            {showUsagePanel ? <ProviderUsagePanel provider={chip.provider} /> : null}
            {showRouterPanel ? (
              <div className={showUsagePanel ? "border-t border-border" : undefined}>
                <RouterAccountsPanel
                  accounts={chip.provider.routerAccounts ?? []}
                  familyLabel={chip.routerFamily?.label}
                  routerLabel={chip.routerFamily?.routerLabel}
                  now={now}
                />
              </div>
            ) : null}
          </div>
        );
      })()}

      {chip.routerAccountRef && chip.routerFamily ? (
        <p className="border-t border-border px-4 py-2.5 text-xs text-muted-foreground" data-router-managed>
          Managed in {chip.routerFamily.routerLabel}: order, on/off and pin for this account are set there.
        </p>
      ) : null}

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
