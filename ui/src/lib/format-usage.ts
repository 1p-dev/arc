/**
 * Shared display formatters for token counts and money.
 *
 * These live here rather than on a page because usage now shows up in more
 * than one place: the Usage dashboard, and the API keys page, which reports
 * what each external key has spent. Two pages rounding the same figure
 * differently reads as two different numbers.
 */

/** Compact token count: 950, 12K, 3.4M. */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
  return String(n);
}

/**
 * Money, kept honest at the small end. A single cheap API call really does cost
 * a fraction of a penny, and a spend that rounds to all-zeros reads as "free"
 * or "broken" sitting next to a non-zero call count. So sub-cent amounts show
 * four decimals, and anything smaller than those four decimals can express is
 * shown as a bound rather than as a row of zeros.
 */
export function formatCost(n: number): string {
  if (n === 0) return "$0.00";
  if (n < 0.0001) return "<$0.0001";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}
