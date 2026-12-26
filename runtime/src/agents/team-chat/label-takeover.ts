/**
 * Replacing a session in its position (arc lane D; private-repo
 * `1p/plans/arc/PLAN.md`, "Positions" and "Recovery"). A position is a
 * teammate label, and it outlasts the session in it. Labels are unique within
 * an agent's store and an ended session keeps its own, so before this a
 * replacement started under the same label was refused and the position could
 * be filled only once.
 *
 * `teammate` start with `label` takes the label over from its holder when the
 * holder has ended (stopped, failed or timed out, with no live run in it; the
 * sessions below it may still be running, and come under the new holder) and
 * the stored links put it below the caller. A holder below that has not ended
 * keeps its position, and the refusal names it. A holder outside the caller's
 * tree, in the caller's project and sight, is released when it has ended and
 * named when it has not (`label-outside-tree.ts`); one the caller may not
 * reach, or a caller whose reach is narrowed (`agents/subagent-reach.ts`),
 * changes nothing here, and the start is refused by `sessions.create`'s own
 * uniqueness check, naming nobody.
 *
 * Two steps, so the label is never unguarded (review of lane D, finding 6):
 *
 *  - `planLabelTakeover`, before anything is created, decides and moves
 *    nothing. The new session is then created under a claiming label of its
 *    own (`<label>~new-<id>`), its model, pins and title written as for any
 *    start.
 *  - `claimLabelFromHolder` (`label-claim.ts`), the start's last step,
 *    passes the label under the store's lock: the holder gets
 *    `<label>~<short id>` and the new session the label, after checking again
 *    that the holder still holds it and has ended, that the new session is
 *    the one created, and that no other session holds either label. Anything
 *    else refuses, the start's rollback removes the new session, and the
 *    holder never lost its label, so there is nothing to give back. The same
 *    write takes the divisions the position led off the holder, after
 *    checking that the new session was created leading them, so a division
 *    has one lead: never the holder and its replacement, and never neither.
 *    A replacement of another agent takes it over across the two agents'
 *    stores, holding both locks.
 *
 * A store that cannot be read never reads as "label free": a lookup that
 * throws fails the start, and the claim's checks run inside the write.
 */
import { randomUUID } from "node:crypto";
import type { PlayerOneConfig } from "../../config/config.js";
import { findSessionEntriesByLabel, type SessionEntry, updateSessionStoreKeys } from "../../config/sessions.js";
import { resolveGatewaySessionStoreTarget, resolveGatewaySessionStoreTargets } from "../../gateway/session-utils.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { labelWithSuffix, movedLabel } from "../../sessions/session-label.js";
import { leadKeyOf } from "../../sessions/session-lineage.js";
import { isSessionAncestor } from "../../sessions/session-subtree.js";
import { isEmbeddedPiRunActive } from "../pi-embedded-runner/runs.js";
import { isSessionTurnComing } from "../pi-embedded-runner/session-turn-coming.js";
import { isSessionBeingHalted } from "../session-branch-halt.js";
import type { SubagentReach } from "../subagent-reach.js";
import { beingHalted, type HolderEnding, holderEnding, holderRefusal, holderRunLive } from "./label-holder.js";
import { planOutsideTree } from "./label-outside-tree.js";

const log = createSubsystemLogger("agents/team-chat");

export type LabelTakeoverPlan =
  | { kind: "none" }
  /** Refused before anything is created; `holderKey` names the session holding the label, when the caller may see it. */
  | { kind: "refused"; message: string; holderKey?: string }
  | {
      kind: "planned";
      /**
       * `take-over`: the holder is below the caller, and the new session takes
       * its position. `release`: the holder ended outside the caller's tree, and
       * only gives its label up, taking `movedTo`; nothing else passes
       * (`label-outside-tree.ts`).
       */
      mode: "take-over" | "release";
      label: string;
      holderKey: string;
      agentId: string;
      /** The label the holder keeps once the new session has the position. */
      movedTo: string;
      /** The label the new session is created under until it claims the position. */
      claimLabel: string;
      /**
       * The session the replacement is created under: the holder's own manager,
       * by its stored link, so the position stays where it was in the tree and
       * that manager can still pin and stop it (review of lane D, finding 3).
       * It is the starter or below it, since the holder is.
       */
      parentKey: string;
      /** The holder's team, role and the teams it leads (arc): the position keeps them. */
      position: Pick<SessionEntry, "arcTeam" | "role" | "arcTeamsLed">;
      /** How the holder ended, for what the new session is told it took over. */
      endedAs: HolderEnding;
    };

