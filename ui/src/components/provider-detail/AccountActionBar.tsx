import { useState } from "react";
import {
  Check,
  ChevronDown,
  Key,
  Loader2,
  ExternalLink,
  LogIn,
  Power,
  PowerOff,
  RefreshCw,
  Snowflake,
  Trash2,
  TriangleAlert,
  X,
  Zap,
} from "lucide-react";
import { Notice, NoticeText } from "@/components/ui/notice";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SWITCH_ON_ENDS_TRIAL } from "@/lib/billingPhrase";
import { formatAvailabilityUntil } from "@/lib/modelAvailability";
import { formatTimeUntil } from "@/lib/duration";
import { cn } from "@/lib/utils";
import {
  vendorAppealHref,
  vendorSuspensionRemoveSentence,
  vendorSuspensionSentence,
  type VendorSuspension,
} from "@/lib/vendor-suspension";
import type { CooldownRouterHold, ProviderIssue } from "@/gateway/providerUsage";

export const ACCOUNT_TEST_RESULT_LINE_CLASSES = "min-w-0 flex-1 truncate text-xs leading-5";

export const ACCOUNT_DISABLE_DURATIONS: { label: string; durationMs?: number }[] = [
  { label: "For 1 hour", durationMs: 60 * 60 * 1000 },
  { label: "For 2 hours", durationMs: 2 * 60 * 60 * 1000 },
  { label: "For 8 hours", durationMs: 8 * 60 * 60 * 1000 },
  { label: "For 24 hours", durationMs: 24 * 60 * 60 * 1000 },
  { label: "Until I turn it back on" },
];

export type AccountDetailTestState =
  | { status: "idle" }
  | { status: "testing" }
  | { status: "ok"; line: string }
  | { status: "fail"; title?: string; error?: string; method?: string; issue?: ProviderIssue };

export interface AccountDetailRefreshState {
  ok: boolean;
  text: string;
}

export interface AccountDetailActions {
  profileId: string;
  providerName: string;
  accountName: string;
  isMachine?: boolean;
  isOAuth?: boolean;
  /** Backing provider extension is not installed (Slice 6D): disable Test/Refresh/Reconnect, keep Remove enabled. */
  extensionNotInstalled?: boolean;
  /** Provider itself has been retired (D-1215): show only the plain retired notice and a single Remove button. */
  extensionRetired?: boolean;
  /** An API key its provider never uses: the notice says so and advises no extension. */
  keyNeverUsed?: boolean;
  /** Operator-facing hint from `onboard.status` explaining which extension is missing or retired. */
  missingExtensionHint?: string;
  /** External manager label for synced virtual accounts (e.g. "CLIProxyAPI"), replacing Remove with "Managed in <label>". */
  managedInLabel?: string;
  providerSwitchedOff?: boolean;
  switchingProvider?: boolean;
  /** What the notice says when switching the provider back on can add to a bill (`switchOnBillLine`). */
  switchOnBillLine?: string;
  /** True when switching the provider back on ends the Player One free trial (`switchOnEndsTrial`). */
  switchOnEndsTrial?: boolean;
  onTurnProviderOn?: () => void;
  /** Legacy env credential migration. */
  migratable?: boolean;
  migrating?: boolean;
  onMigrate?: () => void;
  /** "Use in Arc" master switch is off: Test is disabled with "Turn on Use in Arc to test" and cooldown/refresh actions pause. */
  notUsedInArc?: boolean;
  /** Operator disable / re-enable. */
  canDisable?: boolean;
  operatorDisabled?: boolean;
  disabling?: boolean;
  onTurnOff?: (durationMs?: number) => void;
  onTurnBackOn?: () => void;
  /** The vendor suspended the account: a notice with the appeal link replaces any reconnect or cooldown clear. */
  suspendedByProvider?: VendorSuspension | null;
  /** Signed-out reconnect. */
  signedOut?: boolean;
  /** Player One Trial, managed centrally (T-1207): no reconnect, and a signed-out account checks its plan instead. */
  managedByPlayerOne?: boolean;
  onSignInAgain?: () => void;
  /** Router-managed sign-in: opens Arc's router page instead of an API key form, naming the account to pick. */
  routerSignIn?: {
    href: string;
    routerLabel: string;
    accountName?: string;
  };
  /** Cooldown clearing. */
  cooldownDescription?: string;
  clearingCooldown?: boolean;
  onClearCooldown?: () => void;
  /** Plain router-side hold returned by `cooldowns.clear` when the upstream router is still holding the account. */
  routerHold?: CooldownRouterHold | null;
  onConfirmRouterHoldClear?: () => void;
  onDismissRouterHold?: () => void;
  nowMs?: number;
  /** Account test & its result. */
  test?: AccountDetailTestState;
  activeIssueTitle?: string;
  onTest?: () => void;
  /** OAuth token refresh or router account sync & its result. */
  refreshing?: boolean;
  onRefresh?: () => void;
  refreshTitle?: string;
  refreshMsg?: AccountDetailRefreshState;
  onDismissRefreshMsg?: () => void;
  /** Durable failed/unfinished last sign-in message. */
  lastSignInText?: string;
  onDismissLastSignIn?: () => void;
  /** Setup warnings moved from inline row footers into the window. */
  needsAddress?: boolean;
  onSetAddress?: () => void;
  stepOffered?: boolean;
  /** True when chat is held off while waiting for Allow (defaults to true when omitted). */
  stepOfferedChatOff?: boolean;
  onChooseUsedFor?: () => void;
  /** Pool-scoped removal from the open pool, plus full disconnect (D-1207 / T-1208). */
  poolName?: string;
  onRemoveFromPool?: () => void;
  onDisconnectClick?: () => void;
  disconnecting?: boolean;
  /** Legacy two-step removal (retained for isolated callers without pool/disconnect handlers). */
  removing?: boolean;
  confirmRemove?: boolean;
  onRemoveClick?: () => void;
}

