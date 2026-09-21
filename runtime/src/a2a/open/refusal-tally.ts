/**
 * Counting refused callers WITHOUT paying for a database write per refusal.
 *
 * THE DEFECT THIS EXISTS TO CLOSE. Counting a refusal with an `UPDATE` meant a
 * refusal on a KNOWN token cost one write through the instance's single write
 * slot, and a refusal on an unknown token cost nothing, both ahead of every cap.
 * A suspended open publication is by definition a link that was published, so
 * everybody who ever had it still holds a token that finds the row: every one of
 * their requests bought a write. And the difference between "returned with no
 * write" and "returned after one" is measurable from outside without a fine
 * clock, which tells a caller their token is real. That is the same thing the
 * one-token refusal rule exists to hide, arriving by the back door.
 *
 * So the counter is in memory, coalesced, and flushed on an interval, which is
 * how `transport/grant-budget.ts` already keeps its window. Every refusal now
 * costs the same: one map lookup and one integer, for all six reasons, whether
 * the token named a row or nothing at all.
 *
 * WHAT IS LOST, AND WHY IT IS THE RIGHT TRADE. An unflushed tally does not
 * survive a restart, so an operator can lose up to one flush interval of a
 * COUNTER THEY READ ON A PAGE. The alternative is a write per refused request on
 * a public endpoint, which is a denial-of-service surface rather than a counter.
 * Nothing authorises anything on this number.
 *
 * WHEN IT IS WRITTEN: when somebody asks to see it. `a2a.open.list` flushes
 * before it reads, so the page is true whenever it is looked at and no timer
 * runs for a number nobody is reading. The refusal count is a running total;
 * only the turn and conversation counters are scoped to the allowance window.
 */

import { addA2aOpenPublicationRefusals } from "./store.js";

type Tally = {
  count: number;
  /** The last reason, which is what the page shows beside the count. */
  reason: string;
  atMs: number;
};

/**
 * Module state, deliberately.
 *
 * Not a `Symbol.for` singleton: unlike the agent-entry caches this is not read
 * through two module registries, and a lost tally is a lost counter rather than
 * a wrong authorisation.
 */
const tallies = new Map<string, Tally>();

/**
 * Record one refusal. Synchronous, allocation-free in the common case, and it
 * touches no database.
 *
 * Returns nothing on purpose: a caller that awaited this would reintroduce the
 * timing difference the whole module exists to remove.
 */
export function recordA2aOpenRefusal(params: { publicationId: string; reason: string; atMs: number }): void {
  const existing = tallies.get(params.publicationId);
  if (existing) {
    existing.count += 1;
    existing.reason = params.reason;
    existing.atMs = params.atMs;
    return;
  }
  tallies.set(params.publicationId, { count: 1, reason: params.reason, atMs: params.atMs });
}

/** What has been counted and not yet written, for a page that wants it live. */
export function pendingA2aOpenRefusals(publicationId: string): number {
  return tallies.get(publicationId)?.count ?? 0;
}

/**
 * Write every pending tally to its row and clear it.
 *
 * Takes the entries out of the map BEFORE awaiting, so refusals arriving during
 * the flush are counted against the next one rather than dropped. A row that has
 * gone away takes its tally with it, because the `UPDATE` matches nothing and
 * there is nothing to retry.
 */
export async function flushA2aOpenRefusalTally(): Promise<number> {
  if (tallies.size === 0) {
    return 0;
  }
  const batch = [...tallies.entries()];
  tallies.clear();
  let written = 0;
  for (const [publicationId, tally] of batch) {
    await addA2aOpenPublicationRefusals({
      publicationId,
      count: tally.count,
      reason: tally.reason,
      atMs: tally.atMs,
    });
    written += tally.count;
  }
  return written;
}

/** For a test that wants a known starting point. Production never calls it. */
export function resetA2aOpenRefusalTallyForTests(): void {
  tallies.clear();
}
