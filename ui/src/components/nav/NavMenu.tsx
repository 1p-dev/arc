import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { ChevronDown, ChevronRight } from "lucide-react";
import { activeNavRoute, navPathMatches, type NavNode } from "./nav-tree";

/**
 * The sidebar nav rows, shared by the main menu and the Admin menu. It owns the
 * row styling, the active and section-active states, the collapsed rail form and
 * the one-open-group accordion. The two menus differ in the tree they pass, the
 * ground they sit on (the `--sidebar-*` tokens) and the rows' shape: the Admin
 * menu's quiet rows, or the main sidebar's single column, which takes the
 * mock's rows (private-repo/1p/plans/ui-shell/, shell-mock.html `.row` and
 * `.sub-rows`).
 */
export type NavMenuShape = "admin" | "row";

export interface NavMenuProps {
  tree: readonly NavNode[];
  pathname: string;
  /** Key of the single open group, or null. One group open at a time. */
  openKey?: string | null;
  /** Every open group. Takes precedence over `openKey` when supplied, so a menu
   *  can keep several sections open at once. */
  openKeys?: ReadonlySet<string>;
  onToggle: (key: string) => void;
  /** Collapsed icon rail (admin shape only). Groups are not expandable here; clicking one expands the sidebar. */
  collapsed?: boolean;
  onNavigate: (event: ReactMouseEvent<HTMLAnchorElement>, node: NavNode, destination: string) => void;
  /** Clicking a group row while collapsed, which expands the sidebar rather than toggling. */
  onCollapsedGroupClick?: (key: string) => void;
  /** Overrides the default pathname match. Used by New chat, which is only active on a blank chat. */
  isLeafActive?: (node: NavNode) => boolean | undefined;
  /** Overrides where a row navigates. Used by New chat, which aims at the scoped agent. */
  destinationFor?: (node: NavNode) => string | undefined;
  /** Trailing label text, e.g. the scoped agent name on New chat. */
  renderLabelSuffix?: (node: NavNode, active: boolean) => ReactNode;
  badgeCounts?: Record<string, number>;
  /**
   * "admin" (the default) is the Admin menu's row: no fill at rest, on hover
   * or for the current page, which shows in its label and icon alone. "row" is the
   * main sidebar's single column: 34px rows with 9px corners inside the
   * column's 8px gutter, 30px 13px sub-rows indented 26px, muted 16px icons
   * in every state, and the selected row on the Active ground in medium
   * weight (private-repo/1p/plans/ui-shell/ ruling 12, B23, B32).
   */
  shape?: NavMenuShape;
}

// The Admin menu's rows (shape "admin"). Nothing is filled: not the current
// page, not a hovered row (operator, 2026-11-15: the white pill and the hover
// block read as "very 1990s"). A page's row is muted until it is the current
// page, which takes the full text colour in medium weight, so the one dark
// row in a group is where the operator is; a hover takes a row's label a step
// towards the text colour, halfway, so a hovered row never reads as the
// current one. A row's icon wears its label's colour. The group rows are
// headings, in the text colour, and their chevron answers the hover; on the
// icon rail, where there are no labels, the group holding the current page
// takes the current page's tone. Exported so the Admin menu's own rows (its
// Back row on the rail) match.
export const ROW_BASE = "flex items-center text-sm";
export const TOP_ROW = "px-2.5 py-1.5 gap-2 rounded-[9px]";
export const RAIL_ROW = "w-11 h-11 mx-auto justify-center rounded-full";
const CHILD_ROW = "flex items-center gap-3 pl-7 pr-3 py-1.5 rounded-[9px] text-sm";
export const INACTIVE =
  "font-normal text-muted-foreground transition-colors duration-150 hover:text-[color:color-mix(in_srgb,hsl(var(--sidebar-foreground))_50%,hsl(var(--muted-foreground)))]";
const LEAF_ACTIVE = "font-medium text-sidebar-foreground";
const GROUP_HEAD = "group/head font-normal text-sidebar-foreground";

