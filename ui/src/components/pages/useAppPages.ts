import { useCallback, useEffect, useMemo, useState } from "react";
import { APPS_CHANGED_EVENT } from "@/components/apps/apps-registry-api";
import { ARC_LIVE_APP_NAME, useArcTarget, type ArcTargetState } from "@/components/apps/useArcTarget";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import type { AppAddress } from "@/lib/app-routes";
import { isAppPageId, listAppPages } from "./apps-pages-api";
import {
  DEFAULT_DASHBOARD_PAGE_ID,
  filterDashboardPageForArcPresence,
  type AppPage,
} from "./page-types";

export type AppPagesLoadState =
  | { status: "loading"; pages: AppPage[] }
  | { status: "ready"; pages: AppPage[] }
  | { status: "error"; pages: AppPage[]; message: string };

/**
 * Loads the operator's configurable pages from `apps.pages.list`, refreshing automatically on `apps.changed` and
 * reconnect. Uses the gateway directly (like `useAppPageNavNodes`), so it works in panel tabs and standalone windows
 * without requiring an outer React Query provider.
 */
export function useAppPages(): AppPagesLoadState {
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
  const pagesState = useAppPages();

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
