/**
 * The model and effort picker's look, from design A of
 * private-repo/1p/plans/ui-shell/details/model-picker-mock.html (B32: the mock is the contract),
 * expressed in Player One's tokens. One place, so the trigger, the desktop panel and
 * the phone panel cannot drift apart.
 *
 * The mock's tones map onto the shell's: its page is `--background`, its
 * surface `--popover`, its hairline `--input`, its hover `--accent` and its
 * active row the Active tone (`--sidebar-primary` in light, `--row-current` in
 * dark so it stays a clear step above the hovered row).
 *
 * The mock's own tones that the shell has no token for are written here as the
 * mock writes them, light then dark: its neutral chip (`--chip`), its greens
 * (`--ok`, `--chip-agentic-bg`, `--chip-agentic-fg`) and its dark warn
 * (`--warn`, `--warn-bg`). The app's success tone is an emerald that reads teal
 * beside them, and its dark amber is brighter than the mock's. Every fill is
 * opaque, never alpha, so short text on it keeps an opaque paint (ClearType
 * ruling 4; ui-performance, "Sharp text").
 */

/** A list row's hover and keyboard-focus fill. */
export const ROW_HOVER = "hover:bg-accent focus-visible:bg-accent";

/** The current row (the model in use, the provider showing). */
export const ROW_CURRENT =
  "bg-sidebar-primary hover:bg-sidebar-primary focus-visible:bg-sidebar-primary row-current-surface";

/** Mock `.row`: 32px, 9px corners, 14px text. */
export const ROW_BASE =
  "flex w-full min-h-8 items-center gap-2.5 rounded-[9px] px-2 py-1.5 text-left text-sm tracking-normal outline-none transition-colors";

/** Mock 11px lines (`.sub`, `.m-desc`, `.spec`, `.label`): 11px at the mock's
 *  1.45 line height. Set on the line itself, since a line inside a 14px row
 *  would otherwise inherit the row's 20px. */
export const TEXT_11 = "text-[11px] leading-[1.45]";

/** A model's description line: 13px (the shell's sub-row size) on a 1.5 line
 *  height, so it reads at a glance and may wrap to a second line. Its ink is
 *  the muted tone drawn a quarter of the way towards the text tone, opaque
 *  (ruling 4): 6.4:1 on the light active row and 5.0:1 on the dark current row,
 *  where plain muted text is 4.6:1 and 4.1:1. The chips, the name and the
 *  right-hand spec keep their sizes. */
export const MODEL_DESCRIPTION =
  "text-[13px] leading-[1.5] text-[color:color-mix(in_srgb,hsl(var(--muted-foreground))_75%,hsl(var(--foreground)))]";

/** Mock `.label`: an 11px muted group label. */
export const GROUP_LABEL = `px-2 pb-1 pt-2 ${TEXT_11} tracking-[0.02em] text-muted-foreground`;

/** Mock `.chip`: 18px, 5px corners, 11px medium. */
export const CHIP_BASE =
  "inline-flex h-[18px] shrink-0 items-center whitespace-nowrap rounded-[5px] px-1.5 text-[11px] font-medium leading-none tracking-normal";

/** Mock `--chip`: #f1f0ec in light, one step lighter than the Hover tone; the
 *  Active tone in dark (#3a3937), which is the mock's dark chip. The effort
 *  bar's rail is drawn in it too. */
export const CHIP_TONE = "bg-[#f1f0ec] dark:bg-sidebar-primary";

/** Mock `.chip`'s colours: the chip tone with muted text. */
export const CHIP_NEUTRAL = `${CHIP_TONE} text-muted-foreground`;

/** Mock `.chip.agentic`: a green, not the app's teal emerald. */
export const CHIP_AGENTIC = "bg-[#e6f2ea] text-[#24663a] dark:bg-[#24382b] dark:text-[#8fd3a5]";

/** Mock `.chip.warn`: `--warn` on `--warn-bg`. */
export const CHIP_WARN =
  "bg-[#fdf3e2] text-[hsl(var(--tone-warning-fg))] dark:bg-[#3a2f1c] dark:text-[#f0b45a]";

/** "Compaction needed": an outlined red word, the row calling for action. */
export const CHIP_BAD = "text-[hsl(var(--tone-danger-fg))] shadow-[inset_0_0_0_1px_currentColor]";

/** Flags the operator set or routing implies (Pinned, Only when picked). */
export const CHIP_OUTLINE = "text-muted-foreground shadow-[inset_0_0_0_1px_hsl(var(--input))]";

/** Mock `--warn` for text and icons (the fallback state, fast mode, the
 *  default star): the app's amber-700 in light, which is the mock's, and the
 *  mock's softer amber in dark. */
