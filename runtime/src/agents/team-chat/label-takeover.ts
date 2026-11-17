/**
 * Replacing a session in its position (arc lane D; private-repo
 * `1p/plans/arc/PLAN.md`, "Positions" and "Recovery"). A position is a
 * teammate label, and it outlasts the session in it. Labels are unique within
 * an agent's store and an ended session keeps its own, so before this a
 * replacement started under the same label was refused and the position could
 * be filled only once.
 *
 * `teammate` start with `label` takes the label over from its holder when the
 * holder has ended (stopped, failed or timed out, with no live run in it or
 * below it) and the stored links put it below the caller. A holder that has
 * not ended, one not below the caller, or a caller whose reach is narrowed
 * (`agents/subagent-reach.ts`) changes nothing here, and the start is refused
 * exactly as before, by `sessions.create`'s own uniqueness check.
 *
 * Two steps, so the label is never unguarded (review of lane D, finding 6):
 *
 *  - `planLabelTakeover`, before anything is created, decides and moves
 *    nothing. The new session is then created under a claiming label of its
 *    own (`<label>~new-<id>`), its model, pins and title written as for any
 *    start.
 *  - `claimLabelFromHolder`, the start's last step, passes the label in one
 *    store write under the store's lock: the holder gets `<label>~<short id>`
 *    and the new session the label, after checking again that the holder
 *    still holds it and has ended, that the new session is the one created,
 *    and that no other session holds either label. Anything else refuses, the
 *    start's rollback removes the new session, and the holder never lost its
 *    label, so there is nothing to give back. The same write takes the divisions
 *    the position led off the holder, after checking that the new session was
 *    created leading them, so a division has one lead: never the holder and its
 *    replacement, and never neither.
 *
 * A store that cannot be read never reads as "label free": a lookup that
 * throws fails the start, and the claim's checks run inside the write.
 */
import { randomUUID } from "node:crypto";
import type { PlayerOneConfig } from "../../config/config.js";
import { findSessionEntriesByLabel, type SessionEntry, updateSessionStoreKeys } from "../../config/sessions.js";
import { resolveGatewaySessionStoreTarget, resolveGatewaySessionStoreTargets } from "../../gateway/session-utils.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { labelWithSuffix, movedLabel } from "../../sessions/session-label.js";
import { leadKeyOf } from "../../sessions/session-lineage.js";
import { isSessionAncestor, listEverySessionBelow, MAX_SUBTREE_DEPTH } from "../../sessions/session-subtree.js";
import { takeOpenTodos } from "../../sessions/todos.js";
import { isEmbeddedPiRunActive } from "../pi-embedded-runner/runs.js";
import { isSessionBeingHalted } from "../session-branch-halt.js";
import type { HaltedWake } from "../session-wakes.js";
import type { SubagentReach } from "../subagent-reach.js";

const log = createSubsystemLogger("agents/team-chat");

export type LabelTakeoverPlan =
  | { kind: "none" }
  | { kind: "refused"; message: string }
  | {
      kind: "planned";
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

/** How a holder's hold on its position ended. */
export type HolderEnding = "halted" | "stopped" | "failed" | "timed out";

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
  /** Whether any session below the holder is running, so its position is still at work. */
  branchHasLiveRun: (holderKey: string) => boolean;
  updateKeys: typeof updateSessionStoreKeys;
  now: () => number;
  /** Whether a halt is still at work on the session (`session-branch-halt.ts`): its wakes are not on its row yet. */
  isBeingHalted: (sessionKey: string) => boolean;
};

// Every default is read when it is called, never at module load: tests that
// mock `config/sessions.js` or the run registry without these exports import
// this module through the team-chat runtime, and a read at load fails them.
const defaultDeps: LabelTakeoverDeps = {
  findHolders: (target, label) => findSessionEntriesByLabel([target], label),
  findHoldersAnywhere: (cfg, label) => findSessionEntriesByLabel(resolveGatewaySessionStoreTargets(cfg), label),
  isBelow: (ancestorKey, sessionKey) => isSessionAncestor({ ancestorKey, sessionKey }),
  isRunActive: (sessionId) => isEmbeddedPiRunActive(sessionId),
  branchHasLiveRun: (holderKey) => {
    for (const page of listEverySessionBelow({ sessionKey: holderKey, maxDepth: MAX_SUBTREE_DEPTH })) {
      if (page.some((node) => node.state === "running")) {
        return true;
      }
    }
    return false;
  },
  updateKeys: (params) => updateSessionStoreKeys(params),
  now: () => Date.now(),
  isBeingHalted: (sessionKey) => isSessionBeingHalted(sessionKey),
};

