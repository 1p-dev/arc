/**
 * Which runs already hold their model-fallback entry (#70).
 *
 * Two writers can record that a run fell back: the embedded runner, when it
 * opens a fallback candidate (`fallback-continuation.ts`), and the gateway at
 * the run's "fallback" lifecycle event (`gateway/server-chat.ts`), which also
 * covers a run the runner wrote nothing for, such as a fallback onto a CLI
 * backend. The gateway used to tell the two apart by looking for its own
 * idempotency key in the transcript's last megabyte, which missed whenever the
 * client run id differed from the agent run id (a voice turn) or the run wrote
 * more than that window after the runner's entry, and the run got two entries.
 *
 * This is the in-memory answer, keyed by the agent run id both writers share.
 * It cannot live on the run's `AgentRunContext`: the gateway clears that at the
 * run's lifecycle "end", which arrives before the "fallback" event does.
 *
 * Nothing reads a run's record after its "fallback" event, and a run that
 * fails has none, so the ledger keeps the most recent runs only. Held on a
 * global symbol so a second evaluation of this module in the plugin loader's
 * graph shares the one set.
 */

import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";

/** Far more runs than one gateway falls back on at once. */
const MAX_REMEMBERED_RUNS = 512;

const runsWithEntry = resolveGlobalSingleton(
  Symbol.for("player-one.agents.fallback-entry-ledger.v1"),
  () => new Set<string>(),
);

/** Note that this run's transcript holds its model-fallback entry. */
export function noteRunFallbackEntry(runId: string): void {
  const key = runId.trim();
  if (!key) {
    return;
  }
  runsWithEntry.delete(key);
  runsWithEntry.add(key);
  while (runsWithEntry.size > MAX_REMEMBERED_RUNS) {
    const oldest = runsWithEntry.values().next().value;
    if (oldest === undefined) {
      break;
    }
    runsWithEntry.delete(oldest);
  }
}

/** Has this run already recorded its model-fallback entry? */
export function runHasFallbackEntry(runId: string): boolean {
  return runsWithEntry.has(runId.trim());
}

export function resetFallbackEntryLedgerForTest(): void {
  runsWithEntry.clear();
}
