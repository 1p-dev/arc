/**
 * How Live arc picks and fences the arc it shows. Only the operator writes it: an agent's config write that changes
 * it is refused (`arc-live/pretend-guard.ts`), since a test agent that could switch a project's fence off could reach
 * the real arc.
 */
export type ArcConfig = {
  /**
   * Projects whose Live arc is a pretend one (D-1127): opened from one, Live arc shows that project's own arc, built
   * from its own records, and an app opened there reaches nothing outside it, so a check can press every button
   * without touching the real arc's records or the operator's Now. Project ids; none by default.
   */
  pretendProjectIds?: string[];
};
