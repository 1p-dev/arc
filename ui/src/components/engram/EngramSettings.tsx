import { AlertTriangle, Bot, Save, Search, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  clearEngramCooldown,
  reenableEngram,
  resumeEngramMemorySpace,
  updateEngramCoordinatorSettings,
  updateEngramMemorySettings,
  type EngramCoordinatorSettings,
  type EngramCoordinatorSnapshot,
  type EngramMemorySpaceSnapshot,
} from "@/gateway/engramCoordinatorApi";
import { useGateway } from "@/gateway/hooks";
import { useUnsavedChangesWarning } from "@/hooks/useUnsavedChangesWarning";
import {
  formatEngramMemoryFaultGuidance,
  formatEngramPauseDetail,
  formatEngramTime,
  isEngramMemorySpacePaused,
  nextEngramPauseDeadline,
} from "@/lib/engram-format";
import { cn } from "@/lib/utils";
import { useRerenderAt } from "@/hooks/useRerenderAt";
import { EngramSection } from "./EngramPrimitives";

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

type SettingsDraft = Pick<
  EngramCoordinatorSettings,
  | "enabled"
  | "operatorPaused"
  | "maxConcurrent"
  | "scanIntervalSeconds"
  | "minStartIntervalMinutes"
  | "pauseOnResourcePressure"
  | "pauseOnLowCapacity"
  | "capacityReservePercent"
>;

function draftFrom(settings: EngramCoordinatorSettings): SettingsDraft {
  return {
    enabled: settings.enabled,
    operatorPaused: settings.operatorPaused,
    maxConcurrent: settings.maxConcurrent,
    scanIntervalSeconds: settings.scanIntervalSeconds,
    minStartIntervalMinutes: settings.minStartIntervalMinutes,
    pauseOnResourcePressure: settings.pauseOnResourcePressure,
    pauseOnLowCapacity: settings.pauseOnLowCapacity,
    capacityReservePercent: settings.capacityReservePercent,
  };
}

function sameDraft(left: SettingsDraft, right: SettingsDraft): boolean {
  return (
    left.enabled === right.enabled &&
    left.operatorPaused === right.operatorPaused &&
    left.maxConcurrent === right.maxConcurrent &&
    left.scanIntervalSeconds === right.scanIntervalSeconds &&
    left.minStartIntervalMinutes === right.minStartIntervalMinutes &&
    left.pauseOnResourcePressure === right.pauseOnResourcePressure &&
    left.pauseOnLowCapacity === right.pauseOnLowCapacity &&
    left.capacityReservePercent === right.capacityReservePercent
  );
}

function ToggleSetting({
  id,
  label,
  description,
  checked,
  disabled,
  onCheckedChange,
}: {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-3">
      <div className="min-w-0">
        <Label htmlFor={id} className="text-sm font-medium text-foreground">
          {label}
        </Label>
        <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      </div>
      <Switch
        id={id}
        name={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
    </div>
  );
}

function NumberSetting({
  id,
  label,
  description,
  value,
  min,
  max,
  suffix,
  onChange,
}: {
  id: string;
  label: string;
  description: string;
  value: number;
  min: number;
  max: number;
  suffix: string;
  onChange: (value: number) => void;
}) {
  const invalid = !Number.isInteger(value) || value < min || value > max;
  const errorId = `${id}-error`;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-3">
      <div className="min-w-0 flex-1">
        <Label htmlFor={id} className="text-sm font-medium text-foreground">
          {label}
        </Label>
        <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      </div>
      <div className="grid justify-items-end gap-1">
        <div className="flex items-center gap-2">
          <Input
            id={id}
            name={id}
            type="number"
            autoComplete="off"
            min={min}
            max={max}
            value={value}
            aria-invalid={invalid}
            aria-describedby={invalid ? errorId : undefined}
            onChange={(event) => onChange(Number(event.target.value))}
            className={cn(
              "h-8 w-24 text-right text-xs tabular-nums",
              invalid && "border-destructive focus-visible:ring-destructive/30",
            )}
          />
          <span className="w-16 text-xs text-muted-foreground">{suffix}</span>
        </div>
        {invalid ? (
          <p id={errorId} role="alert" className="max-w-44 text-right text-[10px] text-destructive">
            Enter a whole number from {min.toLocaleString()} to {max.toLocaleString()}.
          </p>
        ) : null}
      </div>
    </div>
  );
}

