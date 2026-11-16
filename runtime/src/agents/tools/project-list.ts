import { PROJECT_MAX_DEPTH, listProjects } from "../../projects/store.js";

function filter(raw: Record<string, unknown>) {
  const prefix = typeof raw.name_prefix === "string" ? raw.name_prefix.trim().toLowerCase() : "";
  const contains = typeof raw.name_contains === "string" ? raw.name_contains.trim().toLowerCase() : "";
  return (name: string) => {
    const lower = name.toLowerCase();
    return (!prefix || lower.startsWith(prefix)) && (!contains || lower.includes(contains));
  };
}

export function createProjectListTool() {
  return {
    name: "project_list",
    label: "List Projects",
    description:
      "List projects with their parent (parentId, null at the top level) and their agent, workspace, memory and job counts. Narrow it with name_prefix or name_contains, and pass compact for just ids and names (the way to find projects to delete). Use this before passing `project_id` to a creation tool when the target is not the current chat's project.",
    parameters: {
      type: "object",
      properties: {
        name_prefix: { type: "string", description: "Only projects whose name starts with this (case-insensitive)." },
        name_contains: { type: "string", description: "Only projects whose name contains this (case-insensitive)." },
        compact: { type: "boolean", description: "Return only id, name and parentId for each project." },
      },
    },
    async execute(_id: string, raw: Record<string, unknown> = {}) {
      const keep = filter(raw);
      const matched = listProjects().filter((project) => keep(project.name));
      const projects =
        raw.compact === true ? matched.map(({ id, name, parentId }) => ({ id, name, parentId })) : matched;
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ projects, total: projects.length, maxProjectDepth: PROJECT_MAX_DEPTH }, null, 2),
          },
        ],
      };
    },
  };
}
