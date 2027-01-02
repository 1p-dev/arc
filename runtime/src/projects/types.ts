import type { KnowledgeSearchMode } from "./knowledge-inheritance-rule.js";

export const DEFAULT_PROJECT_ID = "00000000-0000-0000-0000-000000000000";
export const DEFAULT_PROJECT_NAME = "Default Project";
/**
 * The deepest a project tree goes: a top-level project is level 1, its child
 * level 2, its grandchild level 3 (operator, 2026-11-01). `projects/ancestry.ts`
 * enforces it; the UI reads it off the wire (`project.list`'s `maxProjectDepth`).
 */
export const PROJECT_MAX_DEPTH = 3;
export const ENGRAM_AGENT_ID = "engram";
export const PASSTHROUGH_AGENT_ID = "passthrough";
/**
 * Ordinary agents seeded into a project once, while remaining removable. A new
 * project also starts with the seeded harness agents the instance has
 * (`createProject`, `agents/agent-harness/projects.ts`).
 */
export const DEFAULT_PROJECT_AGENT_IDS = ["general"] as const;

export const PROJECT_LOCAL_ICON_NAMES = [
  "folder-kanban",
  "home",
  "message-circle",
  "bot",
  "briefcase",
  "workflow",
  "brain",
  "hard-drive",
  "contact",
  "calendar-clock",
  "activity",
  "bar-chart",
  "bell",
  "sparkles",
  "zap",
  "wrench",
  "server",
  "file-text",
  "users",
  "webhook",
  "archive",
  "flask",
  "monitor",
  "phone",
  "mail",
  "globe",
  "search",
  "repeat",
  "folder",
  "calculator",
] as const;

export const PROJECT_AVATAR_KINDS = ["default", "icon", "initials", "image"] as const;

export type ProjectLocalIconName = (typeof PROJECT_LOCAL_ICON_NAMES)[number];
export type ProjectAvatar =
  | { kind: "default" }
  | { kind: "initials"; value?: string }
  | { kind: "icon"; value: string }
  | { kind: "image"; value: string };

export const PROJECT_ENTITY_TYPES = [
  "agent",
  "workspace",
  "memory",
  "job",
  "flow",
  "scheduled_task",
  "contact_list",
  // A team (`runtime/src/teams/`, private-repo/1p/plans/teams/PLAN.md):
  // many-to-many, like a contact list. Its presence check is registered by
  // `teams/project-links.ts`.
  "team",
] as const;

export type ProjectEntityType = (typeof PROJECT_ENTITY_TYPES)[number];
export type ProjectLinkCounts = Record<ProjectEntityType, number>;

/**
 * Resource categories which may be connected to every project explicitly.
 * The owning service additionally enforces that Memory Spaces are shared and
 * Workspaces are not agent-owned before it creates one of these links.
 */
export const GLOBAL_LINK_ENTITY_TYPES = ["workspace", "memory"] as const;
export type GlobalLinkEntityType = (typeof GLOBAL_LINK_ENTITY_TYPES)[number];

export const RESOURCE_ACCESS_POLICIES = ["use", "manage"] as const;
export type ResourceAccessPolicy = (typeof RESOURCE_ACCESS_POLICIES)[number];

export type Project = {
  id: string;
  name: string;
  description: string | null;
  avatar: ProjectAvatar;
  /** Null means this project has no local Workspace override. */
  defaultWorkspaceId: string | null;
  /** The one parent project; null for a top-level project. */
  parentId: string | null;
  /** Optional account pool IDs this project's agents may use freely; absent allows only `defaultPoolId`, or Default Pool without one. */
  allowedPools?: string[];
  /** The stored allowed pools cannot be read: the project's chats stop until its pools are chosen again. */
  allowedPoolsUnreadable?: true;
  /** Optional default account pool ID for this project; absent uses the first of `allowedPools`, or Default Pool with no list. */
  defaultPoolId?: string;
  createdAt: string;
  updatedAt: string;
  counts: ProjectLinkCounts;
};

/** Alias matching unified routing / pool architecture terminology. */
export type ProjectRecord = Project;

export type ProjectLink = {
  projectId: string;
  entityType: ProjectEntityType;
  entityId: string;
  access: ResourceAccessPolicy;
  createdAt: string;
  mutable?: boolean;
};

export type ProjectBrowserProfile = {
  projectId: string;
  profileName: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
};

export type GlobalLink = {
  entityType: GlobalLinkEntityType;
  entityId: string;
  access: ResourceAccessPolicy;
  createdAt: string;
  updatedAt: string;
};

export type SetProjectLinkInput = {
  projectId: string;
  entityType: ProjectEntityType;
  entityId: string;
  access?: ResourceAccessPolicy;
};

