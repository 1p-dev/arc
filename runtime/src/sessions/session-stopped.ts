/**
 * What a stopped session says (A-1125-42). A session halted by its lead's or the operator's stop keeps a halt on its
 * row (`haltedAt`) until a message from its lead or the operator starts a turn (`liftsHalt`,
 * `gateway/session-lifecycle-state.ts`). Until then a harness session gets no endpoint key, and its turns are refused.
 * On 25 Nov 2026 Mai's ping to a session she had stopped was answered "accepted", and its turn failed with "no
 * endpoint key could be made ... Try again in a moment", a wait that would never end.
 */

import { leadKeyOf } from "./session-lineage.js";

type HaltFields = {
  haltedAt?: unknown;
  reportsTo?: string | null;
  spawnedBy?: string | null;
  parentSessionKey?: string | null;
};

/** Pure. The halt on a row: when, and the lead whose message lifts it; undefined when the row has none. */
export function sessionStopOf(entry: HaltFields | null | undefined): { haltedAt: number; lead?: string } | undefined {
  if (typeof entry?.haltedAt !== "number") {
    return undefined;
  }
  const lead = leadKeyOf(entry as Parameters<typeof leadKeyOf>[0]) ?? undefined;
  return { haltedAt: entry.haltedAt, ...(lead ? { lead } : {}) };
}

/** Pure. How a stopped session is resumed, in a sentence. */
export function resumeSentence(stop: { lead?: string }): string {
  return stop.lead
    ? `A message from its lead (${stop.lead}) or from the operator resumes it.`
    : "A message from the operator resumes it.";
}
