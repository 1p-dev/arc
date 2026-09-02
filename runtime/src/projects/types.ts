export const DEFAULT_PROJECT_ID = "00000000-0000-0000-0000-000000000000";
export const DEFAULT_PROJECT_NAME = "Default Project";
export const ENGRAM_AGENT_ID = "engram";
export const PASSTHROUGH_AGENT_ID = "passthrough";
/** Ordinary agents seeded into a project once, while remaining removable. */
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
] as const;

export const PROJECT_AVATAR_KINDS = ["default", "icon", "initials", "image"] as const;

export type ProjectLocalIconName = (typeof PROJECT_LOCAL_ICON_NAMES)[number];
export type ProjectAvatar =
  | { kind: "default" }
  | { kind: "initials" }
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
  createdAt: string;
  updatedAt: string;
  counts: ProjectLinkCounts;
};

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
  inheritedProjectIds?: string[];
  entityType: ProjectEntityType;
};

export type ResolvedEntityLink = {
  entityType: ProjectEntityType;
  entityId: string;
  access: ResourceAccessPolicy;
  projectAccess: ResourceAccessPolicy | null;
  globalAccess: ResourceAccessPolicy | null;
  projectIds: string[];
  global: boolean;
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
  skillName?: string;
  skillLibrary?: "skills" | "skill-data";
};

export type ProjectGraphScope = { kind: "project"; projectId: string } | { kind: "allProjects" };

export type ProjectGraphProject = {
  sourceId: string;
  name: string;
  description: string | null;
  /** Source-side identity. Portable import must resolve it through an entity map. */
  defaultWorkspaceSourceId: string | null;
  avatar?: ProjectAvatar;
  isDefault: boolean;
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

export type ProjectGraphSnapshot = {
  projects: ProjectGraphProject[];
  memberships: ProjectGraphMembership[];
  globalLinks: ProjectGraphGlobalLink[];
};

export type ProjectGraphApplyProject = {
  targetId: string;
  name: string;
  description: string | null;
  avatar?: ProjectAvatar;
  create: boolean;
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
};

export type ProjectGraphApplyInput = {
  projects: ProjectGraphApplyProject[];
  memberships: ProjectGraphApplyMembership[];
  globalLinks?: Array<{
    entityType: GlobalLinkEntityType;
    targetEntityId: string;
    access?: ResourceAccessPolicy;
  }>;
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
   * Optional for snapshots created before these edges moved into easy.db.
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
};
