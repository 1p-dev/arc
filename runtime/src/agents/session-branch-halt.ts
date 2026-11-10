import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger, type TaggedLogger } from "../logging/tagged-log.js";
import {
  createSessionAncestryCheck,
  listEverySessionBelow,
  MAX_SUBTREE_DEPTH,
  type SessionTreeNode,
} from "../sessions/session-subtree.js";

/**
 * A manager's stop holds: after the runs are stopped, every session in the
 * stopped branch is halted, idle ones included.
 *
 * In arc run 1 on mai (2026-11-10) the stop ended the running worker at once,
 * but the halted manager was idle, so the stop reached nothing of it. Its own
 * timer woke it ten minutes later; nothing told it it had been halted, so it
 * read its stopped worker as stalled, replaced it and finished the cancelled
 * work. Halting a session therefore does two things, whether or not it had a
 * run to stop. It is quieted: the wakes it set are removed
 * (`session-wakes.ts`) and the inputs queued for it before the halt are
 * dropped, so nothing it was waiting for arrives after the notice. And it is
 * told, in one entry read at its next model call, who stopped it, and that its
 * own manager is the one who resumes it.
 *
 * The branch is the one the stop walked: the stopped session, unless it is a
 * coding-harness session whose turn a stop leaves, and every session the
 * listing puts below it that the stored links prove is there. A stale row
 * claiming a place in the branch is not halted; neither is anything above.
 */

export const BRANCH_HALT_EVENTS = {
  halted: "branch-halt",
  sessionFailed: "branch-halt-session-failed",
} as const;

export type SessionQuieted = {
  /** The scheduled wakes removed. */
  wakes: string[];
  /** The inputs queued before the halt that were dropped. */
  queuedInputs: number;
};

export type BranchHaltDeps = {
  /**
   * Record the halt on the session's row, beside its status: when, and the
   * key of the stopper ("operator" for the operator's own kill). The tree,
   * a manager's recovery check and the label takeover read it.
   */
  markHalted: (sessionKey: string, halt: { haltedAt: number; haltedBy: string }) => Promise<void>;
  /** Remove the session's own wakes and drop its inputs queued before `haltedAtMs`. */
  quiet: (sessionKey: string, haltedAtMs: number) => Promise<SessionQuieted>;
  /** Queue the stop notice into a session's transcript, behind its stopped run. */
  recordStop: (params: { sessionKey: string; text: string; idempotencyKey: string }) => Promise<void>;
  /** A session as the halted sessions should read it: its label, if it has one. */
  nameOf: (sessionKey: string) => string | undefined;
  /** Every session below, a page at a time. */
  listBelow?: (sessionKey: string) => Iterable<SessionTreeNode[]>;
  /** Proves sessions below one ancestor by the stored links. */
  belowCheck?: (ancestorKey: string) => (sessionKey: string) => boolean;
  log?: TaggedLogger;
};

export type BranchHaltResult = {
  /** The sessions halted, the stopped one first. */
  halted: string[];
  wakesRemoved: number;
  queuedInputsDropped: number;
  /** Sessions the halt could not finish; each was logged. */
  failed: string[];
};

const MAX_NAME_CHARS = 80;

/**
 * A session's name as the notice quotes it. A label is chosen by a model, so
 * it is written as a quoted string, its control characters and line breaks
 * gone and its length capped: it cannot end the sentence it sits in or start
 * an instruction of its own (arc lane F review, finding 5).
 */
export function quoteSessionName(name: string): string {
  const flat = name
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const capped = flat.length > MAX_NAME_CHARS ? `${flat.slice(0, MAX_NAME_CHARS - 1)}…` : flat;
  return JSON.stringify(capped || "(unnamed)");
}

/**
 * The entry a halted session reads at its next model call. `stopper` stopped
 * the branch; `manager` is the session's own manager, who resumes it (arc lane
 * F review, finding 2: below the first level they differ, and once the manager
 * is resumed it is the one to tell the session to go on). Both are already
 * quoted, or a plain phrase such as "The operator".
 */
export function buildManagerStopNotice(params: {
  stopper: string;
  /** The session's own manager; undefined when the halt could not tell. */
  manager?: string;
  managerIsStopper: boolean;
  stoppedAtMs: number;
}): string {
  const at = Number.isFinite(params.stoppedAtMs) ? new Date(params.stoppedAtMs).toISOString() : "an unknown time";
  const wakes = "A timer or callback that wakes you does not resume you.";
  if (params.managerIsStopper) {
    return (
      `${params.stopper}, your manager, stopped this session and everything below it at ${at}. ` +
      `Do nothing more on the work that was stopped until ${params.stopper} tells you to resume; ` +
      `a message from ${params.stopper} resumes you. ${wakes}`
    );
  }
  const resumer = params.manager ? `your own manager, ${params.manager},` : "your own manager";
  const from = params.manager ?? "your own manager";
  return (
    `${params.stopper}, above you, stopped the branch this session is in at ${at}. ` +
    `Do nothing more on the work that was stopped until ${resumer} tells you to resume; ` +
    `a message from ${from} resumes you. ${wakes}`
  );
}

let defaultLog: TaggedLogger | undefined;

