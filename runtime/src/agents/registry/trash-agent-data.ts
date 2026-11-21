/**
 * Moving a deleted agent's data out of the way -- the ONE implementation, used
 * by the `agents.delete` RPC, the `1p agents delete` CLI command and the
 * shared teardown core.
 *
 * Every destination is `<state>/.trash`, resolved through the canon resolver,
 * because that is the only directory an operator on any instance can be told to
 * look in. The three callers used to disagree: the RPC and the CLI reached for
 * the desktop `trash` binary and fell back to `os.homedir()/.Trash`, which is
 * not the state dir on a deployed instance and is not where anyone looks, so a
 * delete read as "the workspace is gone and nothing was trashed".
 *
 * A move, never a recursive remove: the point of a trash is that the operator
 * can fetch it back.
 */

import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as nodePath from "path";
import { playerOneStatePath, isSamePath, isWithin } from "../../canon/paths.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { copyPinnedTree } from "../../workspaces/pinned-copy.js";
import { removeTreeAt, withPinnedFolder } from "../../workspaces/pinned-tree.js";

const log = createSubsystemLogger("agent-trash");

/** The anti-resurrection marker the registration transaction writes. */
export const AGENT_DELETION_TOMBSTONE_BASENAME = ".deleted";

export interface TrashedAgentData {
  /** `<state>/.trash`. */
  trashBase: string;
  /** Destinations, in the order they were made. */
  moved: string[];
  /** Sources that could not be moved, each with why, for the caller's note. */
  failed: Array<{ path: string; error: string }>;
}

type Rename = (from: string, to: string) => Promise<void>;

/**
 * Move one path into the trash: a rename, or across filesystems a copy and a
 * remove. The 0.3.245 shakedown deleted an agent whose workspace sat on
 * another mount (`/app/...` against a state dir on the tenant's volume): the
 * rename failed with EXDEV, the failure was swallowed, and the RPC reported a
 * clean delete over a workspace still standing. A copy that fails leaves no
 * half-copied directory in the trash to be mistaken for the whole. Both halves
 * walk held folders (#152): the agent may still be writing its workspace, and a
 * folder it swaps for a link mid-walk is never followed.
 */
async function moveInto(from: string, to: string, rename: Rename = fs.rename): Promise<void> {
  try {
    await rename(from, to);
    return;
  } catch (error) {
    if ((error as { code?: string }).code !== "EXDEV") {
      throw error;
    }
  }
  await withPinnedFolder(nodePath.dirname(from), (source) =>
    withPinnedFolder(nodePath.dirname(to), (trash) =>
      copyPinnedTree({ pin: source, name: nodePath.basename(from) }, { pin: trash, segments: [nodePath.basename(to)] }),
    ),
  );
  await removeTreeAt(from, nodePath.dirname(from));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const __testing = { moveInto };

/** A timestamped destination inside the trash that is free before we rename onto it. */
async function reserve(trashBase: string, label: string): Promise<string> {
  const destination = nodePath.join(trashBase, label);
  try {
    await fs.access(destination);
  } catch {
    return destination;
  }
  return `${destination}-${randomUUID().slice(0, 8)}`;
}

async function exists(pathname: string): Promise<boolean> {
  try {
    await fs.access(pathname);
    return true;
  } catch {
    return false;
  }
}

/**
 * Move an agent's data into `<state>/.trash`.
 *
 * - The workspace moves whole, as `ws-<agentId>-<ts>`, unless it is the
 *   directory that CONTAINS the agent's state (a hand-configured layout), in
 *   which case moving it would take the state dir with it.
 * - The agent's state directory `<state>/agents/<agentId>` moves ENTRY BY
 *   ENTRY into `agent-<agentId>-<ts>/`, so the deletion tombstone never leaves
 *   its path: `writeAgentEntryFileIfChanged` reads it to refuse re-creating an
 *   agent from a config composed before the deletion, and a tombstone in the
 *   trash is a tombstone that stops working.
 * - `extraDirs` are agent-owned directories outside the state dir (a
 *   configured `agentDir`, the session transcripts) and move whole. One that
 *   already sits inside the workspace or the state dir is skipped: it has
 *   moved with its parent.
 */
export async function trashAgentData(params: {
  agentId: string;
  workspaceDir?: string;
  extraDirs?: readonly (string | undefined)[];
}): Promise<TrashedAgentData> {
  const { agentId } = params;
  const trashBase = playerOneStatePath(".trash");
  await fs.mkdir(trashBase, { recursive: true });
  const ts = Date.now();
  const moved: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];
  const agentStateDir = playerOneStatePath("agents", agentId);
  const recordFailure = (from: string, error: unknown): void => {
    const why = describe(error);
    failed.push({ path: from, error: why });
    log.warn(`could not move ${from} into ${trashBase} for agent ${agentId}: ${why}`);
  };

  const moveWhole = async (from: string, label: string): Promise<void> => {
    if (!(await exists(from))) {
      return;
    }
    const destination = await reserve(trashBase, label);
    try {
      await moveInto(from, destination);
      moved.push(destination);
    } catch (error) {
      recordFailure(from, error);
    }
  };

  const workspaceDir = params.workspaceDir?.trim();
  let workspaceMoved = false;
  if (workspaceDir) {
    let workspaceContainsAgentState = false;
    try {
      const [workspaceReal, agentStateReal] = await Promise.all([
        fs.realpath(workspaceDir),
        fs.realpath(agentStateDir),
      ]);
      workspaceContainsAgentState = isWithin(workspaceReal, agentStateReal);
    } catch {
      // Both sides are resolver-derived but by DIFFERENT routes (the workspaces
      // root vs the state dir), so they can disagree in spelling for one
      // directory. Raw, the fallback then moved the workspace that CONTAINS the
      // agent state into the trash.
      workspaceContainsAgentState = isSamePath(workspaceDir, agentStateDir);
    }
    if (!workspaceContainsAgentState) {
      await moveWhole(workspaceDir, `ws-${agentId}-${ts}`);
      workspaceMoved = true;
    }
  }

  const agentTrashDir = await reserve(trashBase, `agent-${agentId}-${ts}`);
  const stateEntries = await fs.readdir(agentStateDir, { withFileTypes: true }).catch(() => []);
  for (const entry of stateEntries) {
    if (entry.name === AGENT_DELETION_TOMBSTONE_BASENAME) {
      continue;
    }
    const from = nodePath.join(agentStateDir, entry.name);
    const to = nodePath.join(agentTrashDir, entry.name);
    try {
      await fs.mkdir(agentTrashDir, { recursive: true });
      await moveInto(from, to);
      moved.push(to);
    } catch (error) {
      recordFailure(from, error);
    }
  }

  for (const extra of params.extraDirs ?? []) {
    const dir = extra?.trim();
    if (!dir) {
      continue;
    }
    if (isSamePath(dir, agentStateDir) || isWithin(agentStateDir, dir)) {
      continue;
    }
    if (workspaceDir && workspaceMoved && (isSamePath(dir, workspaceDir) || isWithin(workspaceDir, dir))) {
      continue;
    }
    await moveWhole(dir, `${nodePath.basename(dir)}-${ts}`);
  }

  return { trashBase, moved, failed };
}
