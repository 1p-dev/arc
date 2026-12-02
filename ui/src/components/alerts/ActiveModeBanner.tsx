import { useState } from "react";
import { Clock, Loader2, Radio, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  formatModeActor,
  formatModeUntil,
  type ActiveContactMode,
  type ContactNotificationMode,
} from "@/gateway/notificationsApi";

const DURATION_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "", label: "Until I change it" },
  { value: "30", label: "30 minutes" },
  { value: "60", label: "1 hour" },
  { value: "120", label: "2 hours" },
  { value: "240", label: "4 hours" },
  { value: "480", label: "8 hours" },
];

export function ActiveModeBanner({
  active,
  modes,
  busy,
  onSwitch,
  onEndEarly,
}: {
  active: ActiveContactMode | null;
  modes: readonly ContactNotificationMode[];
  busy: boolean;
  onSwitch: (modeId: string, endsAt?: string) => Promise<void>;
  onEndEarly: () => Promise<void>;
}) {
  const activeModeKey = active?.modeId ?? "";
  const [seededActiveKey, setSeededActiveKey] = useState<string>(activeModeKey);
  const [selectedModeId, setSelectedModeId] = useState<string>(active?.modeId ?? modes[0]?.id ?? "");
  const [durationMins, setDurationMins] = useState<string>("");

  if (seededActiveKey !== activeModeKey) {
    setSeededActiveKey(activeModeKey);
    if (activeModeKey && modes.some((m) => m.id === activeModeKey)) {
      setSelectedModeId(activeModeKey);
    }
  }
  if (!selectedModeId && modes.length > 0) {
    setSelectedModeId(active?.modeId && modes.some((m) => m.id === active.modeId) ? active.modeId : modes[0].id);
  }

  const until = formatModeUntil(active?.endsAt);
  const canEndEarly = Boolean(active && (active.endsAt || active.modeId === null));

  const handleSwitch = async () => {
    const targetId = selectedModeId || modes[0]?.id;
    if (!targetId) return;
    const mins = Number(durationMins);
    const endsAt = Number.isFinite(mins) && mins > 0
      ? new Date(Date.now() + mins * 60_000).toISOString()
      : undefined;
    await onSwitch(targetId, endsAt);
    setDurationMins("");
  };

  return (
    <div
      data-testid="active-mode-banner"
      className="rounded-lg border border-border bg-card shadow-surface p-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between"
    >
      <div className="flex items-start gap-3 min-w-0">
        <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
          <Radio className="h-4 w-4" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Active mode</span>
            <span className="text-sm font-bold text-foreground">
              {active?.modeName ?? "Current"}
            </span>
            {active?.modeId === null && (
              <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                One-off override
              </span>
            )}
            {until && (
              <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                <Clock className="h-3 w-3" aria-hidden="true" />
                {until.full}
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">
            Set by <span className="font-medium text-foreground">{formatModeActor(active?.setBy)}</span>
            {active?.setAt ? ` · ${new Date(active.setAt).toLocaleString()}` : ""}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {modes.length > 0 && (
          <>
            <select
              aria-label="Switch mode"
              value={selectedModeId}
              onChange={(e) => setSelectedModeId(e.target.value)}
              disabled={busy}
              className="h-8 rounded-lg border border-input bg-background px-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            >
              {modes.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
            <select
              aria-label="Duration"
              value={durationMins}
              onChange={(e) => setDurationMins(e.target.value)}
              disabled={busy}
              className="h-8 rounded-lg border border-input bg-background px-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            >
              {DURATION_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <Button
              type="button"
              size="sm"
              className="h-8 px-3 text-xs"
              disabled={busy || !selectedModeId}
              onClick={() => void handleSwitch()}
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" aria-hidden="true" /> : null}
              Switch
            </Button>
          </>
        )}
        {canEndEarly && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 px-3 text-xs"
            disabled={busy}
            onClick={() => void onEndEarly()}
          >
            <XCircle className="h-3.5 w-3.5 mr-1" aria-hidden="true" />
            End early
          </Button>
        )}
      </div>
    </div>
  );
}