export type SetGlobalLinkInput = {
  entityType: GlobalLinkEntityType;
  entityId: string;
  access?: ResourceAccessPolicy;
};

export type ResolveEntityLinksInput = {
  projectId: string;
  /**
   * Further projects whose DIRECT links count, used only for #285 direct
   * agent membership. Their ancestors are never walked.
   */
  memberProjectIds?: string[];
  /**
   * Walk `projectId`'s ancestors for inherited Memory Spaces and Workspaces
   * (private-repo/1p/plans/projects/sections/07-project-parents.md). Default true. False only for a
   * caller with no current project, whose `projectId` is a member project.
   */
  inheritFromAncestors?: boolean;
  entityType: ProjectEntityType;
};

/** Access a project gets from a level above it, with where it comes from. */
export type InheritedEntityAccess = {
  access: ResourceAccessPolicy;
  fromProjectId: string;
  fromProjectName: string;
  /** 1 = parent, 2 = grandparent. */
  depth: number;
};

export type ResolvedEntityLink = {
  entityType: ProjectEntityType;
  entityId: string;
  /** The higher of `projectAccess`, `inherited.access` and `globalAccess`. */
  access: ResourceAccessPolicy;
  /** Direct links only. */
  projectAccess: ResourceAccessPolicy | null;
  globalAccess: ResourceAccessPolicy | null;
  /** Projects with a direct link; never an ancestor. */
  projectIds: string[];
  global: boolean;
  /** Memory Spaces and Workspaces only: what reaches the project from above. */
  inherited: InheritedEntityAccess | null;
};

export type RequiredAgentProjectReconcileInput = {
  primaryAgentId?: string;
  systemAgentIds?: string[];
};

export type RequiredAgentProjectReconcileResult = {
  primaryAgentId: string;
  primaryLinksAdded: number;
  systemAgentIds: string[];
};

export type ProjectsChangedEvent = {
  action: string;
  projectId?: string;
  pinned?: boolean;
  entityType?: ProjectEntityType;
  entityId?: string;
  projectIds?: string[];
  removedProjectIds?: string[];
  skillName?: string;
  skillLibrary?: "skills" | "skill-data";
  /** `parent_set`: the new parent (null for top level) and the one it replaced. */
  parentId?: string | null;
  previousParentId?: string | null;
};

export type ProjectGraphScope =
  | { kind: "project"; projectId: string }
  | { kind: "projects"; projectIds: string[] }
  | { kind: "allProjects" };

export type ProjectGraphProject = {
  sourceId: string;
  name: string;
  description: string | null;
  /** Source-side identity. Portable import must resolve it through an entity map. */
  defaultWorkspaceSourceId: string | null;
  avatar?: ProjectAvatar;
  isDefault: boolean;
  /** Whether the project is pinned; always exported as a boolean, absent only in older archives. */
  isPinned?: boolean;
  /** Source-side parent. Portable import maps it through the archive's own project map. */
  parentSourceId: string | null;
  /** Optional account pool IDs allowed for this project. */
  allowedPools?: string[];
  /** The stored allowed pools could not be read, which a restore keeps (`Project.allowedPoolsUnreadable`). */
  allowedPoolsUnreadable?: true;
  /** Optional default account pool ID for this project. */
  defaultPoolId?: string;
};

export type ProjectGraphMembership = {
  sourceProjectId: string;
  entityType: ProjectEntityType;
  sourceEntityId: string;
  access: ResourceAccessPolicy;
};

export type ProjectGraphGlobalLink = {
  entityType: GlobalLinkEntityType;
  sourceEntityId: string;
  access: ResourceAccessPolicy;
};

/** A project's knowledge-inheritance exception, in source ids. */
export type ProjectGraphKnowledgeSetting = {
  sourceProjectId: string;
  itemType: "memory" | "workspace" | "source";
  sourceItemId: string;
  passOn: boolean;
  inheritedAccess: "use" | "none" | null;
  /** `named`: searched only when a call names it; `auto`: searched automatically, said outright. Absent: the item's default. */
  searchMode?: KnowledgeSearchMode;
};

export type ProjectGraphSnapshot = {
  projects: ProjectGraphProject[];
  memberships: ProjectGraphMembership[];
  globalLinks: ProjectGraphGlobalLink[];
  knowledgeSettings: ProjectGraphKnowledgeSetting[];
};

export type ProjectGraphApplyProject = {
  targetId: string;
  name: string;
  description: string | null;
  avatar?: ProjectAvatar;
  create: boolean;
  /**
   * Undefined leaves the project's parent as it is; null makes it top level.
   * A parent the tree refuses leaves the project top level and is reported in
   * `droppedParents`.
   */
  parentTargetId?: string | null;
  /** Undefined leaves account pool bindings as-is; null clears. */
  allowedPools?: string[] | null;
  /** The source's allowed pools could not be read: the project, created or already here, gets the same, never no list. */
  allowedPoolsUnreadable?: true;
  /** Undefined leaves default pool as-is; null clears. */
  defaultPoolId?: string | null;
  /** Undefined leaves pinned state as-is on existing projects (unpinned on create); boolean sets `projects.is_pinned`. */
  isPinned?: boolean;
};

