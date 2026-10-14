/**
 * Thin wrapper for the runtime's `skills_refresh` tool.
 *
 * The tool lives in `runtime/src/agents/skills/tools/refresh.ts`; only the
 * bundle roots are the plugin's to supply. Signature unchanged.
 */

import { createSkillsRefreshTool as createWithRoots } from "../../agents/skills/tools/refresh.js";
import { resolvePlayerOneBundledContentDir } from "../../canon/bundled-content-dir.js";
const bundledRoots = () => [resolvePlayerOneBundledContentDir("")];

export function createSkillsRefreshTool(log: { info: (msg: string) => void; warn: (msg: string) => void }) {
  return createWithRoots(log, bundledRoots());
}