// The single column's rows (shape "row"), the mock's geometry. Exported so the
// pinned New chat row, which lives outside the tree, is the same row.
export const COLUMN_ROW = "flex h-[34px] w-full min-w-0 items-center gap-2.5 rounded-[9px] px-[9px] text-sm";
const COLUMN_CHILD_ROW = "flex h-[30px] w-full min-w-0 items-center gap-2.5 rounded-[9px] px-[9px] text-[13px]";
export const COLUMN_ICON = "h-4 w-4 shrink-0 text-muted-foreground";
export const COLUMN_ICON_STROKE = 1.75;
export const COLUMN_LEAF_ACTIVE = "bg-sidebar-primary font-medium text-sidebar-primary-foreground";
export const COLUMN_INACTIVE = "font-normal text-sidebar-foreground hover:bg-sidebar-accent";
const COLUMN_SECTION_ACTIVE = "bg-sidebar-accent font-normal text-sidebar-foreground";

function nodeRoutes(node: NavNode): string[] {
  const routes = node.to ? [node.to] : [];
  for (const child of node.children ?? []) routes.push(...nodeRoutes(child));
  return routes;
}

export default function NavMenu({
  tree,
  pathname,
  openKey = null,
  openKeys,
  onToggle,
  collapsed = false,
  onNavigate,
  onCollapsedGroupClick,
  isLeafActive,
  destinationFor,
  renderLabelSuffix,
  badgeCounts,
  shape = "admin",
}: NavMenuProps) {
  // The single route the operator is on. Longest match wins, so /admin does not
  // claim every page beneath it.
  const activeRoute = activeNavRoute(tree, pathname);
  const column = shape === "row";
  const iconStroke = column ? COLUMN_ICON_STROKE : 2;
  return (
    <>
      {tree.map((node) => {
        const isGroup = Boolean(node.children?.length);
        // A group is "section active" when the current route is its own or any
        // child's: the column shows it on the hover tone while the child row
        // carries the selected one, and the Admin rail in the current page's tone.
        const sectionActive = isGroup
          && activeRoute !== null
          && nodeRoutes(node).includes(activeRoute);
        const leafActive = isLeafActive?.(node)
          ?? (node.to !== undefined && node.to === activeRoute);
        // A group that is a page of its own (Dashboard: no child shares its
        // route) is the selected row on that page. On a child's page it takes
        // the section tone and the child carries the selection.
        const ownsPage = isGroup
          && node.to !== undefined
          && !node.children!.some((child) => child.to === node.to);
        const ownPage = ownsPage && node.to === activeRoute;
        const active = isGroup ? sectionActive : leafActive;
        const selected = active && (!isGroup || ownPage);
        const open = openKeys ? openKeys.has(node.key) : openKey === node.key;
        const destination = destinationFor?.(node) ?? node.to;
        const badge = node.badge ? badgeCounts?.[node.badge] ?? 0 : 0;
        const current = (leafActive && !isGroup) || ownPage;

        const rowClasses = column
          ? `${COLUMN_ROW} ${
            active
              ? selected
                ? COLUMN_LEAF_ACTIVE
                : COLUMN_SECTION_ACTIVE
              : COLUMN_INACTIVE
          }`
          : `${collapsed ? RAIL_ROW : TOP_ROW} ${ROW_BASE} ${
            selected || (collapsed && active)
              ? LEAF_ACTIVE
              : isGroup && !collapsed
                ? GROUP_HEAD
                : INACTIVE
          }`;
        const iconClasses = column ? COLUMN_ICON : "w-5 h-5 shrink-0";
        const children = (open && !collapsed)
          ? node.children?.map((child) => (
            <NavMenuChild
              key={child.key}
              node={child}
              parentKey={node.key}
              activeRoute={activeRoute}
              onNavigate={onNavigate}
              shape={shape}
            />
          ))
          : null;
        // The column's sub-rows sit in the mock's indented block, 1px apart.
        const childBlock = children && column
          ? <div data-sidebar-navigation-children className="flex flex-col gap-px pl-[26px]">{children}</div>
          : children;

        // A pure group (no `to`) is a button. A group that is also a destination
        // (Dashboard) is a link with a chevron zone on its right edge.
        if (isGroup && !node.to) {
          return (
            <div key={node.key} className={column ? "flex flex-col gap-px" : undefined}>
              <button
                type="button"
                data-sidebar-navigation-row
                data-sidebar-navigation-parent-key={node.key}
                aria-expanded={collapsed ? undefined : open}
                title={collapsed ? node.label : undefined}
                onClick={() => (collapsed && onCollapsedGroupClick
                  ? onCollapsedGroupClick(node.key)
                  : onToggle(node.key))}
                className={`${rowClasses} ${collapsed ? "" : "w-full"}`}
              >
                <node.icon className={iconClasses} strokeWidth={iconStroke} aria-hidden="true" />
                {!collapsed && (
                  <>
                    <span className="flex-1 min-w-0 truncate text-left">{node.label}</span>
                    <ChevronRight
                      className={`w-4 h-4 shrink-0 text-muted-foreground duration-150 ${column ? "transition-transform" : "transition-[transform,color] group-hover/head:text-sidebar-foreground"} ${open ? "rotate-90" : ""}`}
                      strokeWidth={iconStroke}
                      aria-hidden="true"
                    />
                  </>
                )}
              </button>
              {childBlock}
            </div>
          );
        }

        return (
          <div key={node.key} className={column ? "flex flex-col gap-px" : undefined}>
            <div className="relative">
              <NavLink
                to={destination ?? "/"}
                data-sidebar-navigation-row
                data-sidebar-navigation-current={current ? "true" : undefined}
                // Only the current row may match a longer path: NavLink would
                // otherwise mark Overview (/admin) as the current page on every
                // Admin page, beside the page itself.
                end={!current}
                data-sidebar-navigation-parent-key={isGroup ? node.key : undefined}
                // The row names itself as its parent only when its page is a
                // child's page, so a click paints it in the section tone; on
                // its own page (Dashboard) the click paints it selected.
                data-sidebar-navigation-parent-keys={isGroup && !ownsPage ? node.key : undefined}
                // A section that is also a page (Dashboard) is one press: it
                // goes to the page, and on the page it opens or closes the
                // section (the caller's onNavigate decides; operator,
                // 2026-10-13). Its open state is said on the link.
                aria-expanded={isGroup && !collapsed ? open : undefined}
                onClick={(event) => onNavigate(event, node, destination ?? "/")}
                className={rowClasses}
                title={collapsed ? node.label : undefined}
              >
                <node.icon className={iconClasses} strokeWidth={iconStroke} aria-hidden="true" />
                {!collapsed && (
                  <>
                    <span className="flex-1 min-w-0 truncate">
                      {node.label}
                      {renderLabelSuffix?.(node, active)}
                    </span>
                    {badge > 0 && (
                      // The run count on an opaque fill (ruling 4: no
                      // translucent tint under text), the primary tone the
                      // corner's running-jobs count wears (B67).
                      <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full [corner-shape:round] bg-primary text-primary-foreground text-[10px] font-semibold tabular-nums">
                        {badge}
                      </span>
                    )}
                    {isGroup && (
                      <ChevronDown
                        className={`w-4 h-4 shrink-0 transition-transform ${column ? "text-muted-foreground duration-150" : "opacity-60"} ${open ? "" : "-rotate-90"}`}
                        strokeWidth={iconStroke}
                        aria-hidden="true"
                      />
                    )}
                  </>
                )}
              </NavLink>
            </div>
            {isGroup ? childBlock : null}
          </div>
        );
      })}
    </>
  );
}

