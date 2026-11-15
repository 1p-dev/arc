import { ChevronRight } from "lucide-react";
import { Link } from "react-router-dom";
import type { NavNode } from "@/components/nav/nav-tree";
import { HUB_WELL, WELL_ROW } from "./hub-classes";

/**
 * A hub page's list of the section's pages that are not tiles, each with its
 * icon and its line from the Admin tree (`description`), on one recessed
 * track, one row a page, each row a link of at least 58px.
 */
export function HubPageList({ pages, labelledBy }: { pages: readonly NavNode[]; labelledBy: string }) {
  return (
    <ul role="list" aria-labelledby={labelledBy} className={`${HUB_WELL} flex flex-col gap-0.5 rounded-lg p-1.5`}>
      {pages.map((page) => (
        <li key={page.key}>
          <Link to={page.to ?? "/admin"} data-admin-hub-row={page.key} className={`${WELL_ROW} min-h-[58px] gap-3.5 px-3 py-2.5`}>
            <span className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[10px] bg-card text-sidebar-foreground">
              <page.icon className="h-[18px] w-[18px]" strokeWidth={2} aria-hidden="true" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-sm font-medium leading-snug">{page.label}</span>
              {page.description ? (
                <span className="text-pretty text-[13px] leading-snug text-muted-foreground">{page.description}</span>
              ) : null}
            </span>
            <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={2} aria-hidden="true" />
          </Link>
        </li>
      ))}
    </ul>
  );
}
