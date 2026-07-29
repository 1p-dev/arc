import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import {
  DEFAULT_PROJECT_ID,
  listProjectMemberIds,
  type ProjectEntityType,
} from "@/monitors/projects";

export type ProjectMembership = Record<string, string[]>;

const MEMBERSHIP_CACHE = new Map<string, ProjectMembership>();
const MEMBERSHIP_IN_FLIGHT = new Map<string, Promise<ProjectMembership>>();

function membershipCacheKey(entityType: ProjectEntityType, projectId: string): string {
  return `${entityType}\u0000${projectId}`;
}

async function loadProjectMembership(
  gateway: ReturnType<typeof useGateway>,
  entityType: ProjectEntityType,
  projectId: string,
): Promise<ProjectMembership> {
  const key = membershipCacheKey(entityType, projectId);
  const cached = MEMBERSHIP_CACHE.get(key);
  if (cached !== undefined) return cached;
  const pending = MEMBERSHIP_IN_FLIGHT.get(key);
  if (pending) return pending;

  const request = listProjectMemberIds(gateway, projectId, entityType)
    .then(({ entityIds, linkedEntityIds }) => {
      const membership = Object.fromEntries(
        linkedEntityIds.map((entityId) => [entityId, []]),
      );
      for (const entityId of entityIds) membership[entityId] = [projectId];
      MEMBERSHIP_CACHE.set(key, membership);
      return membership;
    })
    .finally(() => {
      MEMBERSHIP_IN_FLIGHT.delete(key);
    });
  MEMBERSHIP_IN_FLIGHT.set(key, request);
  return request;
}

function invalidateProjectMembership(entityType: ProjectEntityType): void {
  const prefix = `${entityType}\u0000`;
  for (const key of MEMBERSHIP_CACHE.keys()) {
    if (key.startsWith(prefix)) MEMBERSHIP_CACHE.delete(key);
  }
}

export interface ProjectLinksState {
  membership: ProjectMembership | null;
  /** The initial authoritative lookup has settled, including fail-open errors. */
  ready: boolean;
}

type ProjectLinksSnapshot = ProjectLinksState & {
  cacheKey: string;
  enabled: boolean;
};

function projectLinksSnapshot(cacheKey: string, enabled: boolean): ProjectLinksSnapshot {
  if (!enabled) return { cacheKey, enabled, membership: null, ready: true };
  const cachedMembership = MEMBERSHIP_CACHE.get(cacheKey);
  return {
    cacheKey,
    enabled,
    membership: cachedMembership ?? null,
    ready: cachedMembership !== undefined,
  };
}

export function useProjectLinksState(entityType: ProjectEntityType): ProjectLinksState {
  const gateway = useGateway();
  const { enabled, selectedProjectId } = useProject();
  const cacheKey = membershipCacheKey(entityType, selectedProjectId);
  const [snapshot, setSnapshot] = useState<ProjectLinksSnapshot>(
    () => projectLinksSnapshot(cacheKey, enabled),
  );
  const currentSnapshot = snapshot.cacheKey === cacheKey && snapshot.enabled === enabled
    ? snapshot
    : projectLinksSnapshot(cacheKey, enabled);
  const refreshIdRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!enabled || gateway.status !== "connected") return;
    const refreshId = ++refreshIdRef.current;
    try {
      const next = await loadProjectMembership(gateway, entityType, selectedProjectId);
      if (refreshId !== refreshIdRef.current) return;
      setSnapshot({ cacheKey, enabled, membership: next, ready: true });
    } catch {
      if (refreshId !== refreshIdRef.current) return;
      setSnapshot({ cacheKey, enabled, membership: null, ready: true });
    }
  }, [cacheKey, enabled, entityType, gateway, selectedProjectId]);

  useEffect(() => {
    if (!enabled) {
      setSnapshot({ cacheKey, enabled, membership: null, ready: true });
      return;
    }
    setSnapshot(projectLinksSnapshot(cacheKey, enabled));
    void refresh();
    const statusUnsub = gateway.onStatus((status) => {
      if (status === "connected") {
        invalidateProjectMembership(entityType);
        void refresh();
      }
    });
    const eventUnsub = gateway.on("projects.updated", () => {
      invalidateProjectMembership(entityType);
      void refresh();
    });
    return () => {
      refreshIdRef.current += 1;
      statusUnsub();
      eventUnsub();
    };
  }, [cacheKey, enabled, entityType, gateway, refresh]);

  return {
    membership: currentSnapshot.membership,
    ready: currentSnapshot.ready,
  };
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
