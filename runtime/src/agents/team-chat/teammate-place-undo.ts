import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { runArcMoveSerially } from "../../sessions/arc-move-store.js";
import {
  detachedEntry,
  isArcPlaceId,
  readArcPlaceRecord,
  writeArcPlaceRecord,
  type ArcPlaceRecordEntry,
} from "../../sessions/arc-place-log.js";
import { attachArcSession, detachArcSession } from "../../sessions/arc-place-store.js";
import { leadKeyOf } from "../../sessions/session-lineage.js";
import { isSessionAncestor } from "../../sessions/session-subtree.js";
import { followArcMove } from "./teammate-move.js";
import {
  finishBatch,
  followArcDetach,
  type PlaceItemResult,
  type TeammatePlaceResult,
} from "./teammate-place-batch.js";

/**
 * `teammate action=place` with `undo`: put each session of a batch back where
 * it was. A detach's undo attaches each under its old manager, in its old
 * division and role; an attach's undo detaches each again. The caller is the
 * session that placed the batch, or one above it, and each step takes the
 * rules of the place it makes, so an undo can do no more than its caller could.
 * A session that has moved since the batch is left where it is and named.
 */
export async function undoArcPlace(params: {
  callerKey: string;
  placeId: string;
  dryRun: boolean;
  isRunning: (sessionKey: string) => boolean;
  idempotencyKey: string;
}): Promise<TeammatePlaceResult> {
  const { callerKey, placeId, dryRun } = params;
  const record = isArcPlaceId(placeId) ? await readArcPlaceRecord(placeId) : undefined;
  if (!record) {
    return { status: "unknown_place", error: `No place batch has the id ${placeId}.` };
  }
  if (record.undoneBy) {
    return { status: "already_undone", error: `${placeId} was undone already, by ${record.undoneBy}.` };
  }
  if (record.by !== callerKey && !isSessionAncestor({ ancestorKey: callerKey, sessionKey: record.by })) {
    return {
      status: "not_below",
      error: `${placeId} was placed by ${record.by}, which is neither you nor below you, so you cannot undo it.`,
    };
  }
  const results: PlaceItemResult[] = [];
  const entries: ArcPlaceRecordEntry[] = [];
  for (const entry of record.entries) {
    const now = leadKeyOf(loadSessionEntry(entry.sessionKey).entry);
    if (now !== entry.to.manager) {
      results.push({
        sessionKey: entry.sessionKey,
        status: "moved_since",
        error: `It reports to ${now ?? "nobody"} now, not where the batch put it, so it was left there.`,
      });
      continue;
    }
    if (record.mode === "detach") {
      await undoDetach({ ...params, entry, results, entries });
    } else {
      await undoAttach({ ...params, entry, results, entries });
    }
  }
  const answer = await finishBatch({
    mode: "undo",
    recordMode: record.mode === "detach" ? "attach" : "detach",
    callerKey,
    dryRun,
    results,
    entries,
    undoes: placeId,
  });
  if (!dryRun && "placeId" in answer && answer.placeId) {
    await writeArcPlaceRecord({ ...record, undoneBy: answer.placeId });
  }
  return answer;
}

type UndoStep = {
  callerKey: string;
  dryRun: boolean;
  isRunning: (sessionKey: string) => boolean;
  idempotencyKey: string;
  entry: ArcPlaceRecordEntry;
  results: PlaceItemResult[];
  entries: ArcPlaceRecordEntry[];
};

async function undoDetach(step: UndoStep): Promise<void> {
  const { entry } = step;
  const manager = entry.from.manager;
  if (!manager) {
    step.results.push({ sessionKey: entry.sessionKey, status: "not_placeable", error: "The record names no manager." });
    return;
  }
  const attached = await runArcMoveSerially(() =>
    attachArcSession({
      callerKey: step.callerKey,
      sessionKey: entry.sessionKey,
      underKey: manager,
      ...(entry.from.division ? { arcDivision: entry.from.division } : {}),
      ...(entry.from.role ? { role: entry.from.role } : {}),
      undoOfOwnDetach: true,
      dryRun: step.dryRun,
    }),
  );
  if (!attached.ok) {
    step.results.push({ sessionKey: entry.sessionKey, status: attached.status, error: attached.error });
    return;
  }
  const { plan, below } = attached.done;
  step.results.push({
    sessionKey: entry.sessionKey,
    status: step.dryRun ? "would_attach" : "attached",
    below: below.length,
    from: plan.from,
    to: plan.to,
  });
  if (!step.dryRun) {
    step.entries.push({ sessionKey: entry.sessionKey, from: { ...entry.to, role: entry.from.role }, to: plan.to });
    await followArcMove(attached.done, `${step.idempotencyKey}:${entry.sessionKey}`);
  }
}

async function undoAttach(step: UndoStep): Promise<void> {
  const { entry } = step;
  const detached = await runArcMoveSerially(() =>
    detachArcSession({
      callerKey: step.callerKey,
      sessionKey: entry.sessionKey,
      isRunning: step.isRunning,
      dryRun: step.dryRun,
    }),
  );
  if (!detached.ok) {
    step.results.push({ sessionKey: entry.sessionKey, status: detached.status, error: detached.error });
    return;
  }
  if (detached.unchanged || !detached.done) {
    step.results.push({ sessionKey: entry.sessionKey, status: "already_top" });
    return;
  }
  const { plan, below } = detached.done;
  step.results.push({
    sessionKey: entry.sessionKey,
    status: step.dryRun ? "would_detach" : "detached",
    below: below.length,
    from: { manager: plan.from.manager, division: plan.from.division },
    to: { manager: null, division: plan.from.division },
  });
  if (!step.dryRun) {
    step.entries.push(detachedEntry(entry.sessionKey, plan.from));
    followArcDetach(entry.sessionKey, `${step.idempotencyKey}:${entry.sessionKey}`);
  }
}
