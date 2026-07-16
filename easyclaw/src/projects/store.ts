import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { getEasyDb } from "../easy-db/database.js";
import { emitProjectsChanged } from "./events.js";
import { assertProjectSkillRootEmpty } from "./skills-store.js";
import {
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  PASSTHROUGH_AGENT_ID,
  PROJECT_AVATAR_KINDS,
  PROJECT_ENTITY_TYPES,
  PROJECT_LOCAL_ICON_NAMES,
  type Project,
  type ProjectAvatar,
  type ProjectGraphApplyInput,
  type ProjectGraphScope,
  type ProjectGraphSnapshot,
  type ProjectEntityType,
  type ProjectLink,
  type ProjectsBackupState,
} from "./types.js";

export {
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  PASSTHROUGH_AGENT_ID,
  PROJECT_AVATAR_KINDS,
  PROJECT_ENTITY_TYPES,
  PROJECT_LOCAL_ICON_NAMES,
} from "./types.js";
export type {
  Project,
  ProjectAvatar,
  ProjectLocalIconName,
  ProjectGraphApplyInput,
  ProjectGraphScope,
  ProjectGraphSnapshot,
  ProjectEntityType,
  ProjectLink,
  ProjectLinkCounts,
  ProjectsBackupState,
} from "./types.js";

type ProjectRow = {
  id: string;
  name: string;
  description: string | null;
  avatar_kind: string;
  avatar_value: string | null;
  created_at: string;
  updated_at: string;
  agent_count: number;
  workspace_count: number;
  memory_count: number;
  job_count: number;
  flow_count: number;
  scheduled_task_count: number;
  contact_list_count: number;
};

const SINGLE_PROJECT_ENTITY_TYPES = new Set<ProjectEntityType>(["job", "scheduled_task"]);
const systemAgentState = globalThis as typeof globalThis & {
  __easyProjectSystemAgentIds?: Set<string>;
};
const systemAgentIds = systemAgentState.__easyProjectSystemAgentIds ??= new Set<string>();

function isSingleProjectEntityType(entityType: ProjectEntityType): boolean {
  return SINGLE_PROJECT_ENTITY_TYPES.has(entityType);
}

function isDerivedAgent(entityType: ProjectEntityType, entityId: string): boolean {
  return entityType === "agent" &&
    (entityId === PASSTHROUGH_AGENT_ID || systemAgentIds.has(entityId));
}

function assertMutableEntity(entityType: ProjectEntityType, entityId: string): void {
  if (isDerivedAgent(entityType, entityId)) {
    throw new Error("project_entity_membership_immutable");
  }
}

function allProjectIds(db: DatabaseSync): string[] {
  return (db.prepare(
    "SELECT id FROM projects ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, name COLLATE NOCASE, id",
  ).all(DEFAULT_PROJECT_ID) as Array<{ id: string }>).map((row) => row.id);
}

function derivedAgentProjectIds(db: DatabaseSync, agentId: string): string[] | null {
  if (agentId === PASSTHROUGH_AGENT_ID) return [DEFAULT_PROJECT_ID];
  if (systemAgentIds.has(agentId)) return allProjectIds(db);
  return null;
}

function nonEmpty(value: unknown, error: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new Error(error);
  return text;
}

