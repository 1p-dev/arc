/**
 * Thin wrapper for the gateway's `skills_refresh` tool.
 *
 * The tool lives in `easyclaw/src/agents/skills/tools/refresh.ts`; only the
 * bundle roots are the plugin's to supply. Signature unchanged.
 */

import { createSkillsRefreshTool as createWithRoots } from "easy/plugin-sdk/easy-skills";
import { bundledRoots } from "../skills-sync.js";

export function createSkillsRefreshTool(
  log: { info: (msg: string) => void; warn: (msg: string) => void },
) {
  return createWithRoots(log, bundledRoots());
}
