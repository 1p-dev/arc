import { type ReactElement, type ReactNode } from "react";
import { EyeOff, Pencil, Trash2 } from "lucide-react";
import { RowActionsContextMenu, type RowAction } from "@/components/RowActionsMenu";
import type { AppPage } from "./page-types";

export interface SidebarPageRowMenuProps {
  page: AppPage;
  onEdit: (page: AppPage) => void;
  onHide: (page: AppPage) => void;
  onRequestDelete: (page: AppPage, rowElement: HTMLElement | null) => void;
  children: ReactElement;
}

/**
 * Right-click context menu for an own configurable page row in Compact Sidebar:
 * Edit page, Hide from sidebar, and Delete page (which opens DeletePageAlertDialog).
 */
export function SidebarPageRowMenu({
  page,
  onEdit,
  onHide,
  onRequestDelete,
  children,
}: SidebarPageRowMenuProps): ReactNode {
  const actions: RowAction[] = [
    {
      key: "edit-page",
      label: "Edit page",
      icon: Pencil,
      onSelect: () => onEdit(page),
    },
    {
      key: "hide-from-sidebar",
      label: "Hide from sidebar",
      icon: EyeOff,
      onSelect: () => onHide(page),
    },
    {
      key: "delete-page",
      label: "Delete page",
      icon: Trash2,
      destructive: true,
      separatorBefore: true,
      onSelect: () => {
        const selector = `[data-sidebar-navigation-row][href="/pages/${page.id}"]`;
        const rowEl = document.querySelector<HTMLElement>(selector);
        onRequestDelete(page, rowEl);
      },
    },
  ];
  return <RowActionsContextMenu items={actions}>{children}</RowActionsContextMenu>;
}
