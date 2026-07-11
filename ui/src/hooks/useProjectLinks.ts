import { useCallback, useEffect, useState } from "react";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { getOrchestrationEventStream } from "@/gateway/orchestrationEvents";
import { bulkProjectLinks, DEFAULT_PROJECT_ID, type ProjectEntityType } from "@/monitors/projects";

export type ProjectMembership = Record<string, string[]>;

const MEMBERSHIP_CACHE = new Map<ProjectEntityType, ProjectMembership>();

export function useProjectLinks(entityType: ProjectEntityType): ProjectMembership | null {
  const gateway = useGateway();
  const { enabled } = useProject();
  const [membership, setMembership] = useState<ProjectMembership | null>(() => MEMBERSHIP_CACHE.get(entityType) ?? null);

  const refresh = useCallback(async () => {
    if (!enabled || gateway.status !== "connected") return;
    try {
      const next = await bulkProjectLinks(gateway, entityType);
      MEMBERSHIP_CACHE.set(entityType, next);
      setMembership(next);
    } catch {
      setMembership(null);
    }
  }, [enabled, entityType, gateway]);

  useEffect(() => {
    if (!enabled) {
      setMembership(null);
      return;
    }
    void refresh();
    const statusUnsub = gateway.onStatus((status) => {
      if (status === "connected") void refresh();
    });
    const eventUnsub = getOrchestrationEventStream(gateway).subscribe((event) => {
      if (event.type === "projects.updated") {
        MEMBERSHIP_CACHE.delete(entityType);
        void refresh();
      }
    });
    return () => { statusUnsub(); eventUnsub(); };
  }, [enabled, entityType, gateway, refresh]);

  return membership;
}

export function isEntityInProject(membership: ProjectMembership | null, entityId: string, projectId: string): boolean {
  if (membership === null) return true;
  const projectIds = membership[entityId];
  if (!projectIds) return projectId === DEFAULT_PROJECT_ID;
  return projectIds.includes(projectId);
}
