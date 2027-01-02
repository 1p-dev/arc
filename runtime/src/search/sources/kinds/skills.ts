/** The skills catalogue: the skills this caller may load, its hinted ones nudged first. */

import { resolveEffectiveHintedSkills } from "../../../agents/prompt-config/config.js";
import { resolveAgentSkillRole } from "../../../agents/skills/agent-skill-role.js";
import { projectSkillScope, readScopeVisibility } from "../../../agents/skills/project-skill-scope.js";
import { searchSkillsProvider } from "../../context-search-providers.js";
import { DEFAULT_SKILLS_TIMEOUT_MS } from "../../context-search-shared.js";
import type { SourceKind } from "../types.js";
import { catalogueSource } from "./catalogue-source.js";

export const skillsKind: SourceKind = {
  id: "skills",
  async sources(caller) {
    const agentRole = resolveAgentSkillRole(caller.agentId) ?? undefined;
    // The agent's effective hint list, once per call: searchSkills nudges
    // hinted skills so near-tie matches surface the agent's own toolkit first.
    // Cheap: getPromptConfigCached is cached.
    const hintedSkills = await resolveEffectiveHintedSkills(caller.agentId, caller.workspaceDir);
    for (const skillName of (await readScopeVisibility(projectSkillScope({ projectId: caller.projectId }))).hinted) {
      hintedSkills.add(skillName);
    }
    return [
      catalogueSource(caller, {
        ref: "skills",
        bucket: "skills",
        limitName: "skills",
        deadlineMs: caller.profile.timeout ?? DEFAULT_SKILLS_TIMEOUT_MS,
        search: (query, limit) =>
          searchSkillsProvider(
            query.keywords,
            limit,
            caller.workspaceDir,
            agentRole,
            hintedSkills,
            caller.projectId,
            caller.agentId,
            caller.profile.skillsCeiling,
            caller.sessionKey,
          ),
      }),
    ];
  },
};
