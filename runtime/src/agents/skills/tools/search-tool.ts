/**
 * Thin wrapper for the runtime's `skills_search` tool.
 *
 * The tool lives in `runtime/src/agents/skills/tools/search.ts`. What stays
 * here is the hint policy: `resolveEffectiveHintedSkills` reads the role
 * defaults out of `prompt-config.ts`, which is another chunk's file and which
 * the runtime may not import. Signature unchanged.
 */

import { resolveEffectiveHintedSkills } from "../../prompt-config/config.js";
import { resolveSkillsLeftOutOfSearch } from "../prefix-held.js";
import { createSkillsSearchTool as createWithPolicy } from "./search.js";

export function createSkillsSearchTool(workspaceDir?: string, agentId?: string, registrationSessionKey?: string) {
  return createWithPolicy(
    resolveEffectiveHintedSkills,
    workspaceDir,
    agentId,
    registrationSessionKey,
    resolveSkillsLeftOutOfSearch,
  );
}
