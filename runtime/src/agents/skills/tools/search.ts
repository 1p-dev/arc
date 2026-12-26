/**
 * skills_search -- agent tool for discovering skills at runtime.
 *
 * Replaces the flat skill-catalogue table with a searchable interface.
 * The agent describes what capability it needs and gets back matching
 * skill names with logical source metadata.
 *
 * Uses Snowball stemming for fuzzy matching (deploy/deploying/deploys
 * all resolve to the same stem). Also searches the calling agent's
 * workspace for local SKILL.md files alongside the global index.
 */

import { resolveAgentSkillRole } from "../agent-skill-role.js";
import { publicSkillLocationFields } from "../output.js";
import type { ResolvePrefixHeldSkills } from "../prefix-held.js";
import { projectSkillScope, readScopeVisibility } from "../project-skill-scope.js";
import { searchSkills } from "../sync.js";

/**
 * The agent's effective hinted skills, used only to nudge near-ties in the
 * scorer. An INPUT: the hint policy is `prompt-config.ts`'s, which stays in the
 * plugin until the operator rules on where it belongs, and the runtime never
 * imports from the plugin.
 */
export type ResolveHintedSkills = (agentId: string, workspaceDir?: string) => Promise<Set<string>>;

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

export function createSkillsSearchTool(
  resolveEffectiveHintedSkills: ResolveHintedSkills,
  workspaceDir?: string,
  agentId?: string,
  registrationSessionKey?: string,
  /** The skills the caller's prompt prefix already holds, which a search leaves out. Absent, none. */
  resolvePrefixHeldSkills?: ResolvePrefixHeldSkills,
) {
  const agentRole = agentId ? (resolveAgentSkillRole(agentId) ?? undefined) : undefined;
  return {
    name: "skills_search",
    label: "Skills Search",
    description:
      "Search for a skill that matches your current task. Describe what capability you need and get matching skill names. IMPORTANT: load the result with `skills_load` by name, never with the file-reading tool. `skills_load` resolves hidden skill-data entries and auto-attaches the skill's accumulated NOTES.md.",
    parameters: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description:
            "Describe what capability you need, e.g. 'write a literature review', 'send a Gmail', 'design a frontend component', 'manage Google Sheets'",
        },
        limit: {
          type: "number",
          description: "Maximum number of results to return (default: 5)",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>, ctx?: any) {
      try {
        const query = params.query as string;
        if (!query || typeof query !== "string") {
          return err("invalid_query", "query must be a non-empty string");
        }

        const limit = typeof params.limit === "number" ? Math.min(params.limit, 20) : 5;
        const sessionKey = ctx?.sessionKey || registrationSessionKey || undefined;
        const resolutionContext = { sessionKey, workspaceDir, agentId };
        const hintedSkills = agentId ? await resolveEffectiveHintedSkills(agentId, workspaceDir) : undefined;
        for (const name of (await readScopeVisibility(projectSkillScope(resolutionContext))).hinted) {
          hintedSkills?.add(name);
        }
        const prefixHeld =
          agentId && resolvePrefixHeldSkills
            ? await resolvePrefixHeldSkills(agentId, workspaceDir, sessionKey)
            : undefined;
        const results = await searchSkills(
          query,
          limit,
          workspaceDir,
          agentRole,
          hintedSkills,
          resolutionContext,
          prefixHeld,
        );

        if (results.length === 0) {
          return ok({
            results: [],
            message:
              "No matching skills found. Try these alternatives: " +
              "(1) rephrase your query with different words, " +
              "(2) run context_search for relevant code, docs, or learned patterns in your memory systems, " +
              "(3) use the skill-marketplace skill to search external registries (SkillsMP, SkillHub, ClawHub).",
          });
        }

        return ok({
          results: results.map((s) => ({
            name: s.name,
            description: s.description,
            ...publicSkillLocationFields(s),
            ...(s.emoji ? { emoji: s.emoji } : {}),
            ...(s.tags.length > 0 ? { tags: s.tags } : {}),
            ...(s.isProjectLocal ? { source: "project" } : {}),
            ...(s.isWorkspaceLocal ? { source: "workspace" } : {}),
          })),
          message:
            `Found ${results.length} matching skill(s). ` +
            "IMPORTANT: load a skill with `skills_load` by name -- do NOT use the file-reading tool. " +
            "`skills_load` resolves hidden skill-data entries and auto-attaches each skill's NOTES.md (accumulated lessons from prior sessions).",
        });
      } catch (error) {
        return err("search_failed", (error as Error).message);
      }
    },
  };
}
