/**
 * A start whose label a session OUTSIDE the caller's tree holds, in the new
 * session's own store (protocol test 5b, 2026-11-17: an ended session of an
 * earlier chat in the same project held `festival-pack-manager`, and a new
 * arc's start was refused with an error naming a session that did not exist).
 *
 * - Ended there, the holder does not block the label: it gives it up, keeping
 *   `<label> (ended <date> ~<id>)`, in the claim's one write (`label-claim.ts`,
 *   mode `release`), and the start goes on under its starter, taking nothing
 *   else. The result says so (`labelReleased`).
 * - Not ended (running, queued, idle or a coding harness), it keeps the label,
 *   and the refusal names it.
 * - Above the caller, it is the caller's own manager or one of its managers: a
 *   worker never takes its manager's label, so that too is refused, named.
 *
 * Inside the tree it is a take-over (`label-takeover.ts`).
 */
import { randomUUID } from "node:crypto";
import type { SessionEntry } from "../../config/sessions.js";
import { labelWithSuffix, movedLabelSuffix } from "../../sessions/session-label.js";
import { beingHalted, holderEnding, holderHasEnded, holderRunLive } from "./label-holder.js";
import type { LabelTakeoverDeps, LabelTakeoverPlan } from "./label-takeover.js";

/** `<label> (ended <date> ~<id>)`: the label an ended session outside the tree keeps once it gives its own up. */
export function releasedLabel(
  label: string,
  holder: { sessionKey: string; entry: SessionEntry },
  nowMs: number,
): string {
  const ended = new Date(holder.entry.endedAt ?? holder.entry.updatedAt ?? nowMs);
  const date = (Number.isFinite(ended.getTime()) ? ended : new Date(nowMs)).toISOString().slice(0, 10);
  return labelWithSuffix(label, ` (ended ${date} ${movedLabelSuffix(holder.sessionKey, holder.entry.sessionId)})`);
}

/** The plan for a holder of `label` in the new session's store that is not below the caller. */
export function planOutsideTree(params: {
  label: string;
  callerSessionKey: string;
  holder: { sessionKey: string; entry: SessionEntry };
  agentId: string;
  deps: LabelTakeoverDeps;
}): LabelTakeoverPlan {
  const { label, callerSessionKey, holder, deps } = params;
  const holderKey = holder.sessionKey;
  if (deps.isBelow(holderKey, callerSessionKey)) {
    return {
      kind: "refused",
      holderKey,
      message: `label already in use: ${label}. ${holderKey}, a session above you, holds it: a session never takes the label of one above it. Choose another label.`,
    };
  }
  if (deps.isBeingHalted(holderKey)) {
    return { kind: "refused", holderKey, message: beingHalted(label) };
  }
  if (!holderHasEnded(holder.entry, holderRunLive(holder, deps))) {
    return {
      kind: "refused",
      holderKey,
      message: `label already in use: ${label}. ${holderKey} holds it, outside your tree, and has not ended; choose another label.`,
    };
  }
  return {
    kind: "planned",
    mode: "release",
    label,
    holderKey,
    agentId: params.agentId,
    movedTo: releasedLabel(label, holder, deps.now()),
    claimLabel: labelWithSuffix(label, `~new-${randomUUID().slice(0, 8)}`),
    // Not a take-over: the new session goes where any start puts it, and takes no position.
    parentKey: callerSessionKey,
    position: {},
    endedAs: holderEnding(holder.entry),
  };
}
