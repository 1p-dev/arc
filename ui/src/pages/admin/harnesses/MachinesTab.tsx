import { useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertCircle,
  ChevronRight,
  ExternalLink,
  Laptop,
  LogIn,
  RefreshCw,
  Server,
  SlidersHorizontal,
} from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { AccountRowName } from "@/components/settings/AccountRowName";
import { ADMIN_ACTION_BUTTON_CLASS } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { useGateway } from "@/gateway/hooks";
import { invalidateProviderUsage } from "@/gateway/providerUsage";
import {
  lookupSignInQuota,
  useHarnessManagerSource,
  type MachineListItem,
  type MachineSignInRecord,
  type MachinesViewData,
} from "@/gateway/harnessManager";
import { cn } from "@/lib/utils";
import { HarnessMachinesSection } from "./HarnessMachinesSection";
import { HarnessesSkeleton } from "./HarnessesSkeleton";
import {
  HarnessLogo,
  NotAvailableYet,
  RunningChatsLink,
} from "./HarnessVisualParts";
import {
  extractGroupBuckets,
  formatQuotaReset,
  machineConnectionKind,
  machineOsLabel,
  machineSupportsHarnesses,
  quotaNotReportedText,
  shortQuotaGroupName,
  signInHasWarning,
  signInIsolationLabel,
  signInPlaceLabel,
} from "./machines-model";
import { CODERS_TAB_PATH, plural } from "./model";
import { SeatLimitDialog } from "./SeatLimitDialog";

function QuotaBar({ pct, low }: { pct: number; low?: boolean }) {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  const isLow = low ?? clamped <= 20;
  return (
    <span className="inline-flex h-1.5 w-10 shrink-0 overflow-hidden rounded-full bg-muted" aria-hidden="true">
      <span
        className={cn("h-full rounded-full", isLow ? "bg-[hsl(var(--tone-warning))]" : "bg-primary/75")}
        style={{ width: `${clamped}%` }}
      />
    </span>
  );
}

/**
 * Machines tab on Admin > Harnesses (`/admin/harnesses?tab=machines`):
 * - Every computer from `machines.list` (local, Sidekick paired computers, SSH servers)
 * - Live running count and optional ceiling (`Limit (optional): None` by default) with Set/Change dialog
 * - Antigravity coder sign-ins per machine (`Isolated store`; Arc never reads desktop app sign-ins),
 *   per-sign-in quota from `harnesses.quota.get` (`agy usage --json`), limit hits today,
 *   and `Sign in again`
 * - Coder links back to the Coders tab (no duplicated coder settings here).
 */
