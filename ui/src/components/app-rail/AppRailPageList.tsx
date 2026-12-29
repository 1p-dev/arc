import type { MouseEvent } from "react";
import { Link } from "react-router-dom";
import { COLUMN_ICON, COLUMN_ICON_STROKE, COLUMN_INACTIVE, COLUMN_LEAF_ACTIVE } from "@/components/nav/NavMenu";
import { DRAWER_ROW } from "@/components/sidebar/drawer-rows";
import { cn } from "@/lib/utils";
import { pageLabel } from "./app-rail-page-label";
import type { AppRailEntry, AppRailPage } from "./app-rail-types";
import { AppRailPageCount } from "./AppRailPageCount";
import { opensElsewhere } from "./plain-press";

export interface AppRailPageListProps {
  /** The entry whose pages these are, such as Dashboard. With no pages under it nothing is drawn. */
  entry: AppRailEntry;
  onOpenPage: (page: AppRailPage) => void;
}

/** The pages under an entry as the phone drawer's list beside the rail: the entry's own page first. */
export function AppRailPageList({ entry, onOpenPage }: AppRailPageListProps) {
  if (!entry.section) return null;
  const { own, pages } = entry.section;
  const open = (page: AppRailPage) => (event: MouseEvent) => {
    if (opensElsewhere(event)) return;
    event.preventDefault();
    onOpenPage(page);
  };
  return (
    <nav aria-label={entry.name} data-app-rail-pages={entry.ref} className="flex flex-col px-2 pt-2">
      {(own ? [own, ...pages] : pages).map((page) => (
        <Link
          key={page.key}
          to={page.to}
          data-sidebar-navigation-row
          aria-label={pageLabel(page)}
          aria-current={page.current ? "page" : undefined}
          onClick={open(page)}
          className={cn(
            "flex w-full min-w-0 items-center gap-2.5 rounded-[9px] px-[9px] text-sm",
            DRAWER_ROW,
            page.current ? COLUMN_LEAF_ACTIVE : COLUMN_INACTIVE,
          )}
        >
          <page.icon className={COLUMN_ICON} strokeWidth={COLUMN_ICON_STROKE} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{page.name}</span>
          <AppRailPageCount page={page} />
        </Link>
      ))}
    </nav>
  );
}
