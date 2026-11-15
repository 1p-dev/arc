import { ArrowLeft } from "lucide-react";
import { Link } from "react-router-dom";
import { INACTIVE, LEAF_ACTIVE, ROW_BASE } from "@/components/nav/NavMenu";
import { activeNavRoute, type NavNode } from "@/components/nav/nav-tree";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** A rail icon: 44px round, centred in the rail. */
export const RAIL_ROW = "w-11 h-11 mx-auto justify-center rounded-full";
/** The rail's own keyboard ring, drawn inside the round icon. */
const RAIL_FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring";
/** A page in a group's menu: the account menu's rows (AccountMenuContent), the current page in semibold. */
const FLYOUT_ITEM = "h-8 gap-2.5 rounded-[9px] px-2 py-0 text-sm";

export interface AdminRailProps {
  tree: readonly NavNode[];
  pathname: string;
  /** Where the way back goes, and what it is called. */
  backTo: string;
  backLabel: string;
}

/**
 * The Admin menu as an icon rail, its compact form (operator, 2026-11-15:
 * "each icon has its own section now, like the main section"). One icon per
 * section: the way back, Overview, then one per group. Overview is a link to
 * its page; a group's icon opens a menu beside it with the group's name and
 * its pages, as a collapsed admin menu usually does, so a page is two presses
 * away and the rail stays compact. Each icon is named and titled for its
 * section, and a group's menu opens from the keyboard as well (Enter, Space or
 * the down arrow) and closes on Escape back to its icon.
 *
 * The icon of the section holding the current page wears the current page's
 * tone, with a heavier stroke so it reads without a label; the others wear the
 * rows' tone. Nothing is filled.
 */
export function AdminRail({ tree, pathname, backTo, backLabel }: AdminRailProps) {
  const activeRoute = activeNavRoute(tree, pathname);
  const iconStroke = (current: boolean) => (current ? 2.5 : 2);
  return (
    <nav aria-label="Admin" className="flex flex-col gap-1 pb-3">
      <Link
        to={backTo}
        aria-label={backLabel}
        title={backLabel}
        className={`${RAIL_ROW} ${ROW_BASE} ${INACTIVE} ${RAIL_FOCUS}`}
      >
        <ArrowLeft className="h-5 w-5 shrink-0" strokeWidth={2} aria-hidden="true" />
      </Link>
      {tree.map((node) => {
        const pages = node.children ?? [];
        if (pages.length === 0) {
          const current = node.to !== undefined && node.to === activeRoute;
          return (
            <Link
              key={node.key}
              to={node.to ?? "/admin"}
              aria-label={node.label}
              title={node.label}
              aria-current={current ? "page" : undefined}
              data-admin-rail-section={node.key}
              className={`${RAIL_ROW} ${ROW_BASE} ${current ? LEAF_ACTIVE : INACTIVE} ${RAIL_FOCUS}`}
            >
              <node.icon className="h-5 w-5 shrink-0" strokeWidth={iconStroke(current)} aria-hidden="true" />
            </Link>
          );
        }
        const current = pages.some((page) => page.to !== undefined && page.to === activeRoute);
        return (
          <DropdownMenu key={node.key} modal={false}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={node.label}
                title={node.label}
                data-admin-rail-section={node.key}
                data-current={current ? "true" : undefined}
                className={`${RAIL_ROW} ${ROW_BASE} ${current ? LEAF_ACTIVE : INACTIVE} ${RAIL_FOCUS}`}
              >
                <node.icon className="h-5 w-5 shrink-0" strokeWidth={iconStroke(current)} aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="right" align="start" sideOffset={6} className="min-w-[13rem]">
              <DropdownMenuLabel>{node.label}</DropdownMenuLabel>
              {pages.map((page) => {
                const here = page.to !== undefined && page.to === activeRoute;
                return (
                  <DropdownMenuItem key={page.key} asChild className={`${FLYOUT_ITEM} ${here ? "font-semibold" : ""}`}>
                    <Link to={page.to ?? "/admin"} aria-current={here ? "page" : undefined}>
                      <page.icon className="h-4 w-4 shrink-0" strokeWidth={here ? 2.25 : 1.75} aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{page.label}</span>
                    </Link>
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        );
      })}
    </nav>
  );
}
