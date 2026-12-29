import { setProjectPinnedWithRail } from "../../apps/rail-store.js";
import { loadConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { listAgentChatProjectIds } from "../../projects/agent-chat-projects.js";
import { listProjectAncestors, listProjectChildren } from "../../projects/ancestry.js";
import { projectParentParam } from "../../projects/parent-param.js";
import { projectRefusalAnswer } from "../../projects/project-refusal.js";
import {
  PROJECT_MAX_DEPTH,
  assertProjectEntityType,
  createProject,
  deleteLinksForEntity,
  deleteProject,
  ensureEntityLinked,
  getProject,
  linkEntity,
  listLinkedProjectEntityIds,
  listLinksForProject,
  listPinnedProjectIds,
  listProjectsForEntity,
  listProjects,
  projectMembershipSet,
  reconcileProjectEntityIds,
  resolveCreationProjectIds,
  unlinkEntity,
  updateProject,
} from "../../projects/store.js";
import type { ProjectAvatar } from "../../projects/types.js";
import { isValidAgentId } from "../../routing/session-key.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isInternalGatewayRuntimeCaller, isOperatorCaller, isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

const log = createSubsystemLogger("gateway/projects");

/**
 * Every refusal in this file goes through here, and all but one of them is a
 * bare token in the frame's `message` field -- the shape this module has always
 * used for its validation vocabulary (`project_id_required` and the rest).
 *
 * `project_not_found` is the exception, because it is the one an operator
 * actually reads: it is answered the way the clean refusals do, with the token
 * as the code and a sentence as the message. The store throws it from
 * `requireProject` and from `resolveProjectIdByIdOrName`, so it can surface
 * from almost any handler here; doing it at the boundary rather than per method
 * is what stops the sites drifting apart, which is exactly what happened when
 * `project.get` was fixed alone (verify-44, coordinator ruling 2026-08-30).
 *
 * Nothing has left the wire: the token that used to be the message is now the
 * code, and the sentence is new.
 */
function fail(respond: RespondFn, error: unknown, projectId?: string): void {
  // The project tree's refusals (private-repo/1p/plans/projects/sections/07-project-parents.md C6) are
  // answered the same way: the code, and a sentence naming what to change.
  const refusal = projectRefusalAnswer(error);
  if (refusal) {
    respond(false, refusal);
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message === "project_not_found") {
    const id = projectId?.trim();
    respond(false, {
      error: "project_not_found",
      // Handlers that resolve by id OR name pass whatever the caller gave, so
      // the sentence names the thing the caller asked for. A handler with no
      // single project in scope names none rather than an empty one.
      message: id ? `Project ${id} not found.` : "Project not found.",
    });
    return;
  }
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function assertDirectProjectMembershipEntityType(value: unknown) {
  const entityType = assertProjectEntityType(value);
  if (entityType === "memory" || entityType === "workspace") {
    throw new Error("context_connections_required_for_project_resource");
  }
  return entityType;
}

function editableAvatar(value: unknown): ProjectAvatar | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== "object") {
    throw new Error("invalid_project_avatar");
  }
  const avatar = value as ProjectAvatar;
  if (avatar.kind === "image") {
    throw new Error("project_avatar_image_http_required");
  }
  return avatar;
}