/** The stored outcomes that end a session's hold on its position. */
const STOPPED_STATUSES: ReadonlySet<SessionEntry["status"]> = new Set(["killed", "failed", "timeout"]);

/**
 * Has the session holding a label ended? No live run, and the store says its
 * last run was stopped, failed or timed out, a stop was recorded on a run the
 * gateway never saw end, or a manager's stop halted it, idle or not (arc lane
 * F: a halt is recorded beside the status, which stays `done` for a session
 * that was idle). NOT a finished turn: every normal turn end writes `done`,
 * and an idle session still holds its position and wakes on the next message
 * (review of lane D, must-fix 1). A coding-harness session keeps its own state
 * outside this store, so it is never taken from.
 */
export function holderHasEnded(entry: SessionEntry, runActive: boolean): boolean {
  if (runActive || entry.acp) {
    return false;
  }
  return entry.abortedLastRun === true || STOPPED_STATUSES.has(entry.status) || typeof entry.haltedAt === "number";
}

/** How an ended holder ended: a manager's halt first, since it is recorded beside the status. */
function holderEnding(entry: SessionEntry): HolderEnding {
  if (typeof entry.haltedAt === "number") {
    return "halted";
  }
  return entry.status === "failed" ? "failed" : entry.status === "timeout" ? "timed out" : "stopped";
}

const stillRunning = (label: string) =>
  `label already in use: ${label}. The session holding it is below you and still running: stop it first (oc_subagents action=kill), or choose another label.`;

/** Why a holder below keeps its position, in words that name what to do, or undefined when it has ended. */
function holderRefusal(label: string, entry: SessionEntry, runActive: boolean): string | undefined {
  if (holderHasEnded(entry, runActive)) {
    return undefined;
  }
  if (entry.acp) {
    return `label already in use: ${label}. A coding-harness session below you holds it; choose another label.`;
  }
  if (runActive || entry.status === "running") {
    return stillRunning(label);
  }
  return `label already in use: ${label}. The session holding it is below you and is idle, not stopped: it still holds its position and wakes when messaged (teammate action=send). Message it, or choose another label.`;
}

const beingHalted = (label: string) =>
  `label already in use: ${label}. The session holding it is being halted right now; start its replacement again in a moment.`;

