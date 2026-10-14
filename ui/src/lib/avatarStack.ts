/**
 * The house avatar-stack chrome: a row of overlapping round agent faces that
 * lift on hover, on keyboard focus and while their popup is open.
 *
 * It started as the jobs page header stack, became the agent strip above the
 * chat composer (`components/chat/AgentSlider.tsx`), and the Sidekick side
 * panel's header now wears it too (`components/sidekick/SidekickHeader.tsx`), on the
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
 * The lift is a real size change, NOT a transform. Three attempts at
 * transforms all blurred a face on the operator's machine: scaling a 32px
 * raster up to 40 (stretched), resting a 40px box at 0.909 (resampled), and
 * finally resting at 0.8 while the activity ring animated, which promoted
 * the face to its own compositor layer, rasterised at 1:1 and shrunk on the
 * GPU. So the FACE is laid out at its true pixel size in every state.
 *
 * And it grows without touching layout: the button is a fixed 32px anchor
 * (the hit area, the tooltip trigger, the flex item), and the face is an
 * absolutely positioned child of it, `inset-0` at rest, `-inset-1` lifted
 * (40px), `-inset-1.5` for a permanently lifted face that is hovered (44px).
 * Absolute children never affect layout, so the neighbours cannot move; a
 * size-plus-negative-margin version was tried and jittered them, because the
 * row's own overlap margin overrides one side of the compensation.
 *
 * Structure a caller renders:
 *   <button class={AVATAR_STACK_BUTTON_CLASS}>          anchor, `group`
 *     <span class={AVATAR_STACK_FACE_CLASS}>             the visible face
 *       <img class="h-full w-full rounded-full object-cover" />
 *     </span>
 *   </button>
 * Hover, keyboard focus and an open popup on the button drive the face
 * through `group-*` variants. Colour overrides (a current-agent ring, a
 * dashed invitation) go on the FACE via `cn()`.
 */
export const AVATAR_STACK_BUTTON_CLASS =
  "group relative flex h-8 w-8 shrink-0 items-center justify-center focus-visible:outline-none";

/** The face inside the anchor: chrome, shadow, and the lift on the anchor's
 *  hover, focus and open states. */
export const AVATAR_STACK_FACE_CLASS =
  "absolute inset-0 flex items-center justify-center overflow-visible rounded-full border-2 border-card bg-muted shadow-[0_1px_4px_rgba(13,13,18,0.3)] transition-[inset,box-shadow] duration-150 ease-out motion-reduce:transition-none group-hover:-inset-1 group-hover:shadow-[0_12px_24px_-6px_rgba(13,13,18,0.45)] group-focus-visible:-inset-1 group-focus-visible:shadow-[0_12px_24px_-6px_rgba(13,13,18,0.45)] group-focus-visible:ring-2 group-focus-visible:ring-primary/60 group-data-[state=open]:-inset-1 group-data-[state=open]:shadow-[0_12px_24px_-6px_rgba(13,13,18,0.45)]";

/** The lifted state held permanently rather than on hover (the chat strip's
 *  parent-chat avatar): 40px at rest, one more step to 44px on hover, focus
 *  or open. Merge it over the FACE class with `cn()` so it REPLACES the
 *  base's insets rather than sitting beside them. */
export const AVATAR_STACK_LIFTED_FACE_CLASS =
  "-inset-1 shadow-[0_12px_24px_-6px_rgba(13,13,18,0.45)] group-hover:-inset-1.5 group-focus-visible:-inset-1.5 group-data-[state=open]:-inset-1.5";

/** The overlap for a row of these: an 8px negative gap between 32px
 *  anchors, so each face is 24px from the next. */
export const AVATAR_STACK_ROW_CLASS = "-space-x-2";

/** The class for a FACE whose agent is working right now: it makes the face
 *  its own stacking context so the ring can sit under the image
 *  (`.avatar-activity-host` in index.css). Render an empty
 *  `<span aria-hidden className="avatar-activity-ring" />` inside the face as
 *  well; the class alone draws nothing. */
export const AVATAR_STACK_ACTIVE_CLASS = "avatar-activity-host";
