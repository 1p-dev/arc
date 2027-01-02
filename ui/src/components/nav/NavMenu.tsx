import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { ChevronDown, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { COUNT_CIRCLE_FILL } from "@/lib/count-circle-tone";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { INBOX_BADGE_FILL, type InboxBadge } from "@/components/inbox-unified/inbox-badge";
import { useInboxSourcesOptional } from "@/components/inbox-unified/inbox-sources-context";
import { useCornerInbox } from "@/components/shell/corner-page-slot";
import { useIsMobile } from "@/hooks/use-mobile";
import { activeNavRoute, navPathMatches, type NavNode } from "./nav-tree";

/**
 * The sidebar nav rows, shared by the main menu and the Admin menu. It owns the
 * row styling, the active and section-active states and the open groups. An
 * Admin section's heading is a link to its hub page with its own chevron
 * beside it, which opens or closes the group. The
 * Admin menu's icon rail is its own (sidebar/AdminRail.tsx). The two menus differ in the tree they pass, the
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
  onNavigate: (event: ReactMouseEvent<HTMLAnchorElement>, node: NavNode, destination: string) => void;
  /** Overrides the default pathname match. Used by New chat, which is only active on a blank chat. */
  isLeafActive?: (node: NavNode) => boolean | undefined;
  /** Overrides where a row navigates. Used by New chat, which aims at the scoped agent. */
  destinationFor?: (node: NavNode) => string | undefined;
  /** Trailing label text, e.g. the scoped agent name on New chat. */
  renderLabelSuffix?: (node: NavNode, active: boolean) => ReactNode;
  /** Optional wrapper around a rendered top-level leaf row (e.g. right-click context menu for own pages). */
  renderRowWrapper?: (node: NavNode, row: ReactNode) => ReactNode;
  /** The running counts, by `NavNode.badge`. The Inbox's badge is not one of them: it comes from its provider. */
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
// block read as "very 1990s"). A page's row is in --admin-row-foreground, a
// step under the text colour that still reads at 7:1 ("the text is a bit
// faint" was the first build's muted grey); the current page takes the full
// text colour in semibold, so it stays the strongest row; a hover takes a
// row's label halfway to the text colour, so a hovered row never reads as the
// current one. A row's icon wears its label's colour. The group rows are
// headings, in the text colour, and their chevron answers the hover.
// Exported so the Admin menu's head and its icon rail (AdminRail) match.
export const ROW_BASE = "flex items-center text-sm";
export const TOP_ROW = "px-2.5 py-1.5 gap-2 rounded-[9px]";
const CHILD_ROW = "flex items-center gap-3 pl-7 pr-3 py-1.5 rounded-[9px] text-sm";
const ROW_HOVER = "hover:text-[color:color-mix(in_srgb,hsl(var(--sidebar-foreground))_50%,hsl(var(--admin-row-foreground)))]";
export const INACTIVE =
  `font-normal text-[color:hsl(var(--admin-row-foreground))] transition-colors duration-150 ${ROW_HOVER}`;
/** The Admin menu's collapse toggle and way back: the muted tone, a step quieter than the section rows, so they read as navigation and not as sections (operator, 2026-11-15). Same hover as a row. */
export const NAV_QUIET = `font-normal text-muted-foreground transition-colors duration-150 ${ROW_HOVER}`;
export const LEAF_ACTIVE = "font-semibold text-sidebar-foreground";
const GROUP_HEAD = "group/head font-normal text-sidebar-foreground";
/** An Admin section's open-or-close control beside its heading, the keyboard ring inside it as the rows draw theirs. */
const SECTION_CHEVRON =
  "flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] text-muted-foreground hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring";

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

type RowBadge = { text: string; fill: string; words?: string };

/** The pill at a row's end: the Inbox's badge as its provider worked it out, else the row's running count. */
function rowBadgeOf(node: NavNode, counts: Record<string, number> | undefined, inbox: InboxBadge | null): RowBadge | null {
  if (node.badge === "inboxNeedsYou") {
    return inbox ? { text: inbox.text, fill: INBOX_BADGE_FILL[inbox.tone], words: inbox.words } : null;
  }
  const count = node.badge ? counts?.[node.badge] ?? 0 : 0;
  return count > 0 ? { text: String(count), fill: COUNT_CIRCLE_FILL } : null;
}

export default function NavMenu({
  tree,
  pathname,
  openKey = null,
  openKeys,
  onToggle,
  onNavigate,
  isLeafActive,
  destinationFor,
  renderLabelSuffix,
  renderRowWrapper,
  badgeCounts,
  shape = "admin",
}: NavMenuProps) {
  // The single route the operator is on. Longest match wins, so /admin does not
  // claim every page beneath it.
  const activeRoute = activeNavRoute(tree, pathname);
  const column = shape === "row";
  const iconStroke = column ? COLUMN_ICON_STROKE : 2;
  const inboxSources = useInboxSourcesOptional();
  const inboxBadge = inboxSources?.badge ?? null;
  const cornerInbox = useCornerInbox();
  const isMobile = useIsMobile();
  return (
    <>
      {tree.map((node) => {
        const isGroup = Boolean(node.children?.length);
        // A group is "section active" when the current route is its own or any
        // child's: the column shows it on the hover tone while the child row
        // carries the selected one.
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
        const badge = rowBadgeOf(node, badgeCounts, inboxBadge);
        const current = (leafActive && !isGroup) || ownPage;

        const rowClasses = column
          ? `${COLUMN_ROW} ${
            active
              ? selected
                ? COLUMN_LEAF_ACTIVE
                : COLUMN_SECTION_ACTIVE
              : COLUMN_INACTIVE
          }`
          : `${TOP_ROW} ${ROW_BASE} ${
            selected ? LEAF_ACTIVE : isGroup ? GROUP_HEAD : INACTIVE
          }`;
        const iconClasses = column ? COLUMN_ICON : "w-5 h-5 shrink-0";
        const children = isGroup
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
        // An open group's rows open and close as a whole, drawn only while open or closing (the operator's
        // principles of 25 Nov 2026, "expand and collapse never jump").
        const fold = (rows: ReactNode) => (
          <Collapsible open={open}>
            <CollapsibleContent>{rows}</CollapsibleContent>
          </Collapsible>
        );

        // An Admin section: its heading is a link to the section's hub page,
        // and the chevron beside it opens or closes the group, so the menu
        // still folds without leaving the page (operator, 2026-11-15).
        if (isGroup && node.to && !column) {
          return (
            <div key={node.key}>
              <div className="group/head flex items-center gap-0.5">
                <NavLink
                  to={node.to}
                  data-sidebar-navigation-row
                  data-sidebar-navigation-current={ownPage ? "true" : undefined}
                  data-admin-section-heading={node.key}
                  end={!ownPage}
                  onClick={(event) => onNavigate(event, node, node.to ?? "/admin")}
                  className={`${TOP_ROW} ${ROW_BASE} min-w-0 flex-1 ${ownPage ? LEAF_ACTIVE : GROUP_HEAD}`}
                >
                  <node.icon className={iconClasses} strokeWidth={iconStroke} aria-hidden="true" />
                  <span className="flex-1 min-w-0 truncate">{node.label}</span>
                </NavLink>
                <button
                  type="button"
                  data-sidebar-navigation-parent-key={node.key}
                  data-sidebar-touch-target
                  aria-expanded={open}
                  aria-label={`${node.label} pages`}
                  onClick={() => onToggle(node.key)}
                  className={SECTION_CHEVRON}
                >
                  <ChevronRight
                    className={`w-4 h-4 shrink-0 transition-[transform,color] duration-150 group-hover/head:text-sidebar-foreground ${open ? "rotate-90" : ""}`}
                    strokeWidth={iconStroke}
                    aria-hidden="true"
                  />
                </button>
              </div>
              {fold(children)}
            </div>
          );
        }

        // A pure group (no `to`) is a button. A group that is also a destination
        // (Dashboard) is a link with a chevron zone on its right edge.
        if (isGroup && !node.to) {
          return (
            <div key={node.key} className={column ? "flex flex-col gap-px" : undefined}>
              <button
                type="button"
                data-sidebar-navigation-row
                data-sidebar-navigation-parent-key={node.key}
                aria-expanded={open}
                onClick={() => onToggle(node.key)}
                className={`${rowClasses} w-full`}
              >
                <node.icon className={iconClasses} strokeWidth={iconStroke} aria-hidden="true" />
                <span className="flex-1 min-w-0 truncate text-left">{node.label}</span>
                <ChevronRight
                  className={`w-4 h-4 shrink-0 text-muted-foreground duration-150 ${column ? "transition-transform" : "transition-[transform,color] group-hover/head:text-sidebar-foreground"} ${open ? "rotate-90" : ""}`}
                  strokeWidth={iconStroke}
                  aria-hidden="true"
                />
              </button>
              {fold(childBlock)}
            </div>
          );
        }

        const shakeInboxIcon = column && !isMobile && !cornerInbox && node.badge === "inboxNeedsYou" && Boolean(inboxSources?.flash);
        const rowIcon = <node.icon className={iconClasses} strokeWidth={iconStroke} aria-hidden="true" />;
        const rowLink = (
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
            aria-expanded={isGroup ? open : undefined}
            aria-label={badge?.words ? `${node.label}, ${badge.words}` : undefined}
            onClick={(event) => onNavigate(event, node, destination ?? "/")}
            className={rowClasses}
          >
            {shakeInboxIcon ? <span key={inboxSources?.flashKey ?? 0} className="inline-flex shrink-0 alert-bell-icon-flash">{rowIcon}</span> : rowIcon}
            <span className="flex-1 min-w-0 truncate">
              {node.label}
              {renderLabelSuffix?.(node, active)}
            </span>
            {badge && (
              // The run count on an opaque fill (ruling 4: no
              // translucent tint under text), the soft count circle the
              // corner's running-jobs count wears (B67).
              // The Inbox's is the corner's tray icon's badge (inbox-badge.ts: one way to show each fact).
              <span
                className={cn(
                  "inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full [corner-shape:round] text-[10px] font-semibold tabular-nums",
                  badge.fill,
                )}
              >
                {badge.text}
              </span>
            )}
            {isGroup && (
              <ChevronDown
                className={`w-4 h-4 shrink-0 transition-transform ${column ? "text-muted-foreground duration-150" : "opacity-60"} ${open ? "" : "-rotate-90"}`}
                strokeWidth={iconStroke}
                aria-hidden="true"
              />
            )}
          </NavLink>
        );

        return (
          <div key={node.key} className={column ? "flex flex-col gap-px" : undefined}>
            <div className="relative">
              {renderRowWrapper ? renderRowWrapper(node, rowLink) : rowLink}
            </div>
            {isGroup ? fold(childBlock) : null}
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
