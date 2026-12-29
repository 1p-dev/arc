import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { APPS_RAIL_GET, APPS_RAIL_UPDATE, fetchSavedRail, saveRailChange } from "@/components/app-rail/app-rail-api";
import { DEFAULT_DASHBOARD_PAGE_ID, type AppPage } from "@/components/pages/page-types";
import { useFeatures, useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useSidebarLayoutValue } from "@/hooks/useSidebarLayoutValue";
import { listAppRows, listMenuKeys, setAppOnMenu, type AppListRef } from "./apps-list-api";
import { APPS_CHANGED_EVENT } from "./apps-registry-api";
import { listRibbonMenuKeys, ribbonPageIds } from "./apps-ribbon-menu";

/**
 * The Apps page's server state, in React Query (ui/AGENTS.md). Both reads are read again whenever the apps or their
 * placements change (`apps.changed`) and when the connection comes back, so what an agent adds, fixes or places shows
 * without a reload.
 */
export const appsKeys = {
  all: ["apps"] as const,
  list: (projectIds: readonly string[]) => ["apps", "list", projectIds.join(",")] as const,
  menu: ["apps", "menu"] as const,
  rail: ["apps", "rail"] as const,
};

const READ_OPTIONS = { staleTime: 5_000, retry: 1 } as const;

export function useAppsLiveRefresh(): void {
  const gateway = useGateway();
  const queryClient = useQueryClient();
  useEffect(() => {
    const refresh = () => void queryClient.invalidateQueries({ queryKey: appsKeys.all });
    const offs = [
      gateway.on(APPS_CHANGED_EVENT, refresh),
      gateway.onStatus((status) => {
        if (status === "connected") refresh();
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [gateway, queryClient]);
}

/** Arc's own apps and the named projects', each as a row that reads or one with its problems. */
export function useAppRows(projectIds: readonly string[]) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  return useQuery({
    queryKey: appsKeys.list(projectIds),
    queryFn: () => listAppRows(gateway, projectIds),
    enabled: status === "connected",
    ...READ_OPTIONS,
  });
}

/**
 * True while the active layout is the app rail and the connected runtime supports it. False in Compact Sidebar
 * (whose menu comes from `apps.pages` / `apps.placements` directly) and on older runtimes without `apps.rail`.
 */
export function useHasAppRail(): boolean {
  const layout = useSidebarLayoutValue();
  const features = useFeatures();
  if (layout === "compact") return false;
  const keepsOrder =
    features?.methods.includes(APPS_RAIL_GET) === true && features?.methods.includes(APPS_RAIL_UPDATE) === true;
  return !(features !== null && !keepsOrder);
}

/**
 * Which apps are on the menu, and the switch that changes it. A switch shows where it is going as soon as it is
 * pressed and is held (`busy`) until the runtime answers; a refusal puts it back and says why.
 */
export function useAppMenu() {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const useRibbon = useHasAppRail();
  const queryClient = useQueryClient();
  const menuQueryKey = useMemo(
    () => [...appsKeys.menu, useRibbon ? "ribbon" : "placements"] as const,
    [useRibbon],
  );
  const menu = useQuery({
    queryKey: menuQueryKey,
    queryFn: () => (useRibbon ? listRibbonMenuKeys(gateway) : listMenuKeys(gateway)),
    enabled: status === "connected",
    ...READ_OPTIONS,
  });
  const [going, setGoing] = useState<ReadonlyMap<string, boolean>>(new Map());

  const isOn = useCallback((key: string) => going.get(key) ?? menu.data?.includes(key) ?? false, [going, menu.data]);
  const busy = useCallback((key: string) => going.has(key), [going]);

  const setOnMenu = useCallback(
    async (key: string, ref: AppListRef, on: boolean) => {
      setGoing((current) => new Map(current).set(key, on));
      try {
        const placed = await setAppOnMenu(gateway, ref, on);
        if (useRibbon) {
          try {
            queryClient.setQueryData(menuQueryKey, await listRibbonMenuKeys(gateway, placed));
          } catch {
            void queryClient.invalidateQueries({ queryKey: appsKeys.menu });
          }
          queryClient.setQueryData([...appsKeys.menu, "placements"], placed);
          void queryClient.invalidateQueries({ queryKey: appsKeys.rail });
        } else {
          queryClient.setQueryData(menuQueryKey, placed);
          void queryClient.invalidateQueries({ queryKey: [...appsKeys.menu, "ribbon"] });
          void queryClient.invalidateQueries({ queryKey: appsKeys.rail });
        }
      } catch (error) {
        toast.error(error instanceof Error && error.message ? error.message : "The menu could not be changed. Try again.");
      } finally {
        setGoing((current) => {
          const next = new Map(current);
          next.delete(key);
          return next;
        });
      }
    },
    [gateway, menuQueryKey, queryClient, useRibbon],
  );

  return { isOn, busy, setOnMenu, ready: menu.isSuccess, isError: menu.isError, refetch: menu.refetch };
}

/**
 * Which configurable pages are currently on the app rail, and the `apps.rail.update` write that adds or removes one
 * atomically alongside `page.onMenu`. Falls back cleanly when connected to an older runtime without `apps.rail`.
 */
export function useRibbonPages() {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const useRibbon = useHasAppRail();
  const queryClient = useQueryClient();
  const rail = useQuery({
    queryKey: appsKeys.rail,
    queryFn: () => fetchSavedRail(gateway),
    enabled: useRibbon && status === "connected",
    ...READ_OPTIONS,
  });
  const onRailIds = useMemo(() => ribbonPageIds(rail.data ?? []), [rail.data]);

  const isOnSidebar = useCallback(
    (page: AppPage): boolean => {
      if (page.id === DEFAULT_DASHBOARD_PAGE_ID) return true;
      return useRibbon ? onRailIds.has(page.id) : page.onMenu;
    },
    [onRailIds, useRibbon],
  );

  const setOnSidebar = useCallback(
    async (pageId: string, on: boolean): Promise<boolean> => {
      try {
        const next = await saveRailChange(gateway, {
          op: on ? "add" : "remove",
          entry: { kind: "page", ref: pageId },
        });
        queryClient.setQueryData(appsKeys.rail, next);
        void queryClient.invalidateQueries({ queryKey: appsKeys.all });
        return true;
      } catch (error) {
        toast.error(error instanceof Error && error.message ? error.message : "Could not update the page.");
        return false;
      }
    },
    [gateway, queryClient],
  );

  return {
    useRibbon,
    isOnSidebar,
    setOnSidebar,
    ready: !useRibbon || rail.isSuccess,
    isPending: useRibbon && rail.isPending,
    isError: useRibbon && rail.isError,
    refetch: rail.refetch,
  };
}