export function MachinesTab({
  data,
  loading,
  error,
  reload,
}: {
  data: MachinesViewData | null;
  loading: boolean;
  error: string | null;
  reload: (opts?: { forceProbe?: boolean }) => Promise<void>;
}) {
  const gw = useGateway();
  const source = useHarnessManagerSource();
  const [editingMachine, setEditingMachine] = useState<MachineListItem | null>(null);
  const [savingLimit, setSavingLimit] = useState(false);
  const [reauthingId, setReauthingId] = useState<string | null>(null);
  const [renamingSignInId, setRenamingSignInId] = useState<string | null>(null);
  const [showUnlisted, setShowUnlisted] = useState(false);

  const handleRenameSignIn = async (profileId: string, name: string) => {
    const customName = name.trim();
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
    await reload();
  };

  const handleSaveSeatLimit = async (limit: number | null) => {
    if (!editingMachine) return;
    const targetName = editingMachine.name;
    setSavingLimit(true);
    try {
      await source.setMachineSeatLimit(targetName, limit);
      await reload();
      setEditingMachine(null);
      toast.success(
        limit === null
          ? `Optional seat limit removed on ${targetName} (now None).`
          : `Optional seat limit on ${targetName} set to ${limit}.`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save optional seat limit.");
    } finally {
      setSavingLimit(false);
    }
  };

  const handleReauth = async (signIn: MachineSignInRecord) => {
    setReauthingId(signIn.id);
    try {
      const res = await source.reauthSignIn({
        harness: signIn.harness,
        machine: signIn.machine,
        storeId: signIn.storeId,
      });
      // A sign-in home's row names its home, as the row does: the runtime's own message names only the computer and
      // the store id. The account's own home reads as before.
      const place = signInPlaceLabel(signIn);
      const own =
        res.status === "already_running"
          ? `Sign-in is already open on ${place}.`
          : `Sign-in started on ${place}. Complete it in the browser there.`;
      toast.success(place === signIn.machine ? (res.message ?? own) : own);
      await reload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Could not start sign-in on ${signInPlaceLabel(signIn)}.`);
    } finally {
      setReauthingId(null);
    }
  };

  if (loading && !data) {
    return <HarnessesSkeleton />;
  }

  if (!data && error) {
    return (
      <div role="alert">
        <EmptyState
          size="lg"
          icon={AlertCircle}
          title="Machines could not be loaded"
          description={error}
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={ADMIN_ACTION_BUTTON_CLASS}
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

  // Fallback until `machines.list` lands on the runtime: show existing paired Antigravity machines + quiet notice.
  if (!data || !data.machinesSupported) {
    const agyView = data?.antigravityPoolView ?? null;
    return (
      <div
        className="space-y-5"
        data-admin-harnesses-tab="machines"
        data-assist-surface="Admin › Harnesses › Machines"
      >
        <Notice role="status" tone="neutral" data-machines-fallback-notice>
          <NoticeText>Machine details, optional limits, and sign-ins are not available yet.</NoticeText>
        </Notice>
        {agyView ? (
          <HarnessMachinesSection
            view={agyView}
            reload={async () => {
              await reload();
              return true;
            }}
          />
        ) : (
          <EmptyState
            size="lg"
            icon={Laptop}
            title="No machines available yet"
            description="Pair a computer with Sidekick in Admin › Devices to run harnesses remotely."
            action={
              <Button asChild size="sm" variant="outline" className={ADMIN_ACTION_BUTTON_CLASS}>
                <Link to="/admin/devices">Manage devices</Link>
              </Button>
            }
          />
        )}
      </div>
    );
  }

  const totalRunning = data.machines.reduce((sum, m) => sum + (m.runningCount || 0), 0);
  // The default computer for new Antigravity sessions is set on the Antigravity page; here it is a tag on its row.
  const defaultNodeId = data.antigravityPoolView?.defaultMachineId;
  const unlisted = data.unlistedComputers;
  const unlistedAllOffline = unlisted.every((computer) => !(computer.online ?? computer.connected));

  return (
    <div
      className="space-y-3"
      data-admin-harnesses-tab="machines"
      data-assist-surface="Admin › Harnesses › Machines"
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
              className={ADMIN_ACTION_BUTTON_CLASS}
              onClick={() => void reload()}
            >
              Try again
            </Button>
          </NoticeEnd>
        </Notice>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-medium text-foreground tabular-nums">
            {plural(data.machines.length, "computer")} · {totalRunning} running
          </span>
        </div>
        <Button
          asChild
          variant="outline"
          size="sm"
          className={cn(ADMIN_ACTION_BUTTON_CLASS, "[@media(pointer:coarse)]:min-h-11")}
        >
          <Link to="/admin/devices">
            Manage devices
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      <ul aria-label="Machines and sign-ins" className={SECTION_LIST_CLASS}>
        {data.machines.map((machine) => {
          const Icon = machine.kind === "sidekick" ? Laptop : Server;
          const conn = machineConnectionKind(machine);
          const supportsHarnesses = machineSupportsHarnesses(machine);
          const osText = machineOsLabel(machine);
          const machineSignIns = data.signIns.filter((s) => s.machine === machine.name);
          const endpointCoders = data.endpointCodersByMachine[machine.name] ?? [];
          const pct =
            machine.seatLimit !== null && machine.seatLimit > 0
              ? Math.min(100, Math.round((machine.runningCount / machine.seatLimit) * 100))
              : 0;
          const firstSeatSessionKey = machine.seats?.find((s) => typeof s.sessionKey === "string")?.sessionKey;

          return (
            <li key={machine.name} data-machine-row={machine.name} className="space-y-2.5 px-4 py-3">
              {/* Header row */}
              <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
                <div className="flex min-w-0 items-center gap-2.5">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
                    <Icon className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-semibold text-foreground">{machine.name}</span>
                    <span
                      className={cn(
                        "inline-flex items-center gap-1.5 text-xs",
                        conn === "damaged" ? "font-medium text-destructive" : "text-muted-foreground",
                      )}
                    >
                      <span
                        className={cn(
                          "h-1.5 w-1.5 shrink-0 rounded-full [corner-shape:round]",
                          conn === "online" ? "bg-emerald-500" : conn === "damaged" ? "bg-destructive" : "bg-muted-foreground/50",
                        )}
                        aria-hidden="true"
                      />
                      {conn === "ssh" ? "SSH" : conn === "damaged" ? "Damaged" : conn === "online" ? "Online" : "Offline"}
                    </span>
                    {machine.nodeId && machine.nodeId === defaultNodeId ? (
                      <span className="text-xs text-muted-foreground" data-machine-default={machine.name}>
                        Default
                      </span>
                    ) : null}
                    <span className="text-xs text-muted-foreground">{osText}</span>
                  </div>
                </div>

                {supportsHarnesses ? (
                  <div className="flex flex-wrap items-center gap-2.5">
                    <RunningChatsLink
                      count={machine.runningCount}
                      label={`chats on ${machine.name}`}
                      firstSessionKey={firstSeatSessionKey}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      {machine.seatLimit !== null ? (
                        <>
                          <span
                            className="hidden h-1.5 w-14 overflow-hidden rounded-full bg-muted sm:inline-flex"
                            aria-hidden="true"
                          >
                            <span className="h-full rounded-full bg-primary/80" style={{ width: `${pct}%` }} />
                          </span>
                          <span className="text-xs font-medium tabular-nums text-foreground">
                            Limit (optional): {machine.seatLimit}
                          </span>
                        </>
                      ) : (
                        <span className="text-xs text-muted-foreground">Limit (optional): None</span>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={
                          machine.seatLimit !== null
                            ? `Change optional seat limit for ${machine.name}`
                            : `Set optional seat limit for ${machine.name}`
                        }
                        data-machine-seat-limit-btn={machine.name}
                        onClick={() => setEditingMachine(machine)}
                        className="h-7 gap-1 px-2 text-xs [@media(pointer:coarse)]:min-h-11"
                      >
                        <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
                        {machine.seatLimit !== null ? "Change" : "Set limit"}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    {conn === "damaged" ? (machine.damage ?? "Damaged record") : "No coding harnesses installed"}
                  </span>
                )}
              </div>

              {/* Multiple Antigravity sign-ins per machine */}
              {machineSignIns.length > 0 ? (
                <div className="space-y-3 border-t border-border pt-2.5 sm:pl-[42px]">
                  {machineSignIns.map((signIn) => {
                    const quota = data.quotaSupported ? lookupSignInQuota(data.quotaByKey, signIn) : null;
                    const isoLabel = signInIsolationLabel(signIn);
                    const warning = signInHasWarning(signIn, quota);
                    const isReauthing = signIn.reauthInProgress === true || reauthingId === signIn.id;
                    const displayLabel =
                      signIn.email ??
                      (signIn.probeStatus === "offline"
                        ? "Offline"
                        : signIn.signedIn
                          ? "Signed in"
                          : "Not signed in");
                    const customName = signIn.customName?.trim() || undefined;
                    const primaryLabel = customName || displayLabel;
                    const metaParts = [
                      customName && signIn.email ? signIn.email : undefined,
                      signIn.plan,
                      isoLabel,
                    ].filter(Boolean);
                    const limitHitsText = `${signIn.limitHitsToday} ${
                      signIn.limitHitsToday === 1 ? "limit hit" : "limit hits"
                    } today`;

                    return (
                      <div
                        key={signIn.id}
                        data-machine-signin={signIn.id}
                        data-machine-signin-warning={warning ? "" : undefined}
                        className="group space-y-1"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <HarnessLogo id={signIn.harness} name="Antigravity CLI" />
                            {signIn.profileId ? (
                              <AccountRowName
                                name={primaryLabel}
                                customName={customName}
                                defaultName={displayLabel}
                                editing={renamingSignInId === signIn.id}
                                onEditingChange={(open) => setRenamingSignInId(open ? signIn.id : null)}
                                onRename={(nextName) => handleRenameSignIn(signIn.profileId!, nextName)}
                              />
                            ) : (
                              <span
                                className={cn(
                                  "text-xs font-semibold",
                                  signIn.signedIn || signIn.probeStatus === "offline"
                                    ? "text-foreground"
                                    : "text-destructive",
                                )}
                              >
                                {primaryLabel}
                              </span>
                            )}
                            <span className="text-xs text-muted-foreground">
                              {metaParts.join(" · ")}
                            </span>
                          </div>

                          <Button
                            type="button"
                            variant={signIn.signedIn ? "ghost" : "outline"}
                            size="sm"
                            disabled={isReauthing}
                            data-signin-reauth={signIn.id}
                            onClick={() => void handleReauth(signIn)}
                            className={cn(
                              "h-7 gap-1 px-2 text-xs [@media(pointer:coarse)]:min-h-11",
                              signIn.signedIn && "text-muted-foreground hover:text-foreground",
                            )}
                          >
                            <LogIn className="h-3 w-3" aria-hidden="true" />
                            {isReauthing ? "Signing in…" : "Sign in again"}
                          </Button>
                        </div>

                        {/* Quota from harnesses.quota.get (agy usage --json) */}
                        <div
                          className={cn("flex flex-wrap items-center gap-x-4 gap-y-1 text-xs", !signIn.signedIn && "hidden")}
                        >
                          {!data.quotaSupported ? (
                            <span className="text-muted-foreground">
                              <span className="font-medium text-foreground">Quota:</span> <NotAvailableYet />
                              {" · "}
                              {limitHitsText}
                            </span>
                          ) : quota && quota.status === "ok" && quota.groups.length > 0 ? (
                            <>
                              {quota.groups.map((group) => {
                                const { weekly, fiveHour } = extractGroupBuckets(group);
                                const wkReset = formatQuotaReset(weekly?.resetAt, data.now);
                                const fhReset = formatQuotaReset(fiveHour?.resetAt, data.now);
                                return (
                                  <span
                                    key={group.id}
                                    className="inline-flex flex-wrap items-center gap-1.5 tabular-nums"
                                  >
                                    <span className="font-medium text-foreground">
                                      {shortQuotaGroupName(group.name)}:
                                    </span>
                                    {weekly ? (
                                      <>
                                        <QuotaBar pct={weekly.remainingPercent} low={group.holdingStarts || weekly.remainingPercent <= 20} />
                                        <span className="font-medium text-foreground">
                                          {Math.round(weekly.remainingPercent)}% wk
                                        </span>
                                        {wkReset ? (
                                          <span className="text-muted-foreground">(resets {wkReset})</span>
                                        ) : null}
                                      </>
                                    ) : null}
                                    {weekly && fiveHour ? (
                                      <span className="text-muted-foreground" aria-hidden="true">
                                        ·
                                      </span>
                                    ) : null}
                                    {fiveHour ? (
                                      <>
                                        <span className="font-medium text-foreground">
                                          {Math.round(fiveHour.remainingPercent)}% 5h
                                        </span>
                                        {fhReset ? (
                                          <span className="text-muted-foreground">(resets {fhReset})</span>
                                        ) : null}
                                      </>
                                    ) : null}
                                  </span>
                                );
                              })}
                              {signIn.limitHitsToday > 0 ? (
                                <span className="font-medium text-[hsl(var(--tone-warning-fg))]">· {limitHitsText}</span>
                              ) : null}
                            </>
                          ) : (
                            <span className="text-muted-foreground">
                              {quotaNotReportedText(quota?.reason)} · {limitHitsText}
                            </span>
                          )}
                        </div>

                        {/* Coders using this sign-in (names only, linking to Coders) */}
                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                          <span className="text-muted-foreground">Coders:</span>
                          {signIn.agentIds.length > 0 ? (
                            signIn.agentIds.map((agentId) => (
                              <Link
                                key={agentId}
                                to={CODERS_TAB_PATH}
                                className="inline-flex items-center rounded-sm text-xs font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
                              >
                                {data.coderNames[agentId] ?? agentId}
                              </Link>
                            ))
                          ) : (
                            <span className="text-muted-foreground">No coders assigned</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : machine.kind === "sidekick" && !data.signInsSupported ? (
                <div className="border-t border-border pt-2.5 text-xs text-muted-foreground sm:pl-[42px]">
                  <span className="font-medium text-foreground">Antigravity sign-ins:</span> <NotAvailableYet />
                </div>
              ) : null}

              {/* Other coders running on this machine (names linking to Coders) */}
              {endpointCoders.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <span>Also runs:</span>
                  {endpointCoders.map((coder, idx) => (
                    <span key={coder.agentId} className="inline-flex items-center gap-1">
                      {idx > 0 ? <span aria-hidden="true">·</span> : null}
                      <Link
                        to={CODERS_TAB_PATH}
                        className="inline-flex items-center font-medium text-foreground underline-offset-2 hover:underline [@media(pointer:coarse)]:min-h-11"
                      >
                        {coder.name}
                      </Link>
                    </span>
                  ))}
                </div>
              ) : null}
            </li>
          );
        })}
        {unlisted.length > 0 ? (
          <li className="px-4 py-2.5" data-machines-unlisted>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setShowUnlisted((on) => !on)}
                aria-expanded={showUnlisted}
                className="inline-flex min-h-8 items-center gap-2 rounded-md text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
              >
                <ChevronRight
                  className={cn("h-4 w-4 shrink-0 transition-transform", showUnlisted && "rotate-90")}
                  aria-hidden="true"
                />
                {unlistedAllOffline
                  ? plural(unlisted.length, "offline computer")
                  : plural(unlisted.length, "other paired computer")}
                <span className="text-xs">· paired, not in this list</span>
              </button>
              <Link
                to="/admin/devices"
                className="text-xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline [@media(pointer:coarse)]:min-h-11"
              >
                Remove in Devices
              </Link>
            </div>
            {showUnlisted ? (
              <ul className="mt-1.5 space-y-1.5 pb-1 pl-6 text-xs" aria-label="Paired computers not in this list">
                {unlisted.map((computer) => (
                  <li key={computer.nodeId} data-machines-unlisted-row={computer.nodeId} className="flex justify-between gap-2">
                    <span className="text-foreground">{computer.displayName?.trim() || computer.nodeId}</span>
                    <span className="text-muted-foreground">
                      {(computer.online ?? computer.connected) ? "Online" : "Offline"}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ) : null}
      </ul>

      <SeatLimitDialog
        open={editingMachine !== null}
        machineName={editingMachine?.name ?? ""}
        currentLimit={editingMachine?.seatLimit ?? null}
        saving={savingLimit}
        onOpenChange={(next) => {
          if (!next) setEditingMachine(null);
        }}
        onSave={handleSaveSeatLimit}
      />
    </div>
  );
}
