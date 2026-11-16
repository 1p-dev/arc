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

/**
 * One project's members of one kind, from `project.members.list`, as
 * `isEntityInProject` reads them: a member names this project, a thing linked
 * only elsewhere names none, and a thing linked nowhere is absent (so it is
 * in the Default Project).
 */
export async function readProjectMembership(
  gateway: ReturnType<typeof useGateway>,
  entityType: ProjectEntityType,
  projectId: string,
): Promise<ProjectMembership> {
  const { entityIds, linkedEntityIds } = await listProjectMemberIds(gateway, projectId, entityType);
  const membership: ProjectMembership = Object.fromEntries(linkedEntityIds.map((entityId) => [entityId, []]));
  for (const entityId of entityIds) membership[entityId] = [projectId];
  return membership;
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

  const request = readProjectMembership(gateway, entityType, projectId)
    .then((membership) => {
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
  bypassReady: boolean;
};

function projectLinksSnapshot(
  cacheKey: string,
  enabled: boolean,
  bypassReady: boolean,
): ProjectLinksSnapshot {
  if (!enabled) {
    return { cacheKey, enabled, bypassReady, membership: null, ready: bypassReady };
  }
  const cachedMembership = MEMBERSHIP_CACHE.get(cacheKey);
  return {
    cacheKey,
    enabled,
    bypassReady,
    membership: cachedMembership ?? null,
    ready: cachedMembership !== undefined,
  };
}

export function useProjectLinksState(entityType: ProjectEntityType): ProjectLinksState & {
  /** Reads the membership again now, past the cache: after a change this page made, not waiting for its event. */
  reload: () => void;
} {
  const gateway = useGateway();
  const {
    enabled,
    allProjects,
    ready: projectScopeReady,
    scopeProjectId,
  } = useProject();
  const membershipEnabled = enabled
    && projectScopeReady
    && !allProjects
    && scopeProjectId !== undefined;
  const bypassReady = !enabled || (projectScopeReady && allProjects);
  const cacheKey = membershipCacheKey(entityType, scopeProjectId ?? "");
  const [snapshot, setSnapshot] = useState<ProjectLinksSnapshot>(
    () => projectLinksSnapshot(cacheKey, membershipEnabled, bypassReady),
  );
  const currentSnapshot = snapshot.cacheKey === cacheKey
    && snapshot.enabled === membershipEnabled
    && snapshot.bypassReady === bypassReady
    ? snapshot
    : projectLinksSnapshot(cacheKey, membershipEnabled, bypassReady);
  const refreshIdRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!membershipEnabled || !scopeProjectId || gateway.status !== "connected") return;
    const refreshId = ++refreshIdRef.current;
    try {
      const next = await loadProjectMembership(gateway, entityType, scopeProjectId);
      if (refreshId !== refreshIdRef.current) return;
      setSnapshot({ cacheKey, enabled: membershipEnabled, bypassReady, membership: next, ready: true });
    } catch {
      if (refreshId !== refreshIdRef.current) return;
      setSnapshot({ cacheKey, enabled: membershipEnabled, bypassReady, membership: null, ready: true });
    }
  }, [bypassReady, cacheKey, entityType, gateway, membershipEnabled, scopeProjectId]);

  useEffect(() => {
    if (!membershipEnabled) {
      setSnapshot(projectLinksSnapshot(cacheKey, membershipEnabled, bypassReady));
      return;
    }
    setSnapshot(projectLinksSnapshot(cacheKey, membershipEnabled, bypassReady));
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
  }, [bypassReady, cacheKey, entityType, gateway, membershipEnabled, refresh]);

  const reload = useCallback(() => {
    invalidateProjectMembership(entityType);
    void refresh();
  }, [entityType, refresh]);

  return {
    membership: currentSnapshot.membership,
    ready: currentSnapshot.ready,
    reload,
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
  const { enabled, allProjects, scopeProjectId } = useProject();
  const { membership, ready } = useProjectLinksState("agent");
  const filterEnabled = enabled && !allProjects && scopeProjectId !== undefined;
  const scopedAgents = useMemo(
    () => filterEntitiesForProject(agents, membership, filterEnabled, scopeProjectId ?? ""),
    [agents, filterEnabled, membership, scopeProjectId],
  );
  return { agents: scopedAgents, ready };
}

export function useProjectScopedAgents<T extends { id: string }>(agents: T[]): T[] {
  return useProjectScopedAgentsState(agents).agents;
}
