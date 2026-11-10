import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger, type TaggedLogger } from "../logging/tagged-log.js";
import {
  createSessionAncestryCheck,
  listEverySessionBelow,
  MAX_SUBTREE_DEPTH,
  type SessionTreeNode,
} from "../sessions/session-subtree.js";

/**
 * Stopping a session stops everything below it (arc), of every kind the
 * session store knows.
 *
 * The subagent registry's own cascade (`cascadeKillChildren`) walks registry
 * runs only, so a helper started through the teammate tool, and anything below
 * one, was never reached. This runs that cascade first, unchanged, then sweeps
 * the branch the subtree helper lists, which holds every kind, nearest level
 * first so a manager stops before the sessions it could start again.
 *
 * The listing is the catalogue's, a projection, so each session it names is
 * proved below by the stored links before anything is stopped: a stale row
 * never stops a session outside the branch. A coding-harness (ACP) session is
 * skipped and logged: cancelling a harness turn is not this path's to do.
 *
 * The listing is the WHOLE branch, read a page at a time and swept as it
 * comes, never cut at a cap: a stop must reach a live session however many
 * finished ones are listed ahead of it (re-check probe F).
 */

export const BRANCH_STOP_EVENTS = {
  acpSkipped: "branch-stop-acp-skipped",
  unproven: "branch-stop-unproven",
  listingFailed: "branch-stop-listing-failed",
  nodeFailed: "branch-stop-node-failed",
} as const;

export type BranchStopResult = {
  killed: number;
  labels: string[];
  skippedAcp: string[];
  /** Sessions the sweep tried to stop and could not; each was logged. */
  failed: string[];
};

export type BranchStopDeps = {
  /**
   * The registry's cascade below one session, sharing `seen` (today's walk).
   * `keys` are the sessions it stopped, as against those it passed over
   * because their run had ended.
   */
  stopRegistryBelow: (
    sessionKey: string,
    seen: Set<string>,
  ) => Promise<{ killed: number; labels: string[]; keys: string[] }>;
  /** Stop one session the sweep found; says whether anything was running. */
  stopSession: (node: SessionTreeNode) => Promise<{ killed: boolean; label: string }>;
  /** Every session below, a page at a time, nearest level first. */
  listBelow?: (sessionKey: string) => Iterable<SessionTreeNode[]>;
  /** Proves sessions below one ancestor by the stored links. */
  belowCheck?: (ancestorKey: string) => (sessionKey: string) => boolean;
  log?: TaggedLogger;
};

const defaultListBelow = (sessionKey: string) => listEverySessionBelow({ sessionKey, maxDepth: MAX_SUBTREE_DEPTH });

const defaultBelowCheck = (ancestorKey: string) => createSessionAncestryCheck({ ancestorKey });

let defaultLog: TaggedLogger | undefined;

function branchLog(): TaggedLogger {
  defaultLog ??= createTaggedLogger(createSubsystemLogger("agents/branch-stop"), "branch-stop");
  return defaultLog;
}

/** The one line for a coding-harness session a stop left running, swept or named directly. */
export function logHarnessSkipped(
  fields: { session: string; root: string; state?: string },
  log: TaggedLogger = branchLog(),
): void {
  log.info({ evt: BRANCH_STOP_EVENTS.acpSkipped, ...fields }, "coding-harness session left running");
}

/**
 * Stop everything below `sessionKey`, not the session itself. `seen` holds the
 * keys already reached by the caller and gains every key this one reaches;
 * `stopped` holds the keys actually stopped. A session that was only passed
 * over (its registry run had ended) and is running again is stopped all the
 * same; one already stopped is never stopped twice, across several branches.
 */
