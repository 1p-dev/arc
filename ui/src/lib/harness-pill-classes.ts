/**
 * Leaf module for shared harness status pill and coarse-touch reach classes.
 * Kept import-free so display components under `components/settings/` can reuse
 * these tokens without pulling in `@/gateway/*` transitively.
 */

export const HARNESS_PILL_BASE =
  "inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-xs font-medium";

/**
 * Centred 44px minimum hit area on coarse pointers via ::before, keeping compact
 * links, pills and segmented options unchanged at a fine pointer.
 */
export const COARSE_TOUCH_REACH =
  "relative [@media(pointer:coarse)]:before:content-[''] [@media(pointer:coarse)]:before:absolute [@media(pointer:coarse)]:before:left-1/2 [@media(pointer:coarse)]:before:top-1/2 [@media(pointer:coarse)]:before:h-11 [@media(pointer:coarse)]:before:w-[max(100%,44px)] [@media(pointer:coarse)]:before:-translate-x-1/2 [@media(pointer:coarse)]:before:-translate-y-1/2";

export const HARNESS_STATUS_OK_CLASS =
  "bg-[color-mix(in_srgb,hsl(var(--tone-success))_12%,hsl(var(--card)))] text-[hsl(var(--tone-success-fg))]";

export const HARNESS_STATUS_WORKING_CLASS =
  "bg-[color-mix(in_srgb,hsl(var(--tone-info))_14%,hsl(var(--card)))] text-[hsl(var(--tone-info-fg))]";

export const HARNESS_STATUS_MUTED_CLASS =
  "bg-[color-mix(in_srgb,hsl(var(--muted-foreground))_12%,hsl(var(--card)))] text-muted-foreground";

/** Solid red pill for an operator-switched-off provider (6.41:1 white on --all-projects in both themes). */
export const HARNESS_STATUS_OFF_CLASS = "bg-[hsl(var(--all-projects))] text-white";
