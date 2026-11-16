import { DEFAULT_PROJECT_NAME, type ProjectEntityType } from "@/monitors/projects";

export type EntityProjectsCopy = { title: string; description: string };

/** What the tab is and its one line of explanation, for each kind of thing it serves. */
export function entityProjectsCopy(
  entityType: ProjectEntityType,
  entityLabel: string,
  { contextManaged, singleProject }: { contextManaged: boolean; singleProject: boolean },
): EntityProjectsCopy {
  if (entityType === "agent") {
    return {
      title: "Projects this agent works in",
      description: "Tick a project to put the agent to work there. Its main Memory Space and its own Workspace go with it.",
    };
  }
  if (entityType === "team") {
    // Putting a team in a project does not add its members' agents (operator, 2026-11-12): the team's page does that.
    return {
      title: "Projects this team works in",
      description: "Tick a project to make the team available there. Its members' agents are added to a project separately.",
    };
  }
  if (contextManaged) {
    return {
      title: `Projects that can use ${entityLabel}`,
      description: "A project you tick here can use it but not change it. Give a project more in Project Knowledge.",
    };
  }
  if (singleProject) {
    return {
      title: `Project that owns ${entityLabel}`,
      description: "It belongs to one project. Choosing another moves it there.",
    };
  }
  return {
    title: `Projects where ${entityLabel} appears`,
    description: `Untick its last project and it moves to ${DEFAULT_PROJECT_NAME}.`,
  };
}
