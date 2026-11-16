import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { useProject } from "@/contexts/ProjectContext";
import {
  bulkUpdateContextConnections,
  ContextConnectionsRequestError,
  inspectContextConnectionEntityProjects,
  type ContextConnectionEntityKind,
  type ContextConnectionsEntityProjectsResponse,
} from "@/gateway/contextConnectionsApi";
import { useGateway } from "@/gateway/hooks";
import { projectsMonitor } from "@/monitors/instances";
import {
  DEFAULT_PROJECT_ID,
  getEntityProjectIds,
  linkEntity,
  unlinkEntity,
  type ProjectEntityType,
} from "@/monitors/projects";

export type EntityProjectsEligibility = "checking" | "mutable" | "owner-bound" | "unavailable";

type EntityAuthority = {
  key: string;
  value: EntityProjectsEligibility;
  membershipMutable: boolean;
  sandboxed: boolean;
  lockedProjectIds: string[];
  owner: ContextConnectionsEntityProjectsResponse["owner"];
};

function contextConnectionKind(entityType: ProjectEntityType): ContextConnectionEntityKind | null {
  if (entityType === "agent") return "agents";
  if (entityType === "memory") return "memory_spaces";
  if (entityType === "workspace") return "workspaces";
  return null;
}

/**
 * Which projects one thing (an agent, a Memory Space, a Workspace, a job, a
 * flow, a scheduled task, a contact list) is in, and the one change the
 * Projects tab makes to that: a project ticked or unticked, written at once
 * and rolled back when the runtime refuses it.
 *
 * Agents, Memory Spaces and Workspaces go through Project Connections, which
 * also says whether the membership may change here at all (a sandboxed agent
 * asks first, an owned Memory Space or Workspace follows its owner). The rest
 * are plain project links; a job and a scheduled task have exactly one.
 */
