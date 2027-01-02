import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { seededHarnessAgentIdsHere } from "../agents/agent-harness/seeded-here.js";
import { isSeededHarnessAgentId } from "../agents/agent-harness/seeded.js";
import { observePoolFence } from "../agents/routing/pool-fence-seen.js";
import { normalizeInitialsAvatarValue } from "../canon/initials-avatar.js";
import { prepareProjectInstructionsForDeleteSync } from "../instructions/store.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { DEFAULT_AGENT_ID, parseAgentSessionKey } from "../routing/session-key.js";
import {
  assertProjectParentAllowed,
  listProjectChildren,
  orderParentsFirst,
  readProjectName,
  readProjectParentId,
  readProjectParentIds,
  validateProjectForest,
  writeProjectParent,
} from "./ancestry.js";
import {
  assertProjectEntityPresent,
  isProjectEntityAbsent,
  projectEntityTypesWithPresenceCheck,
} from "./entity-presence.js";
import { emitProjectsChanged } from "./events.js";
import { searchModeCarried } from "./knowledge-inheritance-rule.js";
import { resolveInheritedAccess } from "./knowledge-inheritance.js";
import { parseKnowledgeItemId, parseKnowledgeItemType } from "./knowledge-item-ref.js";
import {
  deleteKnowledgeSettingsForItem,
  exportKnowledgeSettings,
  insertKnowledgeSettings,
  readKnowledgeSetting,
  readProjectDefaultWorkspaceIds,
  setKnowledgeSetting,
  type KnowledgeSettingRow,
} from "./knowledge-settings.js";
import { PROJECT_POOL_ID_PATTERN, readStoredAllowedPools, UNREADABLE_ALLOWED_POOLS_JSON } from "./pool-read.js";
import { ProjectRefusal, isProjectRefusalCode, projectParentInvalid } from "./project-refusal.js";
import { assertProjectSkillRootEmpty } from "./skills-store.js";
import {
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  DEFAULT_PROJECT_AGENT_IDS,
  ENGRAM_AGENT_ID,
  GLOBAL_LINK_ENTITY_TYPES,
  PASSTHROUGH_AGENT_ID,
  PROJECT_AVATAR_KINDS,
  PROJECT_ENTITY_TYPES,
  PROJECT_LOCAL_ICON_NAMES,
  RESOURCE_ACCESS_POLICIES,
  type GlobalLink,
  type GlobalLinkEntityType,
  type Project,
  type ProjectAvatar,
  type ProjectGraphApplyInput,
  type ProjectGraphApplyResult,
  type ProjectGraphDroppedMembership,
  type ProjectGraphDroppedParent,
  type ProjectGraphScope,
  type ProjectGraphSnapshot,
  type ProjectEntityType,
  type ProjectLink,
  type ProjectsBackupState,
  type RequiredAgentProjectReconcileInput,
  type RequiredAgentProjectReconcileResult,
  type ResourceAccessPolicy,
  type ResolvedEntityLink,
  type ResolveEntityLinksInput,
  type SetGlobalLinkInput,
  type SetProjectLinkInput,
} from "./types.js";

export {
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  DEFAULT_PROJECT_AGENT_IDS,
  ENGRAM_AGENT_ID,
  GLOBAL_LINK_ENTITY_TYPES,
  PASSTHROUGH_AGENT_ID,
  PROJECT_AVATAR_KINDS,
  PROJECT_ENTITY_TYPES,
  PROJECT_LOCAL_ICON_NAMES,
  PROJECT_MAX_DEPTH,
  RESOURCE_ACCESS_POLICIES,
} from "./types.js";
export type {
  GlobalLink,
  GlobalLinkEntityType,
  InheritedEntityAccess,
  Project,
  ProjectRecord,
  ProjectAvatar,
  ProjectBrowserProfile,
  ProjectLocalIconName,
  ProjectGraphApplyInput,
  ProjectGraphApplyKnowledgeSetting,
  ProjectGraphApplyResult,
  ProjectGraphDroppedKnowledgeSetting,
  ProjectGraphDroppedMembership,
  ProjectGraphDroppedParent,
  ProjectGraphGlobalLink,
  ProjectGraphKnowledgeSetting,
  ProjectGraphScope,
  ProjectGraphSnapshot,
  ProjectEntityType,
  ProjectLink,
  ProjectLinkCounts,
  ProjectsBackupState,
  RequiredAgentProjectReconcileInput,
  RequiredAgentProjectReconcileResult,
  ResourceAccessPolicy,
  ResolvedEntityLink,
  ResolveEntityLinksInput,
  SetGlobalLinkInput,
  SetProjectLinkInput,
} from "./types.js";

type ProjectRow = {
  id: string;
  name: string;
  description: string | null;
  avatar_kind: string;
  avatar_value: string | null;
  default_workspace_id: string | null;
  allowed_pools_json: string | null;
  default_pool_id: string | null;
  created_at: string;
  updated_at: string;
  agent_count: number;
  workspace_count: number;
  memory_count: number;
  job_count: number;
  flow_count: number;
  scheduled_task_count: number;
  contact_list_count: number;
  team_count: number;
};

const SINGLE_PROJECT_ENTITY_TYPES = new Set<ProjectEntityType>(["job", "scheduled_task"]);
const log = createSubsystemLogger("projects");
const systemAgentState = globalThis as typeof globalThis & {
  __playerOneProjectSystemAgentIds?: Set<string>;
};
const systemAgentIds = (systemAgentState.__playerOneProjectSystemAgentIds ??= new Set<string>());
const DEFAULT_ONLY_SYSTEM_AGENT_IDS = new Set([ENGRAM_AGENT_ID]);
// Reserved System agents keep fixed derived membership independent of tag sync:
// engram stays in Default Project only, passthrough is a member of every project.
const RESERVED_SYSTEM_AGENT_IDS = new Set([ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID]);

function isEngramSessionKey(sessionKey: string): boolean {
  return parseAgentSessionKey(sessionKey)?.agentId === ENGRAM_AGENT_ID;
}

function isSingleProjectEntityType(entityType: ProjectEntityType): boolean {
  return SINGLE_PROJECT_ENTITY_TYPES.has(entityType);
}

function isDerivedAgent(entityType: ProjectEntityType, entityId: string): boolean {
  return entityType === "agent" && (RESERVED_SYSTEM_AGENT_IDS.has(entityId) || systemAgentIds.has(entityId));
}

function isPrimaryAgent(entityType: ProjectEntityType, entityId: string): boolean {
  return entityType === "agent" && entityId === DEFAULT_AGENT_ID;
}

/**
 * Whether an agent is in projects by rule rather than by anyone's choice: the
 * primary agent (required everywhere), a System agent (derived), or an agent
 * seeded into every project (General, the seeded harness agents). Its project list says nothing about which
 * project its own work belongs to.
 */
export function isRuleMemberAgent(agentIdValue: string): boolean {
  const agentId = agentIdValue.trim().toLowerCase();
  return (
    isDerivedAgent("agent", agentId) ||
    isPrimaryAgent("agent", agentId) ||
    (DEFAULT_PROJECT_AGENT_IDS as readonly string[]).includes(agentId) ||
    (isSeededHarnessAgentId(agentId) && seededHarnessAgentIdsHere().includes(agentId))
  );
}

/** Whether the entity's projects are fixed by rule, so a write that changes them is refused: main and the System agents. */
export function hasFixedProjects(entityType: ProjectEntityType, entityId: string): boolean {
  return isDerivedAgent(entityType, entityId) || isPrimaryAgent(entityType, entityId);
}

function assertMutableEntity(entityType: ProjectEntityType, entityId: string): void {
  if (hasFixedProjects(entityType, entityId)) {
    throw new Error("project_entity_membership_immutable");
  }
}

function allProjectIds(db: DatabaseSync): string[] {
  return (
    db
      .prepare("SELECT id FROM projects ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, name COLLATE NOCASE, id")
      .all(DEFAULT_PROJECT_ID) as Array<{ id: string }>
  ).map((row) => row.id);
}

function derivedAgentProjectIds(db: DatabaseSync, agentId: string): string[] | null {
  if (DEFAULT_ONLY_SYSTEM_AGENT_IDS.has(agentId)) {
    return [DEFAULT_PROJECT_ID];
  }
  if (agentId === PASSTHROUGH_AGENT_ID || systemAgentIds.has(agentId)) {
    return allProjectIds(db);
  }
  return null;
}

function nonEmpty(value: unknown, error: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) {
    throw new Error(error);
  }
  return text;
}

const PROJECT_ICON_REF_PATTERN = /^(?:mdi|ph|tabler):[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROJECT_IMAGE_REVISION_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;

function normalizeProjectPoolId(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  const poolId = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!poolId || !PROJECT_POOL_ID_PATTERN.test(poolId)) {
    throw new Error("project_pool_id_invalid");
  }
  return poolId;
}

function normalizeProjectAllowedPools(value: unknown): string[] | null {
  if (value === null) {
    return null;
  }
  if (!Array.isArray(value)) {
    throw new Error("project_allowed_pools_invalid");
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const poolId = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (!poolId || !PROJECT_POOL_ID_PATTERN.test(poolId)) {
      throw new Error("project_allowed_pools_invalid");
    }
    if (!seen.has(poolId)) {
      seen.add(poolId);
      out.push(poolId);
    }
  }
  return out;
}

/** The allowed-pools fields of a stored project: its list, or that it cannot be read (`readStoredAllowedPools`). */
function allowedPoolsFields(raw: string | null): { allowedPools?: string[]; allowedPoolsUnreadable?: true } {
  const stored = readStoredAllowedPools(raw);
  if (stored.state === "unreadable") {
    return { allowedPoolsUnreadable: true };
  }
  return stored.state === "list" ? { allowedPools: stored.poolIds } : {};
}

export function normalizeProjectAvatar(
  value: ProjectAvatar | undefined,
  options?: { strictInitials?: boolean },
): ProjectAvatar {
  if (value === undefined) {
    return { kind: "default" };
  }
  if (!value || typeof value !== "object" || !PROJECT_AVATAR_KINDS.includes(value.kind)) {
    throw new Error("invalid_project_avatar");
  }
  if (value.kind === "default") {
    return { kind: "default" };
  }
  if (value.kind === "initials") {
    const raw = value.value;
    if (raw === undefined || raw === null) {
      return { kind: "initials" };
    }
    if (typeof raw !== "string") {
      if (options?.strictInitials) {
        throw new Error("invalid_project_avatar_initials");
      }
      return { kind: "initials" };
    }
    if (!raw.trim()) {
      return { kind: "initials" };
    }
    const normalized = normalizeInitialsAvatarValue(raw);
    if (!normalized) {
      if (options?.strictInitials) {
        throw new Error("invalid_project_avatar_initials");
      }
      return { kind: "initials" };
    }
    return { kind: "initials", value: normalized };
  }
  const avatarValue = typeof value.value === "string" ? value.value.trim() : "";
  if (value.kind === "icon") {
    const localIcon = avatarValue.startsWith("lucide:") ? avatarValue.slice(7) : "";
    if (
      (localIcon && (PROJECT_LOCAL_ICON_NAMES as readonly string[]).includes(localIcon)) ||
      PROJECT_ICON_REF_PATTERN.test(avatarValue)
    ) {
      return { kind: "icon", value: avatarValue };
    }
    throw new Error("invalid_project_avatar_icon");
  }
  if (!PROJECT_IMAGE_REVISION_PATTERN.test(avatarValue)) {
    throw new Error("invalid_project_avatar_image");
  }
  return { kind: "image", value: avatarValue };
}

function avatarFromRow(kind: string, value: string | null): ProjectAvatar {
  return normalizeProjectAvatar({ kind, ...(value ? { value } : {}) } as ProjectAvatar);
}

function avatarFromBackup(avatar: ProjectAvatar | undefined, legacyIcon?: string | null): ProjectAvatar {
  if (avatar) {
    return normalizeProjectAvatar(avatar);
  }
  const icon = legacyIcon?.trim();
  return icon ? normalizeProjectAvatar({ kind: "icon", value: `lucide:${icon}` }) : { kind: "default" };
}

export function assertProjectEntityType(value: unknown): ProjectEntityType {
  if (typeof value === "string" && PROJECT_ENTITY_TYPES.includes(value as ProjectEntityType)) {
    return value as ProjectEntityType;
  }
  throw new Error("invalid_project_entity_type");
}

export function assertGlobalLinkEntityType(value: unknown): GlobalLinkEntityType {
  if (typeof value === "string" && GLOBAL_LINK_ENTITY_TYPES.includes(value as GlobalLinkEntityType)) {
    return value as GlobalLinkEntityType;
  }
  throw new Error("invalid_global_link_entity_type");
}

export function assertResourceAccessPolicy(value: unknown): ResourceAccessPolicy {
  if (typeof value === "string" && RESOURCE_ACCESS_POLICIES.includes(value as ResourceAccessPolicy)) {
    return value as ResourceAccessPolicy;
  }
  throw new Error("invalid_resource_access");
}

function projectLinkFromRow(row: Record<string, unknown>): ProjectLink {
  const entityType = assertProjectEntityType(row.entity_type);
  const entityId = String(row.entity_id);
  return {
    projectId: String(row.project_id),
    entityType,
    entityId,
    access: assertResourceAccessPolicy(row.access),
    createdAt: String(row.created_at),
    mutable: !isDerivedAgent(entityType, entityId) && !isPrimaryAgent(entityType, entityId),
  };
}

