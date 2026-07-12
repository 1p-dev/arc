export const DEFAULT_PROJECT_ID = "00000000-0000-0000-0000-000000000000";
export const DEFAULT_PROJECT_NAME = "Default Project";
export const PASSTHROUGH_AGENT_ID = "passthrough";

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
  entityType?: ProjectEntityType;
  entityId?: string;
  projectIds?: string[];
};

export type ProjectGraphScope =
  | { kind: "project"; projectId: string }
  | { kind: "allProjects" };

export type ProjectGraphProject = {
  sourceId: string;
  name: string;
  description: string | null;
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
    createdAt: string;
    updatedAt: string;
  }>;
  links: ProjectLink[];
  sessions: Array<{
    sessionKey: string;
    projectId: string;
    updatedAt: string;
  }>;
};
