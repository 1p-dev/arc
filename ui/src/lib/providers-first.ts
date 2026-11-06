/**
 * The status corner's ordering rule (private-repo/1p/plans/ui-shell/ B74): provider items
 * come first in every list the corner shows, and everything else keeps the
 * order it arrived in. Each list says what a provider item is in it (the
 * provider status widget in the corner's row and its chevron menu); this is
 * the one place that decides what "first" means, so the lists cannot drift.
 *
 * A stable partition: the provider items in their own order, then the rest in
 * theirs. The input is not changed.
 */
export function providersFirst<T>(items: readonly T[], isProvider: (item: T) => boolean): T[] {
  const providers: T[] = [];
  const rest: T[] = [];
  for (const item of items) (isProvider(item) ? providers : rest).push(item);
  return [...providers, ...rest];
}
