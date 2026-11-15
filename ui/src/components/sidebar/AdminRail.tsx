import { ArrowLeft } from "lucide-react";
import { Link } from "react-router-dom";
import { INACTIVE, LEAF_ACTIVE, NAV_QUIET, ROW_BASE } from "@/components/nav/NavMenu";
import { activeNavRoute, type NavNode } from "@/components/nav/nav-tree";
import { AdminRailSection } from "./AdminRailSection";

/** A rail icon: 44px round, centred in the rail. */
export const RAIL_ROW = "w-11 h-11 mx-auto justify-center rounded-full";
/** The rail's own keyboard ring, drawn inside the round icon. */
const RAIL_FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring";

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
 * section: the way back (in the muted tone, parted from the sections by a row's
 * gap and a hairline as wide as the icons), Overview, then one per group. Overview is a link to
 * its page, and so is each group's icon: a click opens the section's hub page
 * (/admin/communications), and resting on the icon, or the down arrow, opens
 * the section's quick menu of its pages beside it (AdminRailSection), so a page
 * is still one hop away. The way back and Overview are titled for the pointer;
 * a section's quick menu names it instead.
 *
 * The icon of the section holding the current page, its hub page included,
 * wears the current page's tone, with a heavier stroke so it reads without a
 * label; the others wear the rows' tone. Nothing is filled.
 */
export function AdminRail({ tree, pathname, backTo, backLabel }: AdminRailProps) {
  const activeRoute = activeNavRoute(tree, pathname);
  const iconStroke = (current: boolean) => (current ? 2.5 : 2);
  const iconClass = (current: boolean) => `${RAIL_ROW} ${ROW_BASE} ${current ? LEAF_ACTIVE : INACTIVE} ${RAIL_FOCUS}`;
  return (
    <nav aria-label="Admin" className="flex flex-col gap-1 pb-3">
      <Link
        to={backTo}
        aria-label={backLabel}
        title={backLabel}
        className={`${RAIL_ROW} ${ROW_BASE} ${NAV_QUIET} ${RAIL_FOCUS}`}
      >
        <ArrowLeft className="h-5 w-5 shrink-0" strokeWidth={2} aria-hidden="true" />
      </Link>
      {/* A row's height of room and a hairline as wide as the icons, so the way back
          and the collapse toggle above it part from the sections (operator, 2026-11-15). */}
      <div aria-hidden="true" data-admin-rail-divider className="flex h-11 items-center justify-center">
        <div className="h-px w-5 bg-muted-foreground/25" />
      </div>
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
              className={iconClass(current)}
            >
              <node.icon className="h-5 w-5 shrink-0" strokeWidth={iconStroke(current)} aria-hidden="true" />
            </Link>
          );
        }
        const current = node.to === activeRoute || pages.some((page) => page.to !== undefined && page.to === activeRoute);
        return (
          <AdminRailSection
            key={node.key}
            section={node}
            activeRoute={activeRoute}
            className={iconClass(current)}
            iconStroke={iconStroke(current)}
          />
        );
      })}
    </nav>
  );
}
