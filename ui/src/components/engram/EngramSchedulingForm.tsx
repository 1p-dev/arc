import { Bot, Save } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";

import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import {
  updateEngramCoordinatorSettings,
  type EngramCoordinatorSettings,
} from "@/gateway/engramCoordinatorApi";
import { useGateway } from "@/gateway/hooks";
import { cn } from "@/lib/utils";
import { ENGRAM_ACTION_BUTTON_CLASS } from "./engram-classes";
import { EngramSection } from "./EngramPrimitives";
import { NumberSetting, SettingRow, ToggleSetting } from "./EngramSettingRows";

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

/** A group of the form: its heading, then its rows on one surface. */
function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <SubsectionHeader headingId={headingId} title={title} />
      <div className={SECTION_LIST_CLASS}>{children}</div>
    </section>
  );
}

/**
 * Settings' first section: how Engram starts runs and when it holds back,
 * saved together by Save changes; then the fixed health watchdog and where its
 * model is chosen, which are not saved here.
 */
export function EngramSchedulingForm({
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
        title="Scheduling"
        description="How Engram starts sleep runs for every Memory Space, and when it holds back. Save changes keeps them all at once."
        action={
          <Button type="button" size="sm" className={ENGRAM_ACTION_BUTTON_CLASS} onClick={() => void save()} disabled={saving || !dirty}>
            <Save aria-hidden="true" className="h-4 w-4" />
            {saving ? "Saving…" : "Save changes"}
          </Button>
        }
      >
        {!valid ? (
          <Notice role="alert" tone="danger" accent>
            <NoticeText>Fix the highlighted settings before saving.</NoticeText>
          </Notice>
        ) : null}
        <div className="space-y-8">
          <SettingsGroup title="Starting runs">
            <ToggleSetting
              id="engram-enabled"
              label="Engram enabled"
              description={
                circuitDisabled
                  ? "Engram is safety-locked. Re-enable it under Safety circuit below."
                  : "Let Engram start sleep runs for Memory Spaces that are due."
              }
              checked={draft.enabled}
              disabled={circuitDisabled}
              onCheckedChange={(value) => patch("enabled", value)}
            />
            <ToggleSetting
              id="engram-operator-pause"
              label="Pause new starts"
              description="Runs already going finish, but nothing new starts until you switch this off."
              checked={draft.operatorPaused}
              onCheckedChange={(value) => patch("operatorPaused", value)}
            />
            <NumberSetting
              id="engram-concurrency"
              label="Maximum concurrent runs"
              description="More wait their turn. While on probation after a failure, Engram runs one at a time."
              value={draft.maxConcurrent}
              min={1}
              max={8}
              suffix="runs"
              onChange={(value) => patch("maxConcurrent", value)}
            />
            <NumberSetting
              id="engram-scan-interval"
              label="Scan interval"
              description="How often Engram checks every Memory Space for one that is due."
              value={draft.scanIntervalSeconds}
              min={10}
              max={3600}
              suffix="seconds"
              onChange={(value) => patch("scanIntervalSeconds", value)}
            />
            <NumberSetting
              id="engram-start-floor"
              label="Minimum time between starts"
              description="The shortest gap between two runs of one Memory Space, Queue now included."
              value={draft.minStartIntervalMinutes}
              min={60}
              max={10080}
              suffix="minutes"
              onChange={(value) => patch("minStartIntervalMinutes", value)}
            />
          </SettingsGroup>
          <SettingsGroup title="Holding back under load">
            <ToggleSetting
              id="engram-resource-pause"
              label="Pause under resource pressure"
              description="Hold new starts while this instance is short of memory or processor. Runs already going continue."
              checked={draft.pauseOnResourcePressure}
              onCheckedChange={(value) => patch("pauseOnResourcePressure", value)}
            />
            <ToggleSetting
              id="engram-capacity-pause"
              label="Pause when model capacity is low"
              description="Hold new starts while every metered account of Engram's model provider is inside the reserve below."
              checked={draft.pauseOnLowCapacity}
              onCheckedChange={(value) => patch("pauseOnLowCapacity", value)}
            />
            <NumberSetting
              id="engram-capacity-reserve"
              label="Model capacity reserve"
              description="The share of a metered provider's allowance kept for other work."
              value={draft.capacityReservePercent}
              min={0}
              max={100}
              suffix="percent"
              onChange={(value) => patch("capacityReservePercent", value)}
            />
          </SettingsGroup>
          <SettingsGroup title="Health checks and model">
            <SettingRow
              label={<p className="text-sm font-medium text-foreground">Health watchdog</p>}
              description="Fixed: a run is asked how it is after 10 minutes, and stopped as a fault if no checkpoint comes within 5 more."
              control={<span className="shrink-0 text-xs tabular-nums text-muted-foreground">10 + 5 min</span>}
            />
            <SettingRow
              label={<p className="text-sm font-medium text-foreground">Engram's model</p>}
              description="Chosen on the Engram agent's page through Model Routing, like any agent's. There is no model setting here."
              control={
                <Button asChild size="sm" variant="outline" className={cn(ENGRAM_ACTION_BUTTON_CLASS, "w-full sm:w-auto")}>
                  <Link to="/agents/engram">
                    <Bot aria-hidden="true" className="h-4 w-4" /> Open agent
                  </Link>
                </Button>
              }
            />
          </SettingsGroup>
        </div>
      </EngramSection>
    </div>
  );
}
