/**
 * Replacing a session in its position (arc lane D; private-repo
 * `1p/plans/arc/PLAN.md`, "Positions" and "Recovery"). A position is a
 * teammate label, and it outlasts the session in it. Labels are unique within
 * an agent's store and an ended session keeps its own, so before this a
 * replacement started under the same label was refused and the position could
 * be filled only once.
 *
 * `teammate` start with `label` now takes the label over from its holder when
 * the holder has ended (stopped, failed or timed out, with no live run in it
 * or below it) and the stored links put it below the caller: the old
 * session's label moves to `<label>~<short id>`, and the new session is
 * created under the label. A holder that has not ended, one not below the
 * caller, or a caller whose reach is narrowed (`agents/subagent-reach.ts`)
 * changes nothing here, and the start is refused exactly as before, by
 * `sessions.create`'s own uniqueness check.
 *
 * The move is re-checked inside the store's write lock, so a holder that
 * started again since it was found keeps its label and the start is refused.
 * The start's rollback (`runtime-thread.ts`) gives the label back if the new
 * session is not made after all.
 */
import type { PlayerOneConfig } from "../../config/config.js";
import {
  findSessionEntriesByLabel,
  isSessionLabelTaken,
  type SessionEntry,
  updateSessionStoreEntry,
} from "../../config/sessions.js";
import { resolveGatewaySessionStoreTarget } from "../../gateway/session-utils.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { SESSION_LABEL_MAX_LENGTH } from "../../sessions/session-label.js";
import { isSessionAncestor, listEverySessionBelow, MAX_SUBTREE_DEPTH } from "../../sessions/session-subtree.js";
import { isEmbeddedPiRunActive } from "../pi-embedded-runner/runs.js";
import type { SubagentReach } from "../subagent-reach.js";

const log = createSubsystemLogger("agents/team-chat");

export type LabelTakeover =
  | { kind: "none" }
  | { kind: "taken"; holderKey: string; label: string; movedTo: string; restore: () => Promise<void> }
  | { kind: "refused"; message: string };

export type LabelTakeoverDeps = {
  findHolders: (
    target: { agentId: string; storePath: string },
    label: string,
  ) => Array<{
    sessionKey: string;
    storePath: string;
    entry: SessionEntry;
  }>;
  isBelow: (ancestorKey: string, sessionKey: string) => boolean;
  isRunActive: (sessionId: string) => boolean;
  /** Whether any session below the holder is running, so its position is still at work. */
  branchHasLiveRun: (holderKey: string) => boolean;
  updateEntry: typeof updateSessionStoreEntry;
  isLabelTaken: typeof isSessionLabelTaken;
};

const defaultDeps: LabelTakeoverDeps = {
  findHolders: (target, label) => findSessionEntriesByLabel([target], label),
  isBelow: (ancestorKey, sessionKey) => isSessionAncestor({ ancestorKey, sessionKey }),
  isRunActive: isEmbeddedPiRunActive,
  branchHasLiveRun: (holderKey) => {
    for (const page of listEverySessionBelow({ sessionKey: holderKey, maxDepth: MAX_SUBTREE_DEPTH })) {
      if (page.some((node) => node.state === "running")) {
        return true;
      }
    }
    return false;
  },
  updateEntry: updateSessionStoreEntry,
  isLabelTaken: isSessionLabelTaken,
};

/** The stored outcomes that end a session's hold on its position. */
const STOPPED_STATUSES: ReadonlySet<SessionEntry["status"]> = new Set(["killed", "failed", "timeout"]);

/**
 * Has the session holding a label ended? No live run, and the store says its
 * last run was stopped, failed or timed out, or a stop was recorded on a run
 * the gateway never saw end. NOT a finished turn: every normal turn end writes
 * `done`, and an idle session still holds its position and wakes on the next
 * message (review of lane D, must-fix 1). A coding-harness session keeps its
 * own state outside this store, so it is never taken from.
 */
export function holderHasEnded(entry: SessionEntry, runActive: boolean): boolean {
  if (runActive || entry.acp) {
    return false;
  }
  return entry.abortedLastRun === true || STOPPED_STATUSES.has(entry.status);
}

/** Why a holder below keeps its position, in words that name what to do, or undefined when it has ended. */
function holderRefusal(label: string, entry: SessionEntry, runActive: boolean): string | undefined {
  if (holderHasEnded(entry, runActive)) {
    return undefined;
  }
  if (entry.acp) {
    return `label already in use: ${label}. A coding-harness session below you holds it; choose another label.`;
  }
  if (runActive || entry.status === "running") {
    return stillHolding(label);
  }
  return `label already in use: ${label}. The session holding it is below you and is idle, not stopped: it still holds its position and wakes when messaged (teammate action=send). Message it, or choose another label.`;
}

