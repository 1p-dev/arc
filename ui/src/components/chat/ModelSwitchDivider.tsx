import { Squiggle } from "./CompactionDivider";
import { providerAccountTypeLabel } from "@/components/modelProviders";

interface ModelSwitchDividerProps {
  provider?: string;
  modelId?: string;
  credentialType?: string;
  animateEntrance?: boolean;
  /** Effort level in effect at the switch point — shown as "· <level>" so the
   *  one squiggle tells the whole story. A simultaneous model+effort change is
   *  folded into this divider by the gateway readers (no second squiggle). */
  thinkingLevel?: string;
}

/**
 * Wavy divider drawn where the session's model changed mid-conversation. The
 * gateway surfaces transcript `model_change` records (after conversation has
 * begun) as `__openclaw.kind:"model_change"` markers; this renders them as
 * `~~~ Switched to <model> · <effort> ~~~` in line with the timeline, so model
 * switches (picker, sessions.patch, sticky fallback promotion) are visible in
 * the replay.
 */
export function ModelSwitchDivider({ provider, modelId, credentialType, thinkingLevel, animateEntrance = false }: ModelSwitchDividerProps) {
  const label = modelId ?? provider;
  if (!label) return null;
  const accountType = provider ? providerAccountTypeLabel(provider, credentialType) : undefined;
  const effort = thinkingLevel ? (EFFORT_LABELS[thinkingLevel] ?? thinkingLevel) : undefined;
  return (
    <div
      className="my-3 flex items-center gap-3 select-none"
      title={`${provider && modelId ? `${provider}/${modelId}` : label}${accountType ? ` · ${accountType}` : ""}${effort ? ` · effort: ${effort}` : ""}`}
    >
      <Squiggle animate={animateEntrance} />
      <span className="shrink-0 text-[11px] text-muted-foreground">
        Switched to <span className="font-medium text-foreground/70">{label}</span>
        {accountType && (
          <>
            {" · "}
            <span className="font-medium text-foreground/70">{accountType}</span>
          </>
        )}
        {effort && (
          <>
            {" · "}
            <span className="font-medium text-foreground/70">{effort}</span>
          </>
        )}
      </span>
      <Squiggle animate={animateEntrance} />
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
  ultra: "Ultra",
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
export function EffortSwitchDivider({ level, animateEntrance = false }: { level?: string; animateEntrance?: boolean }) {
  if (!level) return null;
  const label = EFFORT_LABELS[level] ?? level;
  return (
    <div className="my-3 flex items-center gap-3 select-none" title={`Effort: ${label}`}>
      <Squiggle animate={animateEntrance} />
      <span className="shrink-0 text-[11px] text-muted-foreground">
        Effort <span className="font-medium text-foreground/70">{label}</span>
      </span>
      <Squiggle animate={animateEntrance} />
    </div>
  );
}