const PILL_BASE =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(pointer:coarse)]:min-h-11";
const PILL_PRIMARY = "bg-primary text-primary-foreground hover:bg-primary/90";
const PILL_SECONDARY = "bg-card text-foreground shadow-surface hover:bg-accent";
const PILL_DANGER = "bg-card text-destructive shadow-surface hover:bg-destructive/10";
const PILL_DANGER_CONFIRM = "bg-destructive text-destructive-foreground hover:bg-destructive/90";
const NOTICE_ACTION_BTN =
  "inline-flex h-7 items-center rounded-full bg-card px-3 text-xs font-medium text-foreground shadow-surface transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11";

/**
 * Flush full-width header action strip for the unified account window: every
 * account lifecycle action (Clear cooldown, Turn back on, Sign in again,
 * Migrate, Test, Refresh, Turn off duration popover, and right-aligned Remove
 * or router-managed hint) plus inline test/refresh/sign-in feedback and setup
 * notices.
 */
export function AccountActionBar({ actions }: { actions: AccountDetailActions }) {
  const [turnOffOpen, setTurnOffOpen] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);

  const test = actions.test ?? { status: "idle" };
  const extRetired = actions.extensionRetired === true;
  const extMissing = !extRetired && actions.extensionNotInstalled === true;
  const extRetiredNotice =
    actions.missingExtensionHint?.trim() || `${actions.providerName} is no longer supported.`;
  const extMissingTooltip =
    actions.missingExtensionHint?.trim() || `${actions.providerName} extension is not installed.`;

  const notInArc = actions.notUsedInArc === true;
  const canSignInAgain = Boolean(
    !notInArc && !actions.operatorDisabled && !actions.suspendedByProvider && actions.signedOut,
  );
  const showRouterSignIn = Boolean(!extRetired && !extMissing && canSignInAgain && actions.routerSignIn);
  const hasLeftAction = extRetired
    ? false
    : extMissing
      ? !actions.isMachine
      : Boolean(actions.migratable && actions.onMigrate) ||
      Boolean(!notInArc && actions.operatorDisabled && !actions.providerSwitchedOff && actions.onTurnBackOn) ||
      Boolean(canSignInAgain && (actions.routerSignIn || actions.onSignInAgain)) ||
      Boolean(
        !notInArc &&
          !actions.isMachine &&
          !actions.operatorDisabled &&
          !actions.signedOut &&
          !actions.suspendedByProvider &&
          actions.cooldownDescription &&
          actions.onClearCooldown,
      ) ||
      Boolean(!actions.isMachine && (actions.onTest || notInArc)) ||
      Boolean((!notInArc || actions.managedInLabel) && actions.onRefresh) ||
      Boolean(!notInArc && !actions.operatorDisabled && !actions.providerSwitchedOff && actions.canDisable && actions.onTurnOff);
  const hasRightAction = extRetired
    ? Boolean(actions.onDisconnectClick || actions.onRemoveClick)
    : Boolean(
        actions.managedInLabel || actions.onRemoveFromPool || actions.onDisconnectClick || actions.onRemoveClick,
      );

  const suspended = !extRetired && Boolean(actions.suspendedByProvider) && !actions.providerSwitchedOff;
  const appealHref = vendorAppealHref(actions.suspendedByProvider);
  const turnBackOnWarning =
    !extRetired && !notInArc && actions.operatorDisabled && !actions.providerSwitchedOff && actions.onTurnBackOn
      ? [actions.switchOnBillLine, actions.switchOnEndsTrial ? SWITCH_ON_ENDS_TRIAL : undefined]
          .filter(Boolean)
          .join(" ") || undefined
      : undefined;
  const hasNotices =
    extRetired ||
    extMissing ||
    suspended ||
    showRouterSignIn ||
    Boolean(turnBackOnWarning) ||
    Boolean(!extRetired && actions.providerSwitchedOff && actions.onTurnProviderOn) ||
    Boolean(!extRetired && actions.needsAddress && actions.onSetAddress) ||
    Boolean(!extRetired && actions.stepOffered && actions.onChooseUsedFor) ||
    Boolean(!extRetired && actions.routerHold?.routerStillHolding) ||
    Boolean(!extRetired && actions.lastSignInText) ||
    Boolean(!extRetired && actions.refreshMsg) ||
    (!extRetired && test.status !== "idle");

  if (!hasLeftAction && !hasRightAction && !hasNotices) {
    return null;
  }

  return (
    <div data-provider-detail-actions={actions.profileId} className="shrink-0">
      {hasLeftAction || hasRightAction ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-border bg-muted/25 px-5 py-2.5 sm:px-6">
          <div className="flex flex-wrap items-center gap-1.5">
            {extRetired ? null : extMissing ? (
              !actions.isMachine ? (
                <>
                  <button
                    type="button"
                    disabled
                    title={extMissingTooltip}
                    className={cn(PILL_BASE, PILL_SECONDARY)}
                  >
                    <Zap className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    Test
                  </button>
                  <button
                    type="button"
                    disabled
                    title={extMissingTooltip}
                    className={cn(PILL_BASE, PILL_SECONDARY)}
                  >
                    <RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    Refresh
                  </button>
                  {actions.managedByPlayerOne ? null : (
                    <button
                      type="button"
                      disabled
                      title={extMissingTooltip}
                      className={cn(PILL_BASE, PILL_SECONDARY)}
                    >
                      <LogIn className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      {actions.isOAuth ? "Sign in again" : "Reconnect"}
                    </button>
                  )}
                </>
              ) : null
            ) : (
              <>
                {actions.migratable && actions.onMigrate ? (
                  <button
                    type="button"
                    onClick={actions.onMigrate}
                    disabled={actions.migrating}
                    className={cn(PILL_BASE, PILL_PRIMARY)}
                  >
                    <Key className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    {actions.migrating ? "Migrating…" : "Migrate"}
                  </button>
                ) : null}

                {!notInArc && actions.operatorDisabled && !actions.providerSwitchedOff && actions.onTurnBackOn ? (
                  <button
                    type="button"
                    onClick={actions.onTurnBackOn}
                    disabled={actions.disabling}
                    className={cn(PILL_BASE, PILL_PRIMARY)}
                  >
                    <Power className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    {actions.disabling ? "Turning back on…" : "Turn back on"}
                  </button>
                ) : null}

                {canSignInAgain && actions.routerSignIn ? (
                  <a
                    href={actions.routerSignIn.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-router-sign-in-link={actions.profileId}
                    className={cn(PILL_BASE, PILL_PRIMARY)}
                  >
                    <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    Sign in in {actions.routerSignIn.routerLabel}
                  </a>
                ) : canSignInAgain && actions.onSignInAgain ? (
                  <button
                    type="button"
                    onClick={actions.onSignInAgain}
                    className={cn(PILL_BASE, PILL_PRIMARY)}
                  >
                    <LogIn className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    {actions.managedByPlayerOne ? "Check your Player One plan" : "Sign in again"}
                  </button>
                ) : null}

                {!notInArc &&
                !actions.isMachine &&
                !actions.operatorDisabled &&
                !actions.signedOut &&
                !actions.suspendedByProvider &&
                actions.cooldownDescription &&
                actions.onClearCooldown ? (
                  <button
                    type="button"
                    onClick={actions.onClearCooldown}
                    disabled={actions.clearingCooldown}
                    title={actions.cooldownDescription}
                    className={cn(PILL_BASE, PILL_PRIMARY)}
                  >
                    <Snowflake className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    {actions.clearingCooldown ? "Clearing…" : "Clear cooldown"}
                  </button>
                ) : null}

                {!actions.isMachine && notInArc ? (
                  <button
                    type="button"
                    disabled
                    data-test-disabled-not-in-arc
                    title="Turn on Use in Arc to test this account."
                    className={cn(PILL_BASE, PILL_SECONDARY)}
                  >
                    <Zap className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    Turn on Use in Arc to test
                  </button>
                ) : !actions.isMachine && actions.onTest ? (
                  <button
                    type="button"
                    onClick={() => {
                      setDetailOpen(false);
                      actions.onTest?.();
                    }}
                    disabled={test.status === "testing"}
                    title={`Check ${actions.accountName} works right now.`}
                    className={cn(PILL_BASE, PILL_SECONDARY)}
                  >
                    {test.status === "testing" ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
                    ) : test.status === "ok" ? (
                      <Check className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--status-done))]" aria-hidden="true" />
                    ) : test.status === "fail" ? (
                      <X className="h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />
                    ) : (
                      <Zap className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    )}
                    {test.status === "testing" ? "Testing…" : "Test"}
                  </button>
                ) : null}

                {(!notInArc || actions.managedInLabel) && actions.onRefresh ? (
                  <button
                    type="button"
                    onClick={actions.onRefresh}
                    disabled={actions.refreshing}
                    title={actions.refreshTitle ?? "Re-authenticates if the refresh fails."}
                    className={cn(PILL_BASE, PILL_SECONDARY)}
                  >
                    <RefreshCw
                      className={cn("h-3.5 w-3.5 shrink-0", actions.refreshing && "animate-spin")}
                      aria-hidden="true"
                    />
                    {actions.refreshing ? "Refreshing…" : "Refresh"}
                  </button>
                ) : null}

                {!notInArc && !actions.operatorDisabled && !actions.providerSwitchedOff && actions.canDisable && actions.onTurnOff ? (
                  <Popover open={turnOffOpen} onOpenChange={setTurnOffOpen}>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        disabled={actions.disabling}
                        className={cn(PILL_BASE, PILL_SECONDARY)}
                      >
                        <PowerOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        Turn off
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden="true" />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent align="start" className="w-60 max-w-[calc(100vw-2rem)] p-2">
                      <div className="space-y-0.5">
                        <p className="px-2.5 pb-1.5 pt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                          Stop using this account for a while. Your other accounts carry the work, and it stays connected:
                          nothing is signed out or deleted.
                        </p>
                        {ACCOUNT_DISABLE_DURATIONS.map((option) => (
                          <button
                            key={option.label}
                            type="button"
                            onClick={() => {
                              setTurnOffOpen(false);
                              actions.onTurnOff?.(option.durationMs);
                            }}
                            className="flex w-full items-center rounded-lg px-2.5 py-2 text-left text-sm text-foreground transition-colors hover:bg-accent"
                          >
                            {option.label}
                          </button>
                        ))}
                      </div>
                    </PopoverContent>
                  </Popover>
                ) : null}
              </>
            )}
          </div>

          {hasRightAction ? (
            <div className="ml-auto flex shrink-0 items-center gap-2">
              {extRetired ? (
                actions.onDisconnectClick || actions.onRemoveClick ? (
                  <button
                    type="button"
                    onClick={actions.onDisconnectClick ?? actions.onRemoveClick}
                    disabled={actions.removing || actions.disconnecting}
                    data-account-remove-retired={actions.profileId}
                    title="Remove this unsupported account."
                    className={cn(PILL_BASE, actions.confirmRemove ? PILL_DANGER_CONFIRM : PILL_DANGER)}
                  >
                    <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    {actions.removing || actions.disconnecting
                      ? "Removing…"
                      : actions.confirmRemove
                        ? "Confirm remove"
                        : "Remove"}
                  </button>
                ) : null
              ) : actions.managedInLabel ? (
                <span
                  className="px-2 text-xs text-muted-foreground"
                  title={`This account is synced through ${actions.managedInLabel}. Manage or remove it there.`}
                  data-managed-in-hint={actions.profileId}
                >
                  Managed in {actions.managedInLabel}
                </span>
              ) : actions.onRemoveFromPool || actions.onDisconnectClick ? (
                <>
                  {actions.onRemoveFromPool && actions.poolName ? (
                    <button
                      type="button"
                      onClick={actions.onRemoveFromPool}
                      disabled={actions.removing || actions.disconnecting}
                      data-account-remove-from-pool={actions.profileId}
                      title={`Remove this account from ${actions.poolName}.`}
                      className={cn(PILL_BASE, PILL_SECONDARY)}
                    >
                      Remove from {actions.poolName}
                    </button>
                  ) : null}
                  {actions.onDisconnectClick ? (
                    <button
                      type="button"
                      onClick={actions.onDisconnectClick}
                      disabled={actions.removing || actions.disconnecting}
                      data-account-disconnect={actions.profileId}
                      title="Disconnect this account from every pool. You can reconnect it later."
                      className={cn(PILL_BASE, PILL_DANGER)}
                    >
                      <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      {actions.removing || actions.disconnecting ? "Disconnecting…" : "Disconnect"}
                    </button>
                  ) : null}
                </>
              ) : actions.onRemoveClick ? (
                <button
                  type="button"
                  onClick={actions.onRemoveClick}
                  disabled={actions.removing}
                  title={
                    actions.confirmRemove
                      ? "This disconnects the account for good."
                      : "Disconnect this account. You can reconnect it later."
                  }
                  className={cn(PILL_BASE, actions.confirmRemove ? PILL_DANGER_CONFIRM : PILL_DANGER)}
                >
                  <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  {actions.removing ? "Removing…" : actions.confirmRemove ? "Confirm remove" : "Remove"}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {hasNotices ? (
        <div className="space-y-2 border-t border-border px-5 py-2.5 sm:px-6">
          {extRetired ? (
            <Notice tone="warning" compact data-extension-retired-notice={actions.profileId}>
              <TriangleAlert aria-hidden="true" />
              <NoticeText>{extRetiredNotice}</NoticeText>
            </Notice>
          ) : null}

          {extMissing ? (
            <Notice tone="warning" compact data-extension-not-installed-notice={actions.profileId}>
              <NoticeText>
                {actions.keyNeverUsed
                  ? `${extMissingTooltip} You can remove this account.`
                  : `${extMissingTooltip} Your saved credentials and pool position are preserved; reinstall the extension to resume routing, or remove this account.`}
              </NoticeText>
            </Notice>
          ) : null}

          {suspended ? (
            <Notice tone="warning" compact data-suspended-notice={actions.profileId}>
              <NoticeText>{vendorSuspensionSentence(actions.providerName)}</NoticeText>
              {appealHref ? (
                <NoticeText>
                  <a href={appealHref} target="_blank" rel="noopener noreferrer" className={NOTICE_ACTION_BTN}>
                    <ExternalLink className="mr-1.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    Appeal with {actions.providerName}
                  </a>
                </NoticeText>
              ) : null}
              <NoticeText data-suspended-remove-hint>{vendorSuspensionRemoveSentence(actions.managedInLabel)}</NoticeText>
            </Notice>
          ) : null}

          {showRouterSignIn && actions.routerSignIn ? (
            <Notice tone="warning" compact data-router-sign-in-notice={actions.profileId}>
              <NoticeText>
                {actions.routerSignIn.accountName
                  ? `Pick ${actions.routerSignIn.accountName} in ${actions.routerSignIn.routerLabel} to sign in again.`
                  : `Sign in to this account in ${actions.routerSignIn.routerLabel}.`}
              </NoticeText>
            </Notice>
          ) : null}

          {turnBackOnWarning ? (
            <Notice tone="warning" compact data-turn-back-on-warning={actions.profileId}>
              <NoticeText>{turnBackOnWarning}</NoticeText>
            </Notice>
          ) : null}

          {!extRetired && actions.providerSwitchedOff && actions.onTurnProviderOn ? (
            <Notice tone="warning" compact>
              <NoticeText>
                You switched {actions.providerName} off. Nothing routes to it and its models cannot be chosen to run.
                {actions.switchOnBillLine ? ` ${actions.switchOnBillLine}` : ""}
                {actions.switchOnEndsTrial ? ` ${SWITCH_ON_ENDS_TRIAL}` : ""}
              </NoticeText>
              <NoticeText>
                <button
                  type="button"
                  disabled={actions.switchingProvider}
                  onClick={actions.onTurnProviderOn}
                  className={NOTICE_ACTION_BTN}
                >
                  {`Switch ${actions.providerName} on`}
                </button>
              </NoticeText>
            </Notice>
          ) : null}

          {!extRetired && actions.needsAddress && actions.onSetAddress ? (
            <Notice tone="warning" compact data-needs-address-notice={actions.profileId}>
              <NoticeText>Needs its router address: nothing can reach this router until it has one.</NoticeText>
              <NoticeText>
                <button type="button" onClick={actions.onSetAddress} className={NOTICE_ACTION_BTN}>
                  Set address
                </button>
              </NoticeText>
            </Notice>
          ) : null}

          {!extRetired && actions.stepOffered && actions.onChooseUsedFor ? (
            <Notice tone="warning" compact data-step-offered={actions.profileId}>
              <NoticeText>
                {actions.stepOfferedChatOff !== false
                  ? "Waiting for your OK: chat won't use this connection until you click Allow."
                  : "Waiting for your OK: only used when you pick it until you click Allow."}
              </NoticeText>
              <NoticeText>
                <button type="button" onClick={actions.onChooseUsedFor} className={NOTICE_ACTION_BTN}>
                  Allow
                </button>
              </NoticeText>
            </Notice>
          ) : null}

          {!extRetired && actions.routerHold?.routerStillHolding ? (
            <Notice tone="warning" compact data-router-cooldown-hold={actions.profileId}>
              <NoticeText>
                {actions.routerHold.note ??
                  `Arc's cooldown was cleared, but ${actions.managedInLabel ?? "the router"} is still holding this account.`}
                {actions.routerHold.retryAt && actions.routerHold.retryAt > (actions.nowMs ?? Date.now()) ? (
                  <>
                    {" "}
                    Resets {formatAvailabilityUntil(actions.routerHold.retryAt)} (
                    {formatTimeUntil(actions.routerHold.retryAt, actions.nowMs ?? Date.now()) || "<1m"}).
                  </>
                ) : null}
              </NoticeText>
              {actions.routerHold.requiresConfirm && actions.onConfirmRouterHoldClear ? (
                <NoticeText>
                  <button
                    type="button"
                    disabled={actions.clearingCooldown}
                    onClick={actions.onConfirmRouterHoldClear}
                    className={NOTICE_ACTION_BTN}
                  >
                    {actions.clearingCooldown
                      ? "Clearing…"
                      : `Clear in ${actions.managedInLabel ?? "router"}`}
                  </button>
                </NoticeText>
              ) : actions.onDismissRouterHold ? (
                <NoticeText>
                  <button
                    type="button"
                    onClick={actions.onDismissRouterHold}
                    className={NOTICE_ACTION_BTN}
                  >
                    Dismiss
                  </button>
                </NoticeText>
              ) : null}
            </Notice>
          ) : null}

          {!extRetired && actions.lastSignInText ? (
            <div role="status" className="flex items-center gap-2 rounded-lg bg-destructive/10 px-3 py-1.5 text-xs">
              <X className="h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />
              <span className="min-w-0 flex-1 text-destructive">{actions.lastSignInText}</span>
              {actions.onDismissLastSignIn ? (
                <button
                  type="button"
                  onClick={actions.onDismissLastSignIn}
                  className="shrink-0 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  Dismiss
                </button>
              ) : null}
            </div>
          ) : null}

          {!extRetired && actions.refreshMsg ? (
            <div
              role={actions.refreshMsg.ok ? "status" : "alert"}
              className="flex items-center gap-2 rounded-lg bg-muted/50 px-3 py-1.5 text-xs"
            >
              {actions.refreshMsg.ok ? (
                <Check className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--tone-success-fg))]" aria-hidden="true" />
              ) : (
                <X className="h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />
              )}
              <span
                className={cn(
                  "min-w-0 flex-1",
                  actions.refreshMsg.ok ? "text-[hsl(var(--tone-success-fg))]" : "text-destructive",
                )}
              >
                {actions.refreshMsg.text}
              </span>
              {!actions.refreshMsg.ok && actions.onDismissRefreshMsg ? (
                <button
                  type="button"
                  onClick={actions.onDismissRefreshMsg}
                  className="shrink-0 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  Dismiss
                </button>
              ) : null}
            </div>
          ) : null}

          {!extRetired && test.status !== "idle" ? (
            <div
              className="rounded-lg bg-muted/50 px-3 py-2 text-xs"
              data-account-test={test.status}
              role={test.status === "fail" ? "alert" : "status"}
            >
              {test.status === "testing" ? (
                <div className="flex items-center gap-2 text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
                  <span className={`${ACCOUNT_TEST_RESULT_LINE_CLASSES} text-muted-foreground`}>
                    Testing this account…
                  </span>
                </div>
              ) : test.status === "ok" ? (
                <div className="flex items-center gap-2">
                  <Check className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--tone-success-fg))]" aria-hidden="true" />
                  <span className={`${ACCOUNT_TEST_RESULT_LINE_CLASSES} text-[hsl(var(--tone-success-fg))]`} title={test.line}>
                    {test.line}
                  </span>
                </div>
              ) : (
                (() => {
                  const title = test.issue?.title ?? test.title ?? "The test failed";
                  const message = test.issue?.message ?? test.error ?? "";
                  const lead = actions.activeIssueTitle === title && message ? null : title;
                  const detail = test.issue?.detail;
                  return (
                    <div className="space-y-1">
                      <div className="flex items-start gap-2">
                        <X className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />
                        <span
                          className={`${ACCOUNT_TEST_RESULT_LINE_CLASSES} text-muted-foreground`}
                          title={message ? `${title}. ${message}` : title}
                        >
                          {lead ? (
                            <span className="font-medium text-foreground">
                              {lead}
                              {message ? " " : ""}
                            </span>
                          ) : null}
                          {message}
                        </span>
                        {detail ? (
                          <button
                            type="button"
                            onClick={() => setDetailOpen((prev) => !prev)}
                            aria-expanded={detailOpen}
                            className="shrink-0 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                          >
                            {detailOpen ? "Hide details" : "Details"}
                          </button>
                        ) : null}
                      </div>
                      {test.method ? (
                        <div className="pl-5 text-xs text-muted-foreground" data-account-test-method>
                          {test.method}
                        </div>
                      ) : null}
                      {detail && detailOpen ? (
                        <div className="ml-5 break-words rounded bg-muted/60 px-2 py-1 font-mono text-[11px] leading-snug text-muted-foreground">
                          {detail}
                        </div>
                      ) : null}
                    </div>
                  );
                })()
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
