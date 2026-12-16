import { useEffect, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  CheckCircle2,
  Laptop,
  PackageX,
  Snowflake,
  UserCheck,
  UserX,
  WifiOff,
} from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { ADMIN_ACTION_BUTTON_CLASS, AdminSettingRow } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Notice, NoticeText } from "@/components/ui/notice";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  FALLBACK_QUOTA_HOLD_PERCENT,
  MAX_QUOTA_HOLD_PERCENT,
  setHarnessDefaultMachine,
  setHarnessQuotaHold,
  type HarnessPoolView,
  type HarnessSignedInMachine,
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
  return (
    <span className="inline-flex h-6 shrink-0 items-center rounded-md bg-muted px-2 text-xs font-medium text-muted-foreground">
      {quotaState}
    </span>
  );
}

/**
 * The quota hold: new starts on a machine wait while its quota for their models has this percentage or less left.
 * A whole number from 0 (off: use it all) to 50, kept on the harness's binding (`harnesses.settings.set`
 * `quotaHoldPercent`, operator only); **Use default** clears it (`null`), and the default is the gateway's.
 * The box saves when it loses focus or on Enter; Escape puts back what the runtime holds.
 */
function QuotaHoldRow({
  view,
  hold,
  reload,
}: {
  view: HarnessPoolView;
  hold: NonNullable<HarnessPoolView["quotaHold"]>;
  reload: () => Promise<boolean>;
}) {
  const gw = useGateway();
  const name = harnessLabel(view.harness);
  const defaultPercent = hold.defaultPercent ?? FALLBACK_QUOTA_HOLD_PERCENT;
  const held = String(hold.thresholdPercent);
  const [draft, setDraft] = useState(held);
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(held), [held]);

  const save = async (value: number | null) => {
    setSaving(true);
    try {
      await setHarnessQuotaHold(gw, view.harness, value);
      await reload();
      toast.success(
        value === null
          ? `${name}'s quota hold is back on its default, ${defaultPercent}%.`
          : value === 0
            ? `New ${name} coders will use all of the quota.`
            : `New ${name} coders will wait when ${value}% of the quota is left.`,
      );
    } catch (err) {
      setDraft(held);
      toast.error(`Couldn't change the quota hold: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const commit = () => {
    const text = draft.trim();
    if (text === held) return;
    const value = Number(text);
    if (text === "" || !Number.isInteger(value) || value < 0 || value > MAX_QUOTA_HOLD_PERCENT) {
      setDraft(held);
      toast.error(`The quota hold is a whole number from 0 to ${MAX_QUOTA_HOLD_PERCENT}.`);
      return;
    }
    void save(value);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") commit();
    if (event.key === "Escape") setDraft(held);
  };

  return (
    <AdminSettingRow
      title="Quota hold"
      help="New coders wait when this much of the quota is left. 0 uses it all."
      data-harness-quota-hold-row
      control={(titleId) => (
        <>
          {hold.chosen ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-11 px-2 text-xs sm:h-8"
              disabled={saving}
              onClick={() => void save(null)}
              data-harness-quota-hold-default
            >
              Use default ({defaultPercent}%)
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">Default</span>
          )}
          <Input
            type="number"
            inputMode="numeric"
            min={0}
            max={MAX_QUOTA_HOLD_PERCENT}
            step={1}
            aria-labelledby={titleId}
            className="h-9 w-20 text-sm"
            value={draft}
            disabled={saving}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={onKeyDown}
            data-harness-quota-hold-input
          />
          <span className="text-sm text-muted-foreground">%</span>
        </>
      )}
    />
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
  // A machine is a default-machine choice once, by its own row: the rows of sign-in homes on it are the same machine.
  const machineChoices = machines.filter((machine) => !machine.home);
  const defaultMachineId = view.defaultMachineId ?? "";
  const [savingMachine, setSavingMachine] = useState(false);

  // Machines, not sign-ins: a machine with sign-in homes has a row per home.
  const machineCount = new Set(machines.map((m) => m.nodeId)).size;
  const onlineCount = new Set(machines.filter((m) => m.online).map((m) => m.nodeId)).size;
  const totalStale = machines.reduce((sum, m) => sum + (m.staleSessions || 0), 0);

  const handleDefaultMachineChange = async (nodeId: string) => {
    if (nodeId === defaultMachineId) return;
    setSavingMachine(true);
    try {
      await setHarnessDefaultMachine(gw, view.harness, nodeId);
      await reload();
      const chosen = machineChoices.find((m) => m.nodeId === nodeId)?.displayName ?? "machine";
      toast.success(`New ${name} sessions will start on ${chosen}.`);
    } catch (err) {
      toast.error(`Couldn't change default machine: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingMachine(false);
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
              <SectionCount
                value={machineCount}
                label={machineCount === 1 ? "machine" : "machines"}
              />
              {`, ${onlineCount} online`}
            </>
          ) : undefined
        }
        description={`${name} runs on each paired Sidekick machine's own sign-in rather than a shared endpoint. Credentials stay on the machine and are never copied.`}
        actions={
          <Button asChild variant="outline" size="sm" className={ADMIN_ACTION_BUTTON_CLASS}>
            <Link to="/admin/devices">Manage devices</Link>
          </Button>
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

      {machines.length > 0 || view.quotaHold ? (
        <div className={SECTION_LIST_CLASS}>
          {machineChoices.length > 0 ? (
            <AdminSettingRow
              title="Default machine for new sessions"
              help={`Which paired machine new ${name} sessions start on when no specific machine is named.`}
              data-harness-default-machine-row
              control={() => (
                <Select
                  value={defaultMachineId || machineChoices[0]?.nodeId || ""}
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
                    {machineChoices.map((machine) => (
                      <SelectItem key={machine.nodeId} value={machine.nodeId}>
                        {machine.displayName}
                        {!machine.online ? " (Offline)" : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            />
          ) : null}
          {view.quotaHold ? <QuotaHoldRow view={view} hold={view.quotaHold} reload={reload} /> : null}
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
              const isDefault = machine.nodeId === defaultMachineId && !machine.home;
              const extensionMissing = machine.extensionStatus === "extension_not_installed";
              return (
                <li
                  key={`${machine.nodeId}:${machine.home ?? ""}`}
                  data-harness-machine={machine.nodeId}
                  data-harness-machine-home={machine.home}
                  className={cn(
                    "flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-5",
                    extensionMissing && UNAVAILABLE_CONFIG_ROW_CLASSES,
                  )}
                >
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
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
