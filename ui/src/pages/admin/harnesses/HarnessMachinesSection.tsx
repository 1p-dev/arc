import { useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  CheckCircle2,
  Laptop,
  PackageX,
  RefreshCw,
  Snowflake,
  UserCheck,
  UserX,
  WifiOff,
} from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import { UsageBar } from "@/components/UsageBar";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { ADMIN_ACTION_BUTTON_CLASS, AdminSettingRow } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  refreshHarnessQuota,
  setHarnessDefaultMachine,
  setHarnessQuotaHoldPercent,
  type HarnessPoolView,
  type HarnessSignedInMachine,
  type MachineQuotaSnapshot,
} from "@/gateway/harnessPool";
import { useGateway } from "@/gateway/hooks";
import { availabilityToneClasses, UNAVAILABLE_CONFIG_ROW_CLASSES } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";
import { harnessLabel, plural } from "./model";

const PILL = "inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 text-xs font-medium";

function quotaBadge(quotaState: string) {
  const normalized = quotaState.trim().toLowerCase();
  if (!normalized || normalized === "ok" || normalized === "healthy" || normalized === "ready" || normalized === "available") {
    return (
      <span className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-[color-mix(in_srgb,hsl(var(--tone-ok,142_71%_45%))_12%,hsl(var(--card)))] px-2 text-xs font-medium text-emerald-700 dark:text-emerald-300">
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        Quota healthy
      </span>
    );
  }
  if (normalized === "low" || normalized === "limited" || normalized === "warning") {
    return (
      <span className={cn(PILL, availabilityToneClasses("automatic"))}>
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        Quota low
      </span>
    );
  }
  if (normalized === "exhausted" || normalized === "cooling" || normalized === "rate_limited") {
    return (
      <span className={cn(PILL, availabilityToneClasses("intent"))}>
        <Snowflake className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        Quota exhausted
      </span>
    );
  }
  if (normalized === "unknown" || normalized === "not_reported") {
    return (
      <span className="inline-flex h-6 shrink-0 items-center rounded-md bg-muted px-2 text-xs font-medium text-muted-foreground">
        Not reported
      </span>
    );
  }
  return (
    <span className="inline-flex h-6 shrink-0 items-center rounded-md bg-muted px-2 text-xs font-medium text-muted-foreground">
      {quotaState}
    </span>
  );
}

const HOLD_PRESETS = [0, 5, 10, 15, 20] as const;

function bucketSpanLabel(window: string): string {
  const lower = window.trim().toLowerCase();
  if (lower === "5h") return "5 hours";
  if (lower === "weekly") return "Week";
  return window;
}

function formatReadAgo(readAt: number, now: number): string {
  const mins = Math.max(0, Math.round((now - readAt) / 60_000));
  if (mins < 1) return "Read just now";
  if (mins < 60) return `Read ${mins}m ago`;
  const hours = Math.round(mins / 60);
  return `Read ${hours}h ago`;
}