/** `<label>~<short id>`, cut from the label's end when it would pass the label limit. */
export function movedLabel(label: string, holderKey: string, sessionId?: string): string {
  const id = (sessionId?.trim() || holderKey.split(":").at(-1) || holderKey).replace(/[^0-9A-Za-z-]/g, "").slice(0, 8);
  const suffix = `~${id || "ended"}`;
  return `${label.slice(0, SESSION_LABEL_MAX_LENGTH - suffix.length)}${suffix}`;
}

const stillHolding = (label: string) =>
  `label already in use: ${label}. The session holding it is below you and has not ended: stop it first (oc_subagents action=kill), or choose another label.`;

export async function takeOverEndedLabel(params: {
  cfg: PlayerOneConfig;
  label: string;
  /** The key the new session is created under: its store is where the label must be free. */
  newSessionKey: string;
  callerSessionKey: string;
  reach: SubagentReach;
  deps?: Partial<LabelTakeoverDeps>;
}): Promise<LabelTakeover> {
  const deps: LabelTakeoverDeps = { ...defaultDeps, ...params.deps };
  const { label, callerSessionKey } = params;
  if (params.reach !== "descendants") {
    return { kind: "none" };
  }
  const target = resolveGatewaySessionStoreTarget({ cfg: params.cfg, key: params.newSessionKey });
  const holders = deps.findHolders(
    { agentId: resolveAgentIdFromSessionKey(target.canonicalKey), storePath: target.storePath },
    label,
  );
  const holder = holders.length === 1 ? holders[0] : undefined;
  if (!holder || holder.sessionKey === callerSessionKey || !deps.isBelow(callerSessionKey, holder.sessionKey)) {
    return { kind: "none" };
  }
  const { sessionKey: holderKey, storePath } = holder;
  const runActive = (entry: SessionEntry) => Boolean(entry.sessionId && deps.isRunActive(entry.sessionId));
  const ended = (entry: SessionEntry) => holderHasEnded(entry, runActive(entry));
  const refused = holderRefusal(label, holder.entry, runActive(holder.entry));
  const branchLive = !refused && deps.branchHasLiveRun(holderKey);
  if (refused || branchLive) {
    log.info("label takeover refused: the holder has not ended", {
      evt: "label-takeover-refused",
      caller: callerSessionKey,
      holder: holderKey,
      reason: refused ? "live" : "branch-live",
    });
    return {
      kind: "refused",
      message:
        refused ??
        `label already in use: ${label}. The session holding it was stopped, but a session below it is still running: stop its branch first (oc_subagents action=kill on ${label}), or choose another label.`,
    };
  }
  const movedTo = movedLabel(label, holderKey, holder.entry.sessionId);
  // Set inside the update below; asserted wide so the checker does not narrow
  // it to its first value across the closure.
  let outcome = "gone" as "moved" | "raced" | "taken" | "gone";
  // Inside the store's lock, against the row as it is now: a holder that
  // started again, or was relabelled, since it was found is left alone.
  await deps.updateEntry({
    storePath,
    sessionKey: holderKey,
    update: async (current) => {
      if (current.label !== label || !ended(current)) {
        outcome = "raced";
        return null;
      }
      if (deps.isLabelTaken(storePath, movedTo, holderKey)) {
        outcome = "taken";
        return null;
      }
      outcome = "moved";
      return { label: movedTo };
    },
  });
  if (outcome === "gone") {
    return { kind: "none" };
  }
  if (outcome !== "moved") {
    log.info("label takeover refused: the holder changed while it was replaced", {
      evt: "label-takeover-refused",
      caller: callerSessionKey,
      holder: holderKey,
      reason: outcome,
    });
    return {
      kind: "refused",
      message:
        outcome === "raced"
          ? `label already in use: ${label}. The session holding it started again while it was being replaced; stop it first, or choose another label.`
          : `label already in use: ${label}. Its holder could not be moved aside to ${movedTo}, which another session holds; choose another label.`,
    };
  }
  log.info("label taken over from an ended session", {
    evt: "label-takeover",
    caller: callerSessionKey,
    holder: holderKey,
    newSession: params.newSessionKey,
  });
  // Never throws: it runs inside a rollback whose own error is what the caller needs.
  const restore = async () => {
    let restored = false as boolean;
    try {
      await deps.updateEntry({
        storePath,
        sessionKey: holderKey,
        update: async (current) => {
          if (current.label !== movedTo || deps.isLabelTaken(storePath, label, holderKey)) {
            return null;
          }
          restored = true;
          return { label };
        },
      });
    } catch {
      restored = false;
    }
    log.info(
      restored ? "label given back after a start that failed" : "label not given back after a start that failed",
      {
        evt: restored ? "label-takeover-restored" : "label-takeover-restore-failed",
        holder: holderKey,
        newSession: params.newSessionKey,
      },
    );
  };
  return { kind: "taken", holderKey, label, movedTo, restore };
}