export type ProjectGraphApplyMembership = {
  targetProjectId: string;
  entityType: ProjectEntityType;
  targetEntityId: string;
  mode: "add" | "set";
  access?: ResourceAccessPolicy;
};

export type ProjectGraphDroppedMembership = {
  entityType: ProjectEntityType;
  entityId: string;
};

/**
 * Memberships an import asked for whose entity is not present after the
 * entities were written. Reported rather than thrown: one stale reference must
 * not abort a restore, but it must not be applied silently either.
 */
export type ProjectGraphApplyResult = {
  droppedMemberships: ProjectGraphDroppedMembership[];
  /** Parents the tree refused (a cycle, Default Project, an unknown parent, too deep). */
  droppedParents: ProjectGraphDroppedParent[];
  /** Knowledge settings whose item is not present after the entities were written. */
  droppedKnowledgeSettings: ProjectGraphDroppedKnowledgeSetting[];
};

export type ProjectGraphDroppedKnowledgeSetting = {
  projectId: string;
  itemType: "memory" | "workspace" | "source";
  itemId: string;
};

export type ProjectGraphApplyKnowledgeSetting = {
  targetProjectId: string;
  itemType: "memory" | "workspace" | "source";
  targetItemId: string;
  passOn: boolean;
  inheritedAccess: "use" | "none" | null;
  /** `named`: searched only when a call names it; `auto`: searched automatically, said outright. Absent: the item's default. */
  searchMode?: KnowledgeSearchMode;
};

export type ProjectGraphDroppedParent = {
  projectId: string;
  parentId: string;
  /** The refusal code, one of the `project_parent_*` codes. */
  reason: string;
};

export type ProjectGraphApplyInput = {
  projects: ProjectGraphApplyProject[];
  memberships: ProjectGraphApplyMembership[];
  globalLinks?: Array<{
    entityType: GlobalLinkEntityType;
    targetEntityId: string;
    access?: ResourceAccessPolicy;
  }>;
  /** Written after the memberships; one whose item did not arrive is dropped and reported. */
  knowledgeSettings?: ProjectGraphApplyKnowledgeSetting[];
};

export type ProjectsBackupState = {
  schemaVersion: 1;
  projects: Array<{
    id: string;
    name: string;
    description: string | null;
    avatar?: ProjectAvatar;
    /** Legacy field from the short-lived icon-only implementation. */
    icon?: string | null;
    /** Optional for compatibility with backups created before server-side pinning. */
    pinned?: boolean;
    /** Optional for compatibility with backups created before Project Workspace defaults. */
    defaultWorkspaceId?: string | null;
    /** Optional for compatibility with snapshots created before project parents: absent means top level. */
    parentId?: string | null;
    /** Optional for compatibility with snapshots created before project account pool bindings. */
    allowedPools?: string[] | null;
    /** Optional for compatibility with snapshots created before project account pool bindings. */
    defaultPoolId?: string | null;
    /** The stored allowed pools could not be read, which a restore keeps (`Project.allowedPoolsUnreadable`). */
    allowedPoolsUnreadable?: true;
    createdAt: string;
    updatedAt: string;
  }>;
  links: ProjectLink[];
  sessions: Array<{
    sessionKey: string;
    projectId: string;
    updatedAt: string;
  }>;
  /**
   * Direct project-to-source edges needed to compensate a project graph change.
   * Fold source configuration remains owned by the context-sources subsystem.
   * Optional for snapshots created before these edges moved into 1p.db.
   */
  projectFoldSources?: Array<{
    projectId: string;
    sourceId: string;
    priority: number;
    createdAt: string;
  }>;
  /** Optional for snapshots created before project browser profile bindings existed. */
  browserProfiles?: ProjectBrowserProfile[];
  /** Optional for snapshots created before global resource links existed. */
  globalLinks?: GlobalLink[];
  /**
   * Knowledge-inheritance exceptions (private-repo/1p/plans/projects/sections/07-project-parents.md C4).
   * Optional for snapshots created before project parents; absent restores
   * every project at the defaults.
   */
  knowledgeSettings?: Array<{
    projectId: string;
    itemType: "memory" | "workspace" | "source";
    itemId: string;
    passOn: boolean;
    inheritedAccess: "use" | "none" | null;
    /** Absent in snapshots made before the setting existed: the item's default. */
    searchMode?: KnowledgeSearchMode | null;
    updatedAt: string;
  }>;
};
