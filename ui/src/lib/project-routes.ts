import { isNewChatPath, parseChatRoute } from "@/lib/chat-routes";

export const PROJECT_ROUTE = "/project";
export const PROJECT_DASHBOARD_ROUTE = "/dashboard";
/** The sidebar's New chat under All projects: a page asking which project the chat is for. */
export const NEW_CHAT_PROJECT_ROUTE = "/new-chat";
export const PROJECT_AGENTS_ROUTE = `${PROJECT_ROUTE}/agents`;
export const PROJECT_AUTOMATIONS_ROUTE = `${PROJECT_ROUTE}/automations`;
export const PROJECT_AUTOMATIONS_FLOWS_ROUTE = `${PROJECT_AUTOMATIONS_ROUTE}/flows`;
export const PROJECT_AUTOMATIONS_SCHEDULED_TASKS_ROUTE = `${PROJECT_AUTOMATIONS_ROUTE}/scheduled-tasks`;
export const PROJECT_MANAGE_ROUTE = `${PROJECT_ROUTE}/manage`;
export const PROJECT_MANAGE_SKILLS_ROUTE = `${PROJECT_MANAGE_ROUTE}/skills`;
export const PROJECT_KNOWLEDGE_ROUTE = `${PROJECT_ROUTE}/knowledge`;
export const PROJECT_KNOWLEDGE_MEMORY_SPACES_ROUTE = PROJECT_KNOWLEDGE_ROUTE;
export const PROJECT_KNOWLEDGE_WORKSPACES_ROUTE = `${PROJECT_KNOWLEDGE_ROUTE}/workspaces`;
export const PROJECT_KNOWLEDGE_FOLD_SOURCES_ROUTE = `${PROJECT_KNOWLEDGE_ROUTE}/fold-sources`;
export const PROJECT_INSTRUCTIONS_ROUTE = `${PROJECT_ROUTE}/instructions`;
export const PROJECT_ADVANCED_ROUTE = `${PROJECT_ROUTE}/advanced`;

export type ProjectKnowledgeSection =
  | "memory-spaces"
  | "workspaces"
  | "fold-sources";

export type ProjectAutomationSection = "job" | "flow" | "scheduled_task";

export function projectKnowledgeRoute(
  section: ProjectKnowledgeSection,
): string {
  if (section === "memory-spaces") return PROJECT_KNOWLEDGE_MEMORY_SPACES_ROUTE;
  if (section === "workspaces") return PROJECT_KNOWLEDGE_WORKSPACES_ROUTE;
  return PROJECT_KNOWLEDGE_FOLD_SOURCES_ROUTE;
}

export function projectAutomationRoute(
  section: ProjectAutomationSection,
): string {
  if (section === "flow") return PROJECT_AUTOMATIONS_FLOWS_ROUTE;
  if (section === "scheduled_task") {
    return PROJECT_AUTOMATIONS_SCHEDULED_TASKS_ROUTE;
  }
  return PROJECT_AUTOMATIONS_ROUTE;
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
export function shouldOpenProjectDashboardAfterSwitch(
  pathname: string,
  options: { preserveChatRoutes?: boolean } = {},
): boolean {
  const chatRoute = parseChatRoute(pathname);
  if (chatRoute.kind !== "outside") {
    return options.preserveChatRoutes ? false : chatRoute.kind === "session";
  }

  const segments = pathname.split("/").filter(Boolean);
  const [section, item, detail] = segments;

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
  if (item === "memories" || item === "teams") return true;
  return item === "flows" && !FLOW_COLLECTION_SECTIONS.has(detail);
}

export function allProjectsRouteDestination(
  pathname: string,
  allProjects: boolean,
): string | null {
  if (!allProjects) return null;

  if (isNewChatPath(pathname)) return PROJECT_DASHBOARD_ROUTE;

  const normalizedPathname = pathname.toLowerCase();
  if (
    normalizedPathname === PROJECT_ROUTE ||
    normalizedPathname.startsWith(`${PROJECT_ROUTE}/`)
  ) {
    return PROJECT_DASHBOARD_ROUTE;
  }

  return null;
}

export function projectManageRoute(section: string): string {
  return section === "contact_list"
    ? PROJECT_MANAGE_ROUTE
    : `${PROJECT_MANAGE_ROUTE}/${section}`;
}

export function projectEntityManageRoute(entityType: string): string {
  if (entityType === "agent") return PROJECT_AGENTS_ROUTE;
  if (entityType === "memory") {
    return PROJECT_KNOWLEDGE_MEMORY_SPACES_ROUTE;
  }
  if (entityType === "workspace") return PROJECT_KNOWLEDGE_WORKSPACES_ROUTE;
  if (
    entityType === "job" ||
    entityType === "flow" ||
    entityType === "scheduled_task"
  ) {
    return projectAutomationRoute(entityType);
  }
  return projectManageRoute(entityType);
}
