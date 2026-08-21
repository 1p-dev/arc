import { useNow } from "./useNow";

/**
 * One shared clock for every duration meter, at minute granularity.
 *
 * The operator's ask was that meters "update naturally". The cheap wrong way is
 * a timer per meter; with a dozen usage bars on the providers page that is a
 * dozen intervals waking the tab up out of step with each other.
 *
 * So: one tick, and it is deliberately minute-granular because every label this
 * feeds is minute-granular or coarser -- a faster tick would re-render the tree
 * to produce identical text. `useNow` already pauses while the tab is hidden,
 * which matters more here than the interval length: a backgrounded page should
 * not be ticking at all.
 *
 * Returns epoch ms rather than a Date so the value compares by identity between
 * renders and can be passed straight to the humaniser.
 */
export function useMinuteNow(): number {
  return useNow(60_000).getTime();
}
