export const PROJECT_ROUTE = "/project";
export const PROJECT_MANAGE_ROUTE = `${PROJECT_ROUTE}/manage`;
export const PROJECT_MANAGE_SKILLS_ROUTE = `${PROJECT_MANAGE_ROUTE}/skills`;
export const PROJECT_ADVANCED_ROUTE = `${PROJECT_ROUTE}/advanced`;

export function projectManageRoute(section: string): string {
  return section === "agent"
    ? PROJECT_MANAGE_ROUTE
    : `${PROJECT_MANAGE_ROUTE}/${section}`;
}

export function projectEntityManageRoute(entityType: string): string {
  return projectManageRoute(entityType);
}
