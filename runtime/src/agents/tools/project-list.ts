import { PROJECT_MAX_DEPTH, listProjects } from "../../projects/store.js";

export function createProjectListTool() {
  return {
    name: "project_list",
    label: "List Projects",
    description:
      "List projects with their parent (parentId, null at the top level) and their agent, workspace, memory and job counts. Use this before passing `project_id` to a creation tool when the target is not the current chat's project.",
    parameters: { type: "object", properties: {} },
    async execute() {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ projects: listProjects(), maxProjectDepth: PROJECT_MAX_DEPTH }, null, 2),
          },
        ],
      };
    },
  };
}