function CoordinatorSettingsForm({
  settings,
  refresh,
  onDirtyChange,
}: {
  settings: EngramCoordinatorSettings;
  refresh: () => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const gateway = useGateway();
  const rootRef = useRef<HTMLDivElement>(null);
  const [baseline, setBaseline] = useState(() => draftFrom(settings));
  const [draft, setDraft] = useState(() => draftFrom(settings));
  const [saving, setSaving] = useState(false);
  const circuitDisabled = settings.circuitDisabledAt !== null;
  const dirty = !sameDraft(draft, baseline);
  const valid =
    Number.isInteger(draft.maxConcurrent) &&
    draft.maxConcurrent >= 1 &&
    draft.maxConcurrent <= 8 &&
    Number.isInteger(draft.scanIntervalSeconds) &&
    draft.scanIntervalSeconds >= 10 &&
    draft.scanIntervalSeconds <= 3600 &&
    Number.isInteger(draft.minStartIntervalMinutes) &&
    draft.minStartIntervalMinutes >= 60 &&
    draft.minStartIntervalMinutes <= 10080 &&
    Number.isInteger(draft.capacityReservePercent) &&
    draft.capacityReservePercent >= 0 &&
    draft.capacityReservePercent <= 100;
  const patch = <K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
  };

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const save = async () => {
    if (!valid) {
      rootRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      return;
    }
    setSaving(true);
    try {
      await updateEngramCoordinatorSettings(gateway, draft);
      setBaseline(draft);
      toast.success("Engram settings saved.");
      refresh();
    } catch (reason) {
      toast.error(`Could not save Engram settings: ${errorMessage(reason)}`, {
        duration: Infinity,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div ref={rootRef}>
      <EngramSection
        title="Coordinator"
        description="Global scheduling and safeguards for every Memory Space."
        action={
          <Button type="button" size="sm" onClick={() => void save()} disabled={saving || !dirty}>
            <Save aria-hidden className="mr-1.5 h-3.5 w-3.5" />{" "}
            {saving ? "Saving…" : "Save changes"}
          </Button>
        }
      >
        {!valid ? (
          <div
            role="alert"
            className="border-b border-destructive/20 bg-destructive/10 px-4 py-2 text-xs text-destructive"
          >
            Fix the highlighted settings before saving.
          </div>
        ) : null}
        <div className="divide-y divide-border px-4">
          <ToggleSetting
            id="engram-enabled"
            label="Engram enabled"
            description={
              circuitDisabled
                ? "The safety circuit is locked. Use the reviewed re-enable action below."
                : "Allow the coordinator to start eligible sleep runs."
            }
            checked={draft.enabled}
            disabled={circuitDisabled}
            onCheckedChange={(value) => patch("enabled", value)}
          />
          <ToggleSetting
            id="engram-operator-pause"
            label="Pause new starts"
            description="Keep active runs going, but do not start anything else until this is cleared."
            checked={draft.operatorPaused}
            onCheckedChange={(value) => patch("operatorPaused", value)}
          />
          <NumberSetting
            id="engram-concurrency"
            label="Maximum concurrent runs"
            description="Extra runs wait in the durable queue. During probation, the coordinator always starts only one."
            value={draft.maxConcurrent}
            min={1}
            max={8}
            suffix="runs"
            onChange={(value) => patch("maxConcurrent", value)}
          />
          <NumberSetting
            id="engram-scan-interval"
            label="Scan interval"
            description="How often the coordinator checks every registered Memory Space for eligible work."
            value={draft.scanIntervalSeconds}
            min={10}
            max={3600}
            suffix="seconds"
            onChange={(value) => patch("scanIntervalSeconds", value)}
          />
          <NumberSetting
            id="engram-start-floor"
            label="Minimum time between starts"
            description="A hard floor for each Memory Space, including runs queued manually."
            value={draft.minStartIntervalMinutes}
            min={60}
            max={10080}
            suffix="minutes"
            onChange={(value) => patch("minStartIntervalMinutes", value)}
          />
          <div className="flex items-start justify-between gap-4 py-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">Health watchdog</p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Fixed safety boundary: ask after 10 minutes, then stop and fault the run if no
                checkpoint arrives within 5 minutes.
              </p>
            </div>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">10 + 5 min</span>
          </div>
          <ToggleSetting
            id="engram-resource-pause"
            label="Pause under resource pressure"
            description="Delay new starts when the installation needs breathing room. Active runs continue."
            checked={draft.pauseOnResourcePressure}
            onCheckedChange={(value) => patch("pauseOnResourcePressure", value)}
          />
          <ToggleSetting
            id="engram-capacity-pause"
            label="Pause when model capacity is low"
            description="Delay new starts when every metered account for Engram's primary routed provider is inside the reserve."
            checked={draft.pauseOnLowCapacity}
            onCheckedChange={(value) => patch("pauseOnLowCapacity", value)}
          />
          <NumberSetting
            id="engram-capacity-reserve"
            label="Model capacity reserve"
            description="Leave this share of a metered provider's allowance available for other work."
            value={draft.capacityReservePercent}
            min={0}
            max={100}
            suffix="percent"
            onChange={(value) => patch("capacityReservePercent", value)}
          />
        </div>
      </EngramSection>
    </div>
  );
}

function SafetyControls({
  snapshot,
  refresh,
}: {
  snapshot: EngramCoordinatorSnapshot;
  refresh: () => void;
}) {
  const gateway = useGateway();
  const [working, setWorking] = useState<"cooldown" | "reenable" | `resume:${string}` | null>(null);
  const { settings } = snapshot;
  const cooldownActive = settings.cooldownUntil !== null && settings.cooldownUntil > Date.now();
  const circuitDisabled = settings.circuitDisabledAt !== null;
  const pausedSpaces = snapshot.memorySpaces.items.filter((space) => isEngramMemorySpacePaused(space));
  useRerenderAt(
    nextEngramPauseDeadline([
      ...snapshot.memorySpaces.items,
      { cooldownUntil: settings.cooldownUntil, parkSignature: null, consecutiveParks: 0 },
    ]),
  );

  const resumeSpace = async (space: EngramMemorySpaceSnapshot) => {
    const name = space.title || space.slug;
    setWorking(`resume:${space.slug}`);
    try {
      await resumeEngramMemorySpace(gateway, space.slug);
      toast.success(
        cooldownActive
          ? `${name} is no longer paused on its own. Engram's safety cooldown still applies to every Memory Space.`
          : `${name} is no longer paused. It can sleep again at its next eligible check.`,
      );
      refresh();
    } catch (reason) {
      toast.error(`Could not resume ${name}: ${errorMessage(reason)}`, { duration: Infinity });
    } finally {
      setWorking(null);
    }
  };

  const clearCooldown = async () => {
    setWorking("cooldown");
    try {
      await clearEngramCooldown(gateway);
      toast.success("Engram safety cooldown cleared. The next run remains probationary.");
      refresh();
    } catch (reason) {
      toast.error(`Could not clear the cooldown: ${errorMessage(reason)}`, { duration: Infinity });
    } finally {
      setWorking(null);
    }
  };

  const reenable = async () => {
    setWorking("reenable");
    try {
      await reenableEngram(gateway);
      toast.success(
        "Engram re-enabled. The circuit and failure streak were reset; the next run will start alone as probation.",
      );
      refresh();
    } catch (reason) {
      toast.error(`Could not re-enable Engram: ${errorMessage(reason)}`, { duration: Infinity });
    } finally {
      setWorking(null);
    }
  };

  return (
    <EngramSection
      title="Safety circuit"
      description="Operator-only recovery after suspicious or unverified runs."
    >
      <div className="divide-y divide-border px-4">
        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">Current failure streak</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {settings.consecutiveFailures} of 7. Only a verified success from a later probation
              run resets this streak.
            </p>
            {settings.lastFailureReason ? (
              <p className="mt-1 break-words text-xs text-destructive">
                {settings.lastFailureReason}
              </p>
            ) : null}
          </div>
          <span className="text-2xl font-semibold tabular-nums text-foreground">
            {settings.consecutiveFailures}/7
          </span>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div>
            <p className="text-sm font-medium text-foreground">24-hour safety cooldown</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {cooldownActive
                ? `New starts are paused until ${formatEngramTime(settings.cooldownUntil)}.`
                : "No safety cooldown is active."}
            </p>
          </div>
          {cooldownActive ? (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button type="button" size="sm" variant="outline" disabled={working !== null}>
                  Clear cooldown
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Clear the safety cooldown?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This resets the failure streak and allows one probationary run to start early.
                    That run starts alone, and another unverified run will stop Engram again. It
                    also lifts every Memory Space that is paused on its own.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Keep cooldown</AlertDialogCancel>
                  <AlertDialogAction onClick={() => void clearCooldown()}>
                    Clear cooldown
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          ) : null}
        </div>

        <div className="py-4">
          <p className="text-sm font-medium text-foreground">Paused Memory Spaces</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {pausedSpaces.length === 0
              ? "No Memory Space is paused on its own."
              : "Each of these failed on its own and waits alone while the others keep sleeping. Four failing the same way, or six in all within two days, pause every Memory Space."}
          </p>
          {pausedSpaces.length > 0 ? (
            <ul aria-label="Paused Memory Spaces" className="mt-3 space-y-2">
              {pausedSpaces.map((space) => {
                const name = space.title || space.slug;
                return (
                  <li
                    key={space.slug}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-md border-l-4 border-l-amber-400 bg-[hsl(var(--status-warn)/0.06)] px-3 py-2"
                  >
                    <div className="min-w-0">
                      <Link
                        to={`/manage/memories/${encodeURIComponent(space.slug)}`}
                        className="block max-w-full truncate text-sm font-medium text-foreground hover:underline"
                      >
                        {name}
                      </Link>
                      <p className="mt-0.5 break-words text-xs text-muted-foreground">
                        {formatEngramPauseDetail(space)}
                      </p>
                    </div>
                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={working !== null}
                          aria-label={`Resume ${name} now`}
                        >
                          Resume now
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>Resume {name} now?</AlertDialogTitle>
                          <AlertDialogDescription>
                            It can sleep again at its next eligible check, and it no longer
                            counts towards pausing every Memory Space. If the cause is still
                            there, it will pause itself again.
                            {cooldownActive
                              ? " Engram's safety cooldown still applies until it is cleared."
                              : ""}
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>Keep paused</AlertDialogCancel>
                          <AlertDialogAction onClick={() => void resumeSpace(space)}>
                            Resume now
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>

        {circuitDisabled ? (
          <div className="flex flex-wrap items-center justify-between gap-3 py-4">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <ShieldAlert aria-hidden className="h-4 w-4 text-destructive" />
                <p className="text-sm font-medium text-foreground">Engram is safety-locked</p>
              </div>
              <p className="mt-1 max-w-2xl text-xs text-muted-foreground">
                Re-enable only after reviewing the seven consecutive failed runs and correcting
                their shared cause. This resets the circuit and failure streak; the next run starts
                alone as probation.
              </p>
            </div>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button type="button" size="sm" variant="destructive" disabled={working !== null}>
                  Re-enable Engram
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Re-enable Engram?</AlertDialogTitle>
                  <AlertDialogDescription>
                    The coordinator was disabled after seven consecutive failed runs. Re-enabling
                    resets the circuit and failure streak, then permits one probationary run to
                    start alone.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Keep disabled</AlertDialogCancel>
                  <AlertDialogAction onClick={() => void reenable()}>
                    Re-enable Engram
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        ) : null}
      </div>
    </EngramSection>
  );
}

function MemorySpaceSettingsRow({
  space,
  refresh,
  hidden,
  onDirtyChange,
}: {
  space: EngramMemorySpaceSnapshot;
  refresh: () => void;
  hidden: boolean;
  onDirtyChange: (slug: string, dirty: boolean) => void;
}) {
  const gateway = useGateway();
  const rowRef = useRef<HTMLDivElement>(null);
  const [baseline, setBaseline] = useState(() => ({
    enabled: space.sleepEnabled,
    files: space.thresholdFiles,
    minutes: space.thresholdMinutes,
  }));
  const [enabled, setEnabled] = useState(space.sleepEnabled);
  const [files, setFiles] = useState(space.thresholdFiles);
  const [minutes, setMinutes] = useState(space.thresholdMinutes);
  const [saving, setSaving] = useState(false);
  const dirty =
    enabled !== baseline.enabled || files !== baseline.files || minutes !== baseline.minutes;
  const filesInvalid = !Number.isInteger(files) || files < 1 || files > 1_000_000;
  const minutesInvalid = !Number.isInteger(minutes) || minutes < 1 || minutes > 5_256_000;
  const valid = !filesInvalid && !minutesInvalid;
  const enabledId = `engram-space-${space.slug}`;
  const filesId = `engram-${space.slug}-files`;
  const minutesId = `engram-${space.slug}-minutes`;

  useEffect(() => {
    onDirtyChange(space.slug, dirty);
  }, [dirty, onDirtyChange, space.slug]);

  useEffect(() => () => onDirtyChange(space.slug, false), [onDirtyChange, space.slug]);

  const save = async () => {
    if (!valid) {
      rowRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      return;
    }
    setSaving(true);
    try {
      await updateEngramMemorySettings(gateway, space.slug, {
        sleepEnabled: enabled,
        thresholdFiles: files,
        thresholdMinutes: minutes,
      });
      setBaseline({ enabled, files, minutes });
      toast.success(`Saved sleep settings for ${space.title || space.slug}.`);
      refresh();
    } catch (reason) {
      toast.error(`Could not save ${space.title || space.slug}: ${errorMessage(reason)}`, {
        duration: Infinity,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      ref={rowRef}
      hidden={hidden}
      className={cn(
        "grid gap-3 px-4 py-4 [content-visibility:auto] [contain-intrinsic-size:92px] lg:grid-cols-[minmax(14rem,1fr)_auto_auto_auto] lg:items-center",
        hidden && "!hidden",
      )}
    >
      <div className="min-w-0">
        <Link
          to={`/manage/memories/${encodeURIComponent(space.slug)}`}
          title={space.title || space.slug}
          className="block max-w-full truncate text-sm font-medium text-foreground hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {space.title || space.slug}
        </Link>
        <p title={space.slug} className="mt-0.5 max-w-full truncate text-xs text-muted-foreground">
          {space.slug}
        </p>
        {space.faultAt ? (
          <p className="mt-1 line-clamp-2 break-words text-xs text-amber-700 dark:text-amber-300">
            Last run failed. {formatEngramMemoryFaultGuidance(space)} {space.faultReason ?? ""}
          </p>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        <Switch id={enabledId} name={enabledId} checked={enabled} onCheckedChange={setEnabled} />
        <Label htmlFor={enabledId} className="text-xs">
          {enabled ? "On" : "Off"}
        </Label>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <div className="grid gap-1">
          <div className="flex items-center gap-2">
            <Label htmlFor={filesId} className="text-xs text-muted-foreground">
              Files
            </Label>
            <Input
              id={filesId}
              name={filesId}
              autoComplete="off"
              type="number"
              min={1}
              max={1_000_000}
              value={files}
              aria-invalid={filesInvalid}
              aria-describedby={filesInvalid ? `${filesId}-error` : undefined}
              onChange={(event) => setFiles(Number(event.target.value))}
              className={cn(
                "h-8 w-20 text-right text-xs tabular-nums",
                filesInvalid && "border-destructive focus-visible:ring-destructive/30",
              )}
            />
          </div>
          {filesInvalid ? (
            <p id={`${filesId}-error`} role="alert" className="text-[10px] text-destructive">
              Enter 1 to 1,000,000 files.
            </p>
          ) : null}
        </div>
        <div className="grid gap-1">
          <div className="flex items-center gap-2">
            <Label htmlFor={minutesId} className="text-xs text-muted-foreground">
              Minutes
            </Label>
            <Input
              id={minutesId}
              name={minutesId}
              autoComplete="off"
              type="number"
              min={1}
              max={5_256_000}
              value={minutes}
              aria-invalid={minutesInvalid}
              aria-describedby={minutesInvalid ? `${minutesId}-error` : undefined}
              onChange={(event) => setMinutes(Number(event.target.value))}
              className={cn(
                "h-8 w-24 text-right text-xs tabular-nums",
                minutesInvalid && "border-destructive focus-visible:ring-destructive/30",
              )}
            />
          </div>
          {minutesInvalid ? (
            <p id={`${minutesId}-error`} role="alert" className="text-[10px] text-destructive">
              Enter 1 to 5,256,000 minutes.
            </p>
          ) : null}
        </div>
      </div>
      <div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!dirty || saving}
          onClick={() => void save()}
        >
          {saving ? "Saving…" : "Save schedule"}
        </Button>
      </div>
    </div>
  );
}

export function EngramSettings({
  snapshot,
  refresh,
}: {
  snapshot: EngramCoordinatorSnapshot;
  refresh: () => void;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [coordinatorDirty, setCoordinatorDirty] = useState(false);
  const [dirtySpaceSlugs, setDirtySpaceSlugs] = useState<Set<string>>(() => new Set());
  const query = searchParams.get("q") ?? "";
  const setQuery = (next: string) => {
    const updated = new URLSearchParams(searchParams);
    if (next) updated.set("q", next);
    else updated.delete("q");
    setSearchParams(updated, { replace: true });
  };
  const spaces = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return snapshot.memorySpaces.items;
    return snapshot.memorySpaces.items.filter(
      (space) =>
        space.slug.toLocaleLowerCase().includes(needle) ||
        (space.title ?? "").toLocaleLowerCase().includes(needle),
    );
  }, [query, snapshot.memorySpaces.items]);
  const visibleSpaceSlugs = useMemo(() => new Set(spaces.map((space) => space.slug)), [spaces]);
  const reportSpaceDirty = useCallback((slug: string, dirty: boolean) => {
    setDirtySpaceSlugs((current) => {
      const alreadyDirty = current.has(slug);
      if (alreadyDirty === dirty) return current;
      const next = new Set(current);
      if (dirty) next.add(slug);
      else next.delete(slug);
      return next;
    });
  }, []);
  const hasUnsavedChanges = coordinatorDirty || dirtySpaceSlugs.size > 0;
  useUnsavedChangesWarning(
    hasUnsavedChanges,
    "You have unsaved Engram settings. Leave this page and discard them?",
  );

  return (
    <div className="space-y-5">
      <CoordinatorSettingsForm
        key={snapshot.settings.updatedAt}
        settings={snapshot.settings}
        refresh={refresh}
        onDirtyChange={setCoordinatorDirty}
      />
      <SafetyControls snapshot={snapshot} refresh={refresh} />

      <EngramSection
        title="Engram agent"
        description="Model choice belongs to the normal Model Routing system, scoped to the reserved Engram agent."
        action={
          <Button asChild size="sm" variant="outline">
            <Link to="/agents/engram">
              <Bot aria-hidden className="mr-1.5 h-3.5 w-3.5" /> Open agent
            </Link>
          </Button>
        }
      >
        <div className="px-4 py-3 text-xs text-muted-foreground">
          Use the Engram agent page to inspect its system identity and choose the routed model.
          There is no separate model setting here.
        </div>
      </EngramSection>

      <EngramSection
        title="Memory Space schedules"
        description={`Each space can opt out or choose its own file and time thresholds. The global ${snapshot.settings.minStartIntervalMinutes}-minute minimum start interval still applies.`}
        action={
          <div className="relative">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              name="engram-memory-search"
              autoComplete="off"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Find a Memory Space…"
              aria-label="Find a Memory Space"
              className="h-8 w-56 pl-8 text-xs"
            />
          </div>
        }
      >
        {snapshot.memorySpaces.items.length === 0 ? (
          <div className="px-4 py-8 text-center text-xs text-muted-foreground">
            No Memory Spaces are registered.
          </div>
        ) : (
          <>
            {spaces.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-muted-foreground">
                No Memory Spaces match this search.
              </div>
            ) : null}
            <div className={cn("divide-y divide-border", spaces.length === 0 && "hidden")}>
              {snapshot.memorySpaces.items.map((space) => (
                <MemorySpaceSettingsRow
                  key={`${space.slug}:${space.sleepEnabled}:${space.thresholdFiles}:${space.thresholdMinutes}`}
                  space={space}
                  refresh={refresh}
                  hidden={!visibleSpaceSlugs.has(space.slug)}
                  onDirtyChange={reportSpaceDirty}
                />
              ))}
            </div>
          </>
        )}
        {snapshot.memorySpaces.hasMore ? (
          <div className="border-t border-border px-4 py-3 text-xs text-amber-700 dark:text-amber-300">
            Showing the first {snapshot.memorySpaces.items.length} of {snapshot.memorySpaces.total}{" "}
            Memory Spaces.
          </div>
        ) : null}
      </EngramSection>

      {snapshot.settings.lastFailureAt ? (
        <div className="flex gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3">
          <AlertTriangle
            aria-hidden
            className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
          />
          <p className="min-w-0 break-words text-xs text-muted-foreground">
            Last suspicious failure: {formatEngramTime(snapshot.settings.lastFailureAt)}.{" "}
            {snapshot.settings.lastFailureReason ?? "No reason was recorded."}
          </p>
        </div>
      ) : null}
    </div>
  );
}
