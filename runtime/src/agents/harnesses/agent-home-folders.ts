import { HARNESS_IDS, type HarnessId } from "../../canon/harnesses/index.js";
import { harnessBehaviour } from "./behaviour.js";

/**
 * The folders that are one agent's alone in each harness's root of endpoint homes, for every harness that keeps a home
 * per agent (`HarnessBehaviour.agentHome`, Gemini CLI's): the same names on this installation
 * (`<state>/<harness>/arc-endpoint`) and on a paired computer (Arc's folder for the harness there). The harnesses whose
 * homes are shared by every agent of them (Claude Code's, Codex's, Kimi Code's by provider, Copilot CLI's) have none.
 */

/** A single folder name a harness's `agentHome` may give: no separator, and never `.`, `..` or a run of dots. */
const FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export type HarnessAgentHomeFolder = { harness: HarnessId; folder: string };

/** Throws when a harness names something that is not one folder: that would reach past the agent's own home. */
export function harnessAgentHomeFolders(agentId: string): HarnessAgentHomeFolder[] {
  const folders: HarnessAgentHomeFolder[] = [];
  for (const harness of HARNESS_IDS) {
    const folder = harnessBehaviour(harness).agentHome?.(agentId);
    if (folder === undefined) {
      continue;
    }
    if (!FOLDER_NAME.test(folder) || folder.includes("..")) {
      throw new Error(`${harness}'s home for agent ${JSON.stringify(agentId)} is not one folder name`);
    }
    folders.push({ harness, folder });
  }
  return folders;
}
