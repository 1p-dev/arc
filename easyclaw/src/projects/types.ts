export const DEFAULT_PROJECT_ID = "00000000-0000-0000-0000-000000000000";
export const DEFAULT_PROJECT_NAME = "Default Project";
export const PASSTHROUGH_AGENT_ID = "passthrough";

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

export type Project = {
  id: string;
  name: string;
  description: string | null;
  avatar: ProjectAvatar;
  createdAt: string;
  updatedAt: string;
  counts: ProjectLinkCounts;
};

export type ProjectLink = {
  projectId: string;
  entityType: ProjectEntityType;
  entityId: string;
  createdAt: string;
  mutable?: boolean;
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

export type ProjectGraphScope =
  | { kind: "project"; projectId: string }
  | { kind: "allProjects" };

export type ProjectGraphProject = {
  sourceId: string;
  name: string;
  description: string | null;
  avatar?: ProjectAvatar;
  isDefault: boolean;
};

export type ProjectGraphMembership = {
  sourceProjectId: string;
  entityType: ProjectEntityType;
  sourceEntityId: string;
};

export type ProjectGraphSnapshot = {
  projects: ProjectGraphProject[];
  memberships: ProjectGraphMembership[];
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
};

export type ProjectGraphApplyInput = {
  projects: ProjectGraphApplyProject[];
  memberships: ProjectGraphApplyMembership[];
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
};
