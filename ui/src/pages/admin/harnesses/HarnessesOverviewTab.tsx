import { useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertCircle,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  Laptop,
  Layers,
  LogIn,
  Monitor,
  PlugZap,
  Plus,
  RefreshCw,
  Server,
  Wrench,
} from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { PlanTag } from "@/components/provider-detail/PlanTag";
import { formatPoolPlanLabel } from "@/lib/accountPoolDisplay";
import { AccountRowName } from "@/components/settings/AccountRowName";
import {
  SignInConfirmButton,
  SignInConfirmError,
  SignInIdentityDetails,
  SignInIdentityTag,
} from "@/components/settings/machine-sign-in/SignInIdentityState";
import {
  confirmIdentityParamsOf,
  findExistingSignInForSeenEmail,
  signInIdentityKindOf,
  type SignInConfirmRefusal,
  type SignInUsageInfo,
} from "@/components/settings/machine-sign-in/sign-in-identity-helpers";
import { findSignInUsageSnapshot } from "@/components/settings/machine-sign-in/sign-in-helpers";
import { ADMIN_ACTION_BUTTON_CLASS } from "@/components/settings/AdminSettingRow";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { DEFAULT_POOL_ID, DEFAULT_POOL_NAME } from "@/gateway/accountPools";
import {
  isConfirmSignInIdentityRefused,
  lookupSignInQuota,
  useHarnessManagerSource,
  type MachineSignInRecord,
  type MachinesViewData,
} from "@/gateway/harnessManager";
import {
  harnessSettingsFault,
  inlineChain,
  type HarnessOnLimit,
  type HarnessPoolListEntry,
  type HarnessPoolView,
  type HarnessReadyAccount,
} from "@/gateway/harnessPool";
import { useGateway } from "@/gateway/hooks";
import { useProviderUsage } from "@/gateway/jobsApi";
import { invalidateProviderUsage, type ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { saveRoutingProfile } from "@/gateway/routingProfiles";
import { availabilityToneClasses, UNAVAILABLE_CONFIG_ROW_CLASSES } from "@/lib/modelAvailability";
import { PLAYER_ONE_MARK_DATA_URI } from "@/lib/player-one-mark";
import { cn } from "@/lib/utils";
import { useOptionalSiteAssist } from "@/site-assist/SiteAssistContext";
import {
  canReauthSignInRow,
  formatInstallEvidence,
  formatSignInQuotaLine,
  instancesForHarness,
  offlineNextAction,
  signInHomeLabel,
  signInPrimaryLabel,
  type HarnessInventoryInstance,
  type HarnessSetupTarget,
  type SignInQuotaLine,
} from "./harness-inventory-model";
import {
  providerSwitchedOffLead,
  switchedOffProviderNames,
} from "./harness-ready-words";
import { settingsFaultLabel } from "./harness-settings-fault-words";
import { HarnessSetupDialog } from "./HarnessSetupDialog";
import { HarnessesSkeleton } from "./HarnessesSkeleton";
import {
  COARSE_TOUCH_REACH,
  HARNESS_PILL_BASE,
  HARNESS_STATUS_MUTED_CLASS,
  HARNESS_STATUS_OFF_CLASS,
  HARNESS_STATUS_OK_CLASS,
  HARNESS_STATUS_WORKING_CLASS,
  HarnessLogo,
  NotAvailableYet,
  RunningChatsLink,
} from "./HarnessVisualParts";
import { signInPlaceLabel } from "./machines-model";
import {
  harnessLabel,
  harnessPath,
  harnessSummaryAccounts,
  harnessTransportMode,
  MACHINE_HARNESSES,
  MACHINES_TAB_PATH,
  ON_LIMIT_OPTIONS,
  plural,
  PROFILES_PATH,
  ruleUseLine,
  standingOf,
} from "./model";

const QUOTA_LINE_TONE: Record<SignInQuotaLine["tone"], string> = {
  quiet: "text-muted-foreground",
  automatic: "font-medium text-[hsl(var(--tone-warning-fg))]",
  alert: "font-medium text-destructive",
};

function poolTabHref(poolId: string | undefined): string {
  const target = poolId?.trim() || DEFAULT_POOL_ID;
  return `/admin/accounts?pool=${encodeURIComponent(target)}`;
}

function formatModelChain(view: HarnessPoolView | undefined): string {
  if (!view?.rule) return "Default from pool";
  const chain = inlineChain(view.rule);
  if (chain && chain.length > 0) {
    return chain.map((m) => m.replace(/^[^/]+\//, "")).join(" → ");
  }
  const useLine = ruleUseLine(view.rule.use);
  return useLine ? useLine.charAt(0).toUpperCase() + useLine.slice(1) : "Default from pool";
}

export type PoolStandingTone = "ok" | "cooling" | "muted" | "provider-off";

type OverviewPoolAccount = HarnessReadyAccount | HarnessPoolListEntry;

export function poolStandingSummary(
  view: HarnessPoolView | undefined,
  now: number,
): { text: string; tone: PoolStandingTone } {
  if (!view) return { text: "Loading", tone: "muted" };
  if (view.poolUnreadable) return { text: "Pool unavailable", tone: "muted" };
  const rawAccounts: readonly OverviewPoolAccount[] | undefined = view.readyAccounts ?? view.list;
  if (!rawAccounts || rawAccounts.length === 0) return { text: "No accounts", tone: "muted" };
  const accounts = harnessSummaryAccounts(view, rawAccounts);
  if (accounts.length === 0) return { text: "No accounts", tone: "muted" };
  let ready = 0;
  let cooling = 0;
  let onlyWhenPicked = 0;
  let providerSwitchedOff = 0;
  for (const entry of accounts) {
    const st = standingOf(entry, now);
    if (st === "ready") ready += 1;
    else if (st === "cooling") cooling += 1;
    else if (st === "only-when-picked") onlyWhenPicked += 1;
    else if (st === "provider-switched-off") providerSwitchedOff += 1;
  }
  if (cooling > 0 && ready === 0) {
    return { text: `${cooling} cooling`, tone: "cooling" };
  }
  if (cooling > 0) {
    return { text: `${ready} ready · ${cooling} cooling`, tone: "cooling" };
  }
  if (ready > 0) {
    return { text: `${ready} ready`, tone: "ok" };
  }
  if (providerSwitchedOff > 0) {
    return { text: "Provider switched off", tone: "provider-off" };
  }
  // None it may use by itself: a new chat does not start, so this reads as something to look at.
  if (onlyWhenPicked > 0) {
    return { text: "Only when picked", tone: "cooling" };
  }
  return { text: `${accounts.length} listed`, tone: "muted" };
}

function reportingSummary(view: HarnessPoolView | undefined): { reporting: string; connectors?: string } {
  const settings = view?.settings;
  if (!settings) return { reporting: "Off" };
  const reporting = settings.noReporting ? "None" : settings.reporting?.on ? "On" : "Off";
  const connectors = settings.connectors ? (settings.connectors.on ? "On" : "Off") : undefined;
  return { reporting, ...(connectors ? { connectors } : {}) };
}

export function countHarnessWarnings(views: Record<string, HarnessPoolView>, now: number): number {
  let count = 0;
  for (const view of Object.values(views)) {
    if (view.transportMode === "machine-signed-in") continue;
    // The accounts in the answer are not in use while the saved settings are damaged or the pool can't be read.
    if (harnessSettingsFault(view) || view.poolUnreadable) continue;
    const rawAccounts: readonly OverviewPoolAccount[] | undefined = view.readyAccounts ?? view.list;
    if (!rawAccounts || rawAccounts.length === 0) continue;
    const accounts = harnessSummaryAccounts(view, rawAccounts);
    if (accounts.length === 0) continue;
    const hasReady = accounts.some((a) => standingOf(a, now) === "ready");
    const hasCooling = accounts.some((a) => standingOf(a, now) === "cooling");
    const hasOnlyWhenPicked = accounts.some((a) => standingOf(a, now) === "only-when-picked");
    const hasProviderSwitchedOff = accounts.some((a) => standingOf(a, now) === "provider-switched-off");
    if (!hasReady && (hasCooling || hasOnlyWhenPicked || hasProviderSwitchedOff)) count += 1;
  }
  return count;
}

function HarnessInventoryRow({
  id,
  view,
  loadFailed,
  instances,
  machinesLoading,
  machinesSupported,
  machinesError,
  quotaByKey,
  quotaSupported,
  usageSnapshots,
  now,
  savingLimit,
  reauthingId,
  confirmingId,
  refreshingId,
  confirmErrors,
  onChangeLimit,
  onOpenSetup,
  onRenameSignIn,
  onSignInAgain,
  onConfirmSignInIdentity,
  onRefreshSignIn,
  onRetryMachines,
}: {
  id: string;
  view: HarnessPoolView | undefined;
  /** Its last read failed, so there is no view. */
  loadFailed: boolean;
  instances: readonly HarnessInventoryInstance[];
  machinesLoading: boolean;
  machinesSupported: boolean;
  machinesError: string | null;
  quotaByKey: Readonly<Record<string, NonNullable<MachinesViewData["quotaByKey"][string]>>>;
  quotaSupported: boolean;
  usageSnapshots: readonly ProviderUsageSnapshot[];
  now: number;
  savingLimit: boolean;
  reauthingId: string | null;
  confirmingId: string | null;
  refreshingId: string | null;
  confirmErrors: Readonly<Record<string, SignInConfirmRefusal>>;
  onChangeLimit: (next: HarnessOnLimit) => void;
  onOpenSetup: (target: HarnessSetupTarget) => void;
  onRenameSignIn: (profileId: string, nextName: string) => Promise<void>;
  onSignInAgain: (signIn: MachineSignInRecord) => Promise<void>;
  onConfirmSignInIdentity: (signIn: MachineSignInRecord, usageSignIn?: SignInUsageInfo) => Promise<void>;
  onRefreshSignIn: (signIn: MachineSignInRecord, usageSignIn?: SignInUsageInfo) => Promise<void>;
  onRetryMachines?: () => void;
}) {
  const [open, setOpen] = useState(id === "antigravity" || id === "claude");
  const [editingSignInId, setEditingSignInId] = useState<string | null>(null);

  const name = harnessLabel(id);
  const mode = harnessTransportMode(id, view);
  const isMachine = mode === "machine-signed-in";
  const fault = harnessSettingsFault(view);
  const poolUnreadable = !isMachine && view?.poolUnreadable === true;
  // With no answer there is nothing to show as set either, so no default stands in for it.
  const faultLabel = fault
    ? settingsFaultLabel(fault, !isMachine)
    : poolUnreadable
      ? "Pool unavailable"
      : view || isMachine
        ? null
        : loadFailed
          ? "Couldn't load settings"
          : "Loading settings…";

  const poolId = view?.poolId?.trim() || DEFAULT_POOL_ID;
  const poolName = view?.poolName?.trim() || DEFAULT_POOL_NAME;
  const standing = poolStandingSummary(view, now);
  const standingRaw: readonly OverviewPoolAccount[] = view?.readyAccounts ?? view?.list ?? [];
  const standingAccounts = harnessSummaryAccounts(view, standingRaw);
  const fallbackNote =
    standing.tone === "provider-off"
      ? {
          kind: "provider-switched-off" as const,
          lead: providerSwitchedOffLead(switchedOffProviderNames(standingAccounts, now)),
        }
      : null;
  const { reporting, connectors } = reportingSummary(view);
  const onLimit: HarnessOnLimit = view?.onLimit ?? "fallover";
  const canToggleLimit = Boolean(view?.profile && view?.rule);

  const onlineCount = instances.filter((i) => i.online).length;
  const totalSignIns = instances.reduce((sum, i) => sum + i.signIns.length, 0);
  const instanceRunningCount = instances.reduce((sum, i) => sum + i.runningCount, 0);
  const viewRunningCount = (view?.sessions ?? []).filter(
    (s) => s.liveTurn || (s.state === "running" && !s.halted),
  ).length;
  const runningCount = Math.max(instanceRunningCount, viewRunningCount);
  const totalSessionsCount = (view?.sessions.length ?? 0) + (view?.olderSessions?.total ?? 0);

  const summaryBits: string[] = [];
  if (instances.length > 0) {
    summaryBits.push(plural(instances.length, "computer"));
    summaryBits.push(onlineCount > 0 ? `${onlineCount} online` : "offline");
    if (totalSignIns > 0) summaryBits.push(plural(totalSignIns, "sign-in"));
  } else if (machinesLoading) {
    summaryBits.push("Checking computers…");
  } else if (machinesError) {
    summaryBits.push("Computers could not be loaded");
  } else if (!machinesSupported) {
    if (isMachine) {
      summaryBits.push("Pays with machine sign-ins");
    } else if (view) {
      summaryBits.push(plural(totalSessionsCount, "session"));
    }
  } else {
    summaryBits.push("Not checked on any computer yet");
  }
  if (faultLabel) {
    summaryBits.push(faultLabel);
  } else if (!isMachine) {
    summaryBits.push(`Fallback: ${poolName}`);
  } else if (instances.length === 0 && !machinesSupported && !machinesLoading) {
    summaryBits.push("no account pool");
  }

  const instancesHeadingId = `harness-instances-heading-${id}`;
  const defaultsHeadingId = `harness-defaults-heading-${id}`;

  return (
    <li data-harness-inventory-row={id} data-harness-overview-row={id}>
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              aria-expanded={open}
              data-harness-inventory-toggle={id}
              className="flex min-w-[min(100%,11rem)] flex-1 items-center gap-3 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
            >
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[hsl(var(--tile-chip))]">
                <HarnessLogo id={id} name={name} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-sm font-semibold text-foreground">{name}</span>
                  <span className={cn(HARNESS_PILL_BASE, HARNESS_STATUS_MUTED_CLASS)}>
                    {isMachine ? (
                      <>
                        <Laptop className="h-3 w-3 shrink-0" aria-hidden="true" />
                        Machine sign-in
                      </>
                    ) : (
                      <>
                        <PlugZap className="h-3 w-3 shrink-0" aria-hidden="true" />
                        Arc endpoint
                      </>
                    )}
                  </span>
                  {runningCount > 0 ? (
                    <span className={cn(HARNESS_PILL_BASE, HARNESS_STATUS_WORKING_CLASS)}>
                      {runningCount} running
                    </span>
                  ) : null}
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">{summaryBits.join(" · ")}</p>
              </div>
              <ChevronDown
                className={cn(
                  "h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                  open && "rotate-180",
                )}
                aria-hidden="true"
              />
            </button>
          </CollapsibleTrigger>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {!isMachine && faultLabel ? null : !isMachine ? (
              <Link
                to={poolTabHref(poolId)}
                data-harness-pool-link={poolId}
                className="inline-flex h-8 items-center gap-1 rounded-full [corner-shape:round] px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
              >
                <Layers className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="max-w-[12rem] truncate">{poolName}</span>
                <ArrowUpRight className="h-3 w-3 shrink-0" aria-hidden="true" />
              </Link>
            ) : (
              <Button
                asChild
                variant="ghost"
                size="sm"
                className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:min-h-11"
              >
                <Link to={MACHINES_TAB_PATH}>
                  Open Machines
                  <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                </Link>
              </Button>
            )}

            <Button
              asChild
              variant="ghost"
              size="sm"
              className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:min-h-11"
            >
              <Link to={harnessPath(id)} aria-label={`Configure ${name}`}>
                Configure
                <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              </Link>
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`Set up ${name}`}
              data-harness-setup-trigger={id}
              onClick={() =>
                onOpenSetup({
                  harnessId: id,
                  harnessLabel: name,
                  isMachineSignIn: isMachine,
                })
              }
              className="h-8 gap-1.5 rounded-full [corner-shape:round] px-3 text-xs [@media(pointer:coarse)]:min-h-11"
            >
              <Wrench className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              Set up
            </Button>
          </div>
        </div>

        <CollapsibleContent className="border-t border-border">
          <div className="divide-y divide-border px-4 py-1 sm:px-5">
            {/* 1. Configured instances by computer and OS */}
            <section aria-labelledby={instancesHeadingId} className="space-y-2 py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 id={instancesHeadingId} className="text-xs font-semibold text-foreground">
                  Configured instances
                </h2>
                <span className="text-xs text-muted-foreground">
                  Installed software, sign-ins and running sessions shown separately
                </span>
              </div>

              {machinesLoading && instances.length === 0 ? (
                <p role="status" className="text-xs text-muted-foreground" data-harness-instances-loading>
                  Loading computers…
                </p>
              ) : machinesError && instances.length === 0 ? (
                <Notice role="status" tone="warning" compact>
                  <AlertCircle aria-hidden="true" />
                  <NoticeText>{machinesError}</NoticeText>
                  {onRetryMachines ? (
                    <NoticeEnd>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={cn(ADMIN_ACTION_BUTTON_CLASS, "[@media(pointer:coarse)]:min-h-11")}
                        onClick={onRetryMachines}
                      >
                        Try again
                      </Button>
                    </NoticeEnd>
                  ) : null}
                </Notice>
              ) : !machinesSupported && instances.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  Computer inventory: <NotAvailableYet />
                </p>
              ) : instances.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  Not checked or recorded on any computer yet. Use Set up to install or check {name} on a computer.
                </p>
              ) : (
                <div className="divide-y divide-border">
                  {instances.map((inst) => {
                    const MachineIcon =
                      inst.machineKind === "sidekick"
                        ? Laptop
                        : inst.machineKind === "local"
                          ? Server
                          : Monitor;
                    const offlineHint = offlineNextAction(inst);
                    return (
                      <div
                        key={inst.machineName}
                        data-harness-instance={`${id}:${inst.machineName}`}
                        className={cn(
                          "space-y-2 py-2.5",
                          inst.extensionNotInstalled && UNAVAILABLE_CONFIG_ROW_CLASSES,
                        )}
                      >
                        {/* Computer header: software state vs running sessions kept apart */}
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                            <MachineIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                            <span className="truncate font-medium text-foreground">{inst.machineName}</span>
                            <Badge variant="outline" className="[corner-shape:round]">
                              {inst.osLabel}
                            </Badge>
                            <span
                              className={cn(
                                "inline-flex items-center gap-1.5 text-xs",
                                inst.connectionKind === "damaged"
                                  ? "font-medium text-destructive"
                                  : "text-muted-foreground",
                              )}
                            >
                              <span
                                className={cn(
                                  "h-1.5 w-1.5 shrink-0 rounded-full [corner-shape:round]",
                                  inst.connectionKind === "online"
                                    ? "bg-emerald-500"
                                    : inst.connectionKind === "damaged"
                                      ? "bg-destructive"
                                      : "bg-muted-foreground/50",
                                )}
                                aria-hidden="true"
                              />
                              {inst.connectionKind === "ssh"
                                ? "SSH"
                                : inst.connectionKind === "damaged"
                                  ? "Damaged"
                                  : inst.connectionKind === "online"
                                    ? "Online"
                                    : "Offline"}
                            </span>
                            {inst.extensionNotInstalled ? (
                              <span
                                className="font-medium text-[hsl(var(--tone-warning-fg))]"
                                title={inst.missingExtensionHint}
                              >
                                Extension not installed
                              </span>
                            ) : (
                              <span className="text-muted-foreground" data-harness-install-status={inst.installEvidence.kind}>
                                {formatInstallEvidence(inst.installEvidence, now)}
                              </span>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <RunningChatsLink
                              count={inst.runningCount}
                              label={`sessions of ${name} on ${inst.machineName}`}
                              firstSessionKey={inst.firstRunningSessionKey}
                              fallbackHarnessId={id}
                            />
                            {inst.staleSessions > 0 ? (
                              <span className="font-medium text-[hsl(var(--tone-warning-fg))]">
                                · {plural(inst.staleSessions, "stale session")}
                              </span>
                            ) : null}
                            {isMachine && inst.supportsMultipleSignIns ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                data-add-signin-on-machine={inst.machineName}
                                onClick={() =>
                                  onOpenSetup({
                                    harnessId: id,
                                    harnessLabel: name,
                                    isMachineSignIn: true,
                                    defaultMachine: inst.machineName,
                                    initialMode: "extra-home",
                                  })
                                }
                                className="h-7 gap-1 rounded-full [corner-shape:round] px-2 text-xs text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:min-h-11"
                              >
                                <Plus className="h-3 w-3 shrink-0" aria-hidden="true" />
                                Add another sign-in
                              </Button>
                            ) : null}
                          </div>
                        </div>

                        {offlineHint ? (
                          <p
                            className={cn(
                              "pl-5 text-xs",
                              offlineHint.showDevicesLink
                                ? "text-[hsl(var(--tone-warning-fg))]"
                                : "text-muted-foreground",
                            )}
                            data-harness-instance-offline={inst.machineName}
                          >
                            {offlineHint.text}
                            {offlineHint.showDevicesLink ? (
                              <>
                                {" "}
                                <Link
                                  to="/admin/devices"
                                  className={cn(
                                    COARSE_TOUCH_REACH,
                                    "inline-flex items-center underline underline-offset-2 hover:text-foreground",
                                  )}
                                >
                                  Devices
                                </Link>
                              </>
                            ) : null}
                          </p>
                        ) : null}

                        {/* Sign-ins under this computer (machine-signed-in harnesses) */}
                        {isMachine && inst.signIns.length > 0 ? (
                          <div className="space-y-1.5 pl-5">
                            {inst.signIns.map((signIn) => {
                              const homeLabel = signInHomeLabel(signIn);
                              const customName = signIn.customName?.trim() || undefined;
                              const defaultName =
                                signIn.email?.trim() ||
                                (signIn.probeStatus === "offline"
                                  ? "Offline"
                                  : signIn.signedIn
                                    ? homeLabel
                                    : "Not signed in");
                              const displayName = signInPrimaryLabel(signIn);
                              const quota = quotaSupported ? lookupSignInQuota(quotaByKey, signIn) : null;
                              const quotaLine = formatSignInQuotaLine(signIn, quota, quotaSupported, now);
                              const isReauthing = signIn.reauthInProgress === true || reauthingId === signIn.id;
                              const isConfirming = confirmingId === signIn.id;
                              const isRefreshing = refreshingId === signIn.id;
                              const confirmError = confirmErrors[signIn.id];
                              const usage = findSignInUsageSnapshot(usageSnapshots, signIn);
                              const usageSignIn = usage?.signIn;
                              const identityKind = signInIdentityKindOf(usageSignIn);
                              const existingSignInLabel = findExistingSignInForSeenEmail(usageSnapshots, usage);
                              const reauthCheck = canReauthSignInRow(inst, signIn);
                              const reauthDisabled = isReauthing || !reauthCheck.allowed;

                              return (
                                <div
                                  key={signIn.id}
                                  data-harness-instance-signin={signIn.id}
                                  className="group space-y-1 py-1 text-xs"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                      {signIn.profileId ? (
                                        <AccountRowName
                                          name={displayName}
                                          customName={customName}
                                          defaultName={defaultName}
                                          editing={editingSignInId === signIn.id}
                                          onEditingChange={(isEditing) =>
                                            setEditingSignInId(isEditing ? signIn.id : null)
                                          }
                                          onRename={(nextName) => onRenameSignIn(signIn.profileId!, nextName)}
                                        />
                                      ) : (
                                        <span
                                          className={cn(
                                            "truncate font-medium",
                                            signIn.signedIn || signIn.probeStatus === "offline"
                                              ? "text-foreground"
                                              : "text-destructive",
                                          )}
                                        >
                                          {displayName}
                                        </span>
                                      )}
                                      <SignInIdentityTag usageSignIn={usageSignIn} />
                                      {displayName !== homeLabel ? (
                                        <span className="text-muted-foreground">· {homeLabel}</span>
                                      ) : null}
                                      {identityKind !== "drift" && signIn.email && displayName !== signIn.email ? (
                                        <span className="truncate text-muted-foreground">· {signIn.email}</span>
                                      ) : null}
                                      <PlanTag
                                        plan={formatPoolPlanLabel({ provider: signIn.harness }, signIn.plan)}
                                        className="[corner-shape:round]"
                                      />
                                    </div>

                                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                                      <SignInConfirmButton
                                        signInId={signIn.id}
                                        usageSignIn={usageSignIn}
                                        existingSignInLabel={existingSignInLabel}
                                        displayName={displayName}
                                        busy={isConfirming}
                                        disabled={isReauthing || isRefreshing}
                                        compact
                                        onConfirm={() => onConfirmSignInIdentity(signIn, usageSignIn)}
                                      />
                                      <span
                                        className={cn(
                                          "text-xs",
                                          signIn.signedIn || signIn.probeStatus === "offline"
                                            ? "text-muted-foreground"
                                            : "font-medium text-destructive",
                                        )}
                                      >
                                        {signIn.probeStatus === "offline"
                                          ? "Offline"
                                          : signIn.signedIn
                                            ? "Signed in"
                                            : "Signed out"}
                                      </span>
                                      <Button
                                        type="button"
                                        variant={signIn.signedIn && !existingSignInLabel ? "ghost" : "outline"}
                                        size="sm"
                                        disabled={reauthDisabled}
                                        aria-label={`Sign in again for ${displayName}`}
                                        title={reauthCheck.allowed === false ? reauthCheck.reason : undefined}
                                        onClick={() => void onSignInAgain(signIn)}
                                        data-harness-instance-signin-reauth={signIn.id}
                                        className={cn(
                                          "h-7 gap-1 rounded-full [corner-shape:round] px-2.5 text-xs [@media(pointer:coarse)]:min-h-11",
                                          signIn.signedIn && !existingSignInLabel && "text-muted-foreground hover:text-foreground",
                                        )}
                                      >
                                        <LogIn className="h-3 w-3 shrink-0" aria-hidden="true" />
                                        {isReauthing ? "Signing in…" : "Sign in again"}
                                      </Button>
                                    </div>
                                  </div>

                                  {identityKind ? (
                                    <SignInIdentityDetails
                                      usageSignIn={usageSignIn}
                                      existingSignInLabel={existingSignInLabel}
                                    />
                                  ) : null}

                                  {confirmError ? (
                                    <SignInConfirmError
                                      signInId={signIn.id}
                                      refusal={confirmError}
                                      compact
                                      refreshing={isRefreshing}
                                      onRefresh={() => onRefreshSignIn(signIn, usageSignIn)}
                                    />
                                  ) : null}

                                  {quotaLine ? (
                                    <p
                                      className="text-xs tabular-nums text-muted-foreground"
                                      data-harness-signin-quota={signIn.id}
                                    >
                                      {quotaLine.segments.map((segment, index) => (
                                        <span
                                          key={index}
                                          className={segment.tone === "quiet" ? undefined : QUOTA_LINE_TONE[segment.tone]}
                                          data-quota-tone={segment.tone}
                                        >
                                          {segment.text}
                                        </span>
                                      ))}
                                    </p>
                                  ) : null}
                                </div>
                              );
                            })}

                            {inst.isWindows ? (
                              <p className="text-xs text-muted-foreground" data-windows-single-store-note>
                                Native Windows supports one isolated sign-in store per computer (multiple sessions can
                                still share it).
                              </p>
                            ) : null}
                          </div>
                        ) : isMachine && inst.installed ? (
                          <p className="pl-5 text-xs text-muted-foreground">
                            No coder sign-ins reported on {inst.machineName} yet.{" "}
                            {inst.isWindows
                              ? "Native Windows uses one isolated sign-in store per computer (without limiting concurrent sessions)."
                              : null}
                          </p>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* 2. Fallback defaults (endpoint-routed harnesses) — flat heading-led section */}
            {!isMachine && faultLabel ? (
              <section aria-labelledby={defaultsHeadingId} className="space-y-2 py-3 text-xs">
                <h2 id={defaultsHeadingId} className="text-xs font-semibold text-foreground">
                  Fallback defaults
                </h2>
                <Link
                  to={harnessPath(id)}
                  data-harness-settings-fault={id}
                  className={cn(
                    COARSE_TOUCH_REACH,
                    "inline-flex items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline",
                  )}
                >
                  {faultLabel}
                  <ArrowRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                </Link>
              </section>
            ) : null}
            {!isMachine && !faultLabel ? (
              <section aria-labelledby={defaultsHeadingId} className="space-y-2 py-3 text-xs">
                <h2 id={defaultsHeadingId} className="text-xs font-semibold text-foreground">
                  Fallback defaults
                </h2>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-muted-foreground">Fallback pool:</span>
                      <Link
                        to={poolTabHref(poolId)}
                        data-harness-fallback-pool-link={poolId}
                        className={cn(
                          COARSE_TOUCH_REACH,
                          "inline-flex items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline",
                        )}
                      >
                        {poolName}
                        <ArrowUpRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                      </Link>
                      <span
                        data-harness-pool-standing={standing.tone}
                        className={cn(
                          HARNESS_PILL_BASE,
                          "text-[10px]",
                          standing.tone === "ok"
                            ? HARNESS_STATUS_OK_CLASS
                            : standing.tone === "provider-off"
                              ? HARNESS_STATUS_OFF_CLASS
                              : standing.tone === "cooling"
                                ? availabilityToneClasses("intent")
                                : HARNESS_STATUS_MUTED_CLASS,
                        )}
                      >
                        {standing.text}
                      </span>
                    </div>

                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="shrink-0 text-muted-foreground">Model chain:</span>
                      <Link
                        to={PROFILES_PATH}
                        data-harness-model-chain-link={id}
                        className={cn(
                          COARSE_TOUCH_REACH,
                          "inline-flex min-w-0 items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline",
                        )}
                      >
                        <span className="truncate">{formatModelChain(view)}</span>
                        <ArrowRight className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                      </Link>
                    </div>

                    <div className="flex items-center gap-1.5 text-muted-foreground">
                      <span>Reporting:</span>
                      <span className="text-foreground">{reporting}</span>
                      {connectors ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>Connectors:</span>
                          <span className="text-foreground">{connectors}</span>
                        </>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <span className="text-muted-foreground">At a limit:</span>
                    <SegmentedFilter<HarnessOnLimit>
                      label={`When an account reaches its limit for ${name}`}
                      value={onLimit}
                      options={[...ON_LIMIT_OPTIONS]}
                      disabled={!canToggleLimit || savingLimit}
                      onChange={onChangeLimit}
                      itemClassName={COARSE_TOUCH_REACH}
                      onCard
                    />
                  </div>
                </div>
                {fallbackNote ? (
                  <p className="text-xs text-muted-foreground" data-harness-fallback-note={fallbackNote.kind}>
                    {fallbackNote.lead}{" "}
                    <Link
                      to={poolTabHref(poolId)}
                      className={cn(
                        COARSE_TOUCH_REACH,
                        "font-medium text-foreground underline underline-offset-2 hover:text-foreground",
                      )}
                    >
                      Accounts &amp; Pools
                    </Link>
                    .
                  </p>
                ) : null}
              </section>
            ) : null}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

/**
 * Harnesses tab inventory on Admin > Harnesses (`/admin/harnesses?tab=harnesses`):
 * - Built-in native Arc row first, followed by every supported external harness
 * - Expandable per-computer instances (Linux, WSL, Windows, macOS) keeping installed
 *   software, sign-ins and running sessions apart, shown even when idle
 * - Set up wired to direct interactive sign-in (`harnesses.signIns.reauth`) or
 *   Site Assist prefilled setup (`openWithPrompt(..., { mode: "draft" })`)
 * - Direct links to each pool's tab (`/admin/accounts?pool=<id>`), Configure,
 *   Open Machines and Routing profiles.
 */
export function HarnessesOverviewTab({
  endpointIds,
  views,
  failedIds = [],
  loading,
  error,
  now,
  reload,
  machinesData,
  machinesLoading = false,
  machinesError = null,
  reloadMachines,
}: {
  endpointIds: readonly string[];
  views: Record<string, HarnessPoolView>;
  failedIds?: readonly string[];
  loading: boolean;
  error: string | null;
  now: number;
  reload: () => Promise<void>;
  machinesData?: MachinesViewData | null;
  machinesLoading?: boolean;
  machinesError?: string | null;
  reloadMachines?: (opts?: { forceProbe?: boolean }) => Promise<void>;
}) {
  const gw = useGateway();
  const source = useHarnessManagerSource();
  const { data: providerUsage } = useProviderUsage();
  const siteAssist = useOptionalSiteAssist();
  const assistAvailable = typeof siteAssist?.openWithPrompt === "function";
  const [savingLimitId, setSavingLimitId] = useState<string | null>(null);
  const [reauthingId, setReauthingId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [confirmErrors, setConfirmErrors] = useState<Record<string, SignInConfirmRefusal>>({});
  const [setupTarget, setSetupTarget] = useState<HarnessSetupTarget | null>(null);

  const handleLimitChange = async (harnessId: string, next: HarnessOnLimit) => {
    const view = views[harnessId];
    const name = harnessLabel(harnessId);
    if (!view?.profile) {
      toast.error(`${name} needs a model chosen first — open Configure to pick one.`);
      return;
    }
    setSavingLimitId(harnessId);
    try {
      await saveRoutingProfile(gw, { id: view.profile, onLimit: next });
      await reload();
      toast.success(
        next === "wait"
          ? `${name} will wait for an account to come back`
          : `${name} will switch to the next account`,
      );
    } catch (err) {
      toast.error(`Couldn't save ${name}'s limit option: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingLimitId(null);
    }
  };

  const handleRenameSignIn = async (profileId: string, nextName: string) => {
    const customName = nextName.trim();
    const response = await gw.request("providers.setAccountName", {
      profileId,
      name: customName || null,
    });
    if (!response.ok) {
      const message = response.error?.message ?? "The connection name could not be saved.";
      toast.error(message);
      throw new Error(message);
    }
    invalidateProviderUsage();
    toast.success(customName ? `Connection named ${customName}.` : "Connection name removed.");
    if (reloadMachines) await reloadMachines();
    else await reload();
  };

  const handleDirectReauth = async (params: { harness: string; machine: string; storeId: string }) => {
    try {
      const res = await source.reauthSignIn(params);
      const place = signInPlaceLabel({ machine: params.machine, storeId: params.storeId });
      const own =
        res.status === "already_running"
          ? `Sign-in is already open on ${place}.`
          : `Sign-in started on ${place}. Complete it in the browser there.`;
      toast.success(place === params.machine ? (res.message ?? own) : own);
      if (reloadMachines) await reloadMachines();
      else await reload();
    } catch (err) {
      const place = signInPlaceLabel({ machine: params.machine, storeId: params.storeId });
      toast.error(err instanceof Error ? err.message : `Could not start sign-in on ${place}.`);
      throw err;
    }
  };

  const handleSignInAgain = async (signIn: MachineSignInRecord) => {
    setReauthingId(signIn.id);
    try {
      await handleDirectReauth({
        harness: signIn.harness,
        machine: signIn.machine,
        storeId: signIn.storeId,
      });
    } finally {
      setReauthingId(null);
    }
  };

  const handleConfirmSignInIdentity = async (signIn: MachineSignInRecord, usageSignIn?: SignInUsageInfo) => {
    if (!source.confirmIdentity) return;
    setConfirmingId(signIn.id);
    setConfirmErrors((prev) => {
      if (!(signIn.id in prev)) return prev;
      const next = { ...prev };
      delete next[signIn.id];
      return next;
    });
    try {
      const res = await source.confirmIdentity(confirmIdentityParamsOf(usageSignIn, signIn));
      if (isConfirmSignInIdentityRefused(res)) {
        setConfirmErrors((prev) => ({
          ...prev,
          [signIn.id]: { ...(res.code ? { code: res.code } : {}), message: res.message },
        }));
        return;
      }
      invalidateProviderUsage();
      if (reloadMachines) await reloadMachines();
      else await reload();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not confirm this account.";
      setConfirmErrors((prev) => ({ ...prev, [signIn.id]: { message } }));
    } finally {
      setConfirmingId(null);
    }
  };

  const handleRefreshSignIn = async (signIn: MachineSignInRecord, usageSignIn?: SignInUsageInfo) => {
    setRefreshingId(signIn.id);
    try {
      const params = confirmIdentityParamsOf(usageSignIn, signIn);
      await source.refreshSignIns({
        harness: params.harness,
        machine: params.machine,
        storeId: params.storeId,
      });
      setConfirmErrors((prev) => {
        if (!(signIn.id in prev)) return prev;
        const next = { ...prev };
        delete next[signIn.id];
        return next;
      });
      invalidateProviderUsage();
      if (reloadMachines) await reloadMachines();
      else await reload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not refresh sign-in status.");
    } finally {
      setRefreshingId(null);
    }
  };

  const handleStartAssist = (prompt: string) => {
    if (!assistAvailable || !siteAssist) return;
    siteAssist.openWithPrompt(prompt, { mode: "draft" });
  };

  if (loading && Object.keys(views).length === 0) {
    return <HarnessesSkeleton />;
  }

  if (error && Object.keys(views).length === 0) {
    return (
      <div role="alert">
        <EmptyState
          size="lg"
          icon={AlertCircle}
          title="Harnesses could not be loaded"
          description={error}
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={cn(ADMIN_ACTION_BUTTON_CLASS, "[@media(pointer:coarse)]:min-h-11")}
              onClick={() => void reload()}
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Try again
            </Button>
          }
        />
      </div>
    );
  }

  const orderedExternalIds = [...MACHINE_HARNESSES, ...endpointIds];
  const totalHarnesses = orderedExternalIds.length + 1;
  const machines = machinesData?.machines ?? [];
  const machinesSupported = machinesData?.machinesSupported ?? false;
  const machinesPending = machinesLoading && !machinesData;
  const signIns = machinesData?.signIns ?? [];
  const quotaByKey = machinesData?.quotaByKey ?? {};
  const quotaSupported = machinesData?.quotaSupported ?? false;
  const coders = machinesData?.coders ?? [];

  return (
    <div
      className="space-y-4"
      data-admin-harnesses-tab="harnesses"
      data-assist-surface="Admin › Harnesses › Harnesses"
    >
      {error ? (
        <Notice role="status" tone="warning" accent>
          <AlertCircle aria-hidden="true" />
          <NoticeText>{error} What is shown is from the last answer.</NoticeText>
          <NoticeEnd>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={cn(ADMIN_ACTION_BUTTON_CLASS, "[@media(pointer:coarse)]:min-h-11")}
              onClick={() => void reload()}
            >
              Try again
            </Button>
          </NoticeEnd>
        </Notice>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          <span className="font-medium text-foreground tabular-nums">
            {plural(totalHarnesses, "harness", "harnesses")}
          </span>{" "}
          · Arc built in plus {plural(orderedExternalIds.length, "external harness", "external harnesses")} · Pool
          membership lives on each pool&apos;s tab in Accounts &amp; Pools
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            asChild
            variant="outline"
            size="sm"
            className={cn(ADMIN_ACTION_BUTTON_CLASS, "[@media(pointer:coarse)]:min-h-11")}
          >
            <Link to="/admin/accounts">
              <Layers className="h-3.5 w-3.5" aria-hidden="true" />
              Accounts &amp; Pools
              <ExternalLink className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
            </Link>
          </Button>
          <Button
            asChild
            variant="outline"
            size="sm"
            className={cn(ADMIN_ACTION_BUTTON_CLASS, "[@media(pointer:coarse)]:min-h-11")}
          >
            <Link to={PROFILES_PATH}>
              Routing profiles
              <ExternalLink className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </div>

      <ul aria-label="Supported harnesses inventory" className={SECTION_LIST_CLASS}>
        {/* Built-in native Arc row */}
        <li
          data-harness-inventory-row="arc"
          className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
        >
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-[hsl(var(--tile-chip))]">
              <img src={PLAYER_ONE_MARK_DATA_URI} alt="" aria-hidden="true" className="h-5 w-5 rounded" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-foreground">Arc</span>
                <span className={cn(HARNESS_PILL_BASE, HARNESS_STATUS_OK_CLASS)}>
                  <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                  Built-in
                </span>
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Always available on this installation · native chat, agents and tools · follows each project&apos;s pool
              </p>
            </div>
          </div>
          <span className="text-xs text-muted-foreground">Ready · no setup needed</span>
        </li>

        {/* External harnesses */}
        {orderedExternalIds.map((id) => {
          const view = views[id];
          const mode = harnessTransportMode(id, view);
          const instances = instancesForHarness({
            harnessId: id,
            transportMode: mode,
            machines,
            machinesSupported,
            signIns,
            coders,
            view,
          });
          return (
            <HarnessInventoryRow
              key={id}
              id={id}
              view={view}
              loadFailed={failedIds.includes(id)}
              instances={instances}
              machinesLoading={machinesPending}
              machinesSupported={machinesSupported}
              machinesError={machinesError}
              quotaByKey={quotaByKey}
              quotaSupported={quotaSupported}
              usageSnapshots={providerUsage?.providers ?? []}
              now={now}
              savingLimit={savingLimitId === id}
              reauthingId={reauthingId}
              confirmingId={confirmingId}
              refreshingId={refreshingId}
              confirmErrors={confirmErrors}
              onChangeLimit={(next) => void handleLimitChange(id, next)}
              onOpenSetup={setSetupTarget}
              onRenameSignIn={handleRenameSignIn}
              onSignInAgain={handleSignInAgain}
              onConfirmSignInIdentity={handleConfirmSignInIdentity}
              onRefreshSignIn={handleRefreshSignIn}
              onRetryMachines={reloadMachines ? () => void reloadMachines() : undefined}
            />
          );
        })}
      </ul>

      <HarnessSetupDialog
        target={setupTarget}
        machines={machines}
        machinesLoading={machinesPending}
        machinesSupported={machinesSupported}
        signIns={signIns}
        coders={coders}
        view={setupTarget ? views[setupTarget.harnessId] : undefined}
        now={now}
        assistAvailable={assistAvailable}
        onClose={() => setSetupTarget(null)}
        onDirectReauth={handleDirectReauth}
        onStartAssist={handleStartAssist}
      />
    </div>
  );
}
