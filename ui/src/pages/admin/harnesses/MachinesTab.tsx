import { useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertCircle,
  ArrowUpRight,
  ExternalLink,
  Laptop,
  LogIn,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
} from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { ADMIN_ACTION_BUTTON_CLASS, AdminSettingRow } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  lookupSignInQuota,
  useHarnessManagerSource,
  type MachineListItem,
  type MachineSignInRecord,
  type MachinesViewData,
} from "@/gateway/harnessManager";
import { setHarnessDefaultMachine } from "@/gateway/harnessPool";
import { useGateway } from "@/gateway/hooks";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";
import { HarnessMachinesSection } from "./HarnessMachinesSection";
import { HarnessesSkeleton } from "./HarnessesSkeleton";
import {
  HARNESS_PILL_BASE,
  HARNESS_STATUS_MUTED_CLASS,
  HARNESS_STATUS_OK_CLASS,
  HarnessLogo,
  NotAvailableYet,
  RunningChatsLink,
} from "./HarnessVisualParts";
import {
  extractGroupBuckets,
  formatQuotaReset,
  isDesktopSignInStore,
  machineConnectionKind,
  machineOsLabel,
  machineSupportsHarnesses,
  quotaReasonLabel,
  shortQuotaGroupName,
  signInHasWarning,
  signInIsolationLabel,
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
 * - Multiple Antigravity sign-ins per machine (`Isolated store` vs `Shared with desktop app`),
 *   per-sign-in quota from `harnesses.quota.get` (`agy usage --json`), limit hits today,
 *   and `Sign in again` (hidden for read-only desktop stores where `reauthAllowed === false`)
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
  const [savingDefaultMachine, setSavingDefaultMachine] = useState(false);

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
      toast.success(
        res.message ??
          (res.status === "already_running"
            ? `Sign-in is already open on ${signIn.machine}.`
            : `Sign-in started on ${signIn.machine}. Complete it in the browser there.`),
      );
      await reload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Could not start sign-in on ${signIn.machine}.`);
    } finally {
      setReauthingId(null);
    }
  };

  const handleDefaultMachineChange = async (nodeId: string) => {
    const agyMachines = data?.antigravityPoolView?.machines ?? [];
    if (!nodeId || nodeId === data?.antigravityPoolView?.defaultMachineId) return;
    setSavingDefaultMachine(true);
    try {
      await setHarnessDefaultMachine(gw, "antigravity", nodeId);
      await reload();
      const chosen = agyMachines.find((m) => m.nodeId === nodeId)?.displayName ?? "machine";
      toast.success(`New Antigravity CLI sessions will start on ${chosen}.`);
    } catch (err) {
      toast.error(`Couldn't change default machine: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingDefaultMachine(false);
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
          <NoticeText>
            Full machine list, optional seat limits, multi-store Antigravity sign-ins, and per-sign-in quota are not
            available yet.
          </NoticeText>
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

  const onlineSidekickCount = data.machines.filter(
    (m) => m.kind === "sidekick" && machineConnectionKind(m) === "online",
  ).length;
  const totalRunning = data.machines.reduce((sum, m) => sum + (m.runningCount || 0), 0);
  const agyMachines = data.antigravityPoolView?.machines ?? [];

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
            {plural(data.machines.length, "machine")} · {onlineSidekickCount} Sidekick online · {totalRunning} running
          </span>
          <span className="hidden sm:inline" aria-hidden="true">
            ·
          </span>
          <span>Optional limits never force a fixed seat count</span>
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
                    {conn === "ssh" ? (
                      <span className={cn(HARNESS_PILL_BASE, HARNESS_STATUS_MUTED_CLASS)}>SSH</span>
                    ) : conn === "damaged" ? (
                      <span className={cn(HARNESS_PILL_BASE, availabilityToneClasses("intent"))}>Damaged</span>
                    ) : conn === "online" ? (
                      <span className={cn(HARNESS_PILL_BASE, "bg-muted text-foreground")}>
                        <span
                          className="h-1.5 w-1.5 rounded-full bg-emerald-500 [corner-shape:round]"
                          aria-hidden="true"
                        />
                        Online
                      </span>
                    ) : (
                      <span className={cn(HARNESS_PILL_BASE, availabilityToneClasses("automatic"))}>Offline</span>
                    )}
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
                <div className="divide-y divide-border/70 rounded-xl bg-background">
                  {machineSignIns.map((signIn) => {
                    const quota = data.quotaSupported ? lookupSignInQuota(data.quotaByKey, signIn) : null;
                    const isoLabel = signInIsolationLabel(signIn);
                    const warning = signInHasWarning(signIn, quota);
                    const isDesktop = isDesktopSignInStore(signIn);
                    const isReadOnlyDesktop = isDesktop && signIn.agentIds.length === 0;
                    const showReauth = signIn.reauthAllowed !== false && !isDesktop;
                    const isReauthing = signIn.reauthInProgress === true || reauthingId === signIn.id;
                    const displayLabel =
                      signIn.email ??
                      (isReadOnlyDesktop
                        ? (signIn.label?.trim() || "Desktop app (not used by coders)")
                        : signIn.probeStatus === "offline"
                          ? "Offline"
                          : signIn.signedIn
                            ? "Signed in"
                            : "Not signed in");
                    const limitHitsText = `${signIn.limitHitsToday} ${
                      signIn.limitHitsToday === 1 ? "limit hit" : "limit hits"
                    } today`;

                    if (isReadOnlyDesktop && (!quota || quota.status !== "ok")) {
                      return (
                        <div
                          key={signIn.id}
                          data-machine-signin={signIn.id}
                          className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2"
                        >
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <HarnessLogo id={signIn.harness} name="Antigravity CLI" />
                            <span className="font-semibold text-foreground">{displayLabel}</span>
                            <span className={cn(HARNESS_PILL_BASE, HARNESS_STATUS_MUTED_CLASS, "text-[10px]")}>
                              <ShieldAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
                              {isoLabel}
                            </span>
                            <span className="text-muted-foreground">No coders assigned · quota not probed</span>
                          </div>
                        </div>
                      );
                    }

                    return (
                      <div
                        key={signIn.id}
                        data-machine-signin={signIn.id}
                        className={cn(
                          "space-y-1.5 px-3.5 py-2.5",
                          warning &&
                            "border-l-4 border-l-[hsl(var(--tone-warning))] bg-[color-mix(in_srgb,hsl(var(--tone-warning))_5%,hsl(var(--background)))] pl-2.5",
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <HarnessLogo id={signIn.harness} name="Antigravity CLI" />
                            <span className="text-xs font-semibold text-foreground">{displayLabel}</span>
                            {signIn.plan ? (
                              <span className={cn(HARNESS_PILL_BASE, HARNESS_STATUS_MUTED_CLASS, "text-[10px]")}>
                                {signIn.plan}
                              </span>
                            ) : null}
                            {signIn.isolated ? (
                              <span className={cn(HARNESS_PILL_BASE, HARNESS_STATUS_OK_CLASS, "text-[10px]")}>
                                <ShieldCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
                                {isoLabel}
                              </span>
                            ) : (
                              <span
                                className={cn(
                                  HARNESS_PILL_BASE,
                                  signIn.agentIds.length > 0
                                    ? availabilityToneClasses("automatic")
                                    : HARNESS_STATUS_MUTED_CLASS,
                                  "text-[10px]",
                                )}
                              >
                                <ShieldAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
                                {isoLabel}
                              </span>
                            )}
                          </div>

                          {showReauth ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={isReauthing}
                              data-signin-reauth={signIn.id}
                              onClick={() => void handleReauth(signIn)}
                              className="h-7 gap-1 px-2 text-xs [@media(pointer:coarse)]:min-h-11"
                            >
                              <LogIn className="h-3 w-3" aria-hidden="true" />
                              {isReauthing ? "Signing in…" : "Sign in again"}
                            </Button>
                          ) : null}
                        </div>

                        {/* Quota from harnesses.quota.get (agy usage --json) */}
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                          {!data.quotaSupported ? (
                            <span className="text-muted-foreground">
                              <span className="font-medium text-foreground">Quota:</span>{" "}
                              <NotAvailableYet title="Antigravity quota read has not landed yet" />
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
                              <span className="text-muted-foreground">· {limitHitsText}</span>
                            </>
                          ) : (
                            <span className="text-muted-foreground">
                              <span className="font-medium text-foreground">Quota:</span> Not reported (
                              {quotaReasonLabel(quota?.reason)}) · {limitHitsText}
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
                                className="inline-flex items-center gap-1 rounded-md bg-card px-2 py-0.5 text-xs font-medium text-foreground shadow-surface transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
                              >
                                <span>{data.coderNames[agentId] ?? agentId}</span>
                                <span className="text-muted-foreground">({agentId})</span>
                                <ArrowUpRight className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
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
                <div className="rounded-xl bg-background px-3.5 py-2 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">Antigravity sign-ins:</span>{" "}
                  <NotAvailableYet title="Sidekick sign-in probe has not landed yet" />
                </div>
              ) : null}

              {/* Endpoint coders running on this machine (names linking to Coders) */}
              {endpointCoders.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <span>Endpoint coders:</span>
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
      </ul>

      {agyMachines.length > 0 ? (
        <div className={SECTION_LIST_CLASS}>
          <AdminSettingRow
            title="Default machine for new Antigravity sessions"
            help="Which paired computer new Antigravity CLI sessions start on when no specific machine is named."
            data-machines-default-antigravity-row
            control={() => (
              <Select
                value={data.antigravityPoolView?.defaultMachineId || agyMachines[0]?.nodeId || ""}
                disabled={savingDefaultMachine}
                onValueChange={(value) => void handleDefaultMachineChange(value)}
              >
                <SelectTrigger className="h-8 w-56 text-xs [@media(pointer:coarse)]:min-h-11">
                  <SelectValue placeholder="Choose a machine" />
                </SelectTrigger>
                <SelectContent>
                  {agyMachines.map((m) => (
                    <SelectItem key={m.nodeId} value={m.nodeId}>
                      {m.displayName}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          />
        </div>
      ) : null}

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
