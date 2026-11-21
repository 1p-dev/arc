import { useCallback, useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { listAppRows, listMenuKeys, setAppOnMenu, type AppListRef } from "./apps-list-api";
import { APPS_CHANGED_EVENT } from "./apps-registry-api";

/**
 * The Apps page's server state, in React Query (ui/AGENTS.md). Both reads are read again whenever the apps or their
 * placements change (`apps.changed`) and when the connection comes back, so what an agent adds, fixes or places shows
 * without a reload.
 */
export const appsKeys = {
  all: ["apps"] as const,
  list: (projectIds: readonly string[]) => ["apps", "list", projectIds.join(",")] as const,
  menu: ["apps", "menu"] as const,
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
 * Which apps are on the menu, and the switch that changes it. A switch shows where it is going as soon as it is
 * pressed and is held (`busy`) until the runtime answers; a refusal puts it back and says why.
 */
export function useAppMenu() {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const queryClient = useQueryClient();
  const menu = useQuery({
    queryKey: appsKeys.menu,
    queryFn: () => listMenuKeys(gateway),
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
        queryClient.setQueryData(appsKeys.menu, await setAppOnMenu(gateway, ref, on));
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
    [gateway, queryClient],
  );

  return { isOn, busy, setOnMenu, ready: menu.isSuccess, isError: menu.isError, refetch: menu.refetch };
}
