/** A count a person reads: hidden when it is not a whole number at least one, `99+` past 99. */
export function shareCountBadge(count: number): string | null {
  if (!Number.isFinite(count) || count < 1) return null;
  return count > 99 ? "99+" : String(Math.floor(count));
}