export type PlannedLabelTakeover = Extract<LabelTakeoverPlan, { kind: "planned" }>;

export type LabelTakeoverDeps = {
  findHolders: (
    target: { agentId: string; storePath: string },
    label: string,
  ) => Array<{ sessionKey: string; entry: SessionEntry }>;
  /** Every session holding the label, in every agent's store. */
  findHoldersAnywhere: (cfg: PlayerOneConfig, label: string) => Array<{ sessionKey: string }>;
  isBelow: (ancestorKey: string, sessionKey: string) => boolean;
  isRunActive: (sessionId: string) => boolean;
  /** Whether a turn of the session is on its way to its start, wherever it waits (`session-turn-coming.ts`): live too. */
  isRunQueued: (session: { sessionKey: string; sessionId?: string }) => boolean;
  updateKeys: typeof updateSessionStoreKeys;
  now: () => number;
  /** Whether a halt is still at work on the session (`session-branch-halt.ts`): its wakes are not on its row yet. */
  isBeingHalted: (sessionKey: string) => boolean;
  /**
   * Whether the caller may act on, and be told of, a session outside its tree:
   * in its own project and allowed by its session visibility. Only then is
   * such a holder released or named. Closed unless the start opens it
   * (`runtime-thread.ts`), so nothing reaches another project by default.
   */
  mayReachOutside: (holderKey: string) => Promise<boolean> | boolean;
};

// Every default is read when it is called, never at module load: tests that
// mock `config/sessions.js` or the run registry without these exports import
// this module through the team-chat runtime, and a read at load fails them.
const defaultDeps: LabelTakeoverDeps = {
  findHolders: (target, label) => findSessionEntriesByLabel([target], label),
  findHoldersAnywhere: (cfg, label) => findSessionEntriesByLabel(resolveGatewaySessionStoreTargets(cfg), label),
  isBelow: (ancestorKey, sessionKey) => isSessionAncestor({ ancestorKey, sessionKey }),
  isRunActive: (sessionId) => isEmbeddedPiRunActive(sessionId, { orWaiting: true }),
  isRunQueued: (session) => isSessionTurnComing(session),
  updateKeys: (params) => updateSessionStoreKeys(params),
  now: () => Date.now(),
  isBeingHalted: (sessionKey) => isSessionBeingHalted(sessionKey),
  mayReachOutside: () => false,
};

/**
 * The agent whose session below the caller holds `label`, for a start that
 * gives the label and names no agent: a label is a position (private-repo
 * `1p/plans/arc/sections/02-the-tree.md`, "Positions"), and it is unique only
 * within its agent's store, where `planLabelTakeover` looks. Started as any
 * other agent, the replacement would hold a second copy of the label instead
 * of the position. Undefined when no session below holds it, sessions of two
 * agents do, or the caller's reach is narrowed, so the start goes on as it
 * would. A lookup that throws is not caught, as in `planLabelTakeover`.
 */
export function positionAgentBelow(params: {
  cfg: PlayerOneConfig;
  label: string;
  callerSessionKey: string;
  reach: SubagentReach;
  deps?: Partial<LabelTakeoverDeps>;
}): string | undefined {
  if (params.reach !== "descendants" || !params.callerSessionKey) {
    return undefined;
  }
  const deps: LabelTakeoverDeps = { ...defaultDeps, ...params.deps };
  const caller = params.callerSessionKey;
  const agents = new Set<string>();
  for (const row of deps.findHoldersAnywhere(params.cfg, params.label)) {
    // The agent the key names, as `planLabelTakeover` reads it: a single shared
    // store reports every row under the default agent.
    if (row.sessionKey !== caller && deps.isBelow(caller, row.sessionKey)) {
      agents.add(resolveAgentIdFromSessionKey(row.sessionKey));
    }
  }
  return agents.size === 1 ? [...agents][0] : undefined;
}

/**
 * The one session below the caller that holds `label` in another agent's
 * store, with its row, or undefined when none does or more than one does. A
 * start that names an agent other than the holder's takes the position over
 * across the two stores (`label-claim.ts`), and makes no second session with
 * the label.
 */
