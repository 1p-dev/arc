import { useCallback, useEffect, useMemo, useState } from "react";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { bulkProjectLinks, DEFAULT_PROJECT_ID, type ProjectEntityType } from "@/monitors/projects";

export type ProjectMembership = Record<string, string[]>;

const MEMBERSHIP_CACHE = new Map<ProjectEntityType, ProjectMembership>();

export interface ProjectLinksState {
  membership: ProjectMembership | null;
  /** The initial authoritative lookup has settled, including fail-open errors. */
  ready: boolean;
}

export function useProjectLinksState(entityType: ProjectEntityType): ProjectLinksState {
  const gateway = useGateway();
  const { enabled } = useProject();
  const cachedMembership = MEMBERSHIP_CACHE.get(entityType);
  const [membership, setMembership] = useState<ProjectMembership | null>(() => cachedMembership ?? null);
  const [ready, setReady] = useState(() => !enabled || cachedMembership !== undefined);

  const refresh = useCallback(async () => {
    if (!enabled || gateway.status !== "connected") return;
    try {
      const next = await bulkProjectLinks(gateway, entityType);
      MEMBERSHIP_CACHE.set(entityType, next);
      setMembership(next);
    } catch {
      setMembership(null);
    } finally {
      setReady(true);
    }
  }, [enabled, entityType, gateway]);

  useEffect(() => {
    if (!enabled) {
      setMembership(null);
      setReady(true);
      return;
    }
    const cached = MEMBERSHIP_CACHE.get(entityType);
    if (cached !== undefined) {
      setMembership(cached);
      setReady(true);
    } else {
      setMembership(null);
      setReady(false);
    }
    void refresh();
    const statusUnsub = gateway.onStatus((status) => {
      if (status === "connected") void refresh();
    });
    const eventUnsub = gateway.on("projects.updated", () => {
      MEMBERSHIP_CACHE.delete(entityType);
      void refresh();
    });
    return () => { statusUnsub(); eventUnsub(); };
  }, [enabled, entityType, gateway, refresh]);

  return { membership, ready };
}

export function useProjectLinks(entityType: ProjectEntityType): ProjectMembership | null {
  return useProjectLinksState(entityType).membership;
}

export function isEntityInProject(membership: ProjectMembership | null, entityId: string, projectId: string): boolean {
  if (membership === null) return true;
  const projectIds = membership[entityId];
  if (!projectIds) return projectId === DEFAULT_PROJECT_ID;
  return projectIds.includes(projectId);
}

export function filterEntitiesForProject<T extends { id: string }>(
  entities: T[],
  membership: ProjectMembership | null,
  projectsEnabled: boolean,
  projectId: string,
): T[] {
  return projectsEnabled
    ? entities.filter((entity) => isEntityInProject(membership, entity.id, projectId))
    : entities;
}

export interface ProjectScopedAgentsState<T> {
  agents: T[];
  ready: boolean;
}

export function useProjectScopedAgentsState<T extends { id: string }>(agents: T[]): ProjectScopedAgentsState<T> {
  const { enabled, selectedProjectId } = useProject();
  const { membership, ready } = useProjectLinksState("agent");
  const scopedAgents = useMemo(
    () => filterEntitiesForProject(agents, membership, enabled, selectedProjectId),
    [agents, enabled, membership, selectedProjectId],
  );
  return { agents: scopedAgents, ready };
}

export function useProjectScopedAgents<T extends { id: string }>(agents: T[]): T[] {
  return useProjectScopedAgentsState(agents).agents;
}