export const WARN_TEXT = "text-[hsl(var(--tone-warning-fg))] dark:text-[#f0b45a]";

/** Mock `.sw[aria-checked="true"]`: the fast switch's checked fill in the
 *  same `--warn`, so the dark switch is the trigger glyph's amber, not the
 *  app's brighter tone-warning yellow. */
export const WARN_SWITCH =
  "data-[state=checked]:bg-[hsl(var(--tone-warning-fg))] dark:data-[state=checked]:bg-[#f0b45a]";

/** Mock `--ok`: the green tick on the current row and on the provider holding
 *  the model in use. */
export const OK_TEXT = "text-[#2f8a4c] dark:text-[#5cbf78]";

/** Mock `.warnline`: the fallback notice across the top of the panel. */
export const WARN_LINE = `flex items-center gap-2 rounded-[9px] px-2.5 py-[7px] text-xs tracking-normal ${CHIP_WARN}`;

/** Mock's faint scrollbars: a thin thumb at a third of the muted tone, a
 *  little stronger on hover. The scroller carries the popover's own colour so
 *  its text keeps an opaque paint. The `::-webkit-scrollbar` rules are the
 *  mock's fallback for a browser without `scrollbar-color` (Chrome ignores
 *  them once the standard properties are set). */
export const FAINT_SCROLL = [
  "bg-popover overscroll-contain [scrollbar-width:thin] [scrollbar-color:color-mix(in_srgb,hsl(var(--muted-foreground))_30%,transparent)_transparent] hover:[scrollbar-color:color-mix(in_srgb,hsl(var(--muted-foreground))_50%,transparent)_transparent]",
  "[&::-webkit-scrollbar]:h-1.5 [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[color:color-mix(in_srgb,hsl(var(--muted-foreground))_30%,transparent)] [&:hover::-webkit-scrollbar-thumb]:bg-[color:color-mix(in_srgb,hsl(var(--muted-foreground))_50%,transparent)]",
].join(" ");

/** Mock `.search`: the field on the page tone. No border and no focus ring
 *  (operator, 2026-10-12: "remove that ugly border around the search input");
 *  the field opens focused, so a ring would always show. */
export const SEARCH_FIELD =
  "relative flex h-8 flex-1 items-center gap-2 rounded-[9px] bg-background px-2.5 text-sm text-muted-foreground";

/**
 * A finger's reach around a control drawn at the mock's compact size: on a
 * touch screen an invisible layer, inside the (positioned) control, takes the
 * press beyond its edges, towards the roughly 44px dev-skills/accessibility
 * asks for, while the control keeps the mock's size. Each use adds its insets,
 * kept inside any scroller around it so it never adds scroll overflow.
 */
export const TOUCH_REACH = "absolute hidden [@media(pointer:coarse)]:block";

/**
 * The trigger's room (B63). The composer's model controls fill what its
 * controls row leaves beside the agent's avatar, and that box is a size
 * container the trigger reads, so "narrow" is the room the trigger has, not
 * the screen's width: a composer squeezed anywhere else (the Sidekick
 * panel, a chat beside a tab) follows the same rule.
 *
 * Under 200px of room the trigger shows the model alone: its effort word and
 * the dot before it go, and the name takes the room. That is every portrait
 * phone (146px at 390px wide, 186px at 430px, where "Nemotron 3 Super · High"
 * needs 182px). From 200px, about 444px wide on a phone and 231px in the
 * narrowest desktop composer, it reads "<model> · <effort>". The effort stays
 * in the panel's effort area, and the word is hidden visually only: it keeps
 * its place in the trigger's accessible name and in the DOM, where the
 * sidebar handoff reads it (lib/sidebar-navigation.ts).
 */
export const TRIGGER_ROOM = "[container-type:inline-size] [container-name:model-picker-room]";

/** The effort word in a narrow room: out of sight, still read aloud. */
export const NARROW_ROOM_SR_ONLY = "[@container_model-picker-room_(width<200px)]:sr-only";

/** The dot before the effort word in a narrow room: gone. */
export const NARROW_ROOM_HIDDEN = "[@container_model-picker-room_(width<200px)]:hidden";

/**
 * Billing words under the name, in the room of a phone (242px at 440px wide, so under 250px): a second line of 11px on
 * 13px lines, left-aligned, with no dot before it. `run` is the text run, `part` the billing part, `dot` its dot.
 */
export const STACKED_BILLING = {
  run: "[@container_model-picker-room_(width<250px)]:text-left [@container_model-picker-room_(width<250px)]:leading-[13px]",
  part: "[@container_model-picker-room_(width<250px)]:block [@container_model-picker-room_(width<250px)]:text-[11px]",
  dot: "[@container_model-picker-room_(width<250px)]:hidden",
};
