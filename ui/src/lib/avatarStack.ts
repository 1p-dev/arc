import type { CSSProperties } from "react";

/**
 * The house avatar-stack chrome: a row of overlapping round agent faces that
 * lift on hover, on keyboard focus and while their popup is open.
 *
 * It started as the jobs page header stack, became the agent strip above the
 * chat composer (`components/chat/AgentSlider.tsx`), and the Easy Rider side
 * panel's header now wears it too (`components/rider/RiderHeader.tsx`), on the
 * operator's ask of 2026-09-13: "we have a new feature on the ui for chat
 * input, where avatars are listed as just icons, and there's a + for more of
 * them ... can we do that for our panel too?". One string, so a third copy of
 * the lift cannot drift from the first two.
 *
 * What the string deliberately leaves out is the STACKING, because the two
 * surfaces sit in different worlds: the chat strip has to climb over the
 * composer's own layers (`z-40` at rest, `z-50` lifted), while a header needs
 * no layer beyond marking the current agent above its overlapping neighbours.
 * Callers add those as literal classes of their own -- Tailwind only generates
 * a utility it can SEE spelled out in a source file, so `hover:${layer}` would
 * silently produce nothing.
 *
 * Size and border colour come from the base and are overridden through `cn()`
 * where a caller needs something else (tailwind-merge drops the loser).
 *
 * Depth: every avatar wears a small soft shadow all round at rest, so the row
 * reads as sitting on the surface; the lifted one grows about its own centre
 * and gets a longer, softer shadow, so it reads as further off the surface
 * than its neighbours rather than merely bigger. It does not move: a rise was
 * tried and rejected, the face must stay centred while it zooms (operator,
 * 2026-09-13).
 *
 * Sizing, and why the box is 40px: a face laid out at 32px and scaled UP is
 * rasterised by the compositor at 32px and stretched, so the lifted avatar
 * came out blurred. The button is therefore laid out at its LIFTED size, 40px,
 * and scaled DOWN to 0.8 at rest, so the lift ends at exactly 1:1 and is
 * sharp. The permanently lifted face RESTS at that 1:1: a 44px box with the
 * lifted face resting at 0.909 was tried so it too could zoom on hover, and
 * the non-integer downscale left it visibly soft at rest, so the big face
 * rests pixel-exact and its hover is a small transient upscale instead.
 * `-m-1` pulls the 40px box back to a 32px footprint in the flow, so callers'
 * layouts see the same 32px they always did. The face inside must fill the
 * button (`h-full w-full`), not carry its own 32px.
 */
export const AVATAR_STACK_BUTTON_CLASS =
  "relative -m-1 flex h-10 w-10 shrink-0 scale-[0.8] items-center justify-center overflow-visible rounded-full border-2 border-card bg-muted shadow-[0_1px_4px_rgba(13,13,18,0.3)] transition-[transform,box-shadow] duration-150 ease-out motion-reduce:transition-none hover:scale-100 hover:shadow-[0_12px_24px_-6px_rgba(13,13,18,0.45)] focus-visible:scale-100 focus-visible:shadow-[0_12px_24px_-6px_rgba(13,13,18,0.45)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 data-[state=open]:scale-100 data-[state=open]:shadow-[0_12px_24px_-6px_rgba(13,13,18,0.45)]";

/** The lifted state held permanently rather than on hover (the chat strip's
 *  parent-chat avatar): it rests at the box's exact 1:1, which is what keeps
 *  it crisp, and takes a small further step (1.1) on hover, focus or open.
 *  That last step is the one place a face is upsampled, briefly and only
 *  while pointed at. Merge it over the base with `cn()` so it REPLACES the
 *  base's scales rather than sitting beside them, and add the caller's own
 *  layer class beside it. */
export const AVATAR_STACK_LIFTED_CLASS =
  "scale-100 shadow-[0_12px_24px_-6px_rgba(13,13,18,0.45)] hover:scale-110 focus-visible:scale-110 data-[state=open]:scale-110";

/** The overlap for a row of these: negative gap between neighbours. The value
 *  accounts for the 40px box (see the sizing note above): 12px back from a
 *  32px flow footprint leaves each face 24px from the next, the same as the
 *  old 32px box with an 8px overlap. */
export const AVATAR_STACK_ROW_CLASS = "-space-x-3";

/** A face whose agent is working right now wears the same rotating glow as
 *  an active jobs card (`.automation-glow` in index.css), in the job colour:
 *  add this class and set `--auto-glow` to `var(--job)` on the element, as
 *  `pages/JobSelector.tsx` does. The ring sits just outside the face's own
 *  border. The host is already `relative`, which the glow's ::after needs. */
export const AVATAR_STACK_ACTIVE_CLASS = "automation-glow";
export const AVATAR_STACK_ACTIVE_STYLE = { ["--auto-glow"]: "var(--job)" } as CSSProperties;
