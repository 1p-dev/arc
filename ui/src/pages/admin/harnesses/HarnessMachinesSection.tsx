import { useEffect, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, ChevronRight, Laptop } from "lucide-react";
import { toast } from "sonner";
import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { ADMIN_ACTION_BUTTON_CLASS, AdminSettingRow } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Notice, NoticeText } from "@/components/ui/notice";
import {
  FALLBACK_QUOTA_HOLD_PERCENT,
  harnessSettingsFault,
  MAX_QUOTA_HOLD_PERCENT,
  setHarnessQuotaHold,
  type HarnessPoolView,
  type HarnessSignedInMachine,
} from "@/gateway/harnessPool";
import { useGateway } from "@/gateway/hooks";
import { UNAVAILABLE_CONFIG_ROW_CLASSES } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";
import { runningSessionsForMachine } from "./harness-inventory-model";
import { harnessLabel, plural } from "./model";
import {
  computerName,
  quotaWords,
  signedInRowName,
  splitSignedInComputers,
  type QuotaWords,
} from "./signed-in-machines-model";

const QUOTA_TONE_CLASS: Record<QuotaWords["tone"], string> = {
  quiet: "text-muted-foreground",
  automatic: "font-medium text-[hsl(var(--tone-warning-fg))]",
  alert: "font-medium text-destructive",
};

/** What a computer's sign-in comes to, in words on the row: never a pill or a red box (ui-surfaces). */
function SignInWords({
  machine,
  name,
  hideQuota,
}: {
  machine: HarnessSignedInMachine;
  name: string;
  hideQuota: boolean;
}) {
  if (machine.extensionStatus === "extension_not_installed") {
    return (
      <span
        className="text-xs font-medium text-[hsl(var(--tone-warning-fg))]"
        title={
          machine.missingExtensionHint?.trim() ||
          `${name} extension is not installed. Reinstall the extension to use this machine.`
        }
        data-extension-not-installed={machine.nodeId}
      >
        Extension not installed
      </span>
    );
  }
  if (!machine.signedIn) {
    return <span className="text-xs font-medium text-destructive">Signed out</span>;
  }
  if (hideQuota) return <span className="text-xs text-muted-foreground">Signed in</span>;
  const quota = quotaWords(machine.quotaState);
  return (
    <span className="text-xs text-muted-foreground">
      Signed in <span aria-hidden="true">·</span> <span className={QUOTA_TONE_CLASS[quota.tone]}>{quota.text}</span>
    </span>
  );
}

