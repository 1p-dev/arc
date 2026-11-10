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
 *    label, so there is nothing to give back.
 *
 * A store that cannot be read never reads as "label free": a lookup that
 * throws fails the start, and the claim's checks run inside the write.
 */
import { randomUUID } from "node:crypto";
import type { PlayerOneConfig } from "../../config/config.js";
import { findSessionEntriesByLabel, type SessionEntry, updateSessionStoreKeys } from "../../config/sessions.js";
import { resolveGatewaySessionStoreTarget } from "../../gateway/session-utils.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { SESSION_LABEL_MAX_LENGTH } from "../../sessions/session-label.js";
import { leadKeyOf } from "../../sessions/session-lineage.js";
import { isSessionAncestor, listEverySessionBelow, MAX_SUBTREE_DEPTH } from "../../sessions/session-subtree.js";
import { isEmbeddedPiRunActive } from "../pi-embedded-runner/runs.js";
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
      position: Pick<SessionEntry, "arcTeam" | "arcRole" | "arcTeamsLed">;
    };

export type PlannedLabelTakeover = Extract<LabelTakeoverPlan, { kind: "planned" }>;

export type LabelTakeoverDeps = {
  findHolders: (
    target: { agentId: string; storePath: string },
    label: string,
  ) => Array<{ sessionKey: string; entry: SessionEntry }>;
  isBelow: (ancestorKey: string, sessionKey: string) => boolean;
  isRunActive: (sessionId: string) => boolean;
  /** Whether any session below the holder is running, so its position is still at work. */
  branchHasLiveRun: (holderKey: string) => boolean;
  updateKeys: typeof updateSessionStoreKeys;
};

// Every default is read when it is called, never at module load: tests that
// mock `config/sessions.js` or the run registry without these exports import
// this module through the team-chat runtime, and a read at load fails them.
const defaultDeps: LabelTakeoverDeps = {
  findHolders: (target, label) => findSessionEntriesByLabel([target], label),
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

/** `<label><suffix>`, cut from the label's end when it would pass the label limit. */
function withSuffix(label: string, suffix: string): string {
  return `${label.slice(0, SESSION_LABEL_MAX_LENGTH - suffix.length)}${suffix}`;
}

/** `<label>~<short id>`, the label an ended holder keeps. */
export function movedLabel(label: string, holderKey: string, sessionId?: string): string {
  const id = (sessionId?.trim() || holderKey.split(":").at(-1) || holderKey).replace(/[^0-9A-Za-z-]/g, "").slice(0, 8);
  return withSuffix(label, `~${id || "ended"}`);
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

const branchRunning = (label: string) =>
  `label already in use: ${label}. The session holding it was stopped, but a session below it is still running: stop its branch first (oc_subagents action=kill on ${label}), or choose another label.`;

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
    claimLabel: withSuffix(label, `~new-${randomUUID().slice(0, 8)}`),
    parentKey: leadKeyOf(holder.entry) ?? callerSessionKey,
    position: {
      arcTeam: holder.entry.arcTeam,
      arcRole: holder.entry.arcRole,
      arcTeamsLed: holder.entry.arcTeamsLed,
    },
  };
}

type ClaimOutcome = "moved" | "raced" | "branch-live" | "taken" | "store-error";

const CLAIM_REFUSALS: Record<Exclude<ClaimOutcome, "moved">, (plan: PlannedLabelTakeover) => string> = {
  raced: (plan) =>
    `label already in use: ${plan.label}. The session holding it started again, or changed, while it was being replaced; it keeps its position. Stop it first, or choose another label.`,
  "branch-live": (plan) => branchRunning(plan.label),
  taken: (plan) =>
    `label already in use: ${plan.label}. Another session took it, or holds ${plan.movedTo}, while it was being replaced; choose another label.`,
  "store-error": (plan) =>
    `The label ${plan.label} could not be passed on: the session store could not be read. Nothing was replaced; try again.`,
};

/**
 * The start's last step: the new session takes the label and the holder keeps
 * `movedTo`, in one write under the store's lock, after checking it all again
 * there. Refused, it changes nothing.
 */
export async function claimLabelFromHolder(params: {
  cfg: PlayerOneConfig;
  plan: PlannedLabelTakeover;
  newSessionKey: string;
  deps?: Partial<LabelTakeoverDeps>;
}): Promise<{ ok: true } | { ok: false; message: string }> {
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
        // Read inside the lock, so no write in this store lands between the
        // check and the claim; a read that throws refuses rather than passes.
        const held = (label: string) =>
          deps
            .findHolders({ agentId: plan.agentId, storePath }, label)
            .some((row) => row.sessionKey !== holderTarget.canonicalKey);
        if (held(plan.label) || held(plan.movedTo)) {
          return "taken";
        }
        store[holderTarget.canonicalKey] = { ...holder, label: plan.movedTo };
        store[newTarget.canonicalKey] = { ...fresh, label: plan.label };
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
  });
  return { ok: true };
}
