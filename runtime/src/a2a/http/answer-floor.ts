/**
 * The neutral answer floor: the earliest a route that must not tell known
 * tokens from unknown ones answers anything. Lifted out of `share-route.ts`
 * (the pairing card) so the sharing round's join route (`sharing/http/`,
 * private-repo/1p/plans/shared-documents/ D1) waits on the same floor with the same loop.
 */

/**
 * The earliest such a route answers, in milliseconds.
 *
 * Above the p99 of both paths as measured on the pairing card (11.117 ms known,
 * 7.192 ms unknown), so the ordinary case is flat. A card is fetched once when
 * somebody pastes a link; nothing here is on a hot path, and a prober pays it too.
 */
export const ANSWER_FLOOR_MS = 15;

/**
 * Wait until the floor has passed since `startedAt`, then let the answer go.
 *
 * A DEADLINE AND NOT A DURATION. `setTimeout(15 - elapsed)` truncates its
 * argument to whole milliseconds, so the path that did more work asks for a
 * shorter sleep, loses less to truncation and lands LATER -- which reintroduces
 * exactly the signal the floor removes. Measured: 0.872 ms of it at p50 before
 * this loop, consistent across percentiles, which is systematic rather than
 * noise. Waiting on a deadline and rounding up takes it to the timer's own
 * granularity.
 */
export async function holdUntilFloor(startedAt: bigint, floorMs: number = ANSWER_FLOOR_MS): Promise<void> {
  const deadline = startedAt + BigInt(Math.round(floorMs * 1e6));
  for (;;) {
    const remainingNs = deadline - process.hrtime.bigint();
    if (remainingNs <= 0n) {
      return;
    }
    const remainingMs = Math.max(1, Math.ceil(Number(remainingNs) / 1e6));
    await new Promise<void>((resolve) => setTimeout(resolve, remainingMs));
  }
}
