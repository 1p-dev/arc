import { useEffect, useMemo, useState } from "react";
import { AppWindow } from "lucide-react";
import type { NavNode } from "@/components/nav/nav-tree";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { appAddress, appPageHref } from "@/lib/app-routes";
import { APPS_CHANGED_EVENT, APPS_PLACEMENTS, readPlacedAppPages, type PlacedAppPage } from "./apps-registry-api";

/** A menu row per app page: the app's title, opening `/apps/arc/<name>`, or a project's at `/apps/project/<id>/<name>`. */
export function appPageNavNodes(pages: readonly PlacedAppPage[]): NavNode[] {
  const nodes: NavNode[] = [];
  for (const page of pages) {
    const to = appPageHref(appAddress(page.name, page.projectId));
    const key = page.projectId ? `app-project-${page.projectId}-${page.name}` : `app-arc-${page.name}`;
    if (to) nodes.push({ key, to, label: page.title, icon: AppWindow });
  }
  return nodes;
}

// The last answer, so a remounted sidebar draws its app rows at once while it reads them again.
let lastPages: PlacedAppPage[] = [];

/**
 * The main menu's rows for the apps the operator placed as Pages (`apps.placements`), read again whenever the apps
 * or their placements change (`apps.changed`). Placing an app is the operator's own layout.
 */
export function useAppPageNavNodes(): NavNode[] {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [pages, setPages] = useState<PlacedAppPage[]>(lastPages);

  useEffect(() => {
    if (status !== "connected") return;
    let current = true;
    const read = () => {
      gateway.request(APPS_PLACEMENTS, {}).then(
        (res) => {
          if (!current || !res.ok) return;
          lastPages = readPlacedAppPages(res.payload);
          setPages(lastPages);
        },
        () => {
          /* the menu keeps what it had; the next change reads again */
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

  return useMemo(() => appPageNavNodes(pages), [pages]);
}