export const projectsHandlers: GatewayRequestHandlers = {
  "project.list": ({ respond }) => {
    try {
      respond(true, {
        projects: listProjects(),
        pinnedProjectIds: listPinnedProjectIds(),
        maxProjectDepth: PROJECT_MAX_DEPTH,
      });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.pin.set": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, { error: "owner_only", message: "Only an owner connection may pin projects." });
    }
    const projectId = text(params.projectId);
    if (!projectId) {
      return fail(respond, new Error("project_id_required"));
    }
    if (typeof params.pinned !== "boolean") {
      return fail(respond, new Error("project_pinned_required"));
    }
    try {
      const result = setProjectPinnedWithRail(projectId, params.pinned, {
        addedBy: isOperatorCaller(client) ? "person" : "system",
        db: getPlayerOneDb(),
      });
      if (!result.ok) {
        return respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, result.message));
      }
      respond(true, { ok: true, projectId, pinned: params.pinned });
    } catch (error) {
      fail(respond, error, projectId);
    }
  },

  "project.get": ({ params, respond }) => {
    const projectId = text(params.projectId);
    if (!projectId) {
      return fail(respond, new Error("project_id_required"));
    }
    try {
      const project = getProject(projectId);
      if (!project) {
        return fail(respond, new Error("project_not_found"), projectId);
      }
      respond(true, {
        project,
        ancestors: listProjectAncestors(project.id),
        children: listProjectChildren(project.id),
      });
    } catch (error) {
      fail(respond, error, projectId);
    }
  },

  "project.create": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, { error: "owner_only", message: "Only an owner connection may create projects." });
    }
    try {
      respond(true, {
        project: createProject({
          name: text(params.name),
          description: typeof params.description === "string" ? params.description : null,
          avatar: editableAvatar(params.avatar),
          parentId: projectParentParam(params.parentId) ?? null,
        }),
      });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.update": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, { error: "owner_only", message: "Only an owner connection may update projects." });
    }
    const projectId = text(params.projectId);
    if (!projectId) {
      return fail(respond, new Error("project_id_required"));
    }
    try {
      respond(true, {
        project: updateProject(projectId, {
          name: typeof params.name === "string" ? params.name : undefined,
          description:
            params.description === null || typeof params.description === "string" ? params.description : undefined,
          avatar: editableAvatar(params.avatar),
          parentId: projectParentParam(params.parentId),
        }),
      });
    } catch (error) {
      fail(respond, error, projectId);
    }
  },

  "project.delete": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, { error: "owner_only", message: "Only an owner connection may delete projects." });
    }
    const projectId = text(params.projectId);
    if (!projectId) {
      return fail(respond, new Error("project_id_required"));
    }
    try {
      deleteProject(projectId);
      respond(true, { ok: true });
    } catch (error) {
      fail(respond, error, projectId);
    }
  },

  "project.link": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, { error: "owner_only", message: "Only an owner connection may link project entities." });
    }
    const projectId = text(params.projectId);
    const entityId = text(params.entityId);
    if (!projectId) {
      return fail(respond, new Error("project_id_required"));
    }
    if (!entityId) {
      return fail(respond, new Error("project_entity_id_required"));
    }
    try {
      const entityType = assertDirectProjectMembershipEntityType(params.entityType);
      linkEntity(entityType, entityId, projectId);
      respond(true, { ok: true });
    } catch (error) {
      fail(respond, error, projectId);
    }
  },

  "project.unlink": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      return respond(false, { error: "owner_only", message: "Only an owner connection may unlink project entities." });
    }
    const projectId = text(params.projectId);
    const entityId = text(params.entityId);
    if (!projectId) {
      return fail(respond, new Error("project_id_required"));
    }
    if (!entityId) {
      return fail(respond, new Error("project_entity_id_required"));
    }
    try {
      const entityType = assertDirectProjectMembershipEntityType(params.entityType);
      unlinkEntity(entityType, entityId, projectId);
      respond(true, { ok: true });
    } catch (error) {
      fail(respond, error, projectId);
    }
  },

  "project.links.list": ({ params, respond }) => {
    const projectId = text(params.projectId);
    if (!projectId) {
      return fail(respond, new Error("project_id_required"));
    }
    try {
      const entityType = params.entityType === undefined ? undefined : assertProjectEntityType(params.entityType);
      respond(true, { links: listLinksForProject(projectId, entityType) });
    } catch (error) {
      fail(respond, error, projectId);
    }
  },

  "project.members.list": ({ params, respond }) => {
    const projectId = text(params.projectId);
    if (!projectId) {
      return fail(respond, new Error("project_id_required"));
    }
    try {
      const entityType = assertProjectEntityType(params.entityType);
      respond(true, {
        entityIds: [...projectMembershipSet(projectId, entityType)].toSorted(),
        linkedEntityIds: listLinkedProjectEntityIds(entityType),
      });
    } catch (error) {
      fail(respond, error, projectId);
    }
  },

  "project.membership.get": ({ params, respond }) => {
    const entityId = text(params.entityId);
    if (!entityId) {
      return fail(respond, new Error("project_entity_id_required"));
    }
    try {
      respond(true, {
        projectIds: listProjectsForEntity(assertProjectEntityType(params.entityType), entityId).map(
          (project) => project.id,
        ),
      });
    } catch (error) {
      fail(respond, error);
    }
  },

  // Every project the agent's chats are in or can be filed in, asked before its account pool changes. It tells where an
  // agent's chats are, so only the operator's own connection is answered; one that is sees every project already
  // (`project.list`). Any part that can't be read is an error, never a shorter list.
  "project.chatProjects.get": async ({ params, respond, client, context }) => {
    if (!isOwnerOperatorCaller(client)) {
      return fail(respond, new Error("project_chat_projects_operator_only"));
    }
    const agentId = text(params.agentId);
    if (!isValidAgentId(agentId)) {
      return fail(respond, new Error("project_agent_id_required"));
    }
    try {
      const jobs = await context.cron.list({ includeDisabled: true });
      respond(true, { projectIds: listAgentChatProjectIds({ agentId, cfg: loadConfig(), jobs }) });
    } catch (error) {
      log.warn(`evt=agent-chat-projects-unreadable agent=${agentId} error=${String(error)}`);
      fail(respond, error);
    }
  },

  "project.entity.created": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      return respond(false, { error: "owner_only", message: "Only an owner connection may link created entities." });
    }
    const entityId = text(params.entityId);
    if (!entityId) {
      return fail(respond, new Error("project_entity_id_required"));
    }
    try {
      const entityType = assertDirectProjectMembershipEntityType(params.entityType);
      const projectIds = resolveCreationProjectIds({
        projectId: params.projectId,
        projectIds: Array.isArray(params.projectIds) ? params.projectIds : undefined,
        sessionKey: text(params.sessionKey) || undefined,
      });
      ensureEntityLinked(entityType, entityId, projectIds);
      respond(true, { ok: true, projectIds });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.entity.deleted": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      return respond(false, { error: "owner_only", message: "Only an owner connection may remove entity links." });
    }
    const entityId = text(params.entityId);
    if (!entityId) {
      return fail(respond, new Error("project_entity_id_required"));
    }
    try {
      const deleted = deleteLinksForEntity(assertProjectEntityType(params.entityType), entityId);
      respond(true, { ok: true, deleted });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.entities.reconcile": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      return respond(false, {
        error: "owner_only",
        message: "Only an owner connection may reconcile project entities.",
      });
    }
    try {
      const entityIds = Array.isArray(params.entityIds)
        ? params.entityIds.filter((value): value is string => typeof value === "string")
        : [];
      const linked = reconcileProjectEntityIds(assertDirectProjectMembershipEntityType(params.entityType), entityIds);
      respond(true, { ok: true, linked });
    } catch (error) {
      fail(respond, error);
    }
  },
};
