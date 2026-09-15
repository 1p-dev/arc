import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { ChevronDown, ChevronRight } from "lucide-react";
import { activeNavRoute, navPathMatches, type NavNode } from "./nav-tree";

/**
 * The sidebar nav rows, shared by the main menu and the Admin menu. It owns the
 * row styling, the active and section-active states, the collapsed rail form and
 * the one-open-group accordion. The two menus differ only in the tree they pass
 * and the ground they sit on, which comes from the `--sidebar-*` tokens.
 */
export interface NavMenuProps {
  tree: readonly NavNode[];
  pathname: string;
  /** Key of the single open group, or null. One group open at a time. */
  openKey?: string | null;
  /** Every open group. Takes precedence over `openKey` when supplied, so a menu
   *  can keep several sections open at once. */
  openKeys?: ReadonlySet<string>;
  onToggle: (key: string) => void;
  /** Collapsed icon rail. Groups are not expandable here; clicking one expands the sidebar. */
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
}

// Exported so a row that lives outside the tree (the Admin menu's "Back to
// site" head) lines its icon and label up with the rows below it.
export const ROW_BASE = "flex items-center text-sm font-normal";
export const TOP_ROW = "px-2.5 py-1.5 gap-2 rounded-l-full";
export const RAIL_ROW = "w-11 h-11 mx-auto justify-center rounded-full";
const CHILD_ROW = "flex items-center gap-3 pl-7 pr-3 py-1.5 rounded-l-full text-sm font-normal";
export const INACTIVE = "text-sidebar-foreground hover:bg-sidebar-accent";
const LEAF_ACTIVE = "bg-sidebar-primary text-sidebar-primary-foreground";
// The open section's parent row is marked by its background only. Its label
// keeps the same colour as every other row, so the one row that reads
// differently is the selected leaf.
const SECTION_ACTIVE = "bg-sidebar-accent text-sidebar-foreground";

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
}: NavMenuProps) {
  // The single route the operator is on. Longest match wins, so /admin does not
  // claim every page beneath it.
  const activeRoute = activeNavRoute(tree, pathname);
  return (
    <>
      {tree.map((node) => {
        const isGroup = Boolean(node.children?.length);
        // A group is "section active" when the current route is its own or any
        // child's: it shows the light accent bar while the child row carries the
        // primary selected colour.
        const sectionActive = isGroup
          && activeRoute !== null
          && nodeRoutes(node).includes(activeRoute);
        const leafActive = isLeafActive?.(node)
          ?? (node.to !== undefined && node.to === activeRoute);
        const active = isGroup ? sectionActive : leafActive;
        const open = openKeys ? openKeys.has(node.key) : openKey === node.key;
        const destination = destinationFor?.(node) ?? node.to;
        const badge = node.badge ? badgeCounts?.[node.badge] ?? 0 : 0;

        const rowClasses = `${collapsed ? RAIL_ROW : TOP_ROW} ${ROW_BASE} ${
          active
            ? isGroup
              ? SECTION_ACTIVE
              : `${LEAF_ACTIVE} shadow-sm`
            : INACTIVE
        }`;
        const iconClasses = `w-5 h-5 shrink-0 ${
          active && !isGroup ? "text-sidebar-primary-foreground" : "text-brand-icon"
        }`;

        // A pure group (no `to`) is a button. A group that is also a destination
        // (Automations) is a link with a chevron zone on its right edge.
        if (isGroup && !node.to) {
          return (
            <div key={node.key}>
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
                <node.icon className={iconClasses} strokeWidth={2} />
                {!collapsed && (
                  <>
                    <span className="flex-1 text-left">{node.label}</span>
                    <ChevronRight
                      className={`w-4 h-4 text-muted-foreground transition-transform ${open ? "rotate-90" : ""}`}
                    />
                  </>
                )}
              </button>
              {open && !collapsed && node.children?.map((child) => (
                <NavMenuChild
                  key={child.key}
                  node={child}
                  parentKey={node.key}
                  activeRoute={activeRoute}
                  onNavigate={onNavigate}
                />
              ))}
            </div>
          );
        }

        return (
          <div key={node.key}>
            <div className="relative">
              <NavLink
                to={destination ?? "/"}
                data-sidebar-navigation-row
                data-sidebar-navigation-current={leafActive && !isGroup ? "true" : undefined}
                data-sidebar-navigation-parent-key={isGroup ? node.key : undefined}
                data-sidebar-navigation-parent-keys={isGroup ? node.key : undefined}
                onClick={(event) => onNavigate(event, node, destination ?? "/")}
                className={rowClasses}
                title={collapsed ? node.label : undefined}
              >
                <node.icon className={iconClasses} strokeWidth={2} />
                {!collapsed && (
                  <>
                    <span className="flex-1 min-w-0 truncate">
                      {node.label}
                      {renderLabelSuffix?.(node, active)}
                    </span>
                    {badge > 0 && (
                      <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))] text-[10px] font-semibold tabular-nums">
                        {badge}
                      </span>
                    )}
                    {isGroup && (
                      <ChevronDown
                        className={`w-4 h-4 opacity-60 transition-transform ${open ? "" : "-rotate-90"}`}
                      />
                    )}
                  </>
                )}
              </NavLink>
              {isGroup && !collapsed && (
                <button
                  type="button"
                  aria-label={`${open ? "Collapse" : "Expand"} ${node.label}`}
                  aria-expanded={open}
                  className="absolute right-0 top-0 z-10 h-full w-1/4 cursor-pointer rounded-r-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onToggle(node.key);
                  }}
                />
              )}
            </div>
            {isGroup && open && !collapsed && node.children?.map((child) => (
              <NavMenuChild
                key={child.key}
                node={child}
                parentKey={node.key}
                activeRoute={activeRoute}
                onNavigate={onNavigate}
              />
            ))}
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
}: {
  node: NavNode;
  parentKey: string;
  activeRoute: string | null;
  onNavigate: (event: ReactMouseEvent<HTMLAnchorElement>, node: NavNode, destination: string) => void;
}) {
  const active = node.to !== undefined && node.to === activeRoute;
  return (
    <NavLink
      to={node.to ?? "/"}
      data-sidebar-navigation-row
      data-sidebar-navigation-current={active ? "true" : undefined}
      data-sidebar-navigation-parent-keys={parentKey}
      onClick={(event) => onNavigate(event, node, node.to ?? "/")}
      className={`${CHILD_ROW} ${active ? LEAF_ACTIVE : INACTIVE}`}
    >
      <node.icon
        className={`w-4 h-4 shrink-0 ${active ? "text-sidebar-primary-foreground" : "text-brand-icon"}`}
        strokeWidth={2}
      />
      <span className="flex-1">{node.label}</span>
    </NavLink>
  );
}
