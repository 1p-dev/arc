export const PROJECT_ROUTE = "/project";
export const PROJECT_DASHBOARD_ROUTE = "/dashboard";
export const PROJECT_MANAGE_ROUTE = `${PROJECT_ROUTE}/manage`;
export const PROJECT_MANAGE_SKILLS_ROUTE = `${PROJECT_MANAGE_ROUTE}/skills`;
export const PROJECT_KNOWLEDGE_ROUTE = `${PROJECT_ROUTE}/knowledge`;
export const PROJECT_KNOWLEDGE_MEMORY_SPACES_ROUTE = `${PROJECT_KNOWLEDGE_ROUTE}/memory-spaces`;
export const PROJECT_KNOWLEDGE_WORKSPACES_ROUTE = `${PROJECT_KNOWLEDGE_ROUTE}/workspaces`;
export const PROJECT_KNOWLEDGE_FOLD_SOURCES_ROUTE = `${PROJECT_KNOWLEDGE_ROUTE}/fold-sources`;
export const PROJECT_ADVANCED_ROUTE = `${PROJECT_ROUTE}/advanced`;

export type ProjectKnowledgeSection =
  | "agents"
  | "memory-spaces"
  | "workspaces"
  | "fold-sources";

export function projectKnowledgeRoute(
  section: ProjectKnowledgeSection,
): string {
  if (section === "memory-spaces") return PROJECT_KNOWLEDGE_MEMORY_SPACES_ROUTE;
  if (section === "workspaces") return PROJECT_KNOWLEDGE_WORKSPACES_ROUTE;
  if (section === "fold-sources") return PROJECT_KNOWLEDGE_FOLD_SOURCES_ROUTE;
  return PROJECT_KNOWLEDGE_ROUTE;
}

const FLOW_COLLECTION_SECTIONS = new Set([
  "library",
  "runs",
  "providers",
  "configs",
]);

/**
 * Entity-detail routes may point at something outside the destination project.
 * Collection and global routes remain valid and can refresh in place.
 */
export function shouldOpenProjectDashboardAfterSwitch(pathname: string): boolean {
  const segments = pathname.split("/").filter(Boolean);
  const [section, item, detail] = segments;

  // Index treats /chat and /chat/<agent-id> as new-chat routes. A persisted
  // session starts with agent/<id>/... and belongs to one project.
  if (section === "chat") {
    const chatSegments = segments.slice(1);
    return chatSegments[0] === "agent" && chatSegments.length >= 3;
  }

  if (
    (section === "agents" ||
      section === "jobs" ||
      section === "workspaces" ||
      section === "cron") &&
    item
  ) {
    return true;
  }

  if (section !== "manage" || !detail) return false;
  if (item === "memories") return true;
  return item === "flows" && !FLOW_COLLECTION_SECTIONS.has(detail);
}

export function projectManageRoute(section: string): string {
  return section === "job"
    ? PROJECT_MANAGE_ROUTE
    : `${PROJECT_MANAGE_ROUTE}/${section}`;
}

export function projectEntityManageRoute(entityType: string): string {
  return projectManageRoute(entityType);
}
