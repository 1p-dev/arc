export const PROJECT_EDIT_ROUTE = "/project/edit";
export const PROJECT_ADVANCED_ROUTE = `${PROJECT_EDIT_ROUTE}/advanced`;

export function projectEntityEditRoute(entityType: string): string {
  return `${PROJECT_EDIT_ROUTE}/${entityType}`;
}
