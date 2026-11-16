import type { EngramCoordinatorSnapshot } from "@/gateway/engramCoordinatorApi";

export type EngramTone = "success" | "info" | "warning" | "danger" | "neutral";

// Opaque tints of the status tones with their readable text shade (ui-tokens: text sits on opaque paint, never on a
// translucent fill), as the Fold Community page's badges wear them. Neutral is a tint of the muted text, not --muted,
// which is one step from the dark card and vanishes there.
export const ENGRAM_TONE_CLASSES: Record<EngramTone, string> = {
  success: "bg-[color-mix(in_srgb,hsl(var(--tone-success))_14%,hsl(var(--card)))] text-[hsl(var(--tone-success-fg))]",
  info: "bg-[color-mix(in_srgb,hsl(var(--tone-info))_14%,hsl(var(--card)))] text-[hsl(var(--tone-info-fg))]",
  warning: "bg-[color-mix(in_srgb,hsl(var(--tone-warning))_16%,hsl(var(--card)))] text-[hsl(var(--tone-warning-fg))]",
  danger: "bg-[color-mix(in_srgb,hsl(var(--tone-danger))_14%,hsl(var(--card)))] text-[hsl(var(--tone-danger-fg))]",
  neutral: "bg-[color-mix(in_srgb,hsl(var(--muted-foreground))_14%,hsl(var(--card)))] text-muted-foreground",
};

/** The dot beside a state word, in the tone's own hue. */
export const ENGRAM_DOT_CLASSES: Record<EngramTone, string> = {
  success: "bg-[hsl(var(--tone-success))]",
  info: "bg-[hsl(var(--tone-info))]",
  warning: "bg-[hsl(var(--tone-warning))]",
  danger: "bg-destructive",
  neutral: "bg-muted-foreground",
};

/** The coordinator's state in one word: what the operator would ask first. */
export function engramCoordinatorState(snapshot: EngramCoordinatorSnapshot): { label: string; tone: EngramTone } {
  if (snapshot.settings.circuitDisabledAt !== null) return { label: "Safety-locked", tone: "danger" };
  if (!snapshot.settings.enabled) return { label: "Switched off", tone: "neutral" };
  if (snapshot.pause.paused) return { label: "Paused", tone: "warning" };
  return { label: "Running", tone: "success" };
}