function holderInAnotherStore(
  cfg: PlayerOneConfig,
  label: string,
  callerSessionKey: string,
  deps: LabelTakeoverDeps,
): { sessionKey: string; entry: SessionEntry } | undefined {
  const below = deps
    .findHoldersAnywhere(cfg, label)
    .filter((row) => row.sessionKey !== callerSessionKey && deps.isBelow(callerSessionKey, row.sessionKey));
  if (below.length !== 1) {
    return undefined;
  }
  const key = below[0]?.sessionKey ?? "";
  const store = resolveGatewaySessionStoreTarget({ cfg, key });
  return deps
    .findHolders({ agentId: resolveAgentIdFromSessionKey(store.canonicalKey), storePath: store.storePath }, label)
    .find((row) => row.sessionKey === key);
}

/**
 * Before the new session exists: may its start take `label` from the session
 * that holds it? Moves nothing. A store lookup that throws is not caught: a
 * store that cannot be read never reads as "label free".
 */
export async function planLabelTakeover(params: {
  cfg: PlayerOneConfig;
  label: string;
  /** The key the new session is created under: its store is where the label must be free. */
  newSessionKey: string;
  callerSessionKey: string;
  reach: SubagentReach;
  deps?: Partial<LabelTakeoverDeps>;
}): Promise<LabelTakeoverPlan> {
  const deps: LabelTakeoverDeps = { ...defaultDeps, ...params.deps };
  const { label, callerSessionKey } = params;
  if (params.reach !== "descendants") {
    return { kind: "none" };
  }
  const target = resolveGatewaySessionStoreTarget({ cfg: params.cfg, key: params.newSessionKey });
  const agentId = resolveAgentIdFromSessionKey(target.canonicalKey);
  const holders = deps.findHolders({ agentId, storePath: target.storePath }, label);
  // The position is the label, and a replacement may be another agent (Frank,
  // 2026-11-17): with no session of the new agent holding it, the holder is
  // the one session below the caller that holds it in another agent's store.
  const holder =
    holders.length === 0
      ? holderInAnotherStore(params.cfg, label, callerSessionKey, deps)
      : holders.length === 1
        ? holders[0]
        : undefined;
  if (!holder || holder.sessionKey === callerSessionKey) {
    return { kind: "none" };
  }
  if (!deps.isBelow(callerSessionKey, holder.sessionKey)) {
    // Only a holder in the new session's own store blocks the label: one in
    // another agent's store outside the tree is no clash, labels being unique
    // per store. One the caller may not reach is left to the store's own
    // refusal, which names nobody.
    if (holders.length !== 1 || !(await deps.mayReachOutside(holder.sessionKey))) {
      return { kind: "none" };
    }
    // The position may be below the caller in another agent's store: then
    // releasing this one would leave the label held twice.
    const below = holderInAnotherStore(params.cfg, label, callerSessionKey, deps);
    if (below) {
      return {
        kind: "refused",
        holderKey: below.sessionKey,
        message: `label already in use: ${label}. ${below.sessionKey} holds it below you, and ${holder.sessionKey} holds it in this agent's store outside your tree: start ${resolveAgentIdFromSessionKey(below.sessionKey)} to take that position over, or choose another label.`,
      };
    }
    return planOutsideTree({ label, callerSessionKey, holder, agentId, deps });
  }
  if (deps.isBeingHalted(holder.sessionKey)) {
    return { kind: "refused", message: beingHalted(label), holderKey: holder.sessionKey };
  }
  const runActive = holderRunLive(holder, deps);
  const refused = holderRefusal(label, holder.entry, runActive);
  // A holder that ended with sessions still running below it is replaced like
  // any other: they come under the new holder (Frank, 2026-11-17;
  // `position-reports.ts`).
  if (refused) {
    log.info("label takeover refused: the holder has not ended", {
      evt: "label-takeover-refused",
      caller: callerSessionKey,
      holder: holder.sessionKey,
      reason: "live",
    });
    return { kind: "refused", message: refused, holderKey: holder.sessionKey };
  }
  return {
    kind: "planned",
    mode: "take-over",
    label,
    holderKey: holder.sessionKey,
    agentId,
    movedTo: movedLabel(label, holder.sessionKey, holder.entry.sessionId),
    claimLabel: labelWithSuffix(label, `~new-${randomUUID().slice(0, 8)}`),
    parentKey: leadKeyOf(holder.entry) ?? callerSessionKey,
    position: {
      arcTeam: holder.entry.arcTeam,
      role: holder.entry.role,
      arcTeamsLed: holder.entry.arcTeamsLed,
    },
    endedAs: holderEnding(holder.entry),
  };
}

/** The take-over's deps, the defaults beneath what a caller or test names. */
export function labelTakeoverDeps(overrides?: Partial<LabelTakeoverDeps>): LabelTakeoverDeps {
  return { ...defaultDeps, ...overrides };
}