function NavMenuChild({
  node,
  parentKey,
  activeRoute,
  onNavigate,
  shape,
}: {
  node: NavNode;
  parentKey: string;
  activeRoute: string | null;
  onNavigate: (event: ReactMouseEvent<HTMLAnchorElement>, node: NavNode, destination: string) => void;
  shape: NavMenuShape;
}) {
  const active = node.to !== undefined && node.to === activeRoute;
  const column = shape === "row";
  return (
    <NavLink
      to={node.to ?? "/"}
      data-sidebar-navigation-row
      data-sidebar-navigation-current={active ? "true" : undefined}
      end={!active}
      data-sidebar-navigation-parent-keys={parentKey}
      onClick={(event) => onNavigate(event, node, node.to ?? "/")}
      className={column
        ? `${COLUMN_CHILD_ROW} ${active ? COLUMN_LEAF_ACTIVE : COLUMN_INACTIVE}`
        : `${CHILD_ROW} ${active ? LEAF_ACTIVE : INACTIVE}`}
    >
      <node.icon
        className={column ? COLUMN_ICON : "w-4 h-4 shrink-0"}
        strokeWidth={column ? COLUMN_ICON_STROKE : 2}
        aria-hidden="true"
      />
      <span className="flex-1 min-w-0 truncate">{node.label}</span>
    </NavLink>
  );
}
