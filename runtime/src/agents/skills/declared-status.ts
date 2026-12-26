/**
 * Which of an agent's declared skill names resolve to nothing, for the agent's
 * skills listing (`skills.status` with an agentId) and the Skills tab.
 *
 * An agent declares skills in four places: the force-loaded and hinted tiers of
 * its prompt-config (or its role's defaults when it has none), the `skills`
 * allow-list on its registration, and the `preloadSkills` on its profile. A
 * listing built only from what exists shows none of the names that do not, so
 * an agent could look complete while running without a skill it was given
 * (#899). Each name is put to the runtime's load-time resolver, in the agent's
 * own context and the project the caller is looking at, and a miss is reported
 * with every place it is declared.
 *
 * Which skills count is the agent's local resource principal's question:
 * - `local`: every tree its prompt build reads, and the project in view;
 * - `sandboxed`: the same trees its force-load reads (its workspace, the
 *   sandbox role tree its kernel ships in, the shared trees), and never a
 *   project, which a jail does not reach;
 * - `none` (its turns run on another instance): nothing. No skill of this
 *   instance is resolved for it, so there is nothing here to call missing.
 */

import { readAgentProfile } from "../agent-registry.js";
import { resolveAgentLocalResourcePrincipal } from "../policy/local-resource-principal.js";
import { getEffectiveSkillsConfig, getPromptConfigCached } from "../prompt-config/config.js";
import { resolveRoleHint } from "../prompt-config/roles.js";
import { resolveSkillWithContext } from "./resolution.js";

/** Where an agent declares a skill name. */
export type DeclaredSkillSource = "force-loaded" | "hinted" | "skills" | "preloadSkills";

export type UnresolvedDeclaredSkill = { name: string; declaredIn: DeclaredSkillSource[] };

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item !== "") : [];
}

export async function listUnresolvedDeclaredSkills(params: {
  agentId: string;
  workspaceDir: string;
  /** The registration's `skills` allow-list, as the config carries it. */
  agentSkills?: unknown;
  /** The project in view, whose skills resolve too (never for a jailed agent). */
  projectId?: string;
}): Promise<UnresolvedDeclaredSkill[]> {
  const { agentId, workspaceDir } = params;
  const principal = resolveAgentLocalResourcePrincipal(agentId);
  if (principal === "none") {
    return [];
  }
  const jailed = principal === "sandboxed";
  const promptConfig = await getPromptConfigCached(workspaceDir, resolveRoleHint(agentId));
  const effective = getEffectiveSkillsConfig(promptConfig, agentId, jailed);
  const declared = new Map<string, DeclaredSkillSource[]>();
  const declare = (source: DeclaredSkillSource, names: unknown) => {
    for (const name of stringList(names)) {
      const sources = declared.get(name) ?? [];
      if (!sources.includes(source)) {
        sources.push(source);
      }
      declared.set(name, sources);
    }
  };
  declare("force-loaded", effective.forceLoaded);
  declare("hinted", effective.hinted);
  declare("skills", params.agentSkills);
  declare("preloadSkills", readAgentProfile(agentId)?.preloadSkills);

  // The force-load's own context: a jailed agent's kernel resolves from the
  // shared trees too, so only the project is withheld from it.
  const projectId = jailed ? undefined : params.projectId;
  const unresolved: UnresolvedDeclaredSkill[] = [];
  for (const [name, declaredIn] of declared) {
    const resolved = await resolveSkillWithContext(name, { agentId, workspaceDir, projectId });
    if (!resolved) {
      unresolved.push({ name, declaredIn });
    }
  }
  return unresolved;
}
