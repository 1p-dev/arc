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
 * stopped branch that the stop reached is halted, idle ones included.
 *
 * In arc run 1 on mai (2026-11-10) the stop ended the running worker at once,
 * but the halted manager was idle, so the stop reached nothing of it. Its own
 * timer woke it ten minutes later; nothing told it it had been halted, so it
 * read its stopped worker as stalled, replaced it and finished the cancelled
 * work. Halting a session therefore does two things, whether or not it had a
 * run to stop. It is quieted: the wakes it set are removed
 * (`session-wakes.ts`), the inputs queued for it before the halt are dropped,
 * and the background commands it started are ended (`bash-process-halt.ts`),
 * so nothing it was waiting for arrives after the notice. And it is
 * told, in one entry read at its next model call, who stopped it, and that its
 * own manager is the one who resumes it.
 *
 * The branch is the one the stop walked: the stopped session, unless it is a
 * coding-harness session whose turn a stop leaves, and every session the
 * listing puts below it that the stored links prove is there. A stale row
 * claiming a place in the branch is not halted; neither is anything above.
 *
 * Of that branch, only what the stop reached is halted: a session whose run it
 * stopped, one with such a run below it, and one that had wakes, queued
 * inputs or background commands to end. A session that finished long ago
 * with nothing pending keeps its plain status and hears nothing: arc run 3 on
 * mai halted seven such sessions of an earlier run, which then read "halted"
 * in the tree for good.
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
  /**
   * Mark the running background commands the session started
   * (`bash-process-halt.ts`), so no exit during the rest of the halt wakes it;
   * `end` sends their kills and says which really ended. The operator's Stop
   * never comes here.
   */
  markBackgroundCommands: (
    sessionKey: string,
    halt: { haltedAt: number; haltedBy: string },
  ) => { marked: number; end: () => Promise<{ ended: string[]; notEnded: string[] }> };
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
  /** Sessions in the branch the stop did not reach: no run stopped at or below them, nothing pending. */
  left: string[];
  wakesRemoved: number;
  queuedInputsDropped: number;
  /** The background commands the halted sessions had started that it ended. */
  commandsEnded: number;
  /** The process ids of those it could not end, or could not confirm ended. */
  commandsNotEnded: string[];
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
  /** The process ids of the background commands the halt ended for this session. */
  commandsEnded?: readonly string[];
}): string {
  const at = Number.isFinite(params.stoppedAtMs) ? new Date(params.stoppedAtMs).toISOString() : "an unknown time";
  const wakes = `A timer or callback that wakes you does not resume you.${describeCommandsEnded(params.commandsEnded)}`;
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

const MAX_NAMED_COMMANDS = 5;

/**
 * The notice's one clause on the commands the halt ended, so a session told
 * its completion would arrive does not wait for it (review of the
 * background-command halt, finding 6). Process ids are the registry's own
 * slugs, not a model's words.
 */
function describeCommandsEnded(processIds: readonly string[] | undefined): string {
  if (!processIds || processIds.length === 0) {
    return "";
  }
  const named = processIds.slice(0, MAX_NAMED_COMMANDS).join(", ");
  const more = processIds.length > MAX_NAMED_COMMANDS ? ` and ${processIds.length - MAX_NAMED_COMMANDS} more` : "";
  return ` The halt ended your background commands (${named}${more}).`;
}

let defaultLog: TaggedLogger | undefined;

function haltLog(): TaggedLogger {
  defaultLog ??= createTaggedLogger(createSubsystemLogger("agents/branch-halt"), "branch-halt");
  return defaultLog;
}

/**
 * The sessions a stop of `sessionKey` halts, each with its own manager, the
 * stopped one first. With `subtreesHolding`, only the top-level children of
 * `sessionKey` whose subtree holds one of those sessions are halted, each with
 * everything below it: a kill-all stops the runs that were live, and the idle
 * manager above a stopped worker is halted with it, while a helper with
 * nothing stopped below it is left (re-check of the lane F review, finding
 * 1(b)). One read of the branch either way.
 */
function branchSessions(params: {
  sessionKey: string;
  includeSelf: boolean;
  targetManagerKey?: string;
  subtreesHolding?: ReadonlySet<string>;
  listBelow: (sessionKey: string) => Iterable<SessionTreeNode[]>;
  isBelow: (sessionKey: string) => boolean;
}): { managers: Map<string, string | undefined>; listed: SessionTreeNode[] } {
  const listed: SessionTreeNode[] = [];
  for (const page of params.listBelow(params.sessionKey)) {
    for (const node of page) {
      if (params.isBelow(node.key)) {
        listed.push(node);
      }
    }
  }
  const covered = params.subtreesHolding ? coveredSubtrees(params.sessionKey, listed, params.subtreesHolding) : null;
  const managers = new Map<string, string | undefined>();
  if (params.includeSelf) {
    managers.set(params.sessionKey, params.targetManagerKey);
  }
  for (const node of listed) {
    if (node.kind === "acp" || managers.has(node.key) || (covered && !covered.has(node.key))) {
      continue;
    }
    managers.set(node.key, node.parentKey ?? undefined);
  }
  return { managers, listed };
}

/**
 * The sessions the stop reached: each in `stopped`, and every session above
 * one of them up to `rootKey`, by the listing's links. The listing comes
 * nearest level first, and a climb ends at the root, at a session already
 * reached (everything above it was reached with it), or where the chain leaves
 * the listing.
 */
function sessionsReached(
  rootKey: string,
  listed: readonly SessionTreeNode[],
  stopped: ReadonlySet<string>,
): Set<string> {
  const parentOf = new Map(listed.map((node) => [node.key, node.parentKey ?? undefined]));
  const reached = new Set<string>();
  for (const key of stopped) {
    let current: string | undefined = key;
    for (let hops = 0; current !== undefined && !reached.has(current) && hops <= listed.length + 1; hops += 1) {
      reached.add(current);
      if (current === rootKey) {
        break;
      }
      current = parentOf.get(current);
    }
  }
  return reached;
}

/**
 * The listed sessions in the subtree of each top-level child of `rootKey`
 * that holds one of `holding`. The listing comes nearest level first, so a
 * parent is decided before its children.
 */
function coveredSubtrees(
  rootKey: string,
  listed: readonly SessionTreeNode[],
  holding: ReadonlySet<string>,
): Set<string> {
  const parentOf = new Map(listed.map((node) => [node.key, node.parentKey ?? undefined]));
  const tops = new Set<string>();
  for (const key of holding) {
    // Climb to the child of the root; a chain that leaves the listing is no one's.
    let current: string | undefined = key;
    for (let hops = 0; current !== undefined && parentOf.has(current) && hops <= listed.length; hops += 1) {
      const parent = parentOf.get(current);
      if (parent === rootKey) {
        tops.add(current);
        break;
      }
      current = parent;
    }
  }
  const covered = new Set<string>();
  for (const node of listed) {
    const parent = node.parentKey ?? undefined;
    if (tops.has(node.key) || (parent !== undefined && covered.has(parent))) {
      covered.add(node.key);
    }
  }
  return covered;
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
   * The sessions whose live run this stop ended. They, and every session above
   * one of them in the branch, are halted; any other session in the branch only
   * if the halt removed a wake or a queued input of its own.
   */
  stopped: ReadonlySet<string>;
  /**
   * Halt only the top-level children whose subtree holds one of these, each
   * with everything below it: a kill-all passes the sessions whose runs it
   * stopped, so a helper with nothing stopped below it is left (arc lane F
   * review, finding 1), and an idle manager above a stopped worker is halted
   * (its re-check, finding 1(b)).
   */
  subtreesHolding?: ReadonlySet<string>;
  deps: BranchHaltDeps;
}): Promise<BranchHaltResult> {
  const { deps } = params;
  const log = deps.log ?? haltLog();
  const result: BranchHaltResult = {
    halted: [],
    left: [],
    wakesRemoved: 0,
    queuedInputsDropped: 0,
    commandsEnded: 0,
    commandsNotEnded: [],
    failed: [],
  };
  let managers: Map<string, string | undefined>;
  let reached: Set<string>;
  try {
    const branch = branchSessions({
      sessionKey: params.sessionKey,
      includeSelf: params.includeSelf,
      targetManagerKey: params.targetManagerKey,
      subtreesHolding: params.subtreesHolding,
      listBelow: deps.listBelow ?? ((key) => listEverySessionBelow({ sessionKey: key, maxDepth: MAX_SUBTREE_DEPTH })),
      isBelow: (deps.belowCheck ?? ((key) => createSessionAncestryCheck({ ancestorKey: key })))(params.sessionKey),
    });
    managers = branch.managers;
    reached = sessionsReached(params.sessionKey, branch.listed, params.stopped);
  } catch (error) {
    // The branch could not be read: the stopped session itself is still halted.
    log.warn(
      { evt: BRANCH_HALT_EVENTS.sessionFailed, session: params.sessionKey, error: String(error) },
      "the branch below could not be read; only the stopped session is halted",
    );
    managers = new Map(params.includeSelf ? [[params.sessionKey, params.targetManagerKey]] : []);
    reached = new Set(params.stopped);
    result.failed.push(params.sessionKey);
  }
  const nameOf = (key: string) => quoteSessionName(deps.nameOf(key) ?? key);
  const stopper = params.stopperKey ? nameOf(params.stopperKey) : "The operator";
  const halt = { haltedAt: params.stoppedAtMs, haltedBy: params.stopperKey ?? "operator" };
  // Three passes. Every session's commands are marked first, in one pass with
  // no await, so an exit during the halt wakes nothing (review of the
  // background-command halt, finding 4). Then every session is quieted and
  // marked halted before any command is waited on, so a timer due during that
  // wait is already gone (re-check, N2). Then the commands are ended, and the
  // notices, which name them, are written last.
  const none = { ended: [] as string[], notEnded: [] as string[] };
  const commandsFailed = (key: string, error: unknown) => {
    log.warn(
      { evt: BRANCH_HALT_EVENTS.sessionFailed, session: key, root: params.sessionKey, error: String(error) },
      "could not end this session's background commands; the rest of the halt goes on",
    );
    return none;
  };
  const commandsOf = new Map<string, { marked: number; end: () => Promise<typeof none> }>();
  for (const key of managers.keys()) {
    try {
      commandsOf.set(key, deps.markBackgroundCommands(key, halt));
    } catch (error) {
      commandsFailed(key, error);
    }
  }
  const toNotify: Array<[string, string | undefined]> = [];
  for (const [key, managerKey] of managers) {
    // One session that cannot be halted must not leave the rest awake.
    try {
      const quieted = await deps.quiet(key, params.stoppedAtMs);
      result.wakesRemoved += quieted.wakes.length;
      result.queuedInputsDropped += quieted.queuedInputs;
      // A command still running is pending work too: its exit would have woken the session.
      const hadCommands = (commandsOf.get(key)?.marked ?? 0) > 0;
      if (!reached.has(key) && quieted.wakes.length === 0 && quieted.queuedInputs === 0 && !hadCommands) {
        // Finished before the stop, with nothing pending: it keeps its status.
        result.left.push(key);
        continue;
      }
      await deps.markHalted(key, halt);
      toNotify.push([key, managerKey]);
    } catch (error) {
      log.warn(
        { evt: BRANCH_HALT_EVENTS.sessionFailed, session: key, root: params.sessionKey, error: String(error) },
        "could not halt this session; the rest of the branch goes on",
      );
      result.failed.push(key);
    }
  }
  const reports = new Map(
    await Promise.all(
      [...commandsOf].map(
        async ([key, commands]) =>
          [key, await commands.end().catch((error: unknown) => commandsFailed(key, error))] as const,
      ),
    ),
  );
  for (const report of reports.values()) {
    result.commandsEnded += report.ended.length;
    result.commandsNotEnded.push(...report.notEnded);
  }
  for (const [key, managerKey] of toNotify) {
    try {
      const text = buildManagerStopNotice({
        stopper,
        manager: managerKey ? nameOf(managerKey) : undefined,
        managerIsStopper: managerKey !== undefined && managerKey === params.stopperKey,
        stoppedAtMs: params.stoppedAtMs,
        commandsEnded: reports.get(key)?.ended,
      });
      await deps.recordStop({ sessionKey: key, text, idempotencyKey: `manager-stop:${key}:${params.stoppedAtMs}` });
      result.halted.push(key);
    } catch (error) {
      log.warn(
        { evt: BRANCH_HALT_EVENTS.sessionFailed, session: key, root: params.sessionKey, error: String(error) },
        "could not tell this session it was halted; the rest of the branch goes on",
      );
      result.failed.push(key);
    }
  }
  log.info(
    {
      evt: BRANCH_HALT_EVENTS.halted,
      root: params.sessionKey,
      sessions: result.halted.length,
      left: result.left.length,
      wakes: result.wakesRemoved,
      queued: result.queuedInputsDropped,
      commands: result.commandsEnded,
      commandsNotEnded: result.commandsNotEnded.length,
      failed: result.failed.length,
    },
    "a manager's stop halted its branch",
  );
  return result;
}
