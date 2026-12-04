import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { runArcMoveSerially } from "../../sessions/arc-move-store.js";
import {
  detachedEntry,
  isArcPlaceId,
  readArcPlaceRecord,
  readLatestArcPlaces,
  writeArcPlaceRecord,
  type ArcPlaceRecordEntry,
} from "../../sessions/arc-place-log.js";
import { attachArcSession, detachArcSession } from "../../sessions/arc-place-store.js";
import { leadKeyOf } from "../../sessions/session-lineage.js";
import { isSessionAncestor } from "../../sessions/session-subtree.js";
import { followArcMove } from "./teammate-move.js";
import {
  eachItem,
  finishBatch,
  followArcDetach,
  type PlaceItemResult,
  type TeammatePlaceResult,
  passesInsideOn,
} from "./teammate-place-batch.js";

/**
 * `teammate action=place` with `undo`: put each session of a batch back where
 * it was. A detach's undo attaches each under its old manager, in its old
 * division and role; an attach's undo detaches each again. The caller is the
 * session that placed the batch, or one above it, and each step takes the
 * rules of the place it makes, so an undo can do no more than its caller could.
 * A session that has moved since the batch, or that a later batch placed, is
 * left where it is and named. An undo that leaves some is run again for the
 * rest; one undo of a batch runs at a time.
 */

const undoing = new Set<string>();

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
  if (record.by !== callerKey && !isSessionAncestor({ ancestorKey: callerKey, sessionKey: record.by })) {
    return {
      status: "not_below",
      error: `${placeId} was placed by ${record.by}, which is neither you nor below you, so you cannot undo it.`,
    };
  }
  if (record.undoneBy) {
    return { status: "already_undone", error: `${placeId} was undone already, by ${record.undoneBy}.` };
  }
  if (undoing.has(placeId)) {
    return { status: "busy", error: `${placeId} is being undone now; look at it again once that is done.` };
  }
  undoing.add(placeId);
  try {
    const results: PlaceItemResult[] = [];
    const entries: ArcPlaceRecordEntry[] = [];
    const latestPlaces = await readLatestArcPlaces();
    for (const entry of record.entries) {
      if (record.undone?.[entry.sessionKey]) {
        continue;
      }
      await eachItem(results, entry.sessionKey, async () => {
        const now = leadKeyOf(loadSessionEntry(entry.sessionKey).entry);
        const latest = latestPlaces.get(entry.sessionKey);
        if (now !== entry.to.manager || (latest !== undefined && latest !== placeId && latest !== record.undoneBy)) {
          results.push({
            sessionKey: entry.sessionKey,
            status: "moved_since",
            error: `It reports to ${now ?? "nobody"} now, or another batch placed it since, so it was left where it is.`,
          });
          return;
        }
        const step = { ...params, entry, results, entries };
        await (record.mode === "detach" ? undoDetach(step) : undoAttach(step));
      });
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
      const undone = { ...record.undone };
      for (const entry of entries) {
        undone[entry.sessionKey] = answer.placeId;
      }
      const all = record.entries.every((entry) => undone[entry.sessionKey]);
      await writeArcPlaceRecord({ ...record, undone, ...(all ? { undoneBy: answer.placeId } : {}) });
    }
    return answer;
  } finally {
    undoing.delete(placeId);
  }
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
      passesInsideOn,
      allowCrossProject: true,
      undoOfOwnDetach: true,
      dryRun: step.dryRun,
    }),
  );
  if (!attached.ok) {
    step.results.push({ sessionKey: entry.sessionKey, status: attached.status, error: attached.error });
    return;
  }
  const { plan, below } = attached.done;
  if (!step.dryRun) {
    step.entries.push({ sessionKey: entry.sessionKey, from: { ...entry.to, role: entry.from.role }, to: plan.to });
  }
  step.results.push({
    sessionKey: entry.sessionKey,
    status: step.dryRun ? "would_attach" : "attached",
    below: below.length,
    from: plan.from,
    to: plan.to,
  });
  if (!step.dryRun) {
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
      passesInsideOn,
      dryRun: step.dryRun,
    }),
  );
  if (!detached.ok) {
    step.results.push({ sessionKey: entry.sessionKey, status: detached.status, error: detached.error });
    return;
  }
  const { plan, below } = detached.done;
  if (!step.dryRun) {
    step.entries.push(detachedEntry(entry.sessionKey, plan.from));
  }
  step.results.push({
    sessionKey: entry.sessionKey,
    status: step.dryRun ? "would_detach" : "detached",
    below: below.length,
    from: { manager: plan.from.manager, division: plan.from.division },
    to: { manager: null, division: plan.from.division },
  });
  if (!step.dryRun) {
    followArcDetach(entry.sessionKey, `${step.idempotencyKey}:${entry.sessionKey}`);
  }
}
