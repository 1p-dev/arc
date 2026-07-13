export const PROJECT_ROUTE = "/project";
export const PROJECT_MANAGE_ROUTE = `${PROJECT_ROUTE}/manage`;
export const PROJECT_ADVANCED_ROUTE = `${PROJECT_ROUTE}/advanced`;

export function projectEntityManageRoute(entityType: string): string {
  return entityType === "agent"
    ? PROJECT_MANAGE_ROUTE
    : `${PROJECT_MANAGE_ROUTE}/${entityType}`;
}
