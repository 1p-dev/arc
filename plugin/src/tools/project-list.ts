import { listProjects } from "openclaw/plugin-sdk/projects";

export function createProjectListTool() {
  return {
    name: "project_list",
    label: "List Projects",
    description:
      "List projects and their agent, workspace, memory and job counts. Use this before passing `project_id` to a creation tool when the target is not the current chat's project.",
    parameters: { type: "object", properties: {} },
    async execute() {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ projects: listProjects() }, null, 2) }],
      };
    },
  };
}