const branchRunning = (label: string) =>
  `label already in use: ${label}. The session holding it was stopped, but a session below it is still running: stop its branch first (oc_subagents action=kill on ${label}), or choose another label.`;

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
  const holder = holders.length === 1 ? holders[0] : undefined;
  if (!holder || holder.sessionKey === callerSessionKey || !deps.isBelow(callerSessionKey, holder.sessionKey)) {
    return { kind: "none" };
  }
  if (deps.isBeingHalted(holder.sessionKey)) {
    return { kind: "refused", message: beingHalted(label) };
  }
  const runActive = Boolean(holder.entry.sessionId && deps.isRunActive(holder.entry.sessionId));
  const refused = holderRefusal(label, holder.entry, runActive);
  const branchLive = !refused && deps.branchHasLiveRun(holder.sessionKey);
  if (refused || branchLive) {
    log.info("label takeover refused: the holder has not ended", {
      evt: "label-takeover-refused",
      caller: callerSessionKey,
      holder: holder.sessionKey,
      reason: refused ? "live" : "branch-live",
    });
    return { kind: "refused", message: refused ?? branchRunning(label) };
  }
  return {
    kind: "planned",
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

type ClaimOutcome = "moved" | "raced" | "branch-live" | "taken" | "halting" | "store-error";

/**
 * The holder's row once the position has passed on: its label moved, and no
 * division led, since the new session was created leading them (`position`).
 * Its team and role stay, as a member of the division it once led.
 */
function holderAfterTakeover(holder: SessionEntry, movedTo: string): SessionEntry {
  const { arcTeamsLed: _led, ...rest } = holder;
  return { ...rest, label: movedTo };
}

/**
 * What the claim passed on beside the label: how many open todo items moved,
 * and the wakes the holder's halt removed, taken off its row to be set again
 * for the new session (`position-takeover.ts`).
 */
export type LabelClaimed = { ok: true; todos: number; wakes: HaltedWake[] };

const CLAIM_REFUSALS: Record<Exclude<ClaimOutcome, "moved">, (plan: PlannedLabelTakeover) => string> = {
  raced: (plan) =>
    `label already in use: ${plan.label}. The session holding it started again, or changed, while it was being replaced; it keeps its position. Stop it first, or choose another label.`,
  "branch-live": (plan) => branchRunning(plan.label),
  halting: (plan) => beingHalted(plan.label),
  taken: (plan) =>
    `label already in use: ${plan.label}. Another session took it, or holds ${plan.movedTo}, while it was being replaced; choose another label.`,
  "store-error": (plan) =>
    `The label ${plan.label} could not be passed on: the session store could not be read. Nothing was replaced; try again.`,
};

/**
 * The start's last step: the new session takes the label and the holder keeps
 * `movedTo`, and stops leading the divisions the new session leads, in one
 * write under the store's lock, after checking it all again there. The
 * holder's open todo items move with the label in the same write (Frank,
 * 2026-11-17: what waits on a position is on its holder's todo list), and the
 * record of the wakes its halt removed is taken off its row, so two
 * starts racing for one label move them once. Refused, it changes nothing.
 */
export async function claimLabelFromHolder(params: {
  cfg: PlayerOneConfig;
  plan: PlannedLabelTakeover;
  newSessionKey: string;
  deps?: Partial<LabelTakeoverDeps>;
}): Promise<LabelClaimed | { ok: false; message: string }> {
  const deps: LabelTakeoverDeps = { ...defaultDeps, ...params.deps };
  const { plan } = params;
  const holderTarget = resolveGatewaySessionStoreTarget({ cfg: params.cfg, key: plan.holderKey });
  const newTarget = resolveGatewaySessionStoreTarget({ cfg: params.cfg, key: params.newSessionKey });
  const refuse = (outcome: Exclude<ClaimOutcome, "moved">, error?: unknown) => {
    log.info("label takeover refused when the label was claimed", {
      evt: "label-takeover-refused",
      holder: plan.holderKey,
      newSession: params.newSessionKey,
      reason: outcome,
      ...(error === undefined ? {} : { error: formatErrorMessage(error) }),
    });
    return { ok: false as const, message: CLAIM_REFUSALS[outcome](plan) };
  };
  if (holderTarget.storePath !== newTarget.storePath) {
    return refuse("raced");
  }
  const storePath = holderTarget.storePath;
  let outcome: ClaimOutcome;
  let todos = 0;
  let wakes: HaltedWake[] = [];
  try {
    if (deps.branchHasLiveRun(plan.holderKey)) {
      return refuse("branch-live");
    }
    outcome = await deps.updateKeys({
      storePath,
      caller: "team-chat:label-takeover",
      sessionKeys: [...new Set([...holderTarget.storeKeys, ...newTarget.storeKeys])],
      mutate: (store): ClaimOutcome => {
        const holder = store[holderTarget.canonicalKey];
        const fresh = store[newTarget.canonicalKey];
        const runActive = Boolean(holder?.sessionId && deps.isRunActive(holder.sessionId));
        if (!holder || holder.label !== plan.label || !holderHasEnded(holder, runActive)) {
          return "raced";
        }
        if (!fresh || fresh.label !== plan.claimLabel) {
          return "raced";
        }
        if (deps.isBeingHalted(holderTarget.canonicalKey)) {
          return "halting";
        }
        // The divisions the holder stops leading are ones the new session leads:
        // a division is never left with no lead by this write.
        if (holder.arcTeamsLed?.some((team) => !fresh.arcTeamsLed?.includes(team))) {
          return "raced";
        }
        // Read inside the lock, so no write in this store lands between the
        // check and the claim; a read that throws refuses rather than passes.
        const held = (label: string) =>
          deps
            .findHolders({ agentId: plan.agentId, storePath }, label)
            .some((row) => row.sessionKey !== holderTarget.canonicalKey);
        if (held(plan.label) || held(plan.movedTo)) {
          return "taken";
        }
        const open = takeOpenTodos(holder.todos, deps.now());
        todos = open.moved.length;
        const { haltedWakes, ...kept } = holder;
        wakes = haltedWakes ?? [];
        // The rows are written one at a time, in the map's order, so the new
        // one goes first: if the holder's write then fails, the start's
        // rollback removes the new session and the holder still has its label
        // and its items. The other way round, a failure in between would leave
        // the position empty and the items gone with the removed session.
        delete store[holderTarget.canonicalKey];
        store[newTarget.canonicalKey] = { ...fresh, label: plan.label, ...(open.taken ? { todos: open.taken } : {}) };
        store[holderTarget.canonicalKey] = {
          ...holderAfterTakeover(kept, plan.movedTo),
          ...(open.kept ? { todos: open.kept } : {}),
        };
        return "moved";
      },
    });
  } catch (error) {
    return refuse("store-error", error);
  }
  if (outcome !== "moved") {
    return refuse(outcome);
  }
  log.info("label taken over from an ended session", {
    evt: "label-takeover",
    holder: plan.holderKey,
    newSession: params.newSessionKey,
    todos,
    wakes: wakes.length,
  });
  return { ok: true, todos, wakes };
}