export function useEntityProjectMembership({
  entityType,
  entityId,
  ownerAgentId,
}: {
  entityType: ProjectEntityType;
  entityId: string;
  ownerAgentId: string | null;
}) {
  const gateway = useGateway();
  const { enabled, projects } = useProject();
  const [projectIds, setProjectIds] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savingProjectId, setSavingProjectId] = useState<string | null>(null);
  const [authority, setAuthority] = useState<EntityAuthority | null>(null);
  const [sandboxConfirmationProjectId, setSandboxConfirmationProjectId] = useState<string | null>(null);
  const fetchIdRef = useRef(0);
  const singleProject = entityType === "job" || entityType === "scheduled_task";
  const contextKind = contextConnectionKind(entityType);
  const contextManaged = contextKind !== null;
  const followsOwner = ownerAgentId !== null && (entityType === "memory" || entityType === "workspace");
  const eligibilityKey = `${entityType}:${entityId}:${ownerAgentId ?? ""}`;
  const dataScopeKey = `${enabled ? "enabled" : "disabled"}:${eligibilityKey}`;
  const [projectIdsScopeKey, setProjectIdsScopeKey] = useState(dataScopeKey);
  if (projectIdsScopeKey !== dataScopeKey) {
    setProjectIdsScopeKey(dataScopeKey);
    setProjectIds(null);
    setError(null);
  }
  const currentAuthority = authority?.key === eligibilityKey ? authority : null;
  const eligibility: EntityProjectsEligibility = followsOwner
    ? "owner-bound"
    : contextKind === null
      ? "mutable"
      : currentAuthority
        ? currentAuthority.value
        : "checking";
  const agentMembershipMutable = entityType !== "agent" || currentAuthority?.membershipMutable === true;
  const sandboxedAgent = entityType === "agent" && currentAuthority?.sandboxed === true;
  const lockedProjectIdSet = useMemo(
    () => new Set(currentAuthority?.lockedProjectIds ?? []),
    [currentAuthority?.lockedProjectIds],
  );
  // The projects there are, in the context's own order: it changes when a project is added or removed, and not
  // on a reorder (a project used, a pin).
  const projectIdSignature = projects.map((project) => project.id).join("\u0000");

  const refresh = useCallback(async () => {
    if (!enabled || followsOwner) return;
    const fetchId = ++fetchIdRef.current;
    try {
      if (contextKind) {
        const result = await inspectContextConnectionEntityProjects(gateway, { kind: contextKind, entityId });
        if (fetchId !== fetchIdRef.current) return;
        setAuthority({
          key: eligibilityKey,
          value: result.owner ? "owner-bound" : "mutable",
          membershipMutable: result.membershipMutable,
          sandboxed: result.sandboxed === true,
          lockedProjectIds: result.lockedProjectIds,
          owner: result.owner,
        });
        setProjectIds(result.projectIds);
        setError(null);
        return;
      }
      const membership = await getEntityProjectIds(gateway, entityType, entityId);
      if (fetchId !== fetchIdRef.current) return;
      setProjectIds(membership.length > 0 ? membership : [DEFAULT_PROJECT_ID]);
      setError(null);
    } catch (cause) {
      if (fetchId !== fetchIdRef.current) return;
      setError(cause instanceof Error ? cause.message : "Failed to load projects.");
    }
  }, [contextKind, eligibilityKey, enabled, entityId, entityType, followsOwner, gateway]);

  // Read the links on arrival, and again when a project is added or removed.
  useEffect(() => {
    void refresh();
    return () => {
      fetchIdRef.current += 1;
    };
  }, [refresh, projectIdSignature]);

  useEffect(
    () =>
      gateway.on("projects.updated", () => {
        if (savingProjectId === null) void refresh();
      }),
    [gateway, refresh, savingProjectId],
  );

  const toggleProject = useCallback(
    async (projectId: string, checked: boolean, sandboxConfirmed = false) => {
      if (!projectIds || savingProjectId || !agentMembershipMutable || lockedProjectIdSet.has(projectId)) {
        return;
      }
      if (checked && sandboxedAgent && !sandboxConfirmed) {
        setSandboxConfirmationProjectId(projectId);
        return;
      }
      const previous = projectIds;
      const next = singleProject
        ? [projectId]
        : checked
          ? [...new Set([...previous, projectId])]
          : !contextManaged && previous.length === 1
            ? [DEFAULT_PROJECT_ID]
            : previous.filter((id) => id !== projectId);
      if (next.length === previous.length && next.every((id, index) => id === previous[index])) {
        return;
      }

      setProjectIds(next);
      setSavingProjectId(projectId);
      try {
        if (contextManaged) {
          const entitySelection = entityType === "agent"
            ? { agentIds: [entityId] }
            : entityType === "memory"
              ? { memoryIds: [entityId] }
              : { workspaceIds: [entityId] };
          const result = await bulkUpdateContextConnections(gateway, {
            project: projectId,
            ...entitySelection,
            membershipAction: checked ? "ensure" : "remove",
            ...(checked && entityType !== "agent" ? { linkPolicy: "use" as const } : {}),
            ...(checked && entityType === "agent" && sandboxConfirmed ? { confirmSandboxTargets: true } : {}),
          });
          const failed = result.results.find((item) => item.status === "failed");
          if (!result.ok || failed) {
            throw new Error(failed?.message ?? "Failed to update project access.");
          }
        } else if (checked || singleProject) {
          await linkEntity(gateway, projectId, entityType, entityId);
        } else {
          await unlinkEntity(gateway, projectId, entityType, entityId);
        }
        await Promise.all([refresh(), projectsMonitor.refresh()]);
      } catch (cause) {
        setProjectIds(previous);
        if (
          checked &&
          entityType === "agent" &&
          !sandboxConfirmed &&
          cause instanceof ContextConnectionsRequestError &&
          cause.issues.some((issue) => issue.code === "sandbox_target_confirmation_required")
        ) {
          setSandboxConfirmationProjectId(projectId);
          return;
        }
        toast.error(cause instanceof Error ? cause.message : "Failed to update project membership.");
      } finally {
        setSavingProjectId(null);
      }
    },
    [
      contextManaged,
      entityId,
      entityType,
      gateway,
      agentMembershipMutable,
      lockedProjectIdSet,
      projectIds,
      refresh,
      savingProjectId,
      singleProject,
      sandboxedAgent,
    ],
  );

  return {
    /** Whether this runtime has projects at all. */
    enabled,
    /** The projects it is in; null until the first answer. */
    projectIds,
    error,
    eligibility,
    /** The owner an owner-bound Memory Space or Workspace follows, as Project Connections names it. */
    owner: currentAuthority?.owner ?? null,
    singleProject,
    contextManaged,
    /** False for an agent whose membership the system manages: every row is locked. */
    membershipMutable: agentMembershipMutable,
    lockedProjectIds: lockedProjectIdSet,
    savingProjectId,
    refresh,
    toggleProject,
    /** The project a sandboxed agent is waiting to be confirmed into, or null. */
    sandboxConfirmationProjectId,
    setSandboxConfirmationProjectId,
  };
}

export type EntityProjectMembership = ReturnType<typeof useEntityProjectMembership>;