function RunningWords({
  runningCount,
  staleSessions,
}: {
  runningCount: number;
  staleSessions: number;
}) {
  return (
    <>
      {runningCount > 0 ? (
        <span className="font-medium text-foreground">{runningCount} running</span>
      ) : (
        "Nothing running"
      )}
      {staleSessions > 0 ? (
        <span className="font-medium text-[hsl(var(--tone-warning-fg))]">
          {" · "}
          {plural(staleSessions, "stale session")}
        </span>
      ) : null}
    </>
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
            className="h-9 w-20 text-sm [@media(pointer:coarse)]:min-h-11"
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
 * quota state, active vs stale session counts, and the optional quota hold.
 * Credentials stay on each machine and are never copied.
 */
export function HarnessMachinesSection({
  view,
  reload,
}: {
  view: HarnessPoolView;
  reload: () => Promise<boolean>;
}) {
  const name = harnessLabel(view.harness);
  // The quota hold is one of the saved settings, and each computer's quota state is worked out with it.
  const hideQuota = harnessSettingsFault(view) !== null;
  const machines: readonly HarnessSignedInMachine[] = view.machines ?? [];

  const onlineCount = new Set(machines.filter((m) => m.online).map((m) => m.nodeId)).size;
  const runningCount = machines.reduce((sum, m) => sum + (m.activeSessions || 0), 0);
  const { shown, folded } = splitSignedInComputers(machines);
  const [showFolded, setShowFolded] = useState(false);
  const totalStale = machines.reduce((sum, m) => sum + (m.staleSessions || 0), 0);

  return (
    <section aria-labelledby="harness-machines-heading" data-harness-machines className="space-y-4">
      <SectionHeader
        headingId="harness-machines-heading"
        title="Signed-in machines"
        testId="harness-machines-header"
        count={
          machines.length > 0 ? (
            <>
              <SectionCount value={onlineCount} label="online" />
              {`, ${runningCount} running`}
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

      {view.quotaHold && !hideQuota ? (
        <div className={SECTION_LIST_CLASS}>
          <QuotaHoldRow view={view} hold={view.quotaHold} reload={reload} />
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
            {shown.map(({ machine, homes }) => {
              const extensionMissing = machine.extensionStatus === "extension_not_installed";
              const computerRunning = machine.home
                ? machine.activeSessions
                : runningSessionsForMachine({
                    harnessId: view.harness,
                    machine: { name: computerName(machine), nodeId: machine.nodeId, kind: "sidekick" },
                    view,
                  }).runningCount;
              return (
                <li
                  key={`${machine.nodeId}:${machine.home ?? ""}`}
                  data-harness-machine={machine.nodeId}
                  data-harness-machine-home={machine.home}
                  className={cn("px-4 py-3.5 sm:px-5", extensionMissing && UNAVAILABLE_CONFIG_ROW_CLASSES)}
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[hsl(var(--tile-chip))] text-foreground">
                        <Laptop className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-medium text-foreground" title={machine.displayName}>
                            {signedInRowName(machine)}
                          </span>
                        </div>
                        <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                          <span
                            className={cn(
                              "h-1.5 w-1.5 shrink-0 rounded-full [corner-shape:round]",
                              machine.online ? "bg-emerald-500" : "bg-muted-foreground/50",
                            )}
                            aria-hidden="true"
                          />
                          <span>{machine.online ? "Online" : "Offline"}</span>
                          <span aria-hidden="true">·</span>
                          <span>
                            <RunningWords runningCount={computerRunning} staleSessions={machine.staleSessions} />
                          </span>
                        </p>
                      </div>
                    </div>
                    <SignInWords machine={machine} name={name} hideQuota={hideQuota} />
                  </div>
                  {homes.map((home) => (
                    <div
                      key={home.home}
                      data-harness-machine={home.nodeId}
                      data-harness-machine-home={home.home}
                      className="mt-2.5 flex flex-wrap items-center justify-between gap-2 pl-12 text-xs text-muted-foreground"
                    >
                      <span>
                        Sign-in home <span className="font-medium text-foreground">~/{home.home}</span>
                        {" · "}
                        <RunningWords runningCount={home.activeSessions} staleSessions={home.staleSessions} />
                      </span>
                      <SignInWords machine={home} name={name} hideQuota={hideQuota} />
                    </div>
                  ))}
                </li>
              );
            })}
            {folded.length > 0 ? (
              <li className="px-4 py-2.5 sm:px-5" data-harness-machines-folded>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setShowFolded((on) => !on)}
                    aria-expanded={showFolded}
                    className="inline-flex min-h-8 items-center gap-2 rounded-md text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
                  >
                    <ChevronRight
                      className={cn("h-4 w-4 shrink-0 transition-transform", showFolded && "rotate-90")}
                      aria-hidden="true"
                    />
                    {plural(folded.length, "offline computer")}
                    <span className="text-xs">· nothing runs there</span>
                  </button>
                  <Link
                    to="/admin/devices"
                    className="inline-flex items-center text-xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline [@media(pointer:coarse)]:min-h-11"
                  >
                    Remove in Devices
                  </Link>
                </div>
                {showFolded ? (
                  <ul className="mt-1.5 space-y-1.5 pb-1 pl-6 text-xs" aria-label="Offline computers">
                    {folded.flatMap(({ machine, homes }) =>
                      [machine, ...homes].map((row) => (
                        <li
                          key={`${row.nodeId}:${row.home ?? ""}`}
                          data-harness-machine={row.nodeId}
                          data-harness-machine-home={row.home}
                          className="flex flex-wrap items-center justify-between gap-2"
                        >
                          <span className="text-foreground" title={row.displayName}>
                            {signedInRowName(row)}
                          </span>
                          <SignInWords machine={row} name={name} hideQuota={hideQuota} />
                        </li>
                      )),
                    )}
                  </ul>
                ) : null}
              </li>
            ) : null}
          </ul>
        )}
      </div>
    </section>
  );
}
