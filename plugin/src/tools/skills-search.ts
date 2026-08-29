/**
 * Thin wrapper for the gateway's `skills_search` tool.
 *
 * The tool lives in `easyclaw/src/agents/skills/tools/search.ts`. What stays
 * here is the hint policy: `resolveEffectiveHintedSkills` reads the role
 * defaults out of `prompt-config.ts`, which is another chunk's file and which
 * the gateway may not import. Signature unchanged.
 */

import { createSkillsSearchTool as createWithPolicy } from "easy/plugin-sdk/easy-skills";
import { resolveEffectiveHintedSkills } from "easy/plugin-sdk/easy-prompt-config";

export function createSkillsSearchTool(
  workspaceDir?: string,
  agentId?: string,
  registrationSessionKey?: string,
) {
  return createWithPolicy(
    resolveEffectiveHintedSkills,
    workspaceDir,
    agentId,
    registrationSessionKey,
  );
}
