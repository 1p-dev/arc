import { useCallback, useEffect, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { allProjectIdsToRead, listAppRows, type AppListRow } from "@/components/apps/apps-list-api";
import { APPS_CHANGED_EVENT } from "@/components/apps/apps-registry-api";
import { appsKeys } from "@/components/apps/useAppsList";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import {
  createAppPage,
  deleteAppPage,
  listAppPages,
  resetAppPage,
  updateAppPage,
  type CreateAppPageParams,
  type UpdateAppPageParams,
} from "./apps-pages-api";
import type { AppPage } from "./page-types";

export const appsPagesQueryKey = ["apps", "pages"] as const;

const READ_OPTIONS = { staleTime: 5_000, retry: 1 } as const;

// Last pages snapshot so remounted views and the sidebar paint immediately without flashing empty.
let lastPagesSnapshot: AppPage[] | undefined;

export function resetAppPagesSnapshotForTests(): void {
  lastPagesSnapshot = undefined;
}

/**
 * Reads the stored configurable pages (`apps.pages.list`), subscribes to `apps.changed` and reconnects,
 * and exposes immediate write helpers that update the React Query cache from each handler's full-set answer.
 */
export function useAppPages() {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const queryClient = useQueryClient();

  useEffect(() => {
    const refresh = () => void queryClient.invalidateQueries({ queryKey: appsKeys.all });
    const offs = [
      gateway.on(APPS_CHANGED_EVENT, refresh),
      gateway.onStatus((nextStatus) => {
        if (nextStatus === "connected") refresh();
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [gateway, queryClient]);

  const query = useQuery({
    queryKey: appsPagesQueryKey,
    queryFn: async () => {
      const pages = await listAppPages(gateway);
      lastPagesSnapshot = pages;
      return pages;
    },
    enabled: status === "connected",
    initialData: lastPagesSnapshot,
    ...READ_OPTIONS,
  });

  const applyPages = useCallback(
    (pages: AppPage[]) => {
      lastPagesSnapshot = pages;
      queryClient.setQueryData(appsPagesQueryKey, pages);
      void queryClient.invalidateQueries({ queryKey: appsKeys.menu });
    },
    [queryClient],
  );

  const runMutation = useCallback(
    async (action: () => Promise<AppPage[]>, fallbackMessage: string): Promise<AppPage[] | null> => {
      try {
        const next = await action();
        applyPages(next);
        return next;
      } catch (error) {
        toast.error(error instanceof Error && error.message ? error.message : fallbackMessage);
        return null;
      }
    },
    [applyPages],
  );

  const createPage = useCallback(
    (params: CreateAppPageParams) => runMutation(() => createAppPage(gateway, params), "Could not create the page."),
    [gateway, runMutation],
  );

  const updatePage = useCallback(
    (params: UpdateAppPageParams) => runMutation(() => updateAppPage(gateway, params), "Could not update the page."),
    [gateway, runMutation],
  );

  const deletePage = useCallback(
    (id: string) => runMutation(() => deleteAppPage(gateway, id), "Could not delete the page."),
    [gateway, runMutation],
  );

  const resetPage = useCallback(
    (id: "dashboard" = "dashboard") => runMutation(() => resetAppPage(gateway, id), "Could not reset the Dashboard."),
    [gateway, runMutation],
  );

  return {
    pages: query.data ?? [],
    ready: query.isSuccess,
    isPending: query.isPending,
    isError: query.isError,
    refetch: query.refetch,
    createPage,
    updatePage,
    deletePage,
    resetPage,
  };
}

/**
 * Lists Arc's own apps and every project's apps from `apps.list`, for the Add-a-tab and New-page pickers.
 */
export function useAllPageApps(enabled = true) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const { enabled: projectsEnabled, projects } = useProject();
  const projectIds = useMemo(
    () => allProjectIdsToRead({ enabled: projectsEnabled, projects }),
    [projectsEnabled, projects],
  );
  const query = useQuery<AppListRow[]>({
    queryKey: appsKeys.list(projectIds),
    queryFn: () => listAppRows(gateway, projectIds),
    enabled: enabled && status === "connected",
    ...READ_OPTIONS,
  });
  return {
    apps: query.data ?? [],
    isPending: query.isPending,
    isError: query.isError,
    refetch: query.refetch,
  };
}
