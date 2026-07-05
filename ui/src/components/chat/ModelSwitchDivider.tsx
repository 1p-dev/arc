import { Squiggle } from "./CompactionDivider";

interface ModelSwitchDividerProps {
  provider?: string;
  modelId?: string;
}

/**
 * Wavy divider drawn where the session's model changed mid-conversation. The
 * gateway surfaces transcript `model_change` records (after conversation has
 * begun) as `__openclaw.kind:"model_change"` markers; this renders them as
 * `~~~ Switched to <model> ~~~` in line with the timeline, so model switches
 * (picker, /model, sticky fallback promotion) are visible in the replay.
 */
export function ModelSwitchDivider({ provider, modelId }: ModelSwitchDividerProps) {
  const label = modelId ?? provider;
  if (!label) return null;
  return (
    <div
      className="my-3 flex items-center gap-3 select-none"
      title={provider && modelId ? `${provider}/${modelId}` : label}
    >
      <Squiggle />
      <span className="shrink-0 text-[11px] text-muted-foreground">
        Switched to <span className="font-medium text-foreground/70">{label}</span>
      </span>
      <Squiggle />
    </div>
  );
}

const EFFORT_LABELS: Record<string, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  adaptive: "Adaptive",
};

/**
 * Wavy divider drawn where the session's effort (thinking level) changed —
 * the effort twin of ModelSwitchDivider. The gateway surfaces transcript
 * thinking markers (pi `thinking_level_change` records and the embedded
 * runner's `thinking-snapshot` custom records) as
 * `__openclaw.kind:"thinking_level_change"` after conversation has begun;
 * this renders them as `~~~ Effort → <level> ~~~` in line with the timeline.
 * The record is written when a run first executes with the new level, so the
 * divider marks the point the change took effect.
 */
export function EffortSwitchDivider({ level }: { level?: string }) {
  if (!level) return null;
  const label = EFFORT_LABELS[level] ?? level;
  return (
    <div className="my-3 flex items-center gap-3 select-none" title={`Effort: ${label}`}>
      <Squiggle />
      <span className="shrink-0 text-[11px] text-muted-foreground">
        Effort <span className="font-medium text-foreground/70">{label}</span>
      </span>
      <Squiggle />
    </div>
  );
}
