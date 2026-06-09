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