function globalLinkFromRow(row: Record<string, unknown>): GlobalLink {
  return {
    entityType: assertGlobalLinkEntityType(row.entity_type),
    entityId: String(row.entity_id),
    access: assertResourceAccessPolicy(row.access),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function selectProjectsSql(where = ""): string {
  return `SELECT p.*,
      SUM(CASE WHEN l.entity_type = 'agent' THEN 1 ELSE 0 END) AS agent_count,
      SUM(CASE WHEN l.entity_type = 'workspace' THEN 1 ELSE 0 END) AS workspace_count,
      SUM(CASE WHEN l.entity_type = 'memory' THEN 1 ELSE 0 END) AS memory_count,
      SUM(CASE WHEN l.entity_type = 'job' THEN 1 ELSE 0 END) AS job_count,
      SUM(CASE WHEN l.entity_type = 'flow' THEN 1 ELSE 0 END) AS flow_count,
      SUM(CASE WHEN l.entity_type = 'scheduled_task' THEN 1 ELSE 0 END) AS scheduled_task_count,
      SUM(CASE WHEN l.entity_type = 'contact_list' THEN 1 ELSE 0 END) AS contact_list_count,
      SUM(CASE WHEN l.entity_type = 'team' THEN 1 ELSE 0 END) AS team_count
    FROM projects p
    LEFT JOIN project_links l ON l.project_id = p.id
    ${where}
    GROUP BY p.id`;
}

function rowToProject(row: ProjectRow, parentId: string | null): Project {
  const defaultPoolId = row.default_pool_id?.trim() || undefined;
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    avatar: avatarFromRow(row.avatar_kind, row.avatar_value),
    defaultWorkspaceId: row.default_workspace_id,
    parentId,
    ...allowedPoolsFields(row.allowed_pools_json),
    ...(defaultPoolId ? { defaultPoolId } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    counts: {
      agent:
        (row.agent_count ?? 0) +
        systemAgentIds.size +
        1 + // passthrough is derived into every project
        (row.id === DEFAULT_PROJECT_ID ? DEFAULT_ONLY_SYSTEM_AGENT_IDS.size : 0),
      workspace: row.workspace_count ?? 0,
      memory: row.memory_count ?? 0,
      job: row.job_count ?? 0,
      flow: row.flow_count ?? 0,
      scheduled_task: row.scheduled_task_count ?? 0,
      contact_list: row.contact_list_count ?? 0,
      team: row.team_count ?? 0,
    },
  };
}

/** One read of the parent pointers per list, never one per row. */
function projectsFromRows(db: DatabaseSync, rows: ProjectRow[]): Project[] {
  const parents = readProjectParentIds(db);
  return rows.map((row) => rowToProject(row, parents.get(row.id) ?? null));
}

function requireProject(db: DatabaseSync, projectId: string): void {
  if (!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)) {
    throw new Error("project_not_found");
  }
}

function assertProjectNameAvailable(db: DatabaseSync, name: string, excludeProjectId?: string): void {
  const existing = excludeProjectId
    ? db.prepare("SELECT 1 FROM projects WHERE name = ? COLLATE NOCASE AND id <> ? LIMIT 1").get(name, excludeProjectId)
    : db.prepare("SELECT 1 FROM projects WHERE name = ? COLLATE NOCASE LIMIT 1").get(name);
  if (existing) {
    throw new Error("project_name_exists");
  }
}

function normalizeProjectIds(projectIds: string[]): string[] {
  return [...new Set(projectIds.map((id) => id.trim()).filter(Boolean))];
}

const PROJECT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Project IDs are durable path components as well as database identities. */
export function assertProjectId(value: unknown): string {
  const projectId = nonEmpty(value, "project_id_required");
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error("invalid_project_id");
  }
  return projectId;
}

function normalizeProjectDefaultWorkspaceId(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  return nonEmpty(value, "project_default_workspace_id_required");
}

function defaultWorkspaceProjectsForEntity(
  db: DatabaseSync,
  entityType: ProjectEntityType,
  entityId: string,
): Array<{ id: string; name: string }> {
  if (entityType !== "workspace") {
    return [];
  }
  return db
    .prepare(
      `SELECT id, name FROM projects
        WHERE default_workspace_id = ?
        ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, name COLLATE NOCASE, id`,
    )
    .all(entityId, DEFAULT_PROJECT_ID) as Array<{ id: string; name: string }>;
}

function assertProjectDefaultWorkspaceLinkChange(
  db: DatabaseSync,
  projectId: string,
  entityType: ProjectEntityType,
  entityId: string,
  nextAccess: ResourceAccessPolicy | null,
): void {
  if (entityType !== "workspace" || nextAccess === "manage") {
    return;
  }
  const project = db.prepare("SELECT name, default_workspace_id FROM projects WHERE id = ?").get(projectId) as
    | { name: string; default_workspace_id: string | null }
    | undefined;
  if (project?.default_workspace_id === entityId) {
    throw new Error(`cannot_change_project_default_workspace_link:${project.name}`);
  }
}

function insertLinks(
  db: DatabaseSync,
  entityType: ProjectEntityType,
  entityId: string,
  projectIds: string[],
  createdAt: string,
  access: ResourceAccessPolicy = "use",
): number {
  if (isSingleProjectEntityType(entityType) && projectIds.length !== 1) {
    throw new Error("project_single_assignment_required");
  }
  const insert = db.prepare(
    `INSERT OR IGNORE INTO project_links (project_id, entity_type, entity_id, created_at, access)
     VALUES (?, ?, ?, ?, ?)`,
  );
  let changed = 0;
  for (const projectId of projectIds) {
    requireProject(db, projectId);
    changed += Number(insert.run(projectId, entityType, entityId, createdAt, access).changes ?? 0);
  }
  return changed;
}

/**
 * The Default Project fallback is a move, not a demotion. Re-homing used to
 * take `insertLinks`' "use" default, which silently dropped the access the
 * member already held: a Workspace created with manage came out of its
 * project's deletion readable but unmanageable, so a scoped `workspace_delete`
 * refused it with `workspace_manage_access_required` and nothing could remove
 * it (#403). Memory Spaces share the same links and lost write policy the same
 * way. Carry what the member had; never grant more than that.
 */
function strongestAccess(values: Iterable<ResourceAccessPolicy>): ResourceAccessPolicy {
  for (const value of values) {
    if (value === "manage") {
      return "manage";
    }
  }
  return "use";
}

