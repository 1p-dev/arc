import { useEffect, useMemo, useState } from "react";
import { allProjectIdsToRead, listAppRows, type AppListRow } from "@/components/apps/apps-list-api";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import type { UpdateAppPageParams } from "./apps-pages-api";
import { AddTabDialog } from "./AddTabDialog";
import { EditPageSheet } from "./EditPageSheet";
import type { AppPage, PageItem } from "./page-types";
import { useWholeSiteConfirm } from "./site-wide-confirm";

export interface SidebarPageEditorProps {
  page: AppPage;
  onClose: () => void;
  onUpdate: (params: UpdateAppPageParams) => Promise<unknown>;
  onDelete: () => Promise<unknown>;
}

/**
 * Mounted only while the operator edits an own page from its sidebar row's right-click menu.
 * Reads `apps.list` directly over the gateway so `Sidebar` stays free of React Query requirements.
 */
export function SidebarPageEditor({ page, onClose, onUpdate, onDelete }: SidebarPageEditorProps) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const { enabled: projectsEnabled, projects } = useProject();
  const [apps, setApps] = useState<AppListRow[]>([]);
  const [addOpen, setAddOpen] = useState(false);
  const { checkWholeSiteConfirm, confirmWholeSite } = useWholeSiteConfirm(apps);

  const projectIds = useMemo(
    () => allProjectIdsToRead({ enabled: projectsEnabled, projects }),
    [projects, projectsEnabled],
  );
  const projectKey = projectIds.join(",");

  useEffect(() => {
    if (status !== "connected") return;
    let current = true;
    void listAppRows(gateway, projectKey ? projectKey.split(",") : []).then(
      (rows) => {
        if (current) setApps(rows);
      },
      () => {
        /* keep empty list if apps.list fails */
      },
    );
    return () => {
      current = false;
    };
  }, [gateway, projectKey, status]);

  const handleAddTab = async (newItem: PageItem): Promise<boolean> => {
    const result = await onUpdate({ id: page.id, items: [...page.items, newItem] });
    return Boolean(result);
  };

  return (
    <>
      <EditPageSheet
        open={!addOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !addOpen) onClose();
        }}
        page={page}
        apps={apps}
        projects={projects}
        onUpdate={onUpdate}
        onAddTab={() => setAddOpen(true)}
        onDelete={async () => {
          await onDelete();
          onClose();
        }}
        onCheckWholeSiteConfirm={checkWholeSiteConfirm}
        onConfirmWholeSite={confirmWholeSite}
      />
      <AddTabDialog
        open={addOpen}
        onOpenChange={(nextOpen) => {
          setAddOpen(nextOpen);
        }}
        apps={apps}
        projects={projects}
        existingItems={page.items}
        onAdd={handleAddTab}
        onCheckWholeSiteConfirm={checkWholeSiteConfirm}
        onConfirmWholeSite={confirmWholeSite}
      />
    </>
  );
}
