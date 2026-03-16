/**
 * skills_search -- agent tool for discovering skills at runtime.
 *
 * Replaces the flat skill-catalogue table with a searchable interface.
 * The agent describes what capability it needs and gets back matching
 * skills with paths to read.
 */

import { searchSkills } from "../skills-sync.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

export function createSkillsSearchTool() {
  return {
    name: "skills_search",
    label: "Skills Search",
    description:
      "Search for a skill that matches your current task. Describe what capability you need and get matching skills with file paths to read.",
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
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const query = params.query as string;
        if (!query || typeof query !== "string") {
          return err("invalid_query", "query must be a non-empty string");
        }

        const limit = typeof params.limit === "number" ? Math.min(params.limit, 20) : 5;
        const results = searchSkills(query, limit);

        if (results.length === 0) {
          return ok({
            results: [],
            message: "No matching skills found. Proceed without a skill, or try a different search query.",
          });
        }

        return ok({
          results: results.map((s) => ({
            name: s.name,
            description: s.description,
            path: s.path,
            ...(s.emoji ? { emoji: s.emoji } : {}),
            ...(s.tags.length > 0 ? { tags: s.tags } : {}),
          })),
          message: `Found ${results.length} matching skill(s). Read the SKILL.md at the path to use a skill.`,
        });
      } catch (error) {
        return err("search_failed", (error as Error).message);
      }
    },
  };
}
