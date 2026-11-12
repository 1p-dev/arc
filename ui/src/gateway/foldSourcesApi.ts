import { useCallback } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";

import type { GatewayClient } from "@/gateway/client";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import type { VaultRef } from "@/gateway/vaultApi";

/** Which service answers for a Fold Source: Fold Opensource, or a Fold Space. */
export type FoldSourceBackend = "fold" | "fold-spaces";

export type FoldSource = {
  id: string;
  displayName: string;
  /** Absent from servers older than Fold Spaces, which have only Fold Opensource. */
  backend?: FoldSourceBackend;
  /** For a Fold Space, its query address. */
  endpointUrl: string;
  /** For a Fold Space, its space id. */
  foldProjectId: string;
  /** For a Fold Space, its control address. */
  controlUrl?: string;
  hasApiKey: boolean;
  linkedToProject: boolean;
  linkedProjectCount: number;
  updatedAt: string;
};

export type FoldSourcesListRequest = {
  project: string;
  query?: string;
  cursor?: string;
  limit?: number;
};

export type FoldSourcesListResponse = {
  project: { id: string; name: string };
  items: FoldSource[];
  total: number;
  nextCursor: string | null;
};

export type FoldSourceCreateRequest = {
  project: string;
  displayName: string;
  backend?: FoldSourceBackend;
  endpointUrl: string;
  foldProjectId: string;
  controlUrl?: string;
  credentialRef?: VaultRef;
  linkToProject: boolean;
};

export type FoldSourceUpdateRequest = {
  project: string;
  id: string;
  displayName?: string;
  endpointUrl?: string;
  foldProjectId?: string;
  controlUrl?: string;
  credentialRef?: VaultRef;
  linkToProject?: boolean;
};

export type FoldSourceDeleteRequest = {
  project: string;
  id: string;
  confirm: string;
};

export class FoldSourcesRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FoldSourcesRequestError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function requestPayload<T>(
  gateway: GatewayClient,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  const response = await gateway.request(method, params);
  if (response.ok && response.payload !== undefined) {
    return response.payload as T;
  }

  const payload = isRecord(response.payload) ? response.payload : undefined;
  throw new FoldSourcesRequestError(
    (typeof payload?.message === "string" ? payload.message : undefined) ??
      response.error?.message ??
      `Request ${method} failed`,
  );
}

export function listFoldSources(
  gateway: GatewayClient,
  request: FoldSourcesListRequest,
): Promise<FoldSourcesListResponse> {
  return requestPayload(gateway, "fold_sources.list", request as Record<string, unknown>);
}

export function createFoldSource(
  gateway: GatewayClient,
  request: FoldSourceCreateRequest,
): Promise<unknown> {
  return requestPayload(gateway, "fold_sources.create", request as Record<string, unknown>);
}

export function updateFoldSource(
  gateway: GatewayClient,
  request: FoldSourceUpdateRequest,
): Promise<unknown> {
  return requestPayload(gateway, "fold_sources.update", request as Record<string, unknown>);
}

export function deleteFoldSource(
  gateway: GatewayClient,
  request: FoldSourceDeleteRequest,
): Promise<unknown> {
  return requestPayload(gateway, "fold_sources.delete", request as Record<string, unknown>);
}

const foldSourcesKeys = {
  project: (project: string) => ["fold-sources", project] as const,
  list: (project: string, query: string, limit: number) =>
    ["fold-sources", project, "list", query, limit] as const,
};

function useFoldSourcesEventRefresh(project: string): void {
  const queryClient = useQueryClient();
  const invalidate = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: foldSourcesKeys.project(project),
    });
  }, [project, queryClient]);

  useOrchestrationEvents(
    useCallback(
      (event) => {
        if (event.type !== "context_connections.updated" && event.type !== "projects.updated") {
          return;
        }
        const projectIds = Array.isArray(event.payload?.projectIds)
          ? event.payload.projectIds.filter(
              (projectId): projectId is string => typeof projectId === "string",
            )
          : [];
        const projectId =
          typeof event.payload?.projectId === "string" ? event.payload.projectId : null;
        const scopedProjectIds = [...(projectId ? [projectId] : []), ...projectIds];
        if (scopedProjectIds.length > 0 && !scopedProjectIds.includes(project)) {
          return;
        }
        invalidate();
      },
      [invalidate, project],
    ),
  );
}

export function useFoldSources(project: string, query = "", limit = 50) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  useFoldSourcesEventRefresh(project);
  const normalisedQuery = query.trim();

  return useInfiniteQuery({
    queryKey: foldSourcesKeys.list(project, normalisedQuery, limit),
    initialPageParam: "",
    queryFn: ({ pageParam }) =>
      listFoldSources(gateway, {
        project,
        limit,
        ...(normalisedQuery ? { query: normalisedQuery } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: status === "connected" && Boolean(project),
    staleTime: 5_000,
    retry: 1,
  });
}

export function useFoldSourceActions(project: string) {
  const gateway = useGateway();
  const queryClient = useQueryClient();
  const refresh = useCallback(
    () =>
      queryClient.invalidateQueries({
        queryKey: foldSourcesKeys.project(project),
      }),
    [project, queryClient],
  );

  const create = useCallback(
    async (request: Omit<FoldSourceCreateRequest, "project">) => {
      const response = await createFoldSource(gateway, {
        project,
        ...request,
      });
      await refresh();
      return response;
    },
    [gateway, project, refresh],
  );

  const update = useCallback(
    async (request: Omit<FoldSourceUpdateRequest, "project">) => {
      const response = await updateFoldSource(gateway, {
        project,
        ...request,
      });
      await refresh();
      return response;
    },
    [gateway, project, refresh],
  );

  const remove = useCallback(
    async (request: Omit<FoldSourceDeleteRequest, "project">) => {
      const response = await deleteFoldSource(gateway, {
        project,
        ...request,
      });
      await refresh();
      return response;
    },
    [gateway, project, refresh],
  );

  return { create, update, remove };
}