export async function stopSessionBranch(params: {
  sessionKey: string;
  seen: Set<string>;
  stopped?: Set<string>;
  deps: BranchStopDeps;
}): Promise<BranchStopResult> {
  const { sessionKey, seen, deps } = params;
  const stoppedKeys = params.stopped ?? new Set<string>();
  const log = deps.log ?? branchLog();
  const result: BranchStopResult = { killed: 0, labels: [], skippedAcp: [], failed: [] };
  const add = (stopped: { killed: number; labels: string[]; keys: string[] }) => {
    result.killed += stopped.killed;
    result.labels.push(...stopped.labels);
    for (const key of stopped.keys) {
      stoppedKeys.add(key);
    }
  };

  try {
    add(await deps.stopRegistryBelow(sessionKey, seen));
  } catch (error) {
    // The registry's own walk failing still leaves the sweep below to run.
    log.warn(
      { evt: BRANCH_STOP_EVENTS.nodeFailed, session: sessionKey, root: sessionKey, error: String(error) },
      "the subagent registry's runs below could not all be stopped; the sweep goes on",
    );
    result.failed.push(sessionKey);
  }

  const isBelow = (deps.belowCheck ?? defaultBelowCheck)(sessionKey);
  // Keys this call has already decided on (stopped, skipped, unproven), so
  // the second read adds only what is new.
  const decided = new Set<string>();
  // Two reads: the sweep is a snapshot, and a session started by one not yet
  // stopped would be missed, so the branch is read again once after a pass
  // that acted (adversarial review of lane A, finding 11).
  for (let pass = 0; pass < 2; pass += 1) {
    let acted = false;
    try {
      for (const page of (deps.listBelow ?? defaultListBelow)(sessionKey)) {
        const pageActed = await sweepPass(page);
        acted = acted || pageActed;
      }
    } catch (error) {
      // What was swept stays stopped; the rest of the listing is lost, and
      // said so. The registry's cascade above has run either way.
      log.warn(
        { evt: BRANCH_STOP_EVENTS.listingFailed, session: sessionKey, error: String(error) },
        "the branch could not be read to its end; what was read was stopped",
      );
      return result;
    }
    if (!acted) {
      break;
    }
  }
  return result;

  async function sweepPass(nodes: SessionTreeNode[]): Promise<boolean> {
    let acted = false;
    for (const node of nodes) {
      if (decided.has(node.key)) {
        continue;
      }
      // Passed over is not stopped: a session the registry's walk reached with
      // its run ended may be on a later turn (adversarial review, finding 3).
      if (stoppedKeys.has(node.key) || (seen.has(node.key) && node.state !== "running")) {
        continue;
      }
      decided.add(node.key);
      // Every node is swept; `||=` would skip the rest once one acted.
      const didAct = await sweepNode(node);
      acted = acted || didAct;
    }
    return acted;
  }

  /**
   * Decide on one listed session; true when something was stopped, its own
   * run or a run below it. Only then can a session have been started while
   * the sweep ran, so only then is the branch read a second time.
   */
  async function sweepNode(node: SessionTreeNode): Promise<boolean> {
    if (!isBelow(node.key)) {
      log.warn(
        { evt: BRANCH_STOP_EVENTS.unproven, session: node.key, root: sessionKey },
        "listed below, but the stored links do not put it there; left running",
      );
      return false;
    }
    seen.add(node.key);
    if (node.kind === "acp") {
      logHarnessSkipped({ session: node.key, root: sessionKey, state: node.state }, log);
      result.skippedAcp.push(node.key);
      // The harness's turn is left; the runs it started are not harness turns
      // (adversarial review, probe E).
      return await stopRegistryRunsBelow(node.key);
    }
    stoppedKeys.add(node.key);
    // One session that cannot be stopped (a locked store, a run that throws on
    // abort) must not leave the rest of the branch running (adversarial
    // review, finding 4): it is logged once, reported, and the sweep goes on.
    try {
      const stopped = await deps.stopSession(node);
      if (stopped.killed) {
        result.killed += 1;
        result.labels.push(stopped.label);
      }
      const below = await deps.stopRegistryBelow(node.key, seen);
      add(below);
      return stopped.killed || below.keys.length > 0;
    } catch (error) {
      log.warn(
        { evt: BRANCH_STOP_EVENTS.nodeFailed, session: node.key, root: sessionKey, error: String(error) },
        "could not stop this session; the rest of the branch goes on",
      );
      result.failed.push(node.key);
      // It may still be running and starting others: read again.
      return true;
    }
  }

  /** The registry's runs below one session, inside the same guard; true when it stopped any. */
  async function stopRegistryRunsBelow(key: string): Promise<boolean> {
    try {
      const below = await deps.stopRegistryBelow(key, seen);
      add(below);
      return below.keys.length > 0;
    } catch (error) {
      log.warn(
        { evt: BRANCH_STOP_EVENTS.nodeFailed, session: key, root: sessionKey, error: String(error) },
        "the runs below this session could not all be stopped; the rest of the branch goes on",
      );
      result.failed.push(key);
      return false;
    }
  }
}
