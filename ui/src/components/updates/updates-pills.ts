/**
 * Tone pill classes shared by the update dialogs and Admin › Runtime › Updates.
 *
 * Opaque tints over `--card` paired with `--tone-*-fg` reach >= 4.5:1 text
 * contrast in both light and dark themes without hard-coded colour values.
 */

export const UPDATE_PILL_BASE =
  "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold leading-4";

export const UPDATE_PILL_INFO =
  "bg-[color-mix(in_srgb,hsl(var(--tone-info))_12%,hsl(var(--card)))] text-[hsl(var(--tone-info-fg))]";

export const UPDATE_PILL_SUCCESS =
  "bg-[color-mix(in_srgb,hsl(var(--tone-success))_12%,hsl(var(--card)))] text-[hsl(var(--tone-success-fg))]";

export const UPDATE_PILL_WARNING =
  "bg-[color-mix(in_srgb,hsl(var(--tone-warning))_10%,hsl(var(--card)))] text-[hsl(var(--tone-warning-fg))]";

export const UPDATE_PILL_NEUTRAL =
  "bg-[color-mix(in_srgb,hsl(var(--muted-foreground))_12%,hsl(var(--card)))] text-foreground";
