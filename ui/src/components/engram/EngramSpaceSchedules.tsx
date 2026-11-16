import { MemoryStick, SearchX } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";

import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { ShellSearchField } from "@/components/shell/ShellSearchField";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice, NoticeText } from "@/components/ui/notice";
import { Switch } from "@/components/ui/switch";
import {
  updateEngramMemorySettings,
  type EngramCoordinatorSnapshot,
  type EngramMemorySpaceSnapshot,
} from "@/gateway/engramCoordinatorApi";
import { useGateway } from "@/gateway/hooks";
import { formatEngramInterval, formatEngramMemoryFaultGuidance } from "@/lib/engram-format";
import { cn } from "@/lib/utils";
import {
  ENGRAM_ACTION_BUTTON_CLASS,
  ENGRAM_FIELD_CLASS,
  ENGRAM_NAME_LINK_CLASS,
  ENGRAM_ROW_CLASS,
  ENGRAM_WARNING_TEXT_CLASS,
} from "./engram-classes";
import { EngramSection, MemorySpacesCount } from "./EngramPrimitives";

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function ThresholdField({
  id,
  label,
  value,
  min,
  max,
  invalid,
  error,
  hint,
  onChange,
}: {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  invalid: boolean;
  error: string;
  hint?: string;
  onChange: (value: number) => void;
}) {
  return (
    <div className="grid gap-1">
      <div className="flex items-center gap-2">
        <Label htmlFor={id} className="w-14 shrink-0 text-xs text-muted-foreground">
          {label}
        </Label>
        <Input
          id={id}
          name={id}
          autoComplete="off"
          type="number"
          min={min}
          max={max}
          value={value}
          aria-invalid={invalid}
          aria-describedby={invalid ? `${id}-error` : undefined}
          onChange={(event) => onChange(Number(event.target.value))}
          className={cn(
            ENGRAM_FIELD_CLASS,
            "w-24 text-right",
            invalid && "border-destructive focus-visible:ring-destructive/30",
          )}
        />
        {hint === undefined ? null : <span className="w-16 shrink-0 text-xs text-muted-foreground">{hint}</span>}
      </div>
      {invalid ? (
        <p id={`${id}-error`} role="alert" className="text-[10px] text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function MemorySpaceScheduleRow({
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
  const name = space.title || space.slug;
  const enabledId = `engram-space-${space.slug}`;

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
      toast.success(`Saved sleep settings for ${name}.`);
      refresh();
    } catch (reason) {
      toast.error(`Could not save ${name}: ${errorMessage(reason)}`, {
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
      data-engram-schedule={space.slug}
      className={cn(
        ENGRAM_ROW_CLASS,
        "grid gap-3 [content-visibility:auto] [contain-intrinsic-size:92px] lg:grid-cols-[minmax(12rem,1fr)_auto_auto_auto] lg:items-center lg:gap-6",
        hidden && "!hidden",
      )}
    >
      <div className="min-w-0 space-y-0.5">
        <Link
          to={`/manage/memories/${encodeURIComponent(space.slug)}`}
          title={name}
          className={cn(ENGRAM_NAME_LINK_CLASS, "block max-w-full truncate")}
        >
          {name}
        </Link>
        <p title={space.slug} className="max-w-full truncate text-xs text-muted-foreground">
          {space.slug}
        </p>
        {space.faultAt ? (
          <p className={cn(ENGRAM_WARNING_TEXT_CLASS, "line-clamp-2 break-words")}>
            Last run failed. {formatEngramMemoryFaultGuidance(space)} {space.faultReason ?? ""}
          </p>
        ) : null}
      </div>
      <label htmlFor={enabledId} className="flex min-h-11 cursor-pointer items-center gap-2 sm:min-h-8">
        <Switch id={enabledId} name={enabledId} checked={enabled} onCheckedChange={setEnabled} aria-label={`Sleep for ${name}`} />
        <span className="w-16 text-xs">{enabled ? "Sleeps" : "Sleep off"}</span>
      </label>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <ThresholdField
          id={`engram-${space.slug}-files`}
          label="Files"
          value={files}
          min={1}
          max={1_000_000}
          invalid={filesInvalid}
          error="Enter 1 to 1,000,000 files."
          onChange={setFiles}
        />
        <ThresholdField
          id={`engram-${space.slug}-minutes`}
          label="Minutes"
          value={minutes}
          min={1}
          max={5_256_000}
          invalid={minutesInvalid}
          error="Enter 1 to 5,256,000 minutes."
          hint={!minutesInvalid && minutes >= 60 ? formatEngramInterval(minutes) : ""}
          onChange={setMinutes}
        />
      </div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className={cn(ENGRAM_ACTION_BUTTON_CLASS, "w-full sm:w-32 sm:justify-self-start lg:justify-self-end")}
        disabled={!dirty || saving}
        onClick={() => void save()}
      >
        {saving ? "Saving…" : "Save schedule"}
      </Button>
    </div>
  );
}

/**
 * Settings' last section: each Memory Space's own sleep switch and its file
 * and time thresholds, each row saved on its own. The search (kept in `?q=`)
 * hides rows without unmounting them, so a draft survives a search.
 */
export function EngramSpaceSchedules({
  snapshot,
  refresh,
  query,
  onQueryChange,
  onDirtyChange,
}: {
  snapshot: EngramCoordinatorSnapshot;
  refresh: () => void;
  query: string;
  onQueryChange: (query: string) => void;
  onDirtyChange: (slug: string, dirty: boolean) => void;
}) {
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
  const none = snapshot.memorySpaces.items.length === 0;

  return (
    <EngramSection
      title="Memory Space schedules"
      description={`Each Memory Space sleeps when enough files wait in its inbox or enough time has passed. Switch one off or give it its own thresholds; the ${snapshot.settings.minStartIntervalMinutes}-minute minimum between starts still applies.`}
      count={none ? undefined : <MemorySpacesCount shown={spaces.length} total={snapshot.memorySpaces.total} />}
    >
      {none ? (
        <EmptyState
          icon={MemoryStick}
          title="No Memory Spaces yet"
          description="Each Memory Space's schedule shows here once one exists."
        />
      ) : (
        <>
          <ShellSearchField
            type="search"
            value={query}
            onChange={onQueryChange}
            placeholder="Search Memory Spaces..."
            aria-label="Search Memory Spaces"
            name="engram-memory-search"
            className="w-full sm:w-72"
          />
          {spaces.length === 0 ? (
            <EmptyState
              icon={SearchX}
              title={`No Memory Spaces match “${query.trim()}”`}
              description="Try part of a Memory Space's name or its address."
            />
          ) : null}
          <div className={cn(SECTION_LIST_CLASS, spaces.length === 0 && "hidden")}>
            {snapshot.memorySpaces.items.map((space) => (
              <MemorySpaceScheduleRow
                key={`${space.slug}:${space.sleepEnabled}:${space.thresholdFiles}:${space.thresholdMinutes}`}
                space={space}
                refresh={refresh}
                hidden={!visibleSpaceSlugs.has(space.slug)}
                onDirtyChange={onDirtyChange}
              />
            ))}
          </div>
          {snapshot.memorySpaces.hasMore ? (
            <Notice tone="warning" accent>
              <NoticeText>
                Showing the first {snapshot.memorySpaces.items.length} of {snapshot.memorySpaces.total} Memory Spaces.
              </NoticeText>
            </Notice>
          ) : null}
        </>
      )}
    </EngramSection>
  );
}
