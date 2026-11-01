import { projectAncestors, projectDescendants, type ProjectTreeInput } from "@/lib/project-tree";

/**
 * A change as an open Knowledge page hears it: an orchestration event, or a
 * raw gateway `projects.updated` payload given the same shape (no `entityId`,
 * since that payload's `entityId` is a linked item, never a project).
 */
export type KnowledgeChangeEvent = {
  type: string;
  entityId?: string;
  payload?: Record<string, unknown>;
};

/** Changes to what any project can see, which name no project. */
const INSTANCE_KNOWLEDGE_EVENTS = new Set([
  "memory_systems.updated",
  "agents.updated",
  "workspace.updated",
  "workspace.deleted",
  "skills.updated",
]);

/**
 * The `projects.updated` fields that each name one project: the project
 * changed, and for a create or a move its new parent and the one it left.
 */
const PROJECT_ID_FIELDS = ["projectId", "parentId", "previousParentId"] as const;

/**
 * Changes filed against one project that never alter another project's page:
 * a chat filed (every new chat, cron run and subagent sends one), a pin, a
 * managed-browser profile.
 */
const OWN_PROJECT_ACTIONS = new Set(["session_set", "session_delete", "pin_set"]);

/** The only change below a project that its page shows: whether it has sub-projects. */
const SUB_PROJECT_ACTIONS = new Set(["create", "parent_set", "delete"]);

function stringIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
}

/** The projects an event names; empty when it names none. */
function namedProjectIds(event: KnowledgeChangeEvent): string[] {
  const payload = event.payload ?? {};
  if (event.type === "context_connections.updated") return stringIds(payload.projectIds);
  const named: string[] = [];
  if (event.entityId && event.entityId !== "all" && event.entityId !== "*") named.push(event.entityId);
  for (const field of PROJECT_ID_FIELDS) {
    const value = payload[field];
    if (typeof value === "string") named.push(value);
  }
  // A `link` only adds projects, so the ones it lists are all it touches. A
  // `set` lists only the projects an item now has, not those that lost it, so
  // it counts as naming none and reaches every page.
  if (payload.action === "link") named.push(...stringIds(payload.projectIds));
  return named;
}

/**
 * Whether a change reaches an open Knowledge page. Knowledge passes down the
 * project tree, so a change that names the page's project or a project above it
 * (its links, pass-on settings, default Workspace, name or parent) is a change
 * for the page, unless it is a chat, pin or browser profile filed against that
 * other project. From below, only a child created, moved or deleted counts,
 * because that decides whether the page offers pass-on switches. A project
 * change that names no project reaches every page, and one that names only
 * projects beside this line reaches none.
 *
 * `projects` is the tree as the UI holds it when the event arrives, before the
 * project list refetches, so a deleted or moved project still sits where it
 * was and the projects around it hear about it.
 */
export function knowledgeEventConcernsProject(
  event: KnowledgeChangeEvent,
  projectId: string,
  projects: readonly ProjectTreeInput[],
): boolean {
  if (event.type !== "context_connections.updated" && event.type !== "projects.updated") {
    return INSTANCE_KNOWLEDGE_EVENTS.has(event.type);
  }
  const named = namedProjectIds(event);
  if (named.length === 0 || named.includes(projectId)) return true;
  const action = typeof event.payload?.action === "string" ? event.payload.action : null;
  if (action && (OWN_PROJECT_ACTIONS.has(action) || action.startsWith("browser_profile_"))) return false;
  const above = new Set(projectAncestors(projects, projectId).map((project) => project.id));
  if (named.some((id) => above.has(id))) return true;
  if (event.type !== "projects.updated" || !action || !SUB_PROJECT_ACTIONS.has(action)) return false;
  const below = new Set(projectDescendants(projects, projectId).map((project) => project.id));
  return named.some((id) => below.has(id));
}
