import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AlertTriangle, HardDrive, Loader2 } from "lucide-react";
import { toast } from "sonner";

import {
  clearDiskTestOverride,
  DISK_TEST_OVERRIDE_CLEAR_METHOD,
  DISK_TEST_OVERRIDE_MOUNT_PATH,
  DISK_TEST_OVERRIDE_SET_METHOD,
  setDiskTestOverride,
} from "@/gateway/diskTestOverrideApi";
import { useFeatures, useGateway, useGatewayStatus } from "@/gateway/hooks";
import { refreshSystemResources, useSystemResources } from "@/monitors/hooks";
import type { DiskMountSample, PressureState } from "@/monitors/system-resources";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const PERCENT_FORMATTER = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 2,
});

function formatPercent(value: number): string {
  return `${PERCENT_FORMATTER.format(value)}%`;
}

function parseFreePercent(value: string): number | null {
  if (!value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 100 ? parsed : null;
}

function worstMount(mounts: readonly DiskMountSample[]): DiskMountSample | null {
  let worst: DiskMountSample | null = null;
  for (const mount of mounts) {
    if (!worst || mount.fraction > worst.fraction) worst = mount;
  }
  return worst;
}

function freePercent(mount: DiskMountSample | null): number | null {
  if (!mount || !Number.isFinite(mount.fraction)) return null;
  return Math.min(Math.max((1 - mount.fraction) * 100, 0), 100);
}

function pressureBadgeVariant(state: PressureState | undefined) {
  if (state === "critical" || state === "high") return "destructive" as const;
  if (state === "elevated") return "warn" as const;
  return "done" as const;
}

function StatusMetric({ label, value, hint }: { label: string; value: ReactNode; hint: string }) {
  return (
    <div className="rounded-lg border border-border bg-background p-4">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="mt-1 text-base font-semibold text-foreground">{value}</div>
      <div className="mt-1 text-xs text-muted-foreground">{hint}</div>
    </div>
  );
}

export function DevelopmentTestingSection() {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const features = useFeatures();
  const resources = useSystemResources();
  const [draft, setDraft] = useState("");
  const [draftDirty, setDraftDirty] = useState(false);
  const [busy, setBusy] = useState<"apply" | "clear" | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const freshDiskRequestedRef = useRef(false);

  const supported =
    features?.methods.includes(DISK_TEST_OVERRIDE_SET_METHOD) === true &&
    features.methods.includes(DISK_TEST_OVERRIDE_CLEAR_METHOD);
  const snapshot = resources.data?.snapshot ?? null;
  const disk = snapshot?.disk;
  const override = resources.data?.diskTestOverride ?? snapshot?.diskTestOverride ?? null;
  const safeguard = resources.data?.diskSafeguard ?? snapshot?.diskSafeguard ?? null;
  const inputValue = draftDirty
    ? draft
    : override?.active && override.freePercent !== null
      ? String(override.freePercent)
      : "";
  const parsedFreePercent = parseFreePercent(inputValue);
  const exercisesStop = parsedFreePercent !== null && parsedFreePercent <= 1;
  const controlsReady = status === "connected" && supported && resources.data !== null;

  useEffect(() => {
    if (status !== "connected") {
      freshDiskRequestedRef.current = false;
      return;
    }
    if (supported && resources.data !== null && !freshDiskRequestedRef.current) {
      freshDiskRequestedRef.current = true;
      void refreshSystemResources({ disk: true });
    }
  }, [resources.data, status, supported]);

  const realMounts = (disk?.mounts ?? []).filter(
    (mount) => mount.path !== DISK_TEST_OVERRIDE_MOUNT_PATH,
  );
  const realWorstMount = worstMount(realMounts);
  const realFreePercent = freePercent(realWorstMount);
  const effectiveFreePercent =
    disk?.fraction !== null && disk?.fraction !== undefined
      ? Math.min(Math.max((1 - disk.fraction) * 100, 0), 100)
      : null;
  const safeguardLabel = safeguard?.active
    ? "Active"
    : override?.clearing
      ? "Recovering"
      : safeguard
        ? "Inactive"
        : "Unknown";

  async function applyOverride(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (parsedFreePercent === null) {
      setFormError("Enter a simulated free-space percentage from 0 to 100.");
      return;
    }
    if (
      parsedFreePercent <= 1 &&
      !window.confirm(
        `Set simulated free space to ${formatPercent(parsedFreePercent)}? This exercises the real low-disk stop behaviour and can stop active agent work.`,
      )
    ) {
      return;
    }

    setBusy("apply");
    setFormError(null);
    try {
      await setDiskTestOverride(gateway, parsedFreePercent);
      await refreshSystemResources();
      setDraftDirty(false);
      toast.success(`Simulated free space set to ${formatPercent(parsedFreePercent)}.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setFormError(message);
      toast.error(message);
    } finally {
      setBusy(null);
    }
  }

  async function clearOverride() {
    setBusy("clear");
    setFormError(null);
    try {
      await clearDiskTestOverride(gateway);
      await refreshSystemResources();
      setDraft("");
      setDraftDirty(false);
      toast.success("Disk simulation cleared.");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setFormError(message);
      toast.error(message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="gap-2 sm:flex-row sm:items-start sm:justify-between sm:space-y-0">
          <div>
            <CardTitle className="flex items-center gap-2">
              <HardDrive className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              Current disk health
            </CardTitle>
            <CardDescription className="mt-1">
              Live gateway readings. Real free space excludes the synthetic test mount.
            </CardDescription>
          </div>
          {resources.data?.stale ? <Badge variant="warn">Stale readings</Badge> : null}
        </CardHeader>
        <CardContent>
          {resources.error ? (
            <p className="text-sm text-destructive" role="alert">
              {resources.error}
            </p>
          ) : (
            <div className="grid gap-3 sm:grid-cols-3">
              <StatusMetric
                label="Real free space"
                value={realFreePercent === null ? "Unknown" : formatPercent(realFreePercent)}
                hint={realWorstMount?.label ?? "No readable real mount"}
              />
              <StatusMetric
                label="Effective free space"
                value={
                  effectiveFreePercent === null ? (
                    "Unknown"
                  ) : (
                    <span className="inline-flex items-center gap-2">
                      {formatPercent(effectiveFreePercent)}
                      <Badge variant={pressureBadgeVariant(disk?.state)}>{disk?.state ?? "unknown"}</Badge>
                    </span>
                  )
                }
                hint={override?.active ? "Includes the persistent simulation" : "No simulation applied"}
              />
              <StatusMetric
                label="Disk safeguard"
                value={
                  <Badge variant={safeguard?.active ? "destructive" : safeguard ? "done" : "outline"}>
                    {safeguardLabel}
                  </Badge>
                }
                hint={
                  safeguard?.active
                    ? `${safeguard.recoverySamples}/2 recovery samples confirmed`
                    : "Agent work is not blocked by the disk safeguard"
                }
              />
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle>Disk health override</CardTitle>
              <CardDescription className="mt-1 max-w-2xl">
                Persist a simulated free-space percentage for safeguard testing. The gateway keeps it across restarts until you clear it.
              </CardDescription>
            </div>
            <Badge
              variant={
                override?.active && (override.freePercent ?? 100) <= 1
                  ? "destructive"
                  : override?.active
                    ? "info"
                    : "outline"
              }
            >
              {override?.active && override.freePercent !== null
                ? `${formatPercent(override.freePercent)} free simulated`
                : override?.clearing
                  ? "Clearing"
                  : "Not set"}
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          <Alert
            id="disk-test-warning"
            className="border-[hsl(var(--status-warn)/0.35)] bg-[hsl(var(--status-warn)/0.08)]"
          >
            <AlertTriangle
              className="h-4 w-4 text-[hsl(var(--status-warn))]"
              aria-hidden="true"
            />
            <AlertTitle>High-impact test</AlertTitle>
            <AlertDescription>
              Values at or below 1% exercise the real stop behaviour: active non-main agent work stops and new non-main work stays blocked until recovery. One main agent remains available.
            </AlertDescription>
          </Alert>

          {status !== "connected" ? (
            <p className="text-sm text-muted-foreground">Connect to the gateway to use development overrides.</p>
          ) : features && !supported ? (
            <p className="text-sm text-muted-foreground">
              This gateway build does not support the disk health override.
            </p>
          ) : null}

          <form className="space-y-4" onSubmit={applyOverride}>
            <div className="max-w-sm space-y-2">
              <Label htmlFor="disk-test-free-percent">Simulated free space</Label>
              <div className="relative">
                <Input
                  id="disk-test-free-percent"
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  inputMode="decimal"
                  value={inputValue}
                  placeholder="5"
                  disabled={!controlsReady || busy !== null}
                  aria-describedby="disk-test-warning disk-test-help"
                  aria-invalid={draftDirty && inputValue.trim() !== "" && parsedFreePercent === null}
                  className="h-11 pr-10 tabular-nums"
                  onChange={(event) => {
                    setDraft(event.target.value);
                    setDraftDirty(true);
                    setFormError(null);
                  }}
                />
                <span
                  className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-muted-foreground"
                  aria-hidden="true"
                >
                  %
                </span>
              </div>
              <p id="disk-test-help" className="text-xs text-muted-foreground">
                Set any value from 0 to 100. This changes the effective test state, not the real filesystem reading shown above.
              </p>
            </div>

            {formError ? (
              <p className="text-sm text-destructive" role="alert">
                {formError}
              </p>
            ) : null}

            <div className="flex flex-wrap gap-3">
              <Button
                type="submit"
                size="lg"
                variant={exercisesStop ? "destructive" : "default"}
                disabled={!controlsReady || busy !== null || parsedFreePercent === null}
              >
                {busy === "apply" ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                {busy === "apply" ? "Applying simulation…" : "Apply simulated free space"}
              </Button>
              <Button
                type="button"
                size="lg"
                variant="outline"
                disabled={!controlsReady || busy !== null || (!override?.active && !override?.clearing)}
                onClick={() => void clearOverride()}
              >
                {busy === "clear" ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                {busy === "clear" ? "Clearing simulation…" : "Clear disk simulation"}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