export function setSystemAgentIds(agentIds: string[]): void {
  // Main stays the canonical primary agent even if its tag set includes System.
  // Keeping its direct links makes repair counts accurate and idempotent.
  const next = new Set(
    agentIds.map((id) => id.trim()).filter((id) => id && !RESERVED_SYSTEM_AGENT_IDS.has(id) && id !== DEFAULT_AGENT_ID),
  );
  const unchanged = next.size === systemAgentIds.size && [...next].every((id) => systemAgentIds.has(id));
  systemAgentIds.clear();
  for (const agentId of next) {
    systemAgentIds.add(agentId);
  }
  const db = getPlayerOneDb();
  const remove = db.prepare("DELETE FROM project_links WHERE entity_type = 'agent' AND entity_id = ?");
  db.exec("BEGIN IMMEDIATE");
  try {
    remove.run(PASSTHROUGH_AGENT_ID);
    remove.run(ENGRAM_AGENT_ID);
    for (const agentId of systemAgentIds) {
      remove.run(agentId);
    }
    if (!systemAgentIds.has(DEFAULT_AGENT_ID)) {
      insertLinks(db, "agent", DEFAULT_AGENT_ID, allProjectIds(db), new Date().toISOString());
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (!unchanged) {
    emitProjectsChanged({ action: "system_agents_set", entityType: "agent" });
  }
}

export function reconcilePrimaryAgentProjectLinks(agentIdValue: string = DEFAULT_AGENT_ID): number {
  const agentId = nonEmpty(agentIdValue, "project_entity_id_required");
  if (isDerivedAgent("agent", agentId)) {
    return 0;
  }
  const db = getPlayerOneDb();
  db.exec("BEGIN IMMEDIATE");
  let changed = 0;
  try {
    changed = insertLinks(db, "agent", agentId, allProjectIds(db), new Date().toISOString());
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (changed > 0) {
    emitProjectsChanged({
      action: "primary_agent_reconcile",
      entityType: "agent",
      entityId: agentId,
    });
  }
  return changed;
}

export function reconcileRequiredAgentProjectLinks(
  input: RequiredAgentProjectReconcileInput = {},
): RequiredAgentProjectReconcileResult {
  const primaryAgentId = nonEmpty(input.primaryAgentId ?? DEFAULT_AGENT_ID, "project_entity_id_required");
  const db = getPlayerOneDb();
  const countMissingPrimaryLinks = () => {
    const linked = new Set(
      (
        db
          .prepare("SELECT project_id FROM project_links WHERE entity_type = 'agent' AND entity_id = ?")
          .all(primaryAgentId) as Array<{ project_id: string }>
      ).map((row) => row.project_id),
    );
    return allProjectIds(db).filter((projectId) => !linked.has(projectId)).length;
  };
  const missingBefore = countMissingPrimaryLinks();
  if (input.systemAgentIds !== undefined) {
    setSystemAgentIds(input.systemAgentIds);
  }
  const directlyAdded = reconcilePrimaryAgentProjectLinks(primaryAgentId);
  const missingAfter = isDerivedAgent("agent", primaryAgentId) ? 0 : countMissingPrimaryLinks();
  return {
    primaryAgentId,
    primaryLinksAdded: Math.max(directlyAdded, missingBefore - missingAfter),
    systemAgentIds: [...systemAgentIds].toSorted(),
  };
}

export function listProjects(): Project[] {
  const db = getPlayerOneDb();
  const rows = db
    .prepare(`${selectProjectsSql()} ORDER BY CASE WHEN p.id = ? THEN 0 ELSE 1 END, p.name COLLATE NOCASE, p.id`)
    .all(DEFAULT_PROJECT_ID) as unknown as ProjectRow[];
  return projectsFromRows(db, rows);
}

export function listPinnedProjectIds(): string[] {
  return (
    getPlayerOneDb().prepare("SELECT id FROM projects WHERE is_pinned = 1 ORDER BY created_at, id").all() as Array<{
      id: string;
    }>
  ).map((row) => row.id);
}

export function getProject(projectIdValue: string): Project | null {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  const db = getPlayerOneDb();
  const row = db.prepare(selectProjectsSql("WHERE p.id = ?")).get(projectId) as ProjectRow | undefined;
  return row ? rowToProject(row, readProjectParentId(db, projectId)) : null;
}

export function resolveProjectIdByIdOrName(value: string): string {
  const query = nonEmpty(value, "project_id_required");
  const db = getPlayerOneDb();
  const byId = db.prepare("SELECT id FROM projects WHERE id = ?").get(query) as { id: string } | undefined;
  if (byId) {
    return byId.id;
  }
  const byName = db
    .prepare("SELECT id FROM projects WHERE name = ? COLLATE NOCASE ORDER BY created_at, id LIMIT 2")
    .all(query) as Array<{ id: string }>;
  if (byName.length === 0) {
    throw new Error("project_not_found");
  }
  if (byName.length > 1) {
    throw new Error("project_name_ambiguous");
  }
  return byName[0].id;
}

export function createProject(input: {
  name: string;
  description?: string | null;
  avatar?: ProjectAvatar;
  /** Null or absent: a top-level project. */
  parentId?: string | null;
  /** Optional account pool IDs this project's agents may use freely. */
  allowedPools?: string[] | null;
  /** Optional default account pool ID for this project. */
  defaultPoolId?: string | null;
}): Project {
  const name = nonEmpty(input.name, "project_name_required");
  const description = input.description?.trim() || null;
  const avatar = normalizeProjectAvatar(input.avatar, { strictInitials: true });
  const parentId = input.parentId === undefined ? null : normalizeProjectParentId(input.parentId);
  const allowedPools = input.allowedPools === undefined ? null : normalizeProjectAllowedPools(input.allowedPools);
  const defaultPoolId = input.defaultPoolId === undefined ? null : normalizeProjectPoolId(input.defaultPoolId);
  const id = randomUUID();
  const now = new Date().toISOString();
  const db = getPlayerOneDb();
  assertProjectNameAvailable(db, name);
  const seededHarnessAgents = seededHarnessAgentsForNewProject();
  db.exec("BEGIN IMMEDIATE");
  try {
    // Asserted inside the same transaction as the insert, so a refused parent
    // leaves no project behind and a concurrent move cannot slip between.
    assertProjectParentAllowed(db, { projectId: null, parentId, name });
    db.prepare(
      `INSERT INTO projects (id, name, description, avatar_kind, avatar_value, allowed_pools_json, default_pool_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      name,
      description,
      avatar.kind,
      "value" in avatar && avatar.value !== undefined ? avatar.value : null,
      allowedPools === null ? null : JSON.stringify(allowedPools),
      defaultPoolId,
      now,
      now,
    );
    if (parentId !== null) {
      writeProjectParent(db, id, parentId);
    }
    if (!isDerivedAgent("agent", DEFAULT_AGENT_ID)) {
      insertLinks(db, "agent", DEFAULT_AGENT_ID, [id], now);
    }
    for (const agentId of [...DEFAULT_PROJECT_AGENT_IDS, ...seededHarnessAgents]) {
      insertLinks(db, "agent", agentId, [id], now);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  observePoolFence();
  emitProjectsChanged({ action: "create", projectId: id, ...(parentId !== null ? { parentId } : {}) });
  return getProject(id)!;
}

/**
 * The seeded harness agents a new project starts with, as it starts with
 * General (Frank, 21 Nov 2026; `agents/agent-harness/projects.ts`). Read
 * before the project's transaction; an unreadable row makes a project without
 * them rather than no project.
 */
function seededHarnessAgentsForNewProject(): string[] {
  try {
    return seededHarnessAgentIdsHere();
  } catch (error) {
    log.warn(
      `evt=project-seeded-harness-agents-unread the new project starts without the seeded harness agents: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
}

/** A parent from outside the store: null (top level) or a project id. Anything else is malformed. */
function normalizeProjectParentId(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  const parentId = typeof value === "string" ? value.trim() : "";
  if (!PROJECT_ID_PATTERN.test(parentId)) {
    throw projectParentInvalid();
  }
  return parentId;
}

/**
 * Move a project, and with it its whole subtree, under `parentId` (null: top
 * level). The caller holds `BEGIN IMMEDIATE` and has checked the project
 * exists. Project content stays under `projects/<id>/`, so a move touches no
 * file, and it writes nothing to any chat: a notice per chat in a subtree is
 * the event-loop stall `sessions/session-project-change.ts` records.
 */
function moveProjectParent(
  db: DatabaseSync,
  projectId: string,
  parentId: string | null,
  now: string,
): { changed: boolean; previousParentId: string | null } {
  const previousParentId = readProjectParentId(db, projectId);
  if (previousParentId === parentId) {
    return { changed: false, previousParentId };
  }
  assertProjectParentAllowed(db, { projectId, parentId });
  writeProjectParent(db, projectId, parentId);
  db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(now, projectId);
  return { changed: true, previousParentId };
}

function announceProjectParentSet(projectId: string, parentId: string | null, previousParentId: string | null): void {
  log.info(
    `evt=project_parent_set project=${projectId} parent=${parentId ?? "none"} previous=${previousParentId ?? "none"}`,
  );
  emitProjectsChanged({ action: "parent_set", projectId, parentId, previousParentId });
}

/** Give a project a parent, or make it top level with null. Its subtree moves with it. */
export function setProjectParent(projectIdValue: string, parentIdValue: string | null): Project {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  const parentId = normalizeProjectParentId(parentIdValue);
  const db = getPlayerOneDb();
  let move: { changed: boolean; previousParentId: string | null } = { changed: false, previousParentId: null };
  db.exec("BEGIN IMMEDIATE");
  try {
    requireProject(db, projectId);
    move = moveProjectParent(db, projectId, parentId, new Date().toISOString());
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (move.changed) {
    announceProjectParentSet(projectId, parentId, move.previousParentId);
  }
  return getProject(projectId)!;
}

export function updateProject(
  projectIdValue: string,
  input: {
    name?: string;
    description?: string | null;
    avatar?: ProjectAvatar;
    /** Undefined leaves the parent; null makes the project top level. */
    parentId?: string | null;
    /** Undefined leaves allowedPools; null clears it, so only `defaultPoolId` is allowed, or Default Pool without one. */
    allowedPools?: string[] | null;
    /** Undefined leaves defaultPoolId; null clears it, so chats use the first allowed pool, or Default Pool with no list. */
    defaultPoolId?: string | null;
  },
): Project {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  const current = getProject(projectId);
  if (!current) {
    throw new Error("project_not_found");
  }
  const name = input.name === undefined ? current.name : nonEmpty(input.name, "project_name_required");
  if (projectId === DEFAULT_PROJECT_ID && name !== DEFAULT_PROJECT_NAME) {
    throw new Error("cannot_rename_default_project");
  }
  const description = input.description === undefined ? current.description : input.description?.trim() || null;
  const avatar =
    input.avatar === undefined ? current.avatar : normalizeProjectAvatar(input.avatar, { strictInitials: true });
  const parentId = input.parentId === undefined ? undefined : normalizeProjectParentId(input.parentId);
  const allowedPools = input.allowedPools === undefined ? undefined : normalizeProjectAllowedPools(input.allowedPools);
  const defaultPoolId =
    input.defaultPoolId === undefined ? (current.defaultPoolId ?? null) : normalizeProjectPoolId(input.defaultPoolId);
  const now = new Date().toISOString();
  const db = getPlayerOneDb();
  if (input.name !== undefined) {
    assertProjectNameAvailable(db, name, projectId);
  }
  let move: { changed: boolean; previousParentId: string | null } = { changed: false, previousParentId: null };
  db.exec("BEGIN IMMEDIATE");
  try {
    // The same move as setProjectParent, in this update's transaction, so a
    // refused parent leaves the name and the rest untouched too.
    if (parentId !== undefined) {
      move = moveProjectParent(db, projectId, parentId, now);
    }
    db.prepare(
      `UPDATE projects
          SET name = ?, description = ?, avatar_kind = ?, avatar_value = ?,
              default_pool_id = ?, updated_at = ?
        WHERE id = ?`,
    ).run(
      name,
      description,
      avatar.kind,
      "value" in avatar && avatar.value !== undefined ? avatar.value : null,
      defaultPoolId,
      now,
      projectId,
    );
    // Written only when it is what changed: a stored list that cannot be read stays so until somebody chooses again.
    if (allowedPools !== undefined) {
      db.prepare("UPDATE projects SET allowed_pools_json = ? WHERE id = ?").run(
        allowedPools === null ? null : JSON.stringify(allowedPools),
        projectId,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  observePoolFence();
  emitProjectsChanged({ action: "update", projectId });
  if (move.changed && parentId !== undefined) {
    announceProjectParentSet(projectId, parentId, move.previousParentId);
  }
  return getProject(projectId)!;
}

/** Set this project's local Workspace override. Null leaves inheritance open for a future hierarchy. */
export function setProjectDefaultWorkspace(projectIdValue: string, workspaceIdValue: string | null): Project {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  const defaultWorkspaceId = normalizeProjectDefaultWorkspaceId(workspaceIdValue);
  const db = getPlayerOneDb();
  requireProject(db, projectId);
  if (defaultWorkspaceId) {
    const link = db
      .prepare(
        `SELECT access FROM project_links
          WHERE project_id = ? AND entity_type = 'workspace' AND entity_id = ?`,
      )
      .get(projectId, defaultWorkspaceId) as { access: string } | undefined;
    if (link?.access !== "manage") {
      throw new Error("project_default_workspace_requires_manage");
    }
  }
  // The pass-on default follows the default Workspace, so re-pointing it would
  // silently change what sub-projects get. Both Workspaces keep their state.
  // A first default (an import, a repair) takes the ruled default instead.
  const previousDefaultId = readProjectDefaultWorkspaceIds(db, [projectId]).get(projectId) ?? null;
  const keptPassOn =
    previousDefaultId === null || previousDefaultId === defaultWorkspaceId
      ? []
      : [previousDefaultId, defaultWorkspaceId]
          .filter((id): id is string => id !== null)
          .map((id) => ({ id, passOn: readKnowledgeSetting(db, projectId, "workspace", id).passOn }));
  let changes = 0;
  // A savepoint, not BEGIN: a portable import calls this inside its own transaction.
  db.exec("SAVEPOINT project_default_workspace");
  try {
    const result = db
      .prepare(
        `UPDATE projects
            SET default_workspace_id = ?, updated_at = ?
          WHERE id = ? AND default_workspace_id IS NOT ?`,
      )
      .run(defaultWorkspaceId, new Date().toISOString(), projectId, defaultWorkspaceId);
    changes = Number(result.changes ?? 0);
    for (const { id, passOn } of changes > 0 ? keptPassOn : []) {
      setKnowledgeSetting({ projectId, itemType: "workspace", itemId: id, passOn });
    }
    db.exec("RELEASE project_default_workspace");
  } catch (error) {
    db.exec("ROLLBACK TO project_default_workspace");
    db.exec("RELEASE project_default_workspace");
    throw error;
  }
  if (changes > 0) {
    emitProjectsChanged({ action: "default_workspace_set", projectId });
  }
  return getProject(projectId)!;
}

/** Set a Project default only while it is still missing. The existing choice always wins. */
export function setProjectDefaultWorkspaceIfMissing(projectIdValue: string, workspaceIdValue: string): Project {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  const defaultWorkspaceId = nonEmpty(workspaceIdValue, "project_default_workspace_id_required");
  const db = getPlayerOneDb();
  requireProject(db, projectId);
  const link = db
    .prepare(
      `SELECT access FROM project_links
        WHERE project_id = ? AND entity_type = 'workspace' AND entity_id = ?`,
    )
    .get(projectId, defaultWorkspaceId) as { access: string } | undefined;
  if (link?.access !== "manage") {
    throw new Error("project_default_workspace_requires_manage");
  }
  const result = db
    .prepare(
      `UPDATE projects
          SET default_workspace_id = ?, updated_at = ?
        WHERE id = ? AND default_workspace_id IS NULL`,
    )
    .run(defaultWorkspaceId, new Date().toISOString(), projectId);
  if (Number(result.changes ?? 0) > 0) {
    emitProjectsChanged({ action: "default_workspace_set", projectId });
  }
  return getProject(projectId)!;
}

/** Updates `projects.is_pinned` on `db` without emitting; caller owns the transaction and `emitProjectsChanged`. */
export function writeProjectPinnedInTx(db: DatabaseSync, projectIdValue: string, pinned: boolean): boolean {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  requireProject(db, projectId);
  const next = pinned ? 1 : 0;
  const result = db
    .prepare("UPDATE projects SET is_pinned = ? WHERE id = ? AND is_pinned <> ?")
    .run(next, projectId, next);
  return Number(result.changes ?? 0) > 0;
}

export function setProjectPinned(projectIdValue: string, pinned: boolean): boolean {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  const changed = writeProjectPinnedInTx(getPlayerOneDb(), projectId, pinned);
  if (changed) {
    emitProjectsChanged({ action: "pin_set", projectId, pinned });
  }
  return changed;
}

function assertProjectHasNoChildren(db: DatabaseSync, projectId: string): void {
  const children = listProjectChildren(projectId);
  if (children.length === 0) {
    return;
  }
  const names = new Intl.ListFormat("en", { style: "long", type: "conjunction" }).format(
    children.map((child) => child.name),
  );
  const project = readProjectName(db, projectId) ?? "this project";
  throw new ProjectRefusal("project_has_children", `Move ${names} out of ${project} first.`, {
    children,
  });
}

/** What a delete changed: the project, the chats moved to Default and the members left with no other project. */
export type ProjectDeleteResult = {
  id: string;
  name: string;
  parentId: string | null;
  sessionsMoved: number;
  /** Members whose only project this was, by entity type; they now sit in Default Project. */
  movedToDefault: Partial<Record<ProjectEntityType, number>>;
};

export function countProjects(): number {
  const row = getPlayerOneDb().prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number };
  return Number(row.n);
}

export function deleteProject(projectIdValue: string): ProjectDeleteResult {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  if (projectId === DEFAULT_PROJECT_ID) {
    throw new Error("cannot_delete_default_project");
  }
  const db = getPlayerOneDb();
  requireProject(db, projectId);
  const name = String((db.prepare("SELECT name FROM projects WHERE id = ?").get(projectId) as { name: string }).name);
  const parentId = readProjectParentId(db, projectId);
  let sessionsMoved = 0;
  const movedToDefault: Partial<Record<ProjectEntityType, number>> = {};
  // Before anything is touched: the operator moves the children first, and
  // the parent pointer's foreign key would otherwise answer with a raw error.
  assertProjectHasNoChildren(db, projectId);
  // The Project's own instruction file lives in the same content root as its
  // skills. Deletion is already confirmed and itemised by the time we get here,
  // so clear it -- but only when nothing else remains, so the skill-content
  // guard below still refuses a Project holding skills and no operator content
  // is discarded for a deletion that then fails.
  prepareProjectInstructionsForDeleteSync(projectId);
  assertProjectSkillRootEmpty(projectId);
  const affected = db
    .prepare("SELECT entity_type, entity_id, access FROM project_links WHERE project_id = ?")
    .all(projectId) as Array<{ entity_type: string; entity_id: string; access: string }>;
  // Members that no longer exist go with the project instead of being re-homed
  // into Default Project, where they would land as permanent orphans.
  const rehomed = affected.filter(
    (link) => !isProjectEntityAbsent(assertProjectEntityType(link.entity_type), link.entity_id),
  );
  const now = new Date().toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    // Again inside the write lock: a child filed under it since the check above.
    assertProjectHasNoChildren(db, projectId);
    sessionsMoved = Number(
      db
        .prepare("UPDATE session_projects SET project_id = ?, updated_at = ? WHERE project_id = ?")
        .run(DEFAULT_PROJECT_ID, now, projectId).changes ?? 0,
    );
    db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    const hasLink = db.prepare("SELECT 1 FROM project_links WHERE entity_type = ? AND entity_id = ? LIMIT 1");
    for (const link of rehomed) {
      const entityType = assertProjectEntityType(link.entity_type);
      if (!hasLink.get(entityType, link.entity_id)) {
        insertLinks(db, entityType, link.entity_id, [DEFAULT_PROJECT_ID], now, assertResourceAccessPolicy(link.access));
        movedToDefault[entityType] = (movedToDefault[entityType] ?? 0) + 1;
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  observePoolFence();
  emitProjectsChanged({ action: "delete", projectId });
  return { id: projectId, name, parentId, sessionsMoved, movedToDefault };
}

export function linkEntity(
  entityTypeValue: ProjectEntityType,
  entityIdValue: string,
  projectIdValues: string | string[],
): void {
  const entityType = assertProjectEntityType(entityTypeValue);
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  const projectIds = normalizeProjectIds(Array.isArray(projectIdValues) ? projectIdValues : [projectIdValues]);
  if (projectIds.length === 0) {
    throw new Error("project_id_required");
  }
  assertMutableEntity(entityType, entityId);
  assertProjectEntityPresent(entityType, entityId);
  if (isSingleProjectEntityType(entityType)) {
    if (projectIds.length !== 1) {
      throw new Error("project_single_assignment_required");
    }
    setEntityProjects(entityType, entityId, projectIds);
    return;
  }
  const changed = insertLinks(getPlayerOneDb(), entityType, entityId, projectIds, new Date().toISOString());
  if (changed > 0) {
    emitProjectsChanged({ action: "link", entityType, entityId, projectIds });
  }
}

export function getProjectLink(
  projectIdValue: string,
  entityTypeValue: ProjectEntityType,
  entityIdValue: string,
): ProjectLink | null {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  const entityType = assertProjectEntityType(entityTypeValue);
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  const db = getPlayerOneDb();
  requireProject(db, projectId);
  const row = db
    .prepare(
      `SELECT project_id, entity_type, entity_id, access, created_at
       FROM project_links
      WHERE project_id = ? AND entity_type = ? AND entity_id = ?`,
    )
    .get(projectId, entityType, entityId) as Record<string, unknown> | undefined;
  return row ? projectLinkFromRow(row) : null;
}

export function setProjectLink(input: SetProjectLinkInput): ProjectLink {
  const projectId = nonEmpty(input.projectId, "project_id_required");
  const entityType = assertProjectEntityType(input.entityType);
  const entityId = nonEmpty(input.entityId, "project_entity_id_required");
  const access = assertResourceAccessPolicy(input.access ?? "use");
  assertMutableEntity(entityType, entityId);
  assertProjectEntityPresent(entityType, entityId);
  const db = getPlayerOneDb();
  requireProject(db, projectId);
  assertProjectDefaultWorkspaceLinkChange(db, projectId, entityType, entityId, access);
  const current = getProjectLink(projectId, entityType, entityId);
  if (current?.access === access) {
    return current;
  }
  const now = new Date().toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    if (isSingleProjectEntityType(entityType)) {
      db.prepare("DELETE FROM project_links WHERE entity_type = ? AND entity_id = ? AND project_id <> ?").run(
        entityType,
        entityId,
        projectId,
      );
    }
    db.prepare(
      `INSERT INTO project_links (project_id, entity_type, entity_id, created_at, access)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, entity_type, entity_id) DO UPDATE SET access = excluded.access`,
    ).run(projectId, entityType, entityId, now, access);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  emitProjectsChanged({ action: "link_access_set", projectId, entityType, entityId });
  return getProjectLink(projectId, entityType, entityId)!;
}

export function deleteProjectLink(
  projectIdValue: string,
  entityTypeValue: ProjectEntityType,
  entityIdValue: string,
): boolean {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  const entityType = assertProjectEntityType(entityTypeValue);
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  assertMutableEntity(entityType, entityId);
  const db = getPlayerOneDb();
  requireProject(db, projectId);
  assertProjectDefaultWorkspaceLinkChange(db, projectId, entityType, entityId, null);
  const changed =
    Number(
      db
        .prepare(
          `DELETE FROM project_links
      WHERE project_id = ? AND entity_type = ? AND entity_id = ?`,
        )
        .run(projectId, entityType, entityId).changes ?? 0,
    ) > 0;
  if (changed) {
    emitProjectsChanged({ action: "link_delete", projectId, entityType, entityId });
  }
  return changed;
}

/**
 * The projects that link an entity of any type under this id (a job, a flow, a team, an agent...). The app fence reads
 * what a request names by its values, so it asks of an id it cannot place by name which projects hold it.
 */
export function listProjectIdsLinkingEntityId(entityIdValue: string): string[] {
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  const rows = getPlayerOneDb()
    .prepare("SELECT DISTINCT project_id FROM project_links WHERE entity_id = ?")
    .all(entityId) as Array<{ project_id: string }>;
  return rows.map((row) => row.project_id);
}

export function getGlobalLink(entityTypeValue: GlobalLinkEntityType, entityIdValue: string): GlobalLink | null {
  const entityType = assertGlobalLinkEntityType(entityTypeValue);
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  const row = getPlayerOneDb()
    .prepare(
      `SELECT entity_type, entity_id, access, created_at, updated_at
       FROM global_links WHERE entity_type = ? AND entity_id = ?`,
    )
    .get(entityType, entityId) as Record<string, unknown> | undefined;
  return row ? globalLinkFromRow(row) : null;
}

export function listGlobalLinks(entityTypeValue?: GlobalLinkEntityType): GlobalLink[] {
  const entityType = entityTypeValue === undefined ? undefined : assertGlobalLinkEntityType(entityTypeValue);
  const rows = (
    entityType
      ? getPlayerOneDb()
          .prepare(
            `SELECT entity_type, entity_id, access, created_at, updated_at
           FROM global_links WHERE entity_type = ? ORDER BY created_at, entity_id`,
          )
          .all(entityType)
      : getPlayerOneDb()
          .prepare(
            `SELECT entity_type, entity_id, access, created_at, updated_at
           FROM global_links
          WHERE entity_type IN ('workspace', 'memory')
          ORDER BY entity_type, created_at, entity_id`,
          )
          .all()
  ) as Array<Record<string, unknown>>;
  return rows.map(globalLinkFromRow);
}

export function setGlobalLink(input: SetGlobalLinkInput): GlobalLink {
  const entityType = assertGlobalLinkEntityType(input.entityType);
  const entityId = nonEmpty(input.entityId, "project_entity_id_required");
  const access = assertResourceAccessPolicy(input.access ?? "use");
  assertMutableEntity(entityType, entityId);
  const current = getGlobalLink(entityType, entityId);
  if (current?.access === access) {
    return current;
  }
  const now = new Date().toISOString();
  getPlayerOneDb()
    .prepare(
      `INSERT INTO global_links (entity_type, entity_id, access, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(entity_type, entity_id) DO UPDATE
       SET access = excluded.access, updated_at = excluded.updated_at`,
    )
    .run(entityType, entityId, access, now, now);
  emitProjectsChanged({ action: "global_link_set", entityType, entityId });
  return getGlobalLink(entityType, entityId)!;
}

export type UnmanageableResource = {
  entityType: GlobalLinkEntityType;
  entityId: string;
  projectIds: string[];
};

/**
 * Shared resources that no project or global connection can manage: every link
 * they hold grants `use` only. Such a resource is readable and listable and
 * refuses every mutation, including its own deletion, which reads as a broken
 * delete rather than as a policy (#403).
 *
 * This answers the link half of the question and nothing else. A Workspace that
 * belongs to an agent or to a Memory Space is manageable through its owner and
 * has no link of its own, and that ownership lives in another service's
 * database, so the caller filters owner-bound entities out. Callers that cannot
 * do that should treat the result as candidates rather than as findings.
 */
export function listUnmanageableResources(): UnmanageableResource[] {
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT link.entity_type, link.entity_id, GROUP_CONCAT(link.project_id) AS project_ids
         FROM project_links link
        WHERE link.entity_type IN ('workspace', 'memory')
          AND NOT EXISTS (
                SELECT 1 FROM global_links global
                 WHERE global.entity_type = link.entity_type
                   AND global.entity_id = link.entity_id
                   AND global.access = 'manage')
        GROUP BY link.entity_type, link.entity_id
       HAVING SUM(CASE WHEN link.access = 'manage' THEN 1 ELSE 0 END) = 0
        ORDER BY link.entity_type, link.entity_id`,
    )
    .all() as Array<{ entity_type: string; entity_id: string; project_ids: string | null }>;
  return rows.map((row) => ({
    entityType: assertGlobalLinkEntityType(row.entity_type),
    entityId: row.entity_id,
    projectIds: (row.project_ids ?? "").split(",").filter(Boolean),
  }));
}

export function deleteGlobalLink(entityTypeValue: GlobalLinkEntityType, entityIdValue: string): boolean {
  const entityType = assertGlobalLinkEntityType(entityTypeValue);
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  assertMutableEntity(entityType, entityId);
  const changed =
    Number(
      getPlayerOneDb()
        .prepare("DELETE FROM global_links WHERE entity_type = ? AND entity_id = ?")
        .run(entityType, entityId).changes ?? 0,
    ) > 0;
  if (changed) {
    emitProjectsChanged({ action: "global_link_delete", entityType, entityId });
  }
  return changed;
}

/**
 * The merge point for a project's Memory Space and Workspace links
 * (private-repo/1p/plans/projects/sections/07-project-parents.md C4): the project's direct links, those
 * of its #285 member projects, Global links, and for Memory Spaces and
 * Workspaces what reaches the project from the levels above it. `access` is the
 * highest of the three; `projectAccess` and `projectIds` stay direct-only, so
 * no caller mistakes an ancestor for a project the item is linked to. Items
 * reached only from above are included. Jobs and every other entity type never
 * inherit.
 */
export function resolveEntityLinks(input: ResolveEntityLinksInput): ResolvedEntityLink[] {
  const entityType = assertProjectEntityType(input.entityType);
  const projectIds = [
    ...new Set(
      [input.projectId, ...(input.memberProjectIds ?? [])].map((projectId) => projectId.trim()).filter(Boolean),
    ),
  ];
  if (projectIds.length === 0) {
    throw new Error("project_id_required");
  }
  const resolved = new Map<string, ResolvedEntityLink>();
  const entry = (entityId: string): ResolvedEntityLink =>
    resolved.get(entityId) ??
    ({
      entityType,
      entityId,
      access: "use",
      projectAccess: null,
      globalAccess: null,
      projectIds: [],
      global: false,
      inherited: null,
    } satisfies ResolvedEntityLink);
  const settle = (current: ResolvedEntityLink) => {
    current.access =
      current.projectAccess === "manage" || current.globalAccess === "manage" || current.inherited?.access === "manage"
        ? "manage"
        : "use";
    resolved.set(current.entityId, current);
  };
  const merge = (link: ProjectLink | GlobalLink, source: { projectId?: string; global?: boolean }) => {
    const current = entry(link.entityId);
    if (source.projectId && !current.projectIds.includes(source.projectId)) {
      current.projectIds.push(source.projectId);
    }
    if (source.projectId && (current.projectAccess === null || link.access === "manage")) {
      current.projectAccess = link.access;
    }
    if (source.global) {
      current.global = true;
      current.globalAccess = link.access;
    }
    settle(current);
  };
  for (const projectId of projectIds) {
    for (const link of listLinksForProject(projectId, entityType)) {
      merge(link, { projectId });
    }
  }
  if ((entityType === "memory" || entityType === "workspace") && input.inheritFromAncestors !== false) {
    for (const item of resolveInheritedAccess(projectIds[0], entityType).values()) {
      if (item.access === "none") {
        continue;
      }
      const current = entry(item.itemId);
      current.inherited = {
        access: item.access,
        fromProjectId: item.fromProjectId,
        fromProjectName: item.fromProjectName,
        depth: item.depth,
      };
      settle(current);
    }
  }
  const globalEntityType = GLOBAL_LINK_ENTITY_TYPES.find((candidate) => candidate === entityType);
  if (globalEntityType) {
    for (const link of listGlobalLinks(globalEntityType)) {
      merge(link, { global: true });
    }
  }
  return [...resolved.values()]
    .map((link) => ({ ...link, projectIds: link.projectIds.toSorted() }))
    .toSorted((left, right) => left.entityId.localeCompare(right.entityId));
}

export function unlinkEntity(entityTypeValue: ProjectEntityType, entityIdValue: string, projectIdValue: string): void {
  const entityType = assertProjectEntityType(entityTypeValue);
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  assertMutableEntity(entityType, entityId);
  const db = getPlayerOneDb();
  requireProject(db, projectId);
  assertProjectDefaultWorkspaceLinkChange(db, projectId, entityType, entityId, null);
  // Resolved before the transaction: the answer comes from another subsystem's
  // database, which has no business running inside an 1p.db write lock.
  const absent = isProjectEntityAbsent(entityType, entityId);
  db.exec("BEGIN IMMEDIATE");
  try {
    const removed = db
      .prepare("SELECT access FROM project_links WHERE project_id = ? AND entity_type = ? AND entity_id = ?")
      .get(projectId, entityType, entityId) as { access: string } | undefined;
    db.prepare("DELETE FROM project_links WHERE project_id = ? AND entity_type = ? AND entity_id = ?").run(
      projectId,
      entityType,
      entityId,
    );
    // An entity that runs out of memberships normally falls back to Default
    // Project so it stays reachable. One that no longer exists must not: that
    // fallback is what kept a stale reference alive in the default inventory
    // and its counts, with no way to remove it.
    if (
      !absent &&
      !db
        .prepare("SELECT 1 FROM project_links WHERE entity_type = ? AND entity_id = ? LIMIT 1")
        .get(entityType, entityId)
    ) {
      insertLinks(
        db,
        entityType,
        entityId,
        [DEFAULT_PROJECT_ID],
        new Date().toISOString(),
        removed ? assertResourceAccessPolicy(removed.access) : "use",
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  emitProjectsChanged({ action: "unlink", projectId, entityType, entityId });
}

export function setEntityProjects(
  entityTypeValue: ProjectEntityType,
  entityIdValue: string,
  projectIdValues: string[],
): void {
  const entityType = assertProjectEntityType(entityTypeValue);
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  const requested = normalizeProjectIds(projectIdValues);
  assertMutableEntity(entityType, entityId);
  // An empty list on a missing entity is the cleanup gesture for a legacy row:
  // drop the memberships outright rather than re-homing them to Default
  // Project. Asking for real memberships on a missing entity is still refused.
  const absent = isProjectEntityAbsent(entityType, entityId);
  if (requested.length > 0) {
    assertProjectEntityPresent(entityType, entityId);
  }
  const projectIds = requested.length > 0 ? requested : absent ? [] : [DEFAULT_PROJECT_ID];
  if (projectIds.length > 0 && isSingleProjectEntityType(entityType) && projectIds.length !== 1) {
    throw new Error("project_single_assignment_required");
  }
  const db = getPlayerOneDb();
  const defaultWorkspaceProjects = defaultWorkspaceProjectsForEntity(db, entityType, entityId);
  for (const project of defaultWorkspaceProjects) {
    if (!projectIds.includes(project.id)) {
      throw new Error(`cannot_change_project_default_workspace_link:${project.name}`);
    }
  }
  const defaultWorkspaceProjectIds = new Set(defaultWorkspaceProjects.map((project) => project.id));
  let removedProjectIds: string[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = new Map(
      (
        db
          .prepare("SELECT project_id, access FROM project_links WHERE entity_type = ? AND entity_id = ?")
          .all(entityType, entityId) as Array<{ project_id: string; access: string }>
      ).map((row) => [row.project_id, assertResourceAccessPolicy(row.access)]),
    );
    removedProjectIds = [...existing.keys()].filter((id) => !projectIds.includes(id));
    db.prepare("DELETE FROM project_links WHERE entity_type = ? AND entity_id = ?").run(entityType, entityId);
    const now = new Date().toISOString();
    // Only the Default Project fallback carries access forward. An explicitly
    // requested project starts from its own row, so naming a new project does
    // not import manage from one the entity is leaving.
    const carried = requested.length === 0 ? strongestAccess(existing.values()) : "use";
    for (const projectId of projectIds) {
      insertLinks(
        db,
        entityType,
        entityId,
        [projectId],
        now,
        defaultWorkspaceProjectIds.has(projectId) ? "manage" : (existing.get(projectId) ?? carried),
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  emitProjectsChanged({ action: "set", entityType, entityId, projectIds, removedProjectIds });
}

export function ensureEntityLinked(
  entityTypeValue: ProjectEntityType,
  entityIdValue: string,
  projectIdValues?: string[],
): void {
  const entityType = assertProjectEntityType(entityTypeValue);
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  if (isDerivedAgent(entityType, entityId)) {
    return;
  }
  assertProjectEntityPresent(entityType, entityId);
  const db = getPlayerOneDb();
  if (
    (projectIdValues === undefined || isSingleProjectEntityType(entityType)) &&
    db.prepare("SELECT 1 FROM project_links WHERE entity_type = ? AND entity_id = ? LIMIT 1").get(entityType, entityId)
  ) {
    return;
  }
  const requested = normalizeProjectIds(projectIdValues ?? []);
  const projectIds = requested.length > 0 ? requested : [DEFAULT_PROJECT_ID];
  const changed = insertLinks(db, entityType, entityId, projectIds, new Date().toISOString());
  if (changed > 0) {
    emitProjectsChanged({ action: "link", entityType, entityId, projectIds });
  }
}

export function deleteLinksForEntity(entityTypeValue: ProjectEntityType, entityIdValue: string): number {
  const entityType = assertProjectEntityType(entityTypeValue);
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  assertMutableEntity(entityType, entityId);
  const db = getPlayerOneDb();
  const defaultWorkspaceProjects = defaultWorkspaceProjectsForEntity(db, entityType, entityId);
  if (defaultWorkspaceProjects.length > 0) {
    throw new Error(
      `cannot_change_project_default_workspace_link:${defaultWorkspaceProjects.map((project) => project.name).join(", ")}`,
    );
  }
  let changed = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    changed += Number(
      db.prepare("DELETE FROM project_links WHERE entity_type = ? AND entity_id = ?").run(entityType, entityId)
        .changes ?? 0,
    );
    changed += Number(
      db.prepare("DELETE FROM global_links WHERE entity_type = ? AND entity_id = ?").run(entityType, entityId)
        .changes ?? 0,
    );
    if (entityType === "memory" || entityType === "workspace") {
      // A pass-on or inherited-access setting goes with the item it was for.
      changed += deleteKnowledgeSettingsForItem(entityType, entityId);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (changed > 0) {
    emitProjectsChanged({ action: "delete_links", entityType, entityId });
  }
  return changed;
}

export function listProjectsForEntity(entityTypeValue: ProjectEntityType, entityIdValue: string): Project[] {
  const entityType = assertProjectEntityType(entityTypeValue);
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  const derived = entityType === "agent" ? derivedAgentProjectIds(getPlayerOneDb(), entityId) : null;
  if (derived) {
    const wanted = new Set(derived);
    return listProjects().filter((project) => wanted.has(project.id));
  }
  const db = getPlayerOneDb();
  const rows = db
    .prepare(
      `${selectProjectsSql(`WHERE EXISTS (
      SELECT 1 FROM project_links member
      WHERE member.project_id = p.id AND member.entity_type = ? AND member.entity_id = ?
    )`)} ORDER BY CASE WHEN p.id = ? THEN 0 ELSE 1 END, p.name COLLATE NOCASE, p.id`,
    )
    .all(entityType, entityId, DEFAULT_PROJECT_ID) as unknown as ProjectRow[];
  return projectsFromRows(db, rows);
}

/**
 * Bounded single-query lookup of project IDs linked to a set of agent IDs,
 * preserving system-agent derived membership semantics (`derivedAgentProjectIds`).
 */
export function listProjectIdsByAgentIds(agentIds: readonly string[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const cleanIds = [...new Set(agentIds.map((id) => id.trim()).filter(Boolean))];
  if (cleanIds.length === 0) {
    return result;
  }
  const db = getPlayerOneDb();
  const queryIds: string[] = [];
  for (const agentId of cleanIds) {
    const derived = derivedAgentProjectIds(db, agentId);
    if (derived) {
      result.set(agentId, derived);
    } else {
      result.set(agentId, []);
      queryIds.push(agentId);
    }
  }
  if (queryIds.length === 0) {
    return result;
  }
  const placeholders = queryIds.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT l.entity_id AS entity_id, l.project_id AS project_id
       FROM project_links l
       INNER JOIN projects p ON p.id = l.project_id
       WHERE l.entity_type = 'agent' AND l.entity_id IN (${placeholders})
       ORDER BY CASE WHEN p.id = ? THEN 0 ELSE 1 END, p.name COLLATE NOCASE, p.id`,
    )
    .all(...queryIds, DEFAULT_PROJECT_ID) as Array<{ entity_id: string; project_id: string }>;
  for (const row of rows) {
    const list = result.get(row.entity_id);
    if (list && !list.includes(row.project_id)) {
      list.push(row.project_id);
    }
  }
  return result;
}

export function listLinksForProject(projectIdValue: string, entityTypeValue?: ProjectEntityType): ProjectLink[] {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  const db = getPlayerOneDb();
  requireProject(db, projectId);
  const entityType = entityTypeValue === undefined ? undefined : assertProjectEntityType(entityTypeValue);
  const rows = (
    entityType
      ? db
          .prepare(
            `SELECT project_id, entity_type, entity_id, access, created_at FROM project_links
         WHERE project_id = ? AND entity_type = ? ORDER BY created_at, entity_id`,
          )
          .all(projectId, entityType)
      : db
          .prepare(
            `SELECT project_id, entity_type, entity_id, access, created_at FROM project_links
         WHERE project_id = ? ORDER BY entity_type, created_at, entity_id`,
          )
          .all(projectId)
  ) as Array<Record<string, unknown>>;
  const links = rows.map(projectLinkFromRow);
  if (entityType === undefined || entityType === "agent") {
    const project = getProject(projectId)!;
    for (const agentId of systemAgentIds) {
      links.push({
        projectId,
        entityType: "agent",
        entityId: agentId,
        access: "use",
        createdAt: project.createdAt,
        mutable: false,
      });
    }
    if (!links.some((link) => link.entityId === PASSTHROUGH_AGENT_ID)) {
      links.push({
        projectId,
        entityType: "agent",
        entityId: PASSTHROUGH_AGENT_ID,
        access: "use",
        createdAt: project.createdAt,
        mutable: false,
      });
    }
    if (projectId === DEFAULT_PROJECT_ID && !links.some((link) => link.entityId === ENGRAM_AGENT_ID)) {
      links.push({
        projectId,
        entityType: "agent",
        entityId: ENGRAM_AGENT_ID,
        access: "use",
        createdAt: project.createdAt,
        mutable: false,
      });
    }
  }
  return links.toSorted(
    (a, b) =>
      a.entityType.localeCompare(b.entityType) ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.entityId.localeCompare(b.entityId),
  );
}

/**
 * Every entity's projects, in the ONE order the rest of this module uses.
 *
 * This used to order the links by `created_at, project_id`, and both halves of
 * that were wrong. `created_at` is an ISO string at millisecond resolution, so
 * two projects created inside the same millisecond tie, and the tie broke on
 * `project_id` -- a random UUID. The membership a caller read back was then in
 * an order decided by luck: green on a slow machine, reversed on a fast one
 * (the v0.3.202 battery, `general` and `main` both flipped). The derived-agent
 * branch below never had the problem because it takes `allProjectIds`, and
 * `listProjectsForEntity` never had it either, so the same question already had
 * a settled answer -- Default Project first, then by name, then by id. The
 * links now read in that order too, which also makes the two readers in
 * `notification-projects.ts` agree: one of them takes `[0]` from here and the
 * other takes `[0]` from `listProjectsForEntity`.
 *
 * The join is LEFT so a link whose project is gone still comes back (rows are
 * unchanged, only their order is); those sort last, where they cannot displace
 * a real project from the front.
 */
export function bulkMembership(entityTypeValue: ProjectEntityType): Record<string, string[]> {
  const entityType = assertProjectEntityType(entityTypeValue);
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT l.entity_id AS entity_id, l.project_id AS project_id
         FROM project_links l
         LEFT JOIN projects p ON p.id = l.project_id
        WHERE l.entity_type = ?
        ORDER BY l.entity_id,
                 CASE WHEN p.id IS NULL THEN 2 WHEN p.id = ? THEN 0 ELSE 1 END,
                 p.name COLLATE NOCASE,
                 l.project_id`,
    )
    .all(entityType, DEFAULT_PROJECT_ID) as Array<{ entity_id: string; project_id: string }>;
  const result: Record<string, string[]> = {};
  for (const row of rows) {
    (result[row.entity_id] ??= []).push(row.project_id);
  }
  if (entityType === "agent") {
    const projectIds = allProjectIds(getPlayerOneDb());
    for (const agentId of systemAgentIds) {
      result[agentId] = [...projectIds];
    }
    result[PASSTHROUGH_AGENT_ID] = [...projectIds];
    result[ENGRAM_AGENT_ID] = [DEFAULT_PROJECT_ID];
  }
  return result;
}

/**
 * Bounded lookup of linked project ids for a specific set of entities (uses `idx_project_links_entity`,
 * never scans all `project_links`). For `"agent"` entities, mirrors `listProjectsForEntity` for derived
 * system/passthrough agents and assigns `[DEFAULT_PROJECT_ID]` to agents with no explicit `project_links` row.
 */
export function listProjectIdsForEntities(
  entityTypeValue: ProjectEntityType,
  entityIds: readonly string[],
): Map<string, string[]> {
  const entityType = assertProjectEntityType(entityTypeValue);
  const ids = [...new Set(entityIds.map((value) => value.trim()).filter(Boolean))];
  const result = new Map<string, string[]>();
  if (ids.length === 0) {
    return result;
  }
  const db = getPlayerOneDb();
  const queryIds: string[] = [];
  for (const id of ids) {
    const derived = entityType === "agent" ? derivedAgentProjectIds(db, id) : null;
    if (derived) {
      result.set(id, [...derived]);
    } else {
      queryIds.push(id);
    }
  }
  for (let offset = 0; offset < queryIds.length; offset += 500) {
    const batch = queryIds.slice(offset, offset + 500);
    const placeholders = batch.map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT DISTINCT entity_id, project_id
           FROM project_links
          WHERE entity_type = ? AND entity_id IN (${placeholders})
          ORDER BY entity_id, project_id`,
      )
      .all(entityType, ...batch) as Array<{ entity_id: string; project_id: string }>;
    for (const row of rows) {
      const list = result.get(row.entity_id);
      if (list) {
        list.push(row.project_id);
      } else {
        result.set(row.entity_id, [row.project_id]);
      }
    }
  }
  if (entityType === "agent") {
    for (const id of queryIds) {
      if (!result.has(id)) {
        result.set(id, [DEFAULT_PROJECT_ID]);
      }
    }
  }
  return result;
}

export function listLinkedProjectEntityIds(entityTypeValue: ProjectEntityType): string[] {
  const entityType = assertProjectEntityType(entityTypeValue);
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT DISTINCT entity_id FROM project_links
       WHERE entity_type = ? ORDER BY entity_id`,
    )
    .all(entityType) as Array<{ entity_id: string }>;
  const result = new Set(rows.map((row) => row.entity_id));
  if (entityType === "agent") {
    for (const agentId of systemAgentIds) {
      result.add(agentId);
    }
    result.add(PASSTHROUGH_AGENT_ID);
    result.add(ENGRAM_AGENT_ID);
  }
  return [...result].toSorted();
}

export function projectMembershipSet(projectIdValue: string, entityTypeValue: ProjectEntityType): Set<string> {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  const entityType = assertProjectEntityType(entityTypeValue);
  const rows = getPlayerOneDb()
    .prepare("SELECT entity_id FROM project_links WHERE project_id = ? AND entity_type = ?")
    .all(projectId, entityType) as Array<{ entity_id: string }>;
  const result = new Set(rows.map((row) => row.entity_id));
  if (entityType === "agent") {
    for (const agentId of systemAgentIds) {
      result.add(agentId);
    }
    result.add(PASSTHROUGH_AGENT_ID);
    if (projectId === DEFAULT_PROJECT_ID) {
      result.add(ENGRAM_AGENT_ID);
    }
  }
  return result;
}

export function reconcileProjectEntityIds(entityTypeValue: ProjectEntityType, entityIds: string[]): number {
  const entityType = assertProjectEntityType(entityTypeValue);
  const cleanIds = [...new Set(entityIds.map((id) => id.trim()).filter(Boolean))];
  const db = getPlayerOneDb();
  const hasLink = db.prepare("SELECT 1 FROM project_links WHERE entity_type = ? AND entity_id = ? LIMIT 1");
  const workspaceProjects = db.prepare(
    "SELECT project_id FROM project_links WHERE entity_type = 'workspace' AND entity_id = ? ORDER BY project_id",
  );
  // Where an entity nobody has linked yet lands. A flow lives in a Workspace
  // (its id is `<workspaceId>::<name>`, flowProjectEntityId), so it lands in
  // that Workspace's projects: a flow an agent wrote into a project's
  // Workspace belongs to that project, and filing it under Default made it
  // vanish from the project the agent was working in. Default only when the
  // Workspace is in no project. Every other type lands in Default as before.
  const landingProjects = (entityId: string): string[] => {
    if (entityType === "flow") {
      const separator = entityId.indexOf("::");
      if (separator > 0) {
        const projectIds = (workspaceProjects.all(entityId.slice(0, separator)) as Array<{ project_id: string }>).map(
          (row) => row.project_id,
        );
        if (projectIds.length > 0) {
          return projectIds;
        }
      }
    }
    return [DEFAULT_PROJECT_ID];
  };
  let changed = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const entityId of cleanIds) {
      if (isDerivedAgent(entityType, entityId)) {
        continue;
      }
      if (!hasLink.get(entityType, entityId)) {
        changed += insertLinks(db, entityType, entityId, landingProjects(entityId), new Date().toISOString());
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (changed > 0) {
    emitProjectsChanged({ action: "reconcile", entityType });
  }
  return changed;
}

/**
 * Drop membership rows whose entity no longer exists, for every entity type an
 * owner has claimed with a presence check.
 *
 * This is the cleanup half of validation: rows written before the write path
 * checked references are indistinguishable from valid ones by shape alone, so
 * the owning subsystem's own table is the only safe test. Valid memberships are
 * never touched, and a type nobody owns is skipped entirely.
 *
 * Deliberately separate from `reconcileProjectEntityIds`, which must stay
 * additive: several of its callers pass a project-scoped or paginated list, and
 * pruning against a partial list would delete live memberships.
 */
export function purgeAbsentProjectEntityLinks(): number {
  const entityTypes = projectEntityTypesWithPresenceCheck();
  if (entityTypes.length === 0) {
    return 0;
  }
  const db = getPlayerOneDb();
  const absent: Array<{ entityType: ProjectEntityType; entityId: string }> = [];
  for (const entityType of entityTypes) {
    const rows = db
      .prepare("SELECT DISTINCT entity_id FROM project_links WHERE entity_type = ?")
      .all(entityType) as Array<{ entity_id: string }>;
    for (const row of rows) {
      // System and primary agents hold membership no write path may change, and
      // the store derives it rather than reading these rows. Leave them to the
      // reconcilers: an agent that is briefly missing from the registration
      // projection must not lose them here.
      if (isDerivedAgent(entityType, row.entity_id) || isPrimaryAgent(entityType, row.entity_id)) {
        continue;
      }
      if (isProjectEntityAbsent(entityType, row.entity_id)) {
        absent.push({ entityType, entityId: row.entity_id });
      }
    }
  }
  if (absent.length === 0) {
    return 0;
  }
  let changed = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const remove = db.prepare("DELETE FROM project_links WHERE entity_type = ? AND entity_id = ?");
    for (const entity of absent) {
      changed += Number(remove.run(entity.entityType, entity.entityId).changes ?? 0);
      if (entity.entityType === "memory" || entity.entityType === "workspace") {
        changed += deleteKnowledgeSettingsForItem(entity.entityType, entity.entityId);
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (changed > 0) {
    emitProjectsChanged({ action: "purge_absent_entities" });
  }
  return changed;
}

export function setSessionProjectIds(sessionKeyValues: string[], projectIdValue: string): number {
  const sessionKeys = [...new Set(sessionKeyValues.map((value) => nonEmpty(value, "session_key_required")))];
  if (sessionKeys.length === 0) {
    throw new Error("session_keys_required");
  }
  const projectId = resolveProjectIdByIdOrName(projectIdValue);
  if (projectId !== DEFAULT_PROJECT_ID && sessionKeys.some(isEngramSessionKey)) {
    throw new Error("engram_session_project_immutable");
  }
  const db = getPlayerOneDb();
  const upsert = db.prepare(
    `INSERT INTO session_projects (session_key, project_id, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(session_key) DO UPDATE SET project_id = excluded.project_id, updated_at = excluded.updated_at
     WHERE session_projects.project_id <> excluded.project_id`,
  );
  const timestamp = new Date().toISOString();
  let changed = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const sessionKey of sessionKeys) {
      changed += Number(upsert.run(sessionKey, projectId, timestamp).changes ?? 0);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (changed > 0) {
    emitProjectsChanged({ action: "session_set", projectId });
  }
  return changed;
}

export function setSessionProjectId(sessionKeyValue: string, projectIdValue: string): void {
  setSessionProjectIds([sessionKeyValue], projectIdValue);
}

/** Permanently remove authoritative project assignments for deleted chats. */
export function deleteSessionProjectIds(sessionKeyValues: string[]): number {
  const sessionKeys = [...new Set(sessionKeyValues.map((value) => value.trim()).filter(Boolean))];
  if (sessionKeys.length === 0) {
    return 0;
  }
  const db = getPlayerOneDb();
  const remove = db.prepare("DELETE FROM session_projects WHERE session_key = ?");
  const find = db.prepare("SELECT 1 AS present FROM session_projects WHERE session_key = ?");
  let changed = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const sessionKey of sessionKeys) {
      changed += Number(remove.run(sessionKey).changes ?? 0);
      if (find.get(sessionKey)) {
        throw new Error(`session_project_delete_unverified:${sessionKey}`);
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (changed > 0) {
    emitProjectsChanged({ action: "session_delete" });
  }
  return changed;
}

/**
 * Has this session been explicitly filed, as opposed to falling back to the
 * default Project? `getSessionProjectId` cannot answer this -- it returns the
 * default for both cases -- and the difference matters when deciding whether an
 * automatic stamp would overwrite somebody's deliberate choice.
 */
export function hasSessionProjectAssignment(sessionKeyValue: string): boolean {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) {
    return false;
  }
  const row = getPlayerOneDb()
    .prepare("SELECT 1 AS present FROM session_projects WHERE session_key = ?")
    .get(sessionKey) as { present: number } | undefined;
  return row !== undefined;
}

export function getSessionProjectId(sessionKeyValue: string): string {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) {
    return DEFAULT_PROJECT_ID;
  }
  if (isEngramSessionKey(sessionKey)) {
    return DEFAULT_PROJECT_ID;
  }
  const row = getPlayerOneDb()
    .prepare("SELECT project_id FROM session_projects WHERE session_key = ?")
    .get(sessionKey) as { project_id: string } | undefined;
  return row?.project_id ?? DEFAULT_PROJECT_ID;
}

/** Copy the authoritative Project assignment when creating a child session. */
export function inheritSessionProjectId(sourceSessionKeyValue: string, targetSessionKeyValue: string): string {
  const projectId = getSessionProjectId(sourceSessionKeyValue);
  setSessionProjectId(targetSessionKeyValue, projectId);
  return projectId;
}

/**
 * Resolve stored Project assignments for many sessions without one query per
 * key. A missing authoritative row means Default Project, matching
 * `getSessionProjectId`.
 */
export function getSessionProjectIds(sessionKeyValues: string[]): Map<string, string> {
  const sessionKeys = [...new Set(sessionKeyValues.map((value) => value.trim()).filter(Boolean))];
  const result = new Map(sessionKeys.map((sessionKey) => [sessionKey, DEFAULT_PROJECT_ID]));
  if (sessionKeys.length === 0) {
    return result;
  }

  const db = getPlayerOneDb();
  for (let offset = 0; offset < sessionKeys.length; offset += 500) {
    const batch = sessionKeys.slice(offset, offset + 500);
    const placeholders = batch.map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT session_key, project_id
           FROM session_projects
          WHERE session_key IN (${placeholders})`,
      )
      .all(...batch) as Array<{ session_key: string; project_id: string }>;
    for (const row of rows) {
      if (!isEngramSessionKey(row.session_key)) {
        result.set(row.session_key, row.project_id);
      }
    }
  }
  return result;
}

export function resolveCreationProjectIds(params: {
  projectId?: unknown;
  projectIds?: unknown[];
  sessionKey?: string;
}): string[] {
  if (typeof params.projectId === "string" && params.projectId.trim()) {
    return [resolveProjectIdByIdOrName(params.projectId)];
  }
  if (Array.isArray(params.projectIds) && params.projectIds.length > 0) {
    return [
      ...new Set(
        params.projectIds.map((value) => {
          if (typeof value !== "string") {
            throw new Error("project_id_required");
          }
          return resolveProjectIdByIdOrName(value);
        }),
      ),
    ];
  }
  return [params.sessionKey ? getSessionProjectId(params.sessionKey) : DEFAULT_PROJECT_ID];
}

export function flowProjectEntityId(workspaceId: string, flowName: string): string {
  return `${workspaceId.trim()}::${flowName.trim()}`;
}

/** Capture one authoritative, stored-membership-only project graph snapshot.
 * Derived System agents and passthrough are deliberately absent: they are
 * reconstructed from the target instance's own agent rules. */
export function snapshotProjectGraph(scope: ProjectGraphScope): ProjectGraphSnapshot {
  const db = getPlayerOneDb();
  let projectIds: string[];
  if (scope.kind === "project") {
    const id = assertProjectId(scope.projectId);
    requireProject(db, id);
    projectIds = [id];
  } else if (scope.kind === "projects") {
    if (!Array.isArray(scope.projectIds) || scope.projectIds.length === 0) {
      throw new Error("project_id_required");
    }
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const rawId of scope.projectIds) {
      const id = assertProjectId(rawId);
      if (!seen.has(id)) {
        seen.add(id);
        requireProject(db, id);
        unique.push(id);
      }
    }
    projectIds = unique;
  } else {
    projectIds = allProjectIds(db);
  }

  const placeholders = projectIds.map(() => "?").join(", ");
  db.exec("BEGIN");
  try {
    const projects = db
      .prepare(
        `SELECT id, name, description, avatar_kind, avatar_value, is_pinned, default_workspace_id,
                allowed_pools_json, default_pool_id
         FROM projects WHERE id IN (${placeholders})
       ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, name COLLATE NOCASE, id`,
      )
      .all(...projectIds, DEFAULT_PROJECT_ID) as Array<{
      id: string;
      name: string;
      description: string | null;
      avatar_kind: string;
      avatar_value: string | null;
      is_pinned: number;
      default_workspace_id: string | null;
      allowed_pools_json: string | null;
      default_pool_id: string | null;
    }>;
    const memberships = db
      .prepare(
        `SELECT project_id, entity_type, entity_id, access FROM project_links
       WHERE project_id IN (${placeholders})
         AND NOT (entity_type = 'agent' AND entity_id = ?)
       ORDER BY project_id, entity_type, entity_id`,
      )
      .all(...projectIds, DEFAULT_AGENT_ID) as Array<{
      project_id: string;
      entity_type: string;
      entity_id: string;
      access: string;
    }>;
    const globalLinks = db
      .prepare(
        `SELECT entity_type, entity_id, access, created_at, updated_at
         FROM global_links
        WHERE entity_type IN ('workspace', 'memory')
        ORDER BY entity_type, created_at, entity_id`,
      )
      .all() as Array<Record<string, unknown>>;
    const parents = readProjectParentIds(db);
    const inScope = new Set(projectIds);
    const knowledgeSettings = exportKnowledgeSettings(db).filter((setting) => inScope.has(setting.projectId));
    db.exec("COMMIT");
    return {
      projects: projects.map((project) => {
        const defaultPoolId = project.default_pool_id?.trim() || undefined;
        return {
          sourceId: project.id,
          name: project.name,
          description: project.description,
          defaultWorkspaceSourceId: project.default_workspace_id,
          avatar: avatarFromRow(project.avatar_kind, project.avatar_value),
          isDefault: project.id === DEFAULT_PROJECT_ID,
          isPinned: project.is_pinned === 1,
          // A one-project scope still names its parent: the importer keeps it
          // only when the archive carries that parent too.
          parentSourceId: parents.get(project.id) ?? null,
          ...allowedPoolsFields(project.allowed_pools_json),
          ...(defaultPoolId ? { defaultPoolId } : {}),
        };
      }),
      memberships: memberships.map((membership) => ({
        sourceProjectId: membership.project_id,
        entityType: assertProjectEntityType(membership.entity_type),
        sourceEntityId: membership.entity_id,
        access: assertResourceAccessPolicy(membership.access),
      })),
      globalLinks: globalLinks.map((link) => ({
        entityType: assertGlobalLinkEntityType(link.entity_type),
        sourceEntityId: String(link.entity_id),
        access: assertResourceAccessPolicy(link.access),
      })),
      knowledgeSettings: knowledgeSettings.map((setting) => ({
        sourceProjectId: setting.projectId,
        itemType: setting.itemType,
        sourceItemId: setting.itemId,
        passOn: setting.passOn,
        inheritedAccess: setting.inheritedAccess,
        ...searchModeCarried(setting.searchMode),
      })),
    };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Create mapped projects and apply successful resource memberships in one
 * final 1p.db transaction. Callers must omit skipped or failed resources. */
export function applyProjectGraph(input: ProjectGraphApplyInput): ProjectGraphApplyResult {
  const db = getPlayerOneDb();
  const projects = input.projects.map((project) => ({
    targetId: assertProjectId(project.targetId),
    name: nonEmpty(project.name, "project_name_required"),
    description: project.description?.trim() || null,
    avatar: normalizeProjectAvatar(project.avatar),
    create: project.create === true,
    parentTargetId: project.parentTargetId,
    allowedPools: project.allowedPools === undefined ? undefined : normalizeProjectAllowedPools(project.allowedPools),
    allowedPoolsUnreadable: project.allowedPoolsUnreadable === true,
    defaultPoolId: project.defaultPoolId === undefined ? undefined : normalizeProjectPoolId(project.defaultPoolId),
    isPinned: project.isPinned === undefined ? undefined : project.isPinned === true,
  }));
  const requestedMemberships = input.memberships.map((membership) => ({
    targetProjectId: assertProjectId(membership.targetProjectId),
    entityType: assertProjectEntityType(membership.entityType),
    targetEntityId: nonEmpty(membership.targetEntityId, "project_entity_id_required"),
    mode: membership.mode,
    access: membership.access === undefined ? undefined : assertResourceAccessPolicy(membership.access),
  }));
  // An import runs after its entities are written, so an entity that is still
  // absent here did not make it across. Drop that membership and report it:
  // refusing the whole graph would abort an otherwise good restore over one
  // stale reference, and applying it would recreate the orphan this guard
  // exists to prevent. Callers log what was dropped.
  const droppedMemberships: ProjectGraphDroppedMembership[] = [];
  const memberships = requestedMemberships.filter((membership) => {
    if (!isProjectEntityAbsent(membership.entityType, membership.targetEntityId)) {
      return true;
    }
    droppedMemberships.push({
      entityType: membership.entityType,
      entityId: membership.targetEntityId,
    });
    return false;
  });
  const globalLinks = (input.globalLinks ?? []).map((link) => ({
    entityType: assertGlobalLinkEntityType(link.entityType),
    targetEntityId: nonEmpty(link.targetEntityId, "project_entity_id_required"),
    access: assertResourceAccessPolicy(link.access ?? "use"),
  }));
  for (const membership of memberships) {
    assertMutableEntity(membership.entityType, membership.targetEntityId);
  }
  for (const link of globalLinks) {
    assertMutableEntity(link.entityType, link.targetEntityId);
  }
  const { knowledgeSettings, droppedKnowledgeSettings } = presentKnowledgeSettings(input.knowledgeSettings ?? []);

  const droppedParents: ProjectGraphDroppedParent[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    const now = new Date().toISOString();
    const insertProject = db.prepare(
      `INSERT INTO projects
         (id, name, description, avatar_kind, avatar_value, is_pinned, allowed_pools_json, default_pool_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const project of projects) {
      const exists = db.prepare("SELECT 1 FROM projects WHERE id = ?").get(project.targetId);
      if (project.create) {
        if (exists) {
          throw new Error("project_already_exists");
        }
        assertProjectNameAvailable(db, project.name);
        insertProject.run(
          project.targetId,
          project.name,
          project.description,
          project.avatar.kind,
          "value" in project.avatar && project.avatar.value !== undefined ? project.avatar.value : null,
          project.isPinned === true ? 1 : 0,
          project.allowedPoolsUnreadable
            ? UNREADABLE_ALLOWED_POOLS_JSON
            : project.allowedPools === undefined || project.allowedPools === null
              ? null
              : JSON.stringify(project.allowedPools),
          project.defaultPoolId ?? null,
          now,
          now,
        );
        if (!isDerivedAgent("agent", DEFAULT_AGENT_ID)) {
          insertLinks(db, "agent", DEFAULT_AGENT_ID, [project.targetId], now);
        }
      } else if (!exists) {
        throw new Error("project_not_found");
      } else if (
        project.allowedPoolsUnreadable ||
        project.allowedPools !== undefined ||
        project.defaultPoolId !== undefined ||
        project.isPinned !== undefined
      ) {
        const sets: string[] = [];
        const params: Array<string | number | null> = [];
        if (project.allowedPoolsUnreadable) {
          sets.push("allowed_pools_json = ?");
          params.push(UNREADABLE_ALLOWED_POOLS_JSON);
        } else if (project.allowedPools !== undefined) {
          sets.push("allowed_pools_json = ?");
          params.push(project.allowedPools === null ? null : JSON.stringify(project.allowedPools));
        }
        if (project.defaultPoolId !== undefined) {
          sets.push("default_pool_id = ?");
          params.push(project.defaultPoolId);
        }
        if (project.isPinned !== undefined) {
          sets.push("is_pinned = ?");
          params.push(project.isPinned ? 1 : 0);
        }
        sets.push("updated_at = ?");
        params.push(now, project.targetId);
        db.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`).run(...params);
      }
    }
    droppedParents.push(...applyGraphParents(db, projects));

    const grouped = new Map<string, typeof memberships>();
    for (const membership of memberships) {
      requireProject(db, membership.targetProjectId);
      const key = `${membership.entityType}:${membership.targetEntityId}`;
      const group = grouped.get(key) ?? [];
      group.push(membership);
      grouped.set(key, group);
    }
    for (const group of grouped.values()) {
      const first = group[0];
      const mode = group.some((membership) => membership.mode === "set") ? "set" : "add";
      const projectIds = normalizeProjectIds(group.map((membership) => membership.targetProjectId));
      if (isSingleProjectEntityType(first.entityType) && projectIds.length !== 1) {
        throw new Error("project_single_assignment_required");
      }
      const existingAccess = new Map(
        (
          db
            .prepare("SELECT project_id, access FROM project_links WHERE entity_type = ? AND entity_id = ?")
            .all(first.entityType, first.targetEntityId) as Array<{
            project_id: string;
            access: string;
          }>
        ).map((row) => [row.project_id, assertResourceAccessPolicy(row.access)]),
      );
      const defaultWorkspaceProjects = defaultWorkspaceProjectsForEntity(db, first.entityType, first.targetEntityId);
      for (const project of defaultWorkspaceProjects) {
        const requested = group.filter((membership) => membership.targetProjectId === project.id);
        if ((mode === "set" && requested.length === 0) || requested.some((membership) => membership.access === "use")) {
          throw new Error(`cannot_change_project_default_workspace_link:${project.name}`);
        }
      }
      if (mode === "set") {
        db.prepare("DELETE FROM project_links WHERE entity_type = ? AND entity_id = ?").run(
          first.entityType,
          first.targetEntityId,
        );
      }
      const upsertProjectLink = db.prepare(
        `INSERT INTO project_links (project_id, entity_type, entity_id, created_at, access)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, entity_type, entity_id) DO UPDATE SET access = excluded.access`,
      );
      for (const projectId of projectIds) {
        const requested = new Set(
          group
            .filter((membership) => membership.targetProjectId === projectId)
            .map((membership) => membership.access)
            .filter((access): access is ResourceAccessPolicy => access !== undefined),
        );
        const access = requested.has("manage")
          ? "manage"
          : requested.has("use")
            ? "use"
            : (existingAccess.get(projectId) ?? "use");
        upsertProjectLink.run(projectId, first.entityType, first.targetEntityId, now, access);
      }
    }
    const upsertGlobalLink = db.prepare(
      `INSERT INTO global_links (entity_type, entity_id, access, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(entity_type, entity_id) DO UPDATE
         SET access = excluded.access, updated_at = excluded.updated_at`,
    );
    for (const link of globalLinks) {
      upsertGlobalLink.run(link.entityType, link.targetEntityId, link.access, now, now);
    }
    for (const setting of knowledgeSettings) {
      requireProject(db, setting.projectId);
    }
    insertKnowledgeSettings(db, knowledgeSettings);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  observePoolFence();
  emitProjectsChanged({ action: "import_graph" });
  return { droppedMemberships, droppedParents, droppedKnowledgeSettings };
}

/**
 * Knowledge settings an import asked for, split into those whose item is here
 * after the entities were written and those whose item did not make it
 * across. Dropped ones are reported, never applied: a setting for an item
 * that is not here would be a stale exception waiting for a stranger.
 */
function presentKnowledgeSettings(requested: NonNullable<ProjectGraphApplyInput["knowledgeSettings"]>): {
  knowledgeSettings: KnowledgeSettingRow[];
  droppedKnowledgeSettings: ProjectGraphApplyResult["droppedKnowledgeSettings"];
} {
  const db = getPlayerOneDb();
  const findSource = db.prepare("SELECT 1 FROM fold_sources WHERE id = ?");
  const now = new Date().toISOString();
  const knowledgeSettings: KnowledgeSettingRow[] = [];
  const droppedKnowledgeSettings: ProjectGraphApplyResult["droppedKnowledgeSettings"] = [];
  for (const setting of requested) {
    const projectId = assertProjectId(setting.targetProjectId);
    const itemType = parseKnowledgeItemType(setting.itemType);
    const itemId = parseKnowledgeItemId(setting.targetItemId);
    const absent = itemType === "source" ? !findSource.get(itemId) : isProjectEntityAbsent(itemType, itemId);
    if (absent) {
      droppedKnowledgeSettings.push({ projectId, itemType, itemId });
      continue;
    }
    knowledgeSettings.push({
      projectId,
      itemType,
      itemId,
      passOn: setting.passOn !== false,
      inheritedAccess:
        setting.inheritedAccess === "use" || setting.inheritedAccess === "none" ? setting.inheritedAccess : null,
      ...searchModeCarried(setting.searchMode),
      updatedAt: now,
    });
  }
  return { knowledgeSettings, droppedKnowledgeSettings };
}

/**
 * Set the parents an import asked for, after its projects exist and inside its
 * transaction. Each is checked against the target's whole tree as it stands,
 * parents first, so a deep or cyclic chain drops its lowest link. A refused
 * parent leaves the project where it was (a created project stays top level)
 * and is reported rather than thrown: one bad pointer must not abort a
 * restore, and applying it would break the tree.
 */
function applyGraphParents(
  db: DatabaseSync,
  projects: ReadonlyArray<{ targetId: string; parentTargetId?: string | null }>,
): ProjectGraphDroppedParent[] {
  const dropped: ProjectGraphDroppedParent[] = [];
  const requests = orderParentsFirst(
    projects.flatMap((project) =>
      project.parentTargetId === undefined ? [] : [{ id: project.targetId, parentId: project.parentTargetId }],
    ),
  );
  for (const request of requests) {
    if (readProjectParentId(db, request.id) === request.parentId) {
      continue;
    }
    try {
      const parentId = request.parentId === null ? null : normalizeProjectParentId(request.parentId);
      assertProjectParentAllowed(db, { projectId: request.id, parentId });
      writeProjectParent(db, request.id, parentId);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      if (!isProjectRefusalCode(reason) || request.parentId === null) {
        throw error;
      }
      dropped.push({ projectId: request.id, parentId: request.parentId, reason });
    }
  }
  return dropped;
}

/** Export the Projects-owned tables plus direct Fold source edges that would be
 * cascaded by a project restore. Fold source configuration does not travel. */
export function exportProjectsBackupState(): ProjectsBackupState {
  const db = getPlayerOneDb();
  const projects = db
    .prepare(
      `SELECT id, name, description, avatar_kind, avatar_value, is_pinned,
              default_workspace_id, allowed_pools_json, default_pool_id, created_at, updated_at
       FROM projects ORDER BY created_at, id`,
    )
    .all() as Array<{
    id: string;
    name: string;
    description: string | null;
    avatar_kind: string;
    avatar_value: string | null;
    is_pinned: number;
    default_workspace_id: string | null;
    allowed_pools_json: string | null;
    default_pool_id: string | null;
    created_at: string;
    updated_at: string;
  }>;
  const links = db
    .prepare(
      `SELECT project_id, entity_type, entity_id, access, created_at
       FROM project_links ORDER BY project_id, entity_type, entity_id`,
    )
    .all() as Array<{
    project_id: string;
    entity_type: string;
    entity_id: string;
    access: string;
    created_at: string;
  }>;
  const sessions = db
    .prepare("SELECT session_key, project_id, updated_at FROM session_projects ORDER BY session_key")
    .all() as Array<{ session_key: string; project_id: string; updated_at: string }>;
  const projectFoldSources = db
    .prepare(
      // search-scope-allow: the backup EXPORT. It copies the membership rows
      // verbatim into an archive; nothing reads them back as a search set.
      `SELECT project_id, source_id, priority, created_at
       FROM project_fold_sources
      ORDER BY project_id, priority DESC, source_id`,
    )
    .all() as Array<{
    project_id: string;
    source_id: string;
    priority: number;
    created_at: string;
  }>;
  const browserProfiles = db
    .prepare(
      `SELECT project_id, profile_name, is_default, created_at, updated_at
       FROM project_browser_profiles
       ORDER BY project_id, is_default DESC, profile_name`,
    )
    .all() as Array<{
    project_id: string;
    profile_name: string;
    is_default: number;
    created_at: string;
    updated_at: string;
  }>;
  const globalLinks = db
    .prepare(
      `SELECT entity_type, entity_id, access, created_at, updated_at
       FROM global_links
      WHERE entity_type IN ('workspace', 'memory')
      ORDER BY entity_type, created_at, entity_id`,
    )
    .all() as Array<Record<string, unknown>>;
  const parents = readProjectParentIds(db);
  const knowledgeSettings = exportKnowledgeSettings(db);
  return {
    schemaVersion: 1,
    projects: projects.map((row) => {
      const defaultPoolId = row.default_pool_id?.trim() || undefined;
      return {
        id: row.id,
        name: row.name,
        description: row.description,
        avatar: avatarFromRow(row.avatar_kind, row.avatar_value),
        pinned: row.is_pinned === 1,
        defaultWorkspaceId: row.default_workspace_id,
        parentId: parents.get(row.id) ?? null,
        ...allowedPoolsFields(row.allowed_pools_json),
        ...(defaultPoolId ? { defaultPoolId } : {}),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    }),
    links: links.map((row) => ({
      projectId: row.project_id,
      entityType: assertProjectEntityType(row.entity_type),
      entityId: row.entity_id,
      access: assertResourceAccessPolicy(row.access),
      createdAt: row.created_at,
    })),
    sessions: sessions.map((row) => ({
      sessionKey: row.session_key,
      projectId: row.project_id,
      updatedAt: row.updated_at,
    })),
    projectFoldSources: projectFoldSources.map((row) => ({
      projectId: row.project_id,
      sourceId: row.source_id,
      priority: row.priority,
      createdAt: row.created_at,
    })),
    browserProfiles: browserProfiles.map((row) => ({
      projectId: row.project_id,
      profileName: row.profile_name,
      isDefault: row.is_default === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
    globalLinks: globalLinks.map(globalLinkFromRow),
    knowledgeSettings,
  };
}

/** Atomically replace the Projects-owned tables and their direct Fold source
 * edges from a validated logical snapshot. Fold sources themselves must already
 * exist; SQLite rolls every delete and insert back if restoration fails. */
export function restoreProjectsBackupState(state: ProjectsBackupState): void {
  if (
    !state ||
    state.schemaVersion !== 1 ||
    !Array.isArray(state.projects) ||
    !Array.isArray(state.links) ||
    !Array.isArray(state.sessions) ||
    (state.projectFoldSources !== undefined && !Array.isArray(state.projectFoldSources)) ||
    (state.browserProfiles !== undefined && !Array.isArray(state.browserProfiles)) ||
    (state.globalLinks !== undefined && !Array.isArray(state.globalLinks)) ||
    (state.knowledgeSettings !== undefined && !Array.isArray(state.knowledgeSettings))
  ) {
    throw new Error("invalid_projects_backup");
  }
  const projectFoldSources = state.projectFoldSources ?? [];
  const browserProfiles = state.browserProfiles ?? [];
  const projectIds = new Set<string>();
  const projectNames = new Set<string>();
  const projectDefaultWorkspaceIds = new Map<string, string>();
  for (const project of state.projects) {
    const id = assertProjectId(project?.id);
    const name = id === DEFAULT_PROJECT_ID ? DEFAULT_PROJECT_NAME : nonEmpty(project?.name, "project_name_required");
    const nameKey = name.toLocaleLowerCase();
    if (projectNames.has(nameKey)) {
      throw new Error("project_name_exists");
    }
    projectNames.add(nameKey);
    nonEmpty(project?.createdAt, "project_created_at_required");
    nonEmpty(project?.updatedAt, "project_updated_at_required");
    if (project.pinned !== undefined && typeof project.pinned !== "boolean") {
      throw new Error("invalid_project_pinned");
    }
    if (project.defaultWorkspaceId !== undefined) {
      const workspaceId = normalizeProjectDefaultWorkspaceId(project.defaultWorkspaceId);
      if (workspaceId) {
        projectDefaultWorkspaceIds.set(id, workspaceId);
      }
    }
    if (project.allowedPools !== undefined) {
      normalizeProjectAllowedPools(project.allowedPools);
    }
    if (project.defaultPoolId !== undefined) {
      normalizeProjectPoolId(project.defaultPoolId);
    }
    avatarFromBackup(project?.avatar, project?.icon);
    projectIds.add(id);
  }
  if (!projectIds.has(DEFAULT_PROJECT_ID)) {
    throw new Error("default_project_missing");
  }
  // Before any write: a snapshot without parentId restores flat, and a crafted
  // one with a cycle, depth four, Default Project in the tree or an unknown
  // parent is refused here.
  const forest = state.projects.map((project) => ({
    id: project.id.trim(),
    parentId:
      project.parentId === undefined || project.parentId === null ? null : normalizeProjectParentId(project.parentId),
  }));
  validateProjectForest(forest);
  const directManageWorkspaceLinks = new Set<string>();
  for (const link of state.links) {
    const projectId = assertProjectId(link?.projectId);
    if (!projectIds.has(projectId)) {
      throw new Error("project_link_project_missing");
    }
    const entityType = assertProjectEntityType(link?.entityType);
    const entityId = nonEmpty(link?.entityId, "project_entity_id_required");
    if (isDerivedAgent(entityType, entityId)) {
      throw new Error("project_entity_membership_immutable");
    }
    nonEmpty(link?.createdAt, "project_link_created_at_required");
    const access = assertResourceAccessPolicy(link?.access ?? "use");
    if (entityType === "workspace" && access === "manage") {
      directManageWorkspaceLinks.add(`${projectId}\u0000${entityId}`);
    }
  }
  for (const [projectId, workspaceId] of projectDefaultWorkspaceIds) {
    if (!directManageWorkspaceLinks.has(`${projectId}\u0000${workspaceId}`)) {
      throw new Error("project_default_workspace_manage_link_missing");
    }
  }
  for (const session of state.sessions) {
    nonEmpty(session?.sessionKey, "session_key_required");
    if (!projectIds.has(assertProjectId(session?.projectId))) {
      throw new Error("session_project_missing");
    }
    nonEmpty(session?.updatedAt, "session_project_updated_at_required");
  }

  const db = getPlayerOneDb();
  const findFoldSource = db.prepare("SELECT 1 FROM fold_sources WHERE id = ? AND is_manual = 1");
  for (const edge of projectFoldSources) {
    if (!projectIds.has(assertProjectId(edge?.projectId))) {
      throw new Error("project_fold_source_project_missing");
    }
    const sourceId = nonEmpty(edge?.sourceId, "fold_source_id_required");
    if (!Number.isSafeInteger(edge?.priority)) {
      throw new Error("invalid_project_fold_source_priority");
    }
    nonEmpty(edge?.createdAt, "project_fold_source_created_at_required");
    if (!findFoldSource.get(sourceId)) {
      throw new Error("project_fold_source_source_missing");
    }
  }
  const defaultBrowserProjects = new Set<string>();
  for (const binding of browserProfiles) {
    const projectId = assertProjectId(binding?.projectId);
    if (!projectIds.has(projectId)) {
      throw new Error("project_browser_profile_project_missing");
    }
    nonEmpty(binding?.profileName, "browser_profile_required");
    if (typeof binding?.isDefault !== "boolean") {
      throw new Error("invalid_browser_profile_default");
    }
    nonEmpty(binding?.createdAt, "browser_profile_created_at_required");
    nonEmpty(binding?.updatedAt, "browser_profile_updated_at_required");
    if (binding.isDefault) {
      if (defaultBrowserProjects.has(projectId)) {
        throw new Error("multiple_default_browser_profiles");
      }
      defaultBrowserProjects.add(projectId);
    }
  }
  const knowledgeSettings = restorableKnowledgeSettings(state.knowledgeSettings ?? [], projectIds);
  for (const link of state.globalLinks ?? []) {
    const entityType = assertGlobalLinkEntityType(link?.entityType);
    const entityId = nonEmpty(link?.entityId, "project_entity_id_required");
    if (isDerivedAgent(entityType, entityId)) {
      throw new Error("project_entity_membership_immutable");
    }
    assertResourceAccessPolicy(link?.access ?? "use");
    nonEmpty(link?.createdAt, "global_link_created_at_required");
    nonEmpty(link?.updatedAt, "global_link_updated_at_required");
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    if (state.globalLinks !== undefined) {
      db.exec("DELETE FROM global_links;");
    }
    db.exec("DELETE FROM session_projects; DELETE FROM project_links; DELETE FROM projects;");
    const insertProject = db.prepare(
      `INSERT INTO projects
         (id, name, description, avatar_kind, avatar_value, is_pinned,
          default_workspace_id, allowed_pools_json, default_pool_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const parentById = new Map(forest.map((entry) => [entry.id, entry.parentId]));
    for (const project of orderParentsFirst(
      state.projects.map((entry) => ({
        ...entry,
        id: entry.id.trim(),
        parentId: parentById.get(entry.id.trim()) ?? null,
      })),
    )) {
      const avatar = avatarFromBackup(project.avatar, project.icon);
      const allowedPools =
        project.allowedPools === undefined ? null : normalizeProjectAllowedPools(project.allowedPools);
      const defaultPoolId = project.defaultPoolId === undefined ? null : normalizeProjectPoolId(project.defaultPoolId);
      insertProject.run(
        project.id.trim(),
        project.id.trim() === DEFAULT_PROJECT_ID ? DEFAULT_PROJECT_NAME : project.name.trim(),
        project.description?.trim() || null,
        avatar.kind,
        "value" in avatar && avatar.value !== undefined ? avatar.value : null,
        project.pinned === true ? 1 : 0,
        project.defaultWorkspaceId === undefined
          ? null
          : normalizeProjectDefaultWorkspaceId(project.defaultWorkspaceId),
        project.allowedPoolsUnreadable === true
          ? UNREADABLE_ALLOWED_POOLS_JSON
          : allowedPools === null
            ? null
            : JSON.stringify(allowedPools),
        defaultPoolId,
        project.createdAt.trim(),
        project.updatedAt.trim(),
      );
      if (project.parentId !== null) {
        writeProjectParent(db, project.id.trim(), project.parentId);
      }
    }
    const insertProjectFoldSource = db.prepare(
      // search-scope-allow: the backup RESTORE, the other half of the export
      // above. A write, and the only rows it writes are the ones it read.
      `INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
       VALUES (?, ?, ?, ?)`,
    );
    for (const edge of projectFoldSources) {
      insertProjectFoldSource.run(edge.projectId.trim(), edge.sourceId.trim(), edge.priority, edge.createdAt.trim());
    }
    const insertBrowserProfile = db.prepare(
      `INSERT INTO project_browser_profiles
         (project_id, profile_name, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const binding of browserProfiles) {
      insertBrowserProfile.run(
        binding.projectId.trim(),
        binding.profileName.trim().toLowerCase(),
        binding.isDefault ? 1 : 0,
        binding.createdAt.trim(),
        binding.updatedAt.trim(),
      );
    }
    const insertLink = db.prepare(
      `INSERT INTO project_links (project_id, entity_type, entity_id, created_at, access)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const link of state.links) {
      insertLink.run(
        link.projectId.trim(),
        link.entityType,
        link.entityId.trim(),
        link.createdAt.trim(),
        assertResourceAccessPolicy(link.access ?? "use"),
      );
    }
    const insertSession = db.prepare(
      "INSERT INTO session_projects (session_key, project_id, updated_at) VALUES (?, ?, ?)",
    );
    for (const session of state.sessions) {
      insertSession.run(session.sessionKey.trim(), session.projectId.trim(), session.updatedAt.trim());
    }
    const insertGlobalLink = db.prepare(
      `INSERT INTO global_links (entity_type, entity_id, access, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const link of state.globalLinks ?? []) {
      insertGlobalLink.run(
        link.entityType,
        link.entityId.trim(),
        assertResourceAccessPolicy(link.access ?? "use"),
        link.createdAt.trim(),
        link.updatedAt.trim(),
      );
    }
    // Deleting every project cascaded the settings away; the snapshot's own
    // come back. An older snapshot without them restores the defaults.
    insertKnowledgeSettings(db, knowledgeSettings);
    if (!isDerivedAgent("agent", DEFAULT_AGENT_ID)) {
      insertLinks(db, "agent", DEFAULT_AGENT_ID, [...projectIds], new Date().toISOString());
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  observePoolFence();
  emitProjectsChanged({ action: "restore" });
}

/** Validate a snapshot's knowledge settings before any write. */
function restorableKnowledgeSettings(
  rows: NonNullable<ProjectsBackupState["knowledgeSettings"]>,
  projectIds: ReadonlySet<string>,
): KnowledgeSettingRow[] {
  return rows.map((row) => {
    const projectId = assertProjectId(row?.projectId);
    if (!projectIds.has(projectId)) {
      throw new Error("project_knowledge_setting_project_missing");
    }
    if (typeof row.passOn !== "boolean") {
      throw new Error("invalid_project_knowledge_setting");
    }
    if (row.inheritedAccess !== null && row.inheritedAccess !== "use" && row.inheritedAccess !== "none") {
      throw new Error("invalid_project_knowledge_setting");
    }
    return {
      projectId,
      itemType: parseKnowledgeItemType(row.itemType),
      itemId: parseKnowledgeItemId(row.itemId),
      passOn: row.passOn,
      inheritedAccess: row.inheritedAccess,
      ...searchModeCarried(row.searchMode),
      updatedAt: nonEmpty(row.updatedAt, "project_knowledge_setting_updated_at_required"),
    };
  });
}
