/**
 * The fading scrollbar's thumb (ScrollArea's `fadeScrollbar`), as classes:
 * a low-contrast thumb from the theme's tokens, invisible at rest, shown while
 * its area scrolls (`data-scrolling` on the area, set on scroll and cleared a
 * second after it stops) or while the pointer is over the area. The fade is a
 * transition on opacity; with reduced motion there is none, and the thumb
 * simply shows and hides (operator, 2026-09-24: "make the scroll bars subtle
 * and fade in / out").
 */
export function scrollFadeThumbClass(reducedMotion: boolean): string {
  const shown = "bg-muted-foreground/30 opacity-0 group-hover/scroll:opacity-100 group-data-[scrolling]/scroll:opacity-100";
  return reducedMotion ? shown : `${shown} transition-opacity duration-300 ease-out`;
}
