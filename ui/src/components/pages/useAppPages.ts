import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { allProjectIdsToRead, listAppRows, type AppListRow } from "@/components/apps/apps-list-api";
import { APPS_CHANGED_EVENT } from "@/components/apps/apps-registry-api";
import { ARC_LIVE_APP_NAME, useArcTarget, type ArcTargetState } from "@/components/apps/useArcTarget";
import { appsKeys } from "@/components/apps/useAppsList";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import type { AppAddress } from "@/lib/app-routes";
import {
  createAppPage,
  deleteAppPage,
  isAppPageId,
  listAppPages,
  resetAppPage,
  updateAppPage,
  type CreateAppPageParams,
  type UpdateAppPageParams,
} from "./apps-pages-api";
import {
  DEFAULT_DASHBOARD_PAGE_ID,
  filterDashboardPageForArcPresence,
  type AppPage,
} from "./page-types";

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
      void queryClient.invalidateQueries({ queryKey: appsKeys.rail });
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

export type AppPagesLoadState =
  | { status: "loading"; pages: AppPage[] }
  | { status: "ready"; pages: AppPage[] }
  | { status: "error"; pages: AppPage[]; message: string };

/**
 * Loads the operator's configurable pages from `apps.pages.list` over the gateway directly (like
 * `useAppPageNavNodes`), so panel tabs and standalone windows work without requiring an outer React Query provider.
 */
function useGatewayAppPages(): AppPagesLoadState {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [state, setState] = useState<AppPagesLoadState>({ status: "loading", pages: [] });

  useEffect(() => {
    if (status !== "connected") return;
    let active = true;
    const read = () => {
      listAppPages(gateway).then(
        (pages) => {
          if (!active) return;
          setState({ status: "ready", pages });
        },
        (error: unknown) => {
          if (!active) return;
          const message = error instanceof Error && error.message ? error.message : "Arc could not load the pages.";
          setState((prev) => (prev.status === "ready" ? prev : { status: "error", pages: [], message }));
        },
      );
    };
    read();
    const off = gateway.on(APPS_CHANGED_EVENT, read);
    return () => {
      active = false;
      off();
    };
  }, [gateway, status]);

  return state;
}

export type AppPageLookup =
  | { status: "loading" }
  | { status: "missing" }
  | { status: "error"; message: string }
  | { status: "ready"; page: AppPage };

/** Looks up one configurable page by id from `apps.pages.list`. */
export function useAppPage(pageId: string): AppPageLookup {
  const validId = isAppPageId(pageId);
  const pagesState = useGatewayAppPages();

  return useMemo<AppPageLookup>(() => {
    if (!validId) return { status: "missing" };
    if (pagesState.status === "loading") return { status: "loading" };
    if (pagesState.status === "error") return { status: "error", message: pagesState.message };
    const found = pagesState.pages.find((entry) => entry.id === pageId) ?? null;
    return found ? { status: "ready", page: found } : { status: "missing" };
  }, [validId, pagesState, pageId]);
}

function targetHasArc(target: ArcTargetState, allProjects: boolean): boolean {
  if (!target.settled) return false;
  if (target.failed || target.notSetUp || !target.chat) return false;
  if (allProjects) return !target.pretend && Boolean(target.chat);
  return Boolean(target.chat);
}

/**
 * Resolves Live arc's arc-presence filtering for the built-in Dashboard page (`dashboard`), matching `DashboardPage`.
 * Call only inside a component rendered for `page.id === "dashboard"` so non-Dashboard pages never query `arc.target`.
 */
export function useDashboardPageForArcPresence(
  page: AppPage,
  activeItemId?: string | null,
): {
  page: AppPage;
  arcTarget: ArcTargetState;
  onAppCount: (appRef: AppAddress, view: string, n: number) => void;
} {
  const { allProjects } = useProject();
  const arcTarget = useArcTarget();
  const [reportedHasArc, setReportedHasArc] = useState<boolean | null>(null);

  const onAppCount = useCallback((appRef: AppAddress, view: string, n: number) => {
    if (appRef.source === "arc" && appRef.name === ARC_LIVE_APP_NAME && view === "arc") {
      setReportedHasArc(n > 0);
    }
  }, []);

  const filtered = useMemo(() => {
    if (page.id !== DEFAULT_DASHBOARD_PAGE_ID) return page;
    const settling = reportedHasArc === null && !arcTarget.settled;
    const hasArc = reportedHasArc ?? targetHasArc(arcTarget, allProjects === true);
    return filterDashboardPageForArcPresence(page, hasArc, settling ? activeItemId : null);
  }, [page, reportedHasArc, arcTarget, allProjects, activeItemId]);

  return { page: filtered, arcTarget, onAppCount };
}
