import { useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { ChevronDown, ChevronRight } from "lucide-react";
import { activeNavRoute, navPathMatches, type NavNode } from "./nav-tree";

/**
 * The sidebar nav rows, shared by the main menu and the Admin menu. It owns the
 * row styling, the active and section-active states, the collapsed rail form and
 * the one-open-group accordion. The two menus differ in the tree they pass, the
 * ground they sit on (the `--sidebar-*` tokens) and the rows' shape: the Admin
 * menu keeps its pills, the main sidebar's single column takes the mock's rows
 * (planning/ui-shell, shell-mock.html `.row` and `.sub-rows`).
 */
export type NavMenuShape = "pill" | "row";

export interface NavMenuProps {
  tree: readonly NavNode[];
  pathname: string;
  /** Key of the single open group, or null. One group open at a time. */
  openKey?: string | null;
  /** Every open group. Takes precedence over `openKey` when supplied, so a menu
   *  can keep several sections open at once. */
  openKeys?: ReadonlySet<string>;
  onToggle: (key: string) => void;
  /** Collapsed icon rail (pill shape only). Groups are not expandable here; clicking one expands the sidebar. */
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
   * "pill" (the default) is the Admin menu's row: rounded on the left only,
   * bleeding to the sidebar's right edge, brand-tinted icons. "row" is the
   * main sidebar's single column: 34px rows with 9px corners inside the
   * column's 8px gutter, 30px 13px sub-rows indented 26px, muted 16px icons
   * in every state, and the selected row on the Active ground in medium
   * weight (planning/ui-shell ruling 12, B23, B32).
   */
  shape?: NavMenuShape;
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
  shape = "pill",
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
        // child's: it shows the light accent bar while the child row carries the
        // primary selected colour.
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

        const rowClasses = column
          ? `${COLUMN_ROW} ${
            active
              ? selected
                ? COLUMN_LEAF_ACTIVE
                : COLUMN_SECTION_ACTIVE
              : COLUMN_INACTIVE
          }`
          : `${collapsed ? RAIL_ROW : TOP_ROW} ${ROW_BASE} ${
            active
              ? selected
                ? `${LEAF_ACTIVE} shadow-sm`
                : SECTION_ACTIVE
              : INACTIVE
          }`;
        const iconClasses = column
          ? COLUMN_ICON
          : `w-5 h-5 shrink-0 ${
            selected ? "text-sidebar-primary-foreground" : "text-brand-icon"
          }`;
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
                      className={`w-4 h-4 shrink-0 text-muted-foreground transition-transform duration-150 ${open ? "rotate-90" : ""}`}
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
                data-sidebar-navigation-current={(leafActive && !isGroup) || ownPage ? "true" : undefined}
                data-sidebar-navigation-parent-key={isGroup ? node.key : undefined}
                // The row names itself as its parent only when its page is a
                // child's page, so a click paints it in the section tone; on
                // its own page (Dashboard) the click paints it selected.
                data-sidebar-navigation-parent-keys={isGroup && !ownsPage ? node.key : undefined}
                onClick={(event) => onNavigate(event, node, destination ?? "/")}
                className={rowClasses}
                title={collapsed ? node.label : undefined}
              >
                <node.icon className={iconClasses} strokeWidth={iconStroke} aria-hidden="true" />
                {!collapsed && (
                  <>
                    <span className="flex-1 min-w-0 truncate">
                      {/* The label's own width: a section's toggle zone starts just after it. */}
                      <span data-nav-label-text>
                        {node.label}
                        {renderLabelSuffix?.(node, active)}
                      </span>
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
              {isGroup && !collapsed && (
                <SectionToggleZone
                  label={node.label}
                  open={open}
                  column={column}
                  onToggle={() => onToggle(node.key)}
                />
              )}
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
      data-sidebar-navigation-parent-keys={parentKey}
      onClick={(event) => onNavigate(event, node, node.to ?? "/")}
      className={column
        ? `${COLUMN_CHILD_ROW} ${active ? COLUMN_LEAF_ACTIVE : COLUMN_INACTIVE}`
        : `${CHILD_ROW} ${active ? LEAF_ACTIVE : INACTIVE}`}
    >
      <node.icon
        className={column
          ? COLUMN_ICON
          : `w-4 h-4 shrink-0 ${active ? "text-sidebar-primary-foreground" : "text-brand-icon"}`}
        strokeWidth={column ? COLUMN_ICON_STROKE : 2}
        aria-hidden="true"
      />
      <span className="flex-1 min-w-0 truncate">{node.label}</span>
    </NavLink>
  );
}

/** The gap between a section's label and its toggle zone, so a press on the word itself still opens the page. */
const TOGGLE_ZONE_GAP_PX = 8;

/**
 * The open and close press of a section that is also a page (Dashboard): the
 * whole of the row to the right of its label, so the chevron is easy to hit
 * while the label and icon still open the page (operator, 2026-10-13: "up to
 * almost the word 'dashboard'"). It is measured from the label's own text, so
 * it follows the label's length and the font; until it is measured (and in a
 * test without layout) it covers the row's last quarter, as it used to.
 */
function SectionToggleZone({
  label,
  open,
  column,
  onToggle,
}: {
  label: string;
  open: boolean;
  column: boolean;
  onToggle: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const [left, setLeft] = useState<number | null>(null);
  useLayoutEffect(() => {
    const zone = ref.current;
    const row = zone?.parentElement;
    const text = row?.querySelector<HTMLElement>("[data-nav-label-text]");
    if (!zone || !row || !text) return;
    const measure = () => {
      const rowBox = row.getBoundingClientRect();
      const textBox = text.getBoundingClientRect();
      if (rowBox.width <= 0 || textBox.width <= 0) {
        setLeft(null);
        return;
      }
      const start = Math.round(textBox.right - rowBox.left + TOGGLE_ZONE_GAP_PX);
      // Never a sliver: the zone keeps at least the old quarter of the row.
      setLeft(Math.min(start, Math.round(rowBox.width * 0.75)));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    observer.observe(text);
    return () => observer.disconnect();
  }, [label]);
  return (
    <button
      ref={ref}
      type="button"
      data-nav-section-toggle
      aria-label={`${open ? "Collapse" : "Expand"} ${label}`}
      aria-expanded={open}
      style={left === null ? undefined : { left }}
      className={`absolute right-0 top-0 z-10 h-full ${left === null ? "w-1/4" : ""} cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${column ? "rounded-r-[9px]" : "rounded-r-full"}`}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onToggle();
      }}
    />
  );
}
