import { realpathSync } from "node:fs";
import path from "node:path";
import type { HarnessId } from "../../canon/harnesses/index.js";
import { resolveStateDir } from "../../config/paths.js";
import { removeTreeAt } from "../../workspaces/pinned-tree.js";
import { type HarnessAgentHomeFolder, harnessAgentHomeFolders } from "./agent-home-folders.js";
import { harnessEndpointHome } from "./endpoint-home.js";

/**
 * An agent's own harness homes, deleted with the agent (`agent-record/remove.ts`): for each harness that keeps a home
 * per agent behind Arc's endpoint (Gemini CLI's), the folder on this installation, `<state>/<harness>/arc-endpoint/
 * <folder>`, and the same folder on the paired computer the agent runs on. What the harness keeps there (Gemini CLI's
 * `GEMINI.md` memory, extensions, commands, `.gemini/.env`, its saved sessions) is the agent's; left behind, a new agent
 * made with the id would be handed it (lane T's live check on a test instance, 22 Nov 2026).
 */

export type HarnessAgentHome = { harness: HarnessId; dir: string };

/** The agent's own homes on this installation, whether or not they are there. */
export function harnessAgentHomes(
  agentId: string,
  stateDir: string = resolveStateDir(),
  folders: readonly HarnessAgentHomeFolder[] = harnessAgentHomeFolders(agentId),
): HarnessAgentHome[] {
  return folders.map(({ harness, folder }) => ({
    harness,
    dir: path.join(harnessEndpointHome(harness, stateDir), folder),
  }));
}

/**
 * Deletes the agent's own homes on this installation, each through the held walk (`workspaces/pinned-tree.ts`), proven
 * under the state dir: the harness runs as the gateway's user and can write them, so a folder in them swapped for a
 * link mid-walk is removed as a link and never followed, and a folder on the way that is a link out of the state dir
 * refuses. Answers what it removed; throws when one could not be removed, naming which.
 */
export async function removeHarnessAgentHomes(
  agentId: string,
  stateDir: string = resolveStateDir(),
  folders?: readonly HarnessAgentHomeFolder[],
): Promise<string> {
  const removed: string[] = [];
  const failed: string[] = [];
  let stateReal: string;
  try {
    stateReal = realpathSync(stateDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "no entry";
    }
    throw error;
  }
  for (const home of harnessAgentHomes(agentId, stateDir, folders)) {
    try {
      // Its folder must be the harness's own root of endpoint homes, by real path: being inside the state dir is not
      // enough, since a link there to another folder of the state dir (`agents/`) would lead the delete into it.
      const folderReal = path.join(stateReal, path.relative(stateDir, path.dirname(home.dir)));
      if ((await removeTreeAt(home.dir, stateDir, folderReal)).removed) {
        removed.push(home.harness);
      }
    } catch (error) {
      failed.push(`${home.harness} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  if (failed.length > 0) {
    throw new Error(`not removed: ${failed.join(", ")}${removed.length > 0 ? `; removed: ${removed.join(", ")}` : ""}`);
  }
  return removed.length > 0 ? `removed ${removed.join(", ")}` : "no entry";
}

/** The paired computer an agent runs on, as its harness row and the machines list name it. */
export type AgentComputer = { name: string; nodeId: string };

export type AgentHomesRemovalDeps = {
  /** Deletes the homes on this installation (`removeHarnessAgentHomes`). */
  removeLocal: (agentId: string) => Promise<string>;
  /** The paired computer the agent's harness row names, when it names one Sidekick pairs. */
  computerOf: (agentId: string) => AgentComputer | undefined;
  /** Deletes the homes on that computer through Arc's harness backend; answers the harnesses whose home went. */
  removeOnComputer?: (agentId: string, computer: AgentComputer) => Promise<string[]>;
  /** Override per-agent home folders (for tests). */
  foldersOf?: (agentId: string) => readonly HarnessAgentHomeFolder[];
};

/**
 * Deletes the agent's own homes here and on its paired computer, the computer's as best it can be: a computer that is
 * not connected keeps them, and the answer says where. Answers what it removed; throws, naming what is left and where,
 * when anything could not be removed. Runs before the agent's harness row goes, since that row names its computer.
 */
export async function removeAgentHomes(agentId: string, deps: AgentHomesRemovalDeps): Promise<string> {
  const notes: string[] = [];
  const failed: string[] = [];
  try {
    notes.push(await deps.removeLocal(agentId));
  } catch (error) {
    failed.push(error instanceof Error ? error.message : String(error));
  }
  const computer = deps.computerOf(agentId);
  if (computer && (deps.foldersOf ?? harnessAgentHomeFolders)(agentId).length > 0) {
    try {
      if (!deps.removeOnComputer) {
        throw new Error("this installation's harness backend reaches no paired computer");
      }
      const removed = await deps.removeOnComputer(agentId, computer);
      notes.push(removed.length > 0 ? `removed ${removed.join(", ")} on ${computer.name}` : `none on ${computer.name}`);
    } catch (error) {
      failed.push(`left on ${computer.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failed.length > 0) {
    throw new Error([...failed, ...notes.filter((note) => note !== "no entry")].join("; "));
  }
  const said = notes.filter((note) => note !== "no entry");
  return said.length > 0 ? said.join("; ") : "no entry";
}