function haltLog(): TaggedLogger {
  defaultLog ??= createTaggedLogger(createSubsystemLogger("agents/branch-halt"), "branch-halt");
  return defaultLog;
}

/**
 * The sessions a stop of `sessionKey` halts, each with its own manager, the
 * stopped one first. With `onlyUnder`, a listed session is halted only when it
 * is one of those or sits below one: the listing comes nearest level first,
 * so a parent is decided before its children.
 */
function branchSessions(params: {
  sessionKey: string;
  includeSelf: boolean;
  targetManagerKey?: string;
  onlyUnder?: ReadonlySet<string>;
  listBelow: (sessionKey: string) => Iterable<SessionTreeNode[]>;
  isBelow: (sessionKey: string) => boolean;
}): Map<string, string | undefined> {
  const managers = new Map<string, string | undefined>();
  if (params.includeSelf) {
    managers.set(params.sessionKey, params.targetManagerKey);
  }
  const covered = new Set<string>();
  for (const page of params.listBelow(params.sessionKey)) {
    for (const node of page) {
      if (!params.isBelow(node.key)) {
        continue;
      }
      if (params.onlyUnder) {
        const parent = node.parentKey ?? undefined;
        if (!params.onlyUnder.has(node.key) && !(parent !== undefined && covered.has(parent))) {
          continue;
        }
        covered.add(node.key);
      }
      if (node.kind === "acp" || managers.has(node.key)) {
        continue;
      }
      managers.set(node.key, node.parentKey ?? undefined);
    }
  }
  return managers;
}

export async function haltSessionBranch(params: {
  /** The session the manager stopped. */
  sessionKey: string;
  /** False when the stopped session is a coding harness, whose turn is left. */
  includeSelf: boolean;
  /** The session that stopped the branch; undefined for the operator's own kill. */
  stopperKey?: string;
  /** The stopped session's own manager (its spawner), when known. */
  targetManagerKey?: string;
  stoppedAtMs: number;
  /**
   * Halt only these sessions and what is below them, out of one read of the
   * branch: a kill-all halts the subtrees of the runs it stopped, not every
   * helper the session ever started (arc lane F review, finding 1).
   */
  onlyUnder?: ReadonlySet<string>;
  deps: BranchHaltDeps;
}): Promise<BranchHaltResult> {
  const { deps } = params;
  const log = deps.log ?? haltLog();
  const result: BranchHaltResult = { halted: [], wakesRemoved: 0, queuedInputsDropped: 0, failed: [] };
  let managers: Map<string, string | undefined>;
  try {
    managers = branchSessions({
      sessionKey: params.sessionKey,
      includeSelf: params.includeSelf,
      targetManagerKey: params.targetManagerKey,
      onlyUnder: params.onlyUnder,
      listBelow: deps.listBelow ?? ((key) => listEverySessionBelow({ sessionKey: key, maxDepth: MAX_SUBTREE_DEPTH })),
      isBelow: (deps.belowCheck ?? ((key) => createSessionAncestryCheck({ ancestorKey: key })))(params.sessionKey),
    });
  } catch (error) {
    // The branch could not be read: the stopped session itself is still halted.
    log.warn(
      { evt: BRANCH_HALT_EVENTS.sessionFailed, session: params.sessionKey, error: String(error) },
      "the branch below could not be read; only the stopped session is halted",
    );
    managers = new Map(params.includeSelf ? [[params.sessionKey, params.targetManagerKey]] : []);
    result.failed.push(params.sessionKey);
  }
  const nameOf = (key: string) => quoteSessionName(deps.nameOf(key) ?? key);
  const stopper = params.stopperKey ? nameOf(params.stopperKey) : "The operator";
  for (const [key, managerKey] of managers) {
    // One session that cannot be halted must not leave the rest awake.
    try {
      await deps.markHalted(key, { haltedAt: params.stoppedAtMs, haltedBy: params.stopperKey ?? "operator" });
      const quieted = await deps.quiet(key, params.stoppedAtMs);
      result.wakesRemoved += quieted.wakes.length;
      result.queuedInputsDropped += quieted.queuedInputs;
      const text = buildManagerStopNotice({
        stopper,
        manager: managerKey ? nameOf(managerKey) : undefined,
        managerIsStopper: managerKey !== undefined && managerKey === params.stopperKey,
        stoppedAtMs: params.stoppedAtMs,
      });
      await deps.recordStop({ sessionKey: key, text, idempotencyKey: `manager-stop:${key}:${params.stoppedAtMs}` });
      result.halted.push(key);
    } catch (error) {
      log.warn(
        { evt: BRANCH_HALT_EVENTS.sessionFailed, session: key, root: params.sessionKey, error: String(error) },
        "could not halt this session; the rest of the branch goes on",
      );
      result.failed.push(key);
    }
  }
  log.info(
    {
      evt: BRANCH_HALT_EVENTS.halted,
      root: params.sessionKey,
      sessions: result.halted.length,
      wakes: result.wakesRemoved,
      queued: result.queuedInputsDropped,
      failed: result.failed.length,
    },
    "a manager's stop halted its branch",
  );
  return result;
}