const PROJECT_ICON_REF_PATTERN = /^(?:mdi|ph|tabler):[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROJECT_IMAGE_REVISION_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;

function normalizeProjectAvatar(value: ProjectAvatar | undefined): ProjectAvatar {
  if (value === undefined) return { kind: "default" };
  if (!value || typeof value !== "object" ||
      !PROJECT_AVATAR_KINDS.includes(value.kind)) {
    throw new Error("invalid_project_avatar");
  }
  if (value.kind === "default" || value.kind === "initials") return { kind: value.kind };
  const avatarValue = typeof value.value === "string" ? value.value.trim() : "";
  if (value.kind === "icon") {
    const localIcon = avatarValue.startsWith("lucide:") ? avatarValue.slice(7) : "";
    if ((localIcon && (PROJECT_LOCAL_ICON_NAMES as readonly string[]).includes(localIcon)) ||
        PROJECT_ICON_REF_PATTERN.test(avatarValue)) {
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

function avatarFromBackup(
  avatar: ProjectAvatar | undefined,
  legacyIcon?: string | null,
): ProjectAvatar {
  if (avatar) return normalizeProjectAvatar(avatar);
  const icon = legacyIcon?.trim();
  return icon
    ? normalizeProjectAvatar({ kind: "icon", value: `lucide:${icon}` })
    : { kind: "default" };
}

export function assertProjectEntityType(value: unknown): ProjectEntityType {
  if (typeof value === "string" && PROJECT_ENTITY_TYPES.includes(value as ProjectEntityType)) {
    return value as ProjectEntityType;
  }
  throw new Error("invalid_project_entity_type");
}

function selectProjectsSql(where = ""): string {
  return `SELECT p.*,
      SUM(CASE WHEN l.entity_type = 'agent' THEN 1 ELSE 0 END) AS agent_count,
      SUM(CASE WHEN l.entity_type = 'workspace' THEN 1 ELSE 0 END) AS workspace_count,
      SUM(CASE WHEN l.entity_type = 'memory' THEN 1 ELSE 0 END) AS memory_count,
      SUM(CASE WHEN l.entity_type = 'job' THEN 1 ELSE 0 END) AS job_count,
      SUM(CASE WHEN l.entity_type = 'flow' THEN 1 ELSE 0 END) AS flow_count,
      SUM(CASE WHEN l.entity_type = 'scheduled_task' THEN 1 ELSE 0 END) AS scheduled_task_count,
      SUM(CASE WHEN l.entity_type = 'contact_list' THEN 1 ELSE 0 END) AS contact_list_count
    FROM projects p
    LEFT JOIN project_links l ON l.project_id = p.id
    ${where}
    GROUP BY p.id`;
}

function rowToProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    avatar: avatarFromRow(row.avatar_kind, row.avatar_value),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    counts: {
      agent: Number(row.agent_count ?? 0) + systemAgentIds.size,
      workspace: Number(row.workspace_count ?? 0),
      memory: Number(row.memory_count ?? 0),
      job: Number(row.job_count ?? 0),
      flow: Number(row.flow_count ?? 0),
      scheduled_task: Number(row.scheduled_task_count ?? 0),
      contact_list: Number(row.contact_list_count ?? 0),
    },
  };
}

function requireProject(db: DatabaseSync, projectId: string): void {
  if (!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)) {
    throw new Error("project_not_found");
  }
}

function assertProjectNameAvailable(
  db: DatabaseSync,
  name: string,
  excludeProjectId?: string,
): void {
  const existing = excludeProjectId
    ? db.prepare(
        "SELECT 1 FROM projects WHERE name = ? COLLATE NOCASE AND id <> ? LIMIT 1",
      ).get(name, excludeProjectId)
    : db.prepare(
        "SELECT 1 FROM projects WHERE name = ? COLLATE NOCASE LIMIT 1",
      ).get(name);
  if (existing) throw new Error("project_name_exists");
}

function normalizeProjectIds(projectIds: string[]): string[] {
  return [...new Set(projectIds.map((id) => id.trim()).filter(Boolean))];
}

function insertLinks(
  db: DatabaseSync,
  entityType: ProjectEntityType,
  entityId: string,
  projectIds: string[],
  createdAt: string,
): number {
  if (isSingleProjectEntityType(entityType) && projectIds.length !== 1) {
    throw new Error("project_single_assignment_required");
  }
  const insert = db.prepare(
    `INSERT OR IGNORE INTO project_links (project_id, entity_type, entity_id, created_at)
     VALUES (?, ?, ?, ?)`,
  );
  let changed = 0;
  for (const projectId of projectIds) {
    requireProject(db, projectId);
    changed += Number(insert.run(projectId, entityType, entityId, createdAt).changes ?? 0);
  }
  return changed;
}

export function setSystemAgentIds(agentIds: string[]): void {
  const next = new Set(
    agentIds.map((id) => id.trim()).filter((id) => id && id !== PASSTHROUGH_AGENT_ID),
  );
  const unchanged = next.size === systemAgentIds.size &&
    [...next].every((id) => systemAgentIds.has(id));
  systemAgentIds.clear();
  for (const agentId of next) systemAgentIds.add(agentId);
  const db = getEasyDb();
  const remove = db.prepare(
    "DELETE FROM project_links WHERE entity_type = 'agent' AND entity_id = ?",
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    remove.run(PASSTHROUGH_AGENT_ID);
    for (const agentId of systemAgentIds) remove.run(agentId);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (!unchanged) emitProjectsChanged({ action: "system_agents_set", entityType: "agent" });
}

export function listProjects(): Project[] {
  const rows = getEasyDb().prepare(
    `${selectProjectsSql()} ORDER BY CASE WHEN p.id = ? THEN 0 ELSE 1 END, p.name COLLATE NOCASE, p.id`,
  ).all(DEFAULT_PROJECT_ID) as unknown as ProjectRow[];
  return rows.map(rowToProject);
}

export function listPinnedProjectIds(): string[] {
  return (getEasyDb().prepare(
    "SELECT id FROM projects WHERE is_pinned = 1 ORDER BY created_at, id",
  ).all() as Array<{ id: string }>).map((row) => row.id);
}

export function getProject(projectIdValue: string): Project | null {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  const row = getEasyDb().prepare(selectProjectsSql("WHERE p.id = ?")).get(projectId) as
    | ProjectRow
    | undefined;
  return row ? rowToProject(row) : null;
}

export function resolveProjectIdByIdOrName(value: string): string {
  const query = nonEmpty(value, "project_id_required");
  const db = getEasyDb();
  const byId = db.prepare("SELECT id FROM projects WHERE id = ?").get(query) as
    | { id: string }
    | undefined;
  if (byId) return byId.id;
  const byName = db.prepare(
    "SELECT id FROM projects WHERE name = ? COLLATE NOCASE ORDER BY created_at, id LIMIT 2",
  ).all(query) as Array<{ id: string }>;
  if (byName.length === 0) throw new Error("project_not_found");
  if (byName.length > 1) throw new Error("project_name_ambiguous");
  return byName[0]!.id;
}

export function createProject(input: {
  name: string;
  description?: string | null;
  avatar?: ProjectAvatar;
}): Project {
  const name = nonEmpty(input.name, "project_name_required");
  const description = input.description?.trim() || null;
  const avatar = normalizeProjectAvatar(input.avatar);
  const id = randomUUID();
  const now = new Date().toISOString();
  const db = getEasyDb();
  assertProjectNameAvailable(db, name);
  db.prepare(
    `INSERT INTO projects (id, name, description, avatar_kind, avatar_value, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, name, description, avatar.kind, "value" in avatar ? avatar.value : null, now, now);
  emitProjectsChanged({ action: "create", projectId: id });
  return getProject(id)!;
}

export function updateProject(
  projectIdValue: string,
  input: { name?: string; description?: string | null; avatar?: ProjectAvatar },
): Project {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  const current = getProject(projectId);
  if (!current) throw new Error("project_not_found");
  const name = input.name === undefined ? current.name : nonEmpty(input.name, "project_name_required");
  if (projectId === DEFAULT_PROJECT_ID && name !== DEFAULT_PROJECT_NAME) {
    throw new Error("cannot_rename_default_project");
  }
  const description = input.description === undefined
    ? current.description
    : input.description?.trim() || null;
  const avatar = input.avatar === undefined ? current.avatar : normalizeProjectAvatar(input.avatar);
  const now = new Date().toISOString();
  const db = getEasyDb();
  if (input.name !== undefined) assertProjectNameAvailable(db, name, projectId);
  db.prepare(
    `UPDATE projects
        SET name = ?, description = ?, avatar_kind = ?, avatar_value = ?, updated_at = ?
      WHERE id = ?`,
  ).run(
    name,
    description,
    avatar.kind,
    "value" in avatar ? avatar.value : null,
    now,
    projectId,
  );
  emitProjectsChanged({ action: "update", projectId });
  return getProject(projectId)!;
}

export function setProjectPinned(projectIdValue: string, pinned: boolean): boolean {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  const db = getEasyDb();
  requireProject(db, projectId);
  const next = pinned ? 1 : 0;
  const result = db.prepare(
    "UPDATE projects SET is_pinned = ? WHERE id = ? AND is_pinned <> ?",
  ).run(next, projectId, next);
  const changed = Number(result.changes ?? 0) > 0;
  if (changed) emitProjectsChanged({ action: "pin_set", projectId, pinned });
  return changed;
}

export function deleteProject(projectIdValue: string): void {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  if (projectId === DEFAULT_PROJECT_ID) throw new Error("cannot_delete_default_project");
  const db = getEasyDb();
  requireProject(db, projectId);
  assertProjectSkillRootEmpty(projectId);
  const affected = db.prepare(
    "SELECT entity_type, entity_id FROM project_links WHERE project_id = ?",
  ).all(projectId) as Array<{ entity_type: string; entity_id: string }>;
  const now = new Date().toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE session_projects SET project_id = ?, updated_at = ? WHERE project_id = ?")
      .run(DEFAULT_PROJECT_ID, now, projectId);
    db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    const hasLink = db.prepare(
      "SELECT 1 FROM project_links WHERE entity_type = ? AND entity_id = ? LIMIT 1",
    );
    for (const link of affected) {
      const entityType = assertProjectEntityType(link.entity_type);
      if (!hasLink.get(entityType, link.entity_id)) {
        insertLinks(db, entityType, link.entity_id, [DEFAULT_PROJECT_ID], now);
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  emitProjectsChanged({ action: "delete", projectId });
}

export function linkEntity(
  entityTypeValue: ProjectEntityType,
  entityIdValue: string,
  projectIdValues: string | string[],
): void {
  const entityType = assertProjectEntityType(entityTypeValue);
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  const projectIds = normalizeProjectIds(Array.isArray(projectIdValues) ? projectIdValues : [projectIdValues]);
  if (projectIds.length === 0) throw new Error("project_id_required");
  assertMutableEntity(entityType, entityId);
  if (isSingleProjectEntityType(entityType)) {
    if (projectIds.length !== 1) throw new Error("project_single_assignment_required");
    setEntityProjects(entityType, entityId, projectIds);
    return;
  }
  const changed = insertLinks(getEasyDb(), entityType, entityId, projectIds, new Date().toISOString());
  if (changed > 0) emitProjectsChanged({ action: "link", entityType, entityId, projectIds });
}

export function unlinkEntity(
  entityTypeValue: ProjectEntityType,
  entityIdValue: string,
  projectIdValue: string,
): void {
  const entityType = assertProjectEntityType(entityTypeValue);
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  assertMutableEntity(entityType, entityId);
  const db = getEasyDb();
  requireProject(db, projectId);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      "DELETE FROM project_links WHERE project_id = ? AND entity_type = ? AND entity_id = ?",
    ).run(projectId, entityType, entityId);
    if (!db.prepare(
      "SELECT 1 FROM project_links WHERE entity_type = ? AND entity_id = ? LIMIT 1",
    ).get(entityType, entityId)) {
      insertLinks(db, entityType, entityId, [DEFAULT_PROJECT_ID], new Date().toISOString());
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
  const projectIds = requested.length > 0 ? requested : [DEFAULT_PROJECT_ID];
  assertMutableEntity(entityType, entityId);
  if (isSingleProjectEntityType(entityType) && projectIds.length !== 1) {
    throw new Error("project_single_assignment_required");
  }
  const db = getEasyDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM project_links WHERE entity_type = ? AND entity_id = ?")
      .run(entityType, entityId);
    insertLinks(db, entityType, entityId, projectIds, new Date().toISOString());
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  emitProjectsChanged({ action: "set", entityType, entityId, projectIds });
}

export function ensureEntityLinked(
  entityTypeValue: ProjectEntityType,
  entityIdValue: string,
  projectIdValues?: string[],
): void {
  const entityType = assertProjectEntityType(entityTypeValue);
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  if (isDerivedAgent(entityType, entityId)) return;
  const db = getEasyDb();
  if ((projectIdValues === undefined || isSingleProjectEntityType(entityType)) && db.prepare(
    "SELECT 1 FROM project_links WHERE entity_type = ? AND entity_id = ? LIMIT 1",
  ).get(entityType, entityId)) return;
  const requested = normalizeProjectIds(projectIdValues ?? []);
  const projectIds = requested.length > 0 ? requested : [DEFAULT_PROJECT_ID];
  const changed = insertLinks(db, entityType, entityId, projectIds, new Date().toISOString());
  if (changed > 0) emitProjectsChanged({ action: "link", entityType, entityId, projectIds });
}

export function deleteLinksForEntity(
  entityTypeValue: ProjectEntityType,
  entityIdValue: string,
): number {
  const entityType = assertProjectEntityType(entityTypeValue);
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  const changed = Number(getEasyDb().prepare(
    "DELETE FROM project_links WHERE entity_type = ? AND entity_id = ?",
  ).run(entityType, entityId).changes ?? 0);
  if (changed > 0) emitProjectsChanged({ action: "delete_links", entityType, entityId });
  return changed;
}

export function listProjectsForEntity(
  entityTypeValue: ProjectEntityType,
  entityIdValue: string,
): Project[] {
  const entityType = assertProjectEntityType(entityTypeValue);
  const entityId = nonEmpty(entityIdValue, "project_entity_id_required");
  const derived = entityType === "agent" ? derivedAgentProjectIds(getEasyDb(), entityId) : null;
  if (derived) {
    const wanted = new Set(derived);
    return listProjects().filter((project) => wanted.has(project.id));
  }
  const rows = getEasyDb().prepare(
    `${selectProjectsSql(`WHERE EXISTS (
      SELECT 1 FROM project_links member
      WHERE member.project_id = p.id AND member.entity_type = ? AND member.entity_id = ?
    )`)} ORDER BY CASE WHEN p.id = ? THEN 0 ELSE 1 END, p.name COLLATE NOCASE, p.id`,
  ).all(entityType, entityId, DEFAULT_PROJECT_ID) as unknown as ProjectRow[];
  return rows.map(rowToProject);
}

export function listLinksForProject(
  projectIdValue: string,
  entityTypeValue?: ProjectEntityType,
): ProjectLink[] {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  const db = getEasyDb();
  requireProject(db, projectId);
  const entityType = entityTypeValue === undefined ? undefined : assertProjectEntityType(entityTypeValue);
  const rows = (entityType
    ? db.prepare(
        `SELECT project_id, entity_type, entity_id, created_at FROM project_links
         WHERE project_id = ? AND entity_type = ? ORDER BY created_at, entity_id`,
      ).all(projectId, entityType)
    : db.prepare(
        `SELECT project_id, entity_type, entity_id, created_at FROM project_links
         WHERE project_id = ? ORDER BY entity_type, created_at, entity_id`,
      ).all(projectId)) as Array<Record<string, unknown>>;
  const links = rows.map((row) => ({
    projectId: String(row.project_id),
    entityType: assertProjectEntityType(row.entity_type),
    entityId: String(row.entity_id),
    createdAt: String(row.created_at),
    mutable: true,
  }));
  if (entityType === undefined || entityType === "agent") {
    const project = getProject(projectId)!;
    for (const agentId of systemAgentIds) {
      links.push({
        projectId,
        entityType: "agent",
        entityId: agentId,
        createdAt: project.createdAt,
        mutable: false,
      });
    }
  }
  return links.sort((a, b) =>
    a.entityType.localeCompare(b.entityType) ||
    a.createdAt.localeCompare(b.createdAt) ||
    a.entityId.localeCompare(b.entityId));
}

export function bulkMembership(entityTypeValue: ProjectEntityType): Record<string, string[]> {
  const entityType = assertProjectEntityType(entityTypeValue);
  const rows = getEasyDb().prepare(
    `SELECT entity_id, project_id FROM project_links
     WHERE entity_type = ? ORDER BY entity_id, created_at, project_id`,
  ).all(entityType) as Array<{ entity_id: string; project_id: string }>;
  const result: Record<string, string[]> = {};
  for (const row of rows) (result[row.entity_id] ??= []).push(row.project_id);
  if (entityType === "agent") {
    const projectIds = allProjectIds(getEasyDb());
    for (const agentId of systemAgentIds) result[agentId] = [...projectIds];
    result[PASSTHROUGH_AGENT_ID] = [DEFAULT_PROJECT_ID];
  }
  return result;
}

export function projectMembershipSet(
  projectIdValue: string,
  entityTypeValue: ProjectEntityType,
): Set<string> {
  const projectId = nonEmpty(projectIdValue, "project_id_required");
  const entityType = assertProjectEntityType(entityTypeValue);
  const rows = getEasyDb().prepare(
    "SELECT entity_id FROM project_links WHERE project_id = ? AND entity_type = ?",
  ).all(projectId, entityType) as Array<{ entity_id: string }>;
  const result = new Set(rows.map((row) => row.entity_id));
  if (entityType === "agent") {
    for (const agentId of systemAgentIds) result.add(agentId);
    if (projectId === DEFAULT_PROJECT_ID) result.add(PASSTHROUGH_AGENT_ID);
  }
  return result;
}

export function reconcileProjectEntityIds(
  entityTypeValue: ProjectEntityType,
  entityIds: string[],
): number {
  const entityType = assertProjectEntityType(entityTypeValue);
  const cleanIds = [...new Set(entityIds.map((id) => id.trim()).filter(Boolean))];
  const db = getEasyDb();
  const hasLink = db.prepare(
    "SELECT 1 FROM project_links WHERE entity_type = ? AND entity_id = ? LIMIT 1",
  );
  let changed = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const entityId of cleanIds) {
      if (isDerivedAgent(entityType, entityId)) continue;
      if (!hasLink.get(entityType, entityId)) {
        changed += insertLinks(db, entityType, entityId, [DEFAULT_PROJECT_ID], new Date().toISOString());
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (changed > 0) emitProjectsChanged({ action: "reconcile", entityType });
  return changed;
}

export function setSessionProjectIds(sessionKeyValues: string[], projectIdValue: string): number {
  const sessionKeys = [...new Set(sessionKeyValues.map((value) => nonEmpty(value, "session_key_required")))];
  if (sessionKeys.length === 0) throw new Error("session_keys_required");
  const projectId = resolveProjectIdByIdOrName(projectIdValue);
  const db = getEasyDb();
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
  if (changed > 0) emitProjectsChanged({ action: "session_set", projectId });
  return changed;
}

export function setSessionProjectId(sessionKeyValue: string, projectIdValue: string): void {
  setSessionProjectIds([sessionKeyValue], projectIdValue);
}

export function getSessionProjectId(sessionKeyValue: string): string {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) return DEFAULT_PROJECT_ID;
  const row = getEasyDb().prepare(
    "SELECT project_id FROM session_projects WHERE session_key = ?",
  ).get(sessionKey) as { project_id: string } | undefined;
  return row?.project_id ?? DEFAULT_PROJECT_ID;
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
    return [...new Set(params.projectIds.map((value) => {
      if (typeof value !== "string") throw new Error("project_id_required");
      return resolveProjectIdByIdOrName(value);
    }))];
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
  const db = getEasyDb();
  const projectIds = scope.kind === "project"
    ? [nonEmpty(scope.projectId, "project_id_required")]
    : allProjectIds(db);
  if (scope.kind === "project") requireProject(db, projectIds[0]!);

  const placeholders = projectIds.map(() => "?").join(", ");
  db.exec("BEGIN");
  try {
    const projects = db.prepare(
      `SELECT id, name, description, avatar_kind, avatar_value
         FROM projects WHERE id IN (${placeholders})
       ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, name COLLATE NOCASE, id`,
    ).all(...projectIds, DEFAULT_PROJECT_ID) as Array<{
      id: string;
      name: string;
      description: string | null;
      avatar_kind: string;
      avatar_value: string | null;
    }>;
    const memberships = db.prepare(
      `SELECT project_id, entity_type, entity_id FROM project_links
       WHERE project_id IN (${placeholders})
       ORDER BY project_id, entity_type, entity_id`,
    ).all(...projectIds) as Array<{
      project_id: string;
      entity_type: string;
      entity_id: string;
    }>;
    db.exec("COMMIT");
    return {
      projects: projects.map((project) => ({
        sourceId: project.id,
        name: project.name,
        description: project.description,
        avatar: avatarFromRow(project.avatar_kind, project.avatar_value),
        isDefault: project.id === DEFAULT_PROJECT_ID,
      })),
      memberships: memberships.map((membership) => ({
        sourceProjectId: membership.project_id,
        entityType: assertProjectEntityType(membership.entity_type),
        sourceEntityId: membership.entity_id,
      })),
    };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Create mapped projects and apply successful resource memberships in one
 * final easy.db transaction. Callers must omit skipped or failed resources. */
export function applyProjectGraph(input: ProjectGraphApplyInput): void {
  const db = getEasyDb();
  const projects = input.projects.map((project) => ({
    targetId: nonEmpty(project.targetId, "project_id_required"),
    name: nonEmpty(project.name, "project_name_required"),
    description: project.description?.trim() || null,
    avatar: normalizeProjectAvatar(project.avatar),
    create: project.create === true,
  }));
  const memberships = input.memberships.map((membership) => ({
    targetProjectId: nonEmpty(membership.targetProjectId, "project_id_required"),
    entityType: assertProjectEntityType(membership.entityType),
    targetEntityId: nonEmpty(membership.targetEntityId, "project_entity_id_required"),
    mode: membership.mode,
  }));
  for (const membership of memberships) assertMutableEntity(membership.entityType, membership.targetEntityId);

  db.exec("BEGIN IMMEDIATE");
  try {
    const now = new Date().toISOString();
    const insertProject = db.prepare(
      `INSERT INTO projects
         (id, name, description, avatar_kind, avatar_value, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const project of projects) {
      const exists = db.prepare("SELECT 1 FROM projects WHERE id = ?").get(project.targetId);
      if (project.create) {
        if (exists) throw new Error("project_already_exists");
        assertProjectNameAvailable(db, project.name);
        insertProject.run(
          project.targetId,
          project.name,
          project.description,
          project.avatar.kind,
          "value" in project.avatar ? project.avatar.value : null,
          now,
          now,
        );
      } else if (!exists) {
        throw new Error("project_not_found");
      }
    }

    const grouped = new Map<string, typeof memberships>();
    for (const membership of memberships) {
      requireProject(db, membership.targetProjectId);
      const key = `${membership.entityType}:${membership.targetEntityId}`;
      const group = grouped.get(key) ?? [];
      group.push(membership);
      grouped.set(key, group);
    }
    for (const group of grouped.values()) {
      const first = group[0]!;
      const mode = group.some((membership) => membership.mode === "set") ? "set" : "add";
      const projectIds = normalizeProjectIds(group.map((membership) => membership.targetProjectId));
      if (isSingleProjectEntityType(first.entityType) && projectIds.length !== 1) {
        throw new Error("project_single_assignment_required");
      }
      if (mode === "set") {
        db.prepare("DELETE FROM project_links WHERE entity_type = ? AND entity_id = ?")
          .run(first.entityType, first.targetEntityId);
      }
      insertLinks(db, first.entityType, first.targetEntityId, projectIds, now);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  emitProjectsChanged({ action: "import_graph" });
}

/** Export the Projects-owned tables plus direct Fold source edges that would be
 * cascaded by a project restore. Fold source configuration does not travel. */
export function exportProjectsBackupState(): ProjectsBackupState {
  const db = getEasyDb();
  const projects = db.prepare(
    `SELECT id, name, description, avatar_kind, avatar_value, is_pinned, created_at, updated_at
       FROM projects ORDER BY created_at, id`,
  ).all() as Array<{
    id: string;
    name: string;
    description: string | null;
    avatar_kind: string;
    avatar_value: string | null;
    is_pinned: number;
    created_at: string;
    updated_at: string;
  }>;
  const links = db.prepare(
    `SELECT project_id, entity_type, entity_id, created_at
       FROM project_links ORDER BY project_id, entity_type, entity_id`,
  ).all() as Array<{
    project_id: string;
    entity_type: string;
    entity_id: string;
    created_at: string;
  }>;
  const sessions = db.prepare(
    "SELECT session_key, project_id, updated_at FROM session_projects ORDER BY session_key",
  ).all() as Array<{ session_key: string; project_id: string; updated_at: string }>;
  const projectFoldSources = db.prepare(
    `SELECT project_id, source_id, priority, created_at
       FROM project_fold_sources
      ORDER BY project_id, priority DESC, source_id`,
  ).all() as Array<{
    project_id: string;
    source_id: string;
    priority: number;
    created_at: string;
  }>;
  return {
    schemaVersion: 1,
    projects: projects.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      avatar: avatarFromRow(row.avatar_kind, row.avatar_value),
      pinned: row.is_pinned === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
    links: links.map((row) => ({
      projectId: row.project_id,
      entityType: assertProjectEntityType(row.entity_type),
      entityId: row.entity_id,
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
  };
}

/** Atomically replace the Projects-owned tables and their direct Fold source
 * edges from a validated logical snapshot. Fold sources themselves must already
 * exist; SQLite rolls every delete and insert back if restoration fails. */
export function restoreProjectsBackupState(state: ProjectsBackupState): void {
  if (!state || state.schemaVersion !== 1 || !Array.isArray(state.projects) ||
      !Array.isArray(state.links) || !Array.isArray(state.sessions) ||
      (state.projectFoldSources !== undefined && !Array.isArray(state.projectFoldSources))) {
    throw new Error("invalid_projects_backup");
  }
  const projectFoldSources = state.projectFoldSources ?? [];
  const projectIds = new Set<string>();
  const projectNames = new Set<string>();
  for (const project of state.projects) {
    const id = nonEmpty(project?.id, "project_id_required");
    const name = id === DEFAULT_PROJECT_ID
      ? DEFAULT_PROJECT_NAME
      : nonEmpty(project?.name, "project_name_required");
    const nameKey = name.toLocaleLowerCase();
    if (projectNames.has(nameKey)) throw new Error("project_name_exists");
    projectNames.add(nameKey);
    nonEmpty(project?.createdAt, "project_created_at_required");
    nonEmpty(project?.updatedAt, "project_updated_at_required");
    if (project.pinned !== undefined && typeof project.pinned !== "boolean") {
      throw new Error("invalid_project_pinned");
    }
    avatarFromBackup(project?.avatar, project?.icon);
    projectIds.add(id);
  }
  if (!projectIds.has(DEFAULT_PROJECT_ID)) throw new Error("default_project_missing");
  for (const link of state.links) {
    if (!projectIds.has(nonEmpty(link?.projectId, "project_id_required"))) {
      throw new Error("project_link_project_missing");
    }
    const entityType = assertProjectEntityType(link?.entityType);
    const entityId = nonEmpty(link?.entityId, "project_entity_id_required");
    if (isDerivedAgent(entityType, entityId)) throw new Error("project_entity_membership_immutable");
    nonEmpty(link?.createdAt, "project_link_created_at_required");
  }
  for (const session of state.sessions) {
    nonEmpty(session?.sessionKey, "session_key_required");
    if (!projectIds.has(nonEmpty(session?.projectId, "project_id_required"))) {
      throw new Error("session_project_missing");
    }
    nonEmpty(session?.updatedAt, "session_project_updated_at_required");
  }

  const db = getEasyDb();
  const findFoldSource = db.prepare("SELECT 1 FROM fold_sources WHERE id = ?");
  for (const edge of projectFoldSources) {
    if (!projectIds.has(nonEmpty(edge?.projectId, "project_id_required"))) {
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

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DELETE FROM session_projects; DELETE FROM project_links; DELETE FROM projects;");
    const insertProject = db.prepare(
      `INSERT INTO projects
         (id, name, description, avatar_kind, avatar_value, is_pinned, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const project of state.projects) {
      const avatar = avatarFromBackup(project.avatar, project.icon);
      insertProject.run(
        project.id.trim(),
        project.id.trim() === DEFAULT_PROJECT_ID ? DEFAULT_PROJECT_NAME : project.name.trim(),
        project.description?.trim() || null,
        avatar.kind,
        "value" in avatar ? avatar.value : null,
        project.pinned === true ? 1 : 0,
        project.createdAt.trim(),
        project.updatedAt.trim(),
      );
    }
    const insertProjectFoldSource = db.prepare(
      `INSERT INTO project_fold_sources (project_id, source_id, priority, created_at)
       VALUES (?, ?, ?, ?)`,
    );
    for (const edge of projectFoldSources) {
      insertProjectFoldSource.run(
        edge.projectId.trim(),
        edge.sourceId.trim(),
        edge.priority,
        edge.createdAt.trim(),
      );
    }
    const insertLink = db.prepare(
      "INSERT INTO project_links (project_id, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?)",
    );
    for (const link of state.links) {
      insertLink.run(link.projectId.trim(), link.entityType, link.entityId.trim(), link.createdAt.trim());
    }
    const insertSession = db.prepare(
      "INSERT INTO session_projects (session_key, project_id, updated_at) VALUES (?, ?, ?)",
    );
    for (const session of state.sessions) {
      insertSession.run(session.sessionKey.trim(), session.projectId.trim(), session.updatedAt.trim());
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  emitProjectsChanged({ action: "restore" });
}
