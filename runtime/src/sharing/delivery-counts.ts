/**
 * How owed calls to another instance came out, counted for the sweep's line:
 * roster pushes, refusals and leaves, each as reached, missed or given up,
 * never as delivered for having been tried (the second live journey, O3, read
 * a push answered 500 as a member reached; the Opus review of the live fixes,
 * R3, found a closed share's push answered `share_ended` counted missed, and
 * refusals and leaves counted by attempt).
 */

/**
 * One owed call: the peer took it, it is still owed and tried again later, or
 * it is owed no more without the peer having taken it (its time or attempts
 * ran out, or a closed share's member answered that the share is closed).
 */
export type ShareDeliveryOutcome = "reached" | "missed" | "given_up";

/** One kind of owed call in one run, counted by how each came out. */
export type ShareDeliveryTally = { reached: number; missed: number; givenUp: number };

/** What one run delivered, per kind of owe. */
export type ShareDeliveryCounts = {
  rosters: ShareDeliveryTally;
  refusals: ShareDeliveryTally;
  leaves: ShareDeliveryTally;
};

const DELIVERY_KINDS = ["rosters", "refusals", "leaves"] as const;

export function emptyShareDeliveryTally(): ShareDeliveryTally {
  return { reached: 0, missed: 0, givenUp: 0 };
}

export function emptyShareDeliveryCounts(): ShareDeliveryCounts {
  return { rosters: emptyShareDeliveryTally(), refusals: emptyShareDeliveryTally(), leaves: emptyShareDeliveryTally() };
}

/** Count one call by its outcome. */
export function tallyShareDelivery(tally: ShareDeliveryTally, outcome: ShareDeliveryOutcome): void {
  if (outcome === "reached") {
    tally.reached += 1;
  } else if (outcome === "missed") {
    tally.missed += 1;
  } else {
    tally.givenUp += 1;
  }
}

/** Add one run's counts into a total. */
export function addShareDeliveryCounts(into: ShareDeliveryCounts, from: ShareDeliveryCounts): void {
  for (const kind of DELIVERY_KINDS) {
    into[kind].reached += from[kind].reached;
    into[kind].missed += from[kind].missed;
    into[kind].givenUp += from[kind].givenUp;
  }
}

/** Every call the counts hold, whatever its outcome. */
export function shareDeliveryCountTotal(counts: ShareDeliveryCounts): number {
  return DELIVERY_KINDS.reduce(
    (total, kind) => total + counts[kind].reached + counts[kind].missed + counts[kind].givenUp,
    0,
  );
}

/** The counts as log fields, every one always present: `rosters_reached=N rosters_missed=N rosters_given_up=N …`. */
export function shareDeliveryCountFields(counts: ShareDeliveryCounts): string {
  return DELIVERY_KINDS.map(
    (kind) =>
      `${kind}_reached=${counts[kind].reached} ${kind}_missed=${counts[kind].missed} ${kind}_given_up=${counts[kind].givenUp}`,
  ).join(" ");
}
