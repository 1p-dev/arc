import {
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
  setProjectPinned,
  unlinkEntity,
  updateProject,
} from "../../projects/store.js";
import type { ProjectAvatar } from "../../projects/types.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

function fail(respond: RespondFn, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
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
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") throw new Error("invalid_project_avatar");
  const avatar = value as ProjectAvatar;
  if (avatar.kind === "image") throw new Error("project_avatar_image_http_required");
  return avatar;
}

export const projectsHandlers: GatewayRequestHandlers = {
  "project.list": ({ respond }) => {
    try {
      respond(true, { projects: listProjects(), pinnedProjectIds: listPinnedProjectIds() });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.pin.set": ({ params, respond }) => {
    const projectId = text(params.projectId);
    if (!projectId) return fail(respond, new Error("project_id_required"));
    if (typeof params.pinned !== "boolean") {
      return fail(respond, new Error("project_pinned_required"));
    }
    try {
      setProjectPinned(projectId, params.pinned);
      respond(true, { ok: true, projectId, pinned: params.pinned });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.get": ({ params, respond }) => {
    const projectId = text(params.projectId);
    if (!projectId) return fail(respond, new Error("project_id_required"));
    try {
      const project = getProject(projectId);
      // The one of the six whose code rode in the frame's `message` field, so
      // there was nowhere to put a sentence without losing it. Answered the way
      // the clean refusals do instead: the token is the code, the sentence is
      // the message, and nothing that was on the wire has left it.
      if (!project) {
        respond(false, {
          error: "project_not_found",
          message: `Project ${projectId} not found.`,
        });
        return;
      }
      respond(true, { project });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.create": ({ params, respond }) => {
    try {
      respond(true, {
        project: createProject({
          name: text(params.name),
          description: typeof params.description === "string" ? params.description : null,
          avatar: editableAvatar(params.avatar),
        }),
      });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.update": ({ params, respond }) => {
    const projectId = text(params.projectId);
    if (!projectId) return fail(respond, new Error("project_id_required"));
    try {
      respond(true, {
        project: updateProject(projectId, {
          name: typeof params.name === "string" ? params.name : undefined,
          description:
            params.description === null || typeof params.description === "string"
              ? params.description
              : undefined,
          avatar: editableAvatar(params.avatar),
        }),
      });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.delete": ({ params, respond }) => {
    const projectId = text(params.projectId);
    if (!projectId) return fail(respond, new Error("project_id_required"));
    try {
      deleteProject(projectId);
      respond(true, { ok: true });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.link": ({ params, respond }) => {
    const projectId = text(params.projectId);
    const entityId = text(params.entityId);
    if (!projectId) return fail(respond, new Error("project_id_required"));
    if (!entityId) return fail(respond, new Error("project_entity_id_required"));
    try {
      const entityType = assertDirectProjectMembershipEntityType(params.entityType);
      linkEntity(entityType, entityId, projectId);
      respond(true, { ok: true });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.unlink": ({ params, respond }) => {
    const projectId = text(params.projectId);
    const entityId = text(params.entityId);
    if (!projectId) return fail(respond, new Error("project_id_required"));
    if (!entityId) return fail(respond, new Error("project_entity_id_required"));
    try {
      const entityType = assertDirectProjectMembershipEntityType(params.entityType);
      unlinkEntity(entityType, entityId, projectId);
      respond(true, { ok: true });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.links.list": ({ params, respond }) => {
    const projectId = text(params.projectId);
    if (!projectId) return fail(respond, new Error("project_id_required"));
    try {
      const entityType = params.entityType === undefined
        ? undefined
        : assertProjectEntityType(params.entityType);
      respond(true, { links: listLinksForProject(projectId, entityType) });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.members.list": ({ params, respond }) => {
    const projectId = text(params.projectId);
    if (!projectId) return fail(respond, new Error("project_id_required"));
    try {
      const entityType = assertProjectEntityType(params.entityType);
      respond(true, {
        entityIds: [...projectMembershipSet(projectId, entityType)].sort(),
        linkedEntityIds: listLinkedProjectEntityIds(entityType),
      });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.membership.get": ({ params, respond }) => {
    const entityId = text(params.entityId);
    if (!entityId) return fail(respond, new Error("project_entity_id_required"));
    try {
      respond(true, {
        projectIds: listProjectsForEntity(
          assertProjectEntityType(params.entityType),
          entityId,
        ).map((project) => project.id),
      });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.entity.created": ({ params, respond }) => {
    const entityId = text(params.entityId);
    if (!entityId) return fail(respond, new Error("project_entity_id_required"));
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

  "project.entity.deleted": ({ params, respond }) => {
    const entityId = text(params.entityId);
    if (!entityId) return fail(respond, new Error("project_entity_id_required"));
    try {
      const deleted = deleteLinksForEntity(assertProjectEntityType(params.entityType), entityId);
      respond(true, { ok: true, deleted });
    } catch (error) {
      fail(respond, error);
    }
  },

  "project.entities.reconcile": ({ params, respond }) => {
    try {
      const entityIds = Array.isArray(params.entityIds)
        ? params.entityIds.filter((value): value is string => typeof value === "string")
        : [];
      const linked = reconcileProjectEntityIds(
        assertDirectProjectMembershipEntityType(params.entityType),
        entityIds,
      );
      respond(true, { ok: true, linked });
    } catch (error) {
      fail(respond, error);
    }
  },
};
