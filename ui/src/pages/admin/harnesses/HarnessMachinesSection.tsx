import { useState } from "react";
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
import { Notice, NoticeText } from "@/components/ui/notice";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  setHarnessDefaultMachine,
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

      {machines.length > 0 ? (
        <div className={SECTION_LIST_CLASS}>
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
