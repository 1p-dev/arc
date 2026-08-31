/**
 * Thin wrapper for the gateway's `skills_refresh` tool.
 *
 * The tool lives in `easyclaw/src/agents/skills/tools/refresh.ts`; only the
 * bundle roots are the plugin's to supply. Signature unchanged.
 */

import { createSkillsRefreshTool as createWithRoots } from "../../agents/skills/tools/refresh.js";
import { resolveEasyBundledContentDir } from "../../canon/bundled-content-dir.js";
const bundledRoots = () => [resolveEasyBundledContentDir("")];

export function createSkillsRefreshTool(
  log: { info: (msg: string) => void; warn: (msg: string) => void },
) {
  return createWithRoots(log, bundledRoots());
}