function MachineQuotaDetails({ quota, now, nodeId }: { quota: MachineQuotaSnapshot; now: number; nodeId: string }) {
  if (quota.status !== "ok" || quota.groups.length === 0) {
    return (
      <p className="mt-2 text-xs text-muted-foreground" data-machine-quota-not-reported={nodeId}>
        Quota: Not reported
      </p>
    );
  }
  return (
    <div className="mt-3 space-y-2 rounded-lg bg-muted/40 px-3 py-2.5" data-machine-quota-groups={nodeId}>
      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(200px,1fr))]">
        {quota.groups.map((group) => (
          <div key={group.id} className="min-w-0 space-y-1.5" data-machine-quota-group={group.name}>
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-xs font-medium text-foreground">{group.name}</span>
              {group.holdingStarts ? (
                <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                  Starts held
                </span>
              ) : null}
            </div>
            {group.buckets.map((bucket) => (
              <UsageBar
                key={bucket.id}
                label={bucketSpanLabel(bucket.window)}
                percent={bucket.usedPercent}
                resetAt={bucket.resetAt}
                reads="left"
              />
            ))}
          </div>
        ))}
      </div>
      {quota.readAt !== undefined ? (
        <p className="text-[11px] text-muted-foreground" data-machine-quota-read-at={nodeId}>
          {formatReadAgo(quota.readAt, now)}
          {quota.stale ? " · stale" : ""}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Mode 2 (Machine-signed-in) harness configuration (Antigravity).
 *
 * Shows paired Sidekick machines, each machine's online and sign-in status,
 * quota state, active vs stale session counts, and the default machine picker
 * for new sessions. Credentials stay on each machine and are never copied.
 */
export function HarnessMachinesSection({
  view,
  reload,
}: {
  view: HarnessPoolView;
  reload: () => Promise<boolean>;
}) {
  const gw = useGateway();
  const name = harnessLabel(view.harness);
  const machines: readonly HarnessSignedInMachine[] = view.machines ?? [];
  const defaultMachineId = view.defaultMachineId ?? "";
  const holdPercent = view.quotaHold?.thresholdPercent ?? 10;
  const holdOptions = HOLD_PRESETS.includes(holdPercent as (typeof HOLD_PRESETS)[number])
    ? [...HOLD_PRESETS]
    : [...HOLD_PRESETS, holdPercent].toSorted((a, b) => a - b);
  const [savingMachine, setSavingMachine] = useState(false);
  const [savingHold, setSavingHold] = useState(false);
  const [refreshingQuota, setRefreshingQuota] = useState(false);

  const onlineCount = machines.filter((m) => m.online).length;
  const totalStale = machines.reduce((sum, m) => sum + (m.staleSessions || 0), 0);

  const handleDefaultMachineChange = async (nodeId: string) => {
    if (nodeId === defaultMachineId) return;
    setSavingMachine(true);
    try {
      await setHarnessDefaultMachine(gw, view.harness, nodeId);
      await reload();
      const chosen = machines.find((m) => m.nodeId === nodeId)?.displayName ?? "machine";
      toast.success(`New ${name} sessions will start on ${chosen}.`);
    } catch (err) {
      toast.error(`Couldn't change default machine: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingMachine(false);
    }
  };

  const handleHoldChange = async (rawValue: string) => {
    const next = Number(rawValue);
    if (!Number.isInteger(next) || next === holdPercent) return;
    setSavingHold(true);
    try {
      await setHarnessQuotaHoldPercent(gw, view.harness, next);
      await reload();
      toast.success(
        next === 0
          ? `Low-quota start hold turned off for ${name}.`
          : `New ${name} starts will hold at or below ${next}% quota left.`,
      );
    } catch (err) {
      toast.error(`Couldn't update quota hold: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingHold(false);
    }
  };

  const handleRefreshQuota = async () => {
    setRefreshingQuota(true);
    try {
      await refreshHarnessQuota(gw, view.harness);
      await reload();
    } catch (err) {
      toast.error(`Couldn't refresh quota: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRefreshingQuota(false);
    }
  };

  return (
    <section aria-labelledby="harness-machines-heading" data-harness-machines className="space-y-4">
      <SectionHeader
        headingId="harness-machines-heading"
        title="Signed-in machines"
        testId="harness-machines-header"
        count={
          machines.length > 0 ? (
            <>
              <SectionCount value={machines.length} label={machines.length === 1 ? "machine" : "machines"} />
              {`, ${onlineCount} online`}
            </>
          ) : undefined
        }
        description={`${name} runs on each paired Sidekick machine's own sign-in rather than a shared endpoint. Credentials stay on the machine and are never copied.`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {machines.length > 0 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={ADMIN_ACTION_BUTTON_CLASS}
                disabled={refreshingQuota || onlineCount === 0}
                onClick={() => void handleRefreshQuota()}
                data-harness-quota-refresh
              >
                <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5", refreshingQuota && "animate-spin")} aria-hidden="true" />
                Refresh quota
              </Button>
            ) : null}
            <Button asChild variant="outline" size="sm" className={ADMIN_ACTION_BUTTON_CLASS}>
              <Link to="/admin/devices">Manage devices</Link>
            </Button>
          </div>
        }
      />

      {totalStale > 0 ? (
        <Notice role="status" tone="warning" accent data-stale-sessions-notice>
          <AlertTriangle aria-hidden="true" />
          <NoticeText>
            {plural(totalStale, "stale session", "stale sessions")} started before a quota reset. Replace stale sessions instead of reusing them so new work picks up fresh quota.
          </NoticeText>
        </Notice>
      ) : null}

      {machines.length > 0 ? (
        <div className={SECTION_LIST_CLASS}>
          <AdminSettingRow
            title="Default machine for new sessions"
            help={`Which paired machine new ${name} sessions start on when no specific machine is named.`}
            data-harness-default-machine-row
            control={() => (
              <Select
                value={defaultMachineId || machines[0]?.nodeId || ""}
                disabled={savingMachine}
                onValueChange={(value) => void handleDefaultMachineChange(value)}
              >
                <SelectTrigger
                  aria-label={`Default machine for ${name}`}
                  className="h-9 w-56 text-sm"
                  data-harness-default-machine-select
                >
                  <SelectValue placeholder="Choose a machine" />
                </SelectTrigger>
                <SelectContent>
                  {machines.map((machine) => (
                    <SelectItem key={machine.nodeId} value={machine.nodeId}>
                      {machine.displayName}
                      {!machine.online ? " (Offline)" : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          />
          <AdminSettingRow
            title="Hold new starts when quota is low"
            help={`Pause new ${name} starts on a machine when the model group's 5-hour or weekly quota is at or below this percentage. Running sessions keep finishing.`}
            data-harness-quota-hold-row
            control={() => (
              <Select
                value={String(holdPercent)}
                disabled={savingHold}
                onValueChange={(value) => void handleHoldChange(value)}
              >
                <SelectTrigger
                  aria-label={`Low-quota start hold for ${name}`}
                  className="h-9 w-56 text-sm"
                  data-harness-quota-hold-select
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {holdOptions.map((pct) => (
                    <SelectItem key={pct} value={String(pct)}>
                      {pct === 0 ? "Off (0%)" : pct === 10 ? "10% left (Default)" : `${pct}% left`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          />
        </div>
      ) : null}

      <div className={SECTION_LIST_CLASS}>
        {machines.length === 0 ? (
          <EmptyState
            icon={Laptop}
            title={`No paired machines signed in for ${name}`}
            description={`Pair a computer with Sidekick and sign in to ${name} on that machine so Arc can start sessions there.`}
            action={
              <Button asChild variant="outline" size="sm" className={ADMIN_ACTION_BUTTON_CLASS}>
                <Link to="/admin/devices">Open Devices</Link>
              </Button>
            }
          />
        ) : (
          <ul aria-label={`${name} paired machines`} className="divide-y divide-border">
            {machines.map((machine) => {
              const isDefault = machine.nodeId === defaultMachineId;
              const extensionMissing = machine.extensionStatus === "extension_not_installed";
              return (
                <li
                  key={machine.nodeId}
                  data-harness-machine={machine.nodeId}
                  className={cn(
                    "px-4 py-3.5 sm:px-5",
                    extensionMissing && UNAVAILABLE_CONFIG_ROW_CLASSES,
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground">
                        <Laptop className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-medium text-foreground">
                            {machine.displayName}
                          </span>
                          {isDefault ? (
                            <span className="inline-flex h-5 items-center rounded-full bg-primary/10 px-2 text-[10px] font-medium text-primary">
                              Default
                            </span>
                          ) : null}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {plural(machine.activeSessions, "active session")}
                          {machine.staleSessions > 0 ? (
                            <span className="font-medium text-[hsl(var(--tone-warning-fg))]">
                              {" · "}
                              {plural(machine.staleSessions, "stale session")}
                            </span>
                          ) : (
                            " · 0 stale sessions"
                          )}
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {machine.online ? (
                        <span className="inline-flex h-6 items-center gap-1 rounded-md bg-muted px-2 text-xs font-medium text-foreground">
                          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
                          Online
                        </span>
                      ) : (
                        <span className={cn(PILL, availabilityToneClasses("automatic"))}>
                          <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          Offline
                        </span>
                      )}

                      {extensionMissing ? (
                        <span
                          className={cn(PILL, availabilityToneClasses("automatic"))}
                          title={
                            machine.missingExtensionHint?.trim() ||
                            `${name} extension is not installed. Reinstall the extension to use this machine.`
                          }
                          data-extension-not-installed={machine.nodeId}
                        >
                          <PackageX className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          Extension not installed
                        </span>
                      ) : machine.signedIn ? (
                        <span className="inline-flex h-6 items-center gap-1 rounded-md bg-muted px-2 text-xs font-medium text-foreground">
                          <UserCheck className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          Signed in
                        </span>
                      ) : (
                        <span className={cn(PILL, "bg-[color-mix(in_srgb,hsl(var(--destructive))_12%,hsl(var(--card)))] text-destructive")}>
                          <UserX className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          Signed out
                        </span>
                      )}

                      {!extensionMissing && machine.signedIn ? quotaBadge(machine.quotaState) : null}
                    </div>
                  </div>
                  {!extensionMissing && machine.quota ? (
                    <MachineQuotaDetails quota={machine.quota} now={view.now} nodeId={machine.nodeId} />
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
