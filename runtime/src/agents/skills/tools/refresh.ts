/**
 * skills_refresh -- agent tool to rebuild the skills search index.
 *
 * Call this after installing, removing, or updating skills so that
 * skills_search returns up-to-date results without a runtime restart.
 */

import { refreshSkillIndex, type BundledRoots } from "../sync.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

export function createSkillsRefreshTool(
  log: { info: (msg: string) => void; warn: (msg: string) => void },
  bundledRoots: BundledRoots,
) {
  return {
    name: "skills_refresh",
    label: "Refresh Skills Index",
    description:
      "Rebuild the skills search index after installing, removing, or updating skills. Call this so that skills_search picks up changes without a gateway restart.",
    parameters: {
      type: "object",
      properties: {},
    },
    async execute() {
      try {
        const result = await refreshSkillIndex(log, bundledRoots);
        return ok({
          message: `Skills index refreshed. ${result.count} skill(s) indexed.`,
          count: result.count,
        });
      } catch (error) {
        return err("refresh_failed", (error as Error).message);
      }
    },
  };
}
