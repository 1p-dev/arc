import { useCallback, useEffect, useMemo, useState } from "react";
import { AppWindow } from "lucide-react";
import { toast } from "sonner";
import { APPS_CHANGED_EVENT } from "@/components/apps/apps-registry-api";
import type { NavNode } from "@/components/nav/nav-tree";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import {
  APPS_PAGES_LIST,
  deleteAppPage,
  readAppPages,
  updateAppPage,
  type UpdateAppPageParams,
} from "./apps-pages-api";
import {
  DEFAULT_DASHBOARD_PAGE_ID,
  pageHref,
  pageVisibleInProject,
  type AppPage,
} from "./page-types";

export const SIDEBAR_PAGE_KEY_PREFIX = "page-";

/**
 * Sidebar nav nodes for the operator's own configurable pages (`onMenu: true`, excluding the built-in Dashboard row
 * which lives in `MAIN_NAV`). Each row opens `/pages/<pageId>` and hides single-project app pages belonging to another
 * project when a concrete project is selected.
 */
export function sidebarPageNavNodes(
  pages: readonly AppPage[],
  projectScope: { enabled: boolean; allProjects: boolean; scopeProjectId?: string },
): NavNode[] {
  const nodes: NavNode[] = [];
  for (const page of pages) {
    if (page.id === DEFAULT_DASHBOARD_PAGE_ID) continue;
    if (!page.onMenu) continue;
    if (!pageVisibleInProject(page, projectScope)) continue;
    nodes.push({
      key: `${SIDEBAR_PAGE_KEY_PREFIX}${page.id}`,
      to: pageHref(page.id),
      label: page.title,
      icon: AppWindow,
    });
  }
  return nodes;
}

/** Extracts the configurable page id from a sidebar nav node key, or null for non-page rows. */
export function pageIdFromSidebarNavKey(key: string): string | null {
  return key.startsWith(SIDEBAR_PAGE_KEY_PREFIX) ? key.slice(SIDEBAR_PAGE_KEY_PREFIX.length) : null;
}

// Last pages snapshot so a remounted sidebar draws its own page rows immediately while refreshing.
let lastSidebarPages: AppPage[] = [];
let lastSidebarPagesRead = false;

export function resetSidebarPagesSnapshotForTests(): void {
  lastSidebarPages = [];
  lastSidebarPagesRead = false;
}

/**
 * Reads configurable sidebar pages via `apps.pages.list` (re-read on `apps.changed` and reconnect) without requiring
 * React Query, so `Sidebar` remains mountable in any host or test context.
 */
export function useSidebarPages() {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const { enabled, allProjects, scopeProjectId } = useProject();
  const [pages, setPages] = useState<AppPage[]>(lastSidebarPages);
  /** The pages have been asked for and answered, if only with a refusal. */
  const [pagesRead, setPagesRead] = useState(lastSidebarPagesRead);

  useEffect(() => {
    if (status !== "connected") return;
    let current = true;
    const done = () => {
      lastSidebarPagesRead = true;
      setPagesRead(true);
    };
    const read = () => {
      gateway.request(APPS_PAGES_LIST, {}).then(
        (res) => {
          if (!current) return;
          if (res.ok) {
            lastSidebarPages = readAppPages(res.payload);
            setPages(lastSidebarPages);
          }
          done();
        },
        () => {
          // Keep existing menu rows; the next change or reconnect reads again.
          if (current) done();
        },
      );
    };
    read();
    const off = gateway.on(APPS_CHANGED_EVENT, read);
    return () => {
      current = false;
      off();
    };
  }, [gateway, status]);

  const nodes = useMemo(
    () => sidebarPageNavNodes(pages, { enabled, allProjects, scopeProjectId }),
    [allProjects, enabled, pages, scopeProjectId],
  );

  const pagesById = useMemo(() => new Map(pages.map((page) => [page.id, page])), [pages]);

  const updatePage = useCallback(
    async (params: UpdateAppPageParams): Promise<AppPage[] | null> => {
      try {
        const next = await updateAppPage(gateway, params);
        lastSidebarPages = next;
        setPages(next);
        return next;
      } catch (error) {
        toast.error(error instanceof Error && error.message ? error.message : "Could not update the page.");
        return null;
      }
    },
    [gateway],
  );

  const deletePage = useCallback(
    async (id: string): Promise<AppPage[] | null> => {
      try {
        const next = await deleteAppPage(gateway, id);
        lastSidebarPages = next;
        setPages(next);
        return next;
      } catch (error) {
        toast.error(error instanceof Error && error.message ? error.message : "Could not delete the page.");
        return null;
      }
    },
    [gateway],
  );

  return { pages, pagesById, nodes, pagesRead, updatePage, deletePage };
}
