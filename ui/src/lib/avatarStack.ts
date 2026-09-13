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
 * reads as sitting on the surface; the lifted one grows, rises four pixels
 * and gets a longer, softer shadow, so it reads as further off the surface
 * than its neighbours rather than merely bigger (operator, 2026-09-13).
 */
export const AVATAR_STACK_BUTTON_CLASS =
  "relative flex h-8 w-8 shrink-0 items-center justify-center overflow-visible rounded-full border-2 border-card bg-muted shadow-[0_1px_4px_rgba(13,13,18,0.3)] transition-[transform,box-shadow] duration-150 ease-out motion-reduce:transition-none hover:-translate-y-1 hover:scale-125 hover:shadow-[0_12px_24px_-6px_rgba(13,13,18,0.45)] focus-visible:-translate-y-1 focus-visible:scale-125 focus-visible:shadow-[0_12px_24px_-6px_rgba(13,13,18,0.45)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 data-[state=open]:-translate-y-1 data-[state=open]:scale-125 data-[state=open]:shadow-[0_12px_24px_-6px_rgba(13,13,18,0.45)]";

/** The lifted state held permanently rather than on hover (the chat strip's
 *  parent-chat avatar): the size and the deeper shadow, but not the rise, so
 *  its centre stays level with its neighbours. Hovering it still raises it.
 *  Add the caller's own layer class beside it. */
export const AVATAR_STACK_LIFTED_CLASS =
  "scale-125 shadow-[0_12px_24px_-6px_rgba(13,13,18,0.45)]";
