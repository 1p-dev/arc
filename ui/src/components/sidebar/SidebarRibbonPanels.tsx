import { useId, useState } from "react";
import { Shield } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { COLUMN_ICON, COLUMN_ICON_STROKE } from "@/components/nav/NavMenu";
import { activeNavRoute, type NavNode } from "@/components/nav/nav-tree";
import { useAdminNavTree } from "@/components/nav/use-admin-nav-tree";
import { shareCountBadge } from "@/components/sharing/share-counts";
import { useGatewayStatus } from "@/gateway/hooks";
import { COUNT_CIRCLE_FILL } from "@/lib/count-circle-tone";
import { cn } from "@/lib/utils";
import { TileHintFor } from "@/pages/admin/hub/tile-hints";
import { AccountPanelFoot } from "./account-panel/AccountPanelFoot";
import { AccountContactCardLink } from "./account-panel/AccountPanelHead";
import {
  ACCOUNT_OWN_PANEL_KEYS,
  pickNavNodesByKey,
  SETTINGS_ACTIVITY_KEYS,
  SETTINGS_ADMIN_KEYS,
  SETTINGS_AGENTS_DATA_KEYS,
} from "./account-panel/account-panel-pages";
import { onPanelLinkClick } from "./account-panel/panel-link";

interface PanelNavRowProps {
  page: NavNode;
  active: boolean;
  onPick: (to: string) => void;
  /** True inside a phone sheet: 44px touch rows. */
  phone?: boolean;
  /** Quiet running count beside Flows. */
  count?: number;
  /** Mounts `TileHintFor` for Admin pages that carry a live hint. */
  withHint?: boolean;
}

function PanelNavRow({ page, active, onPick, phone = false, count = 0, withHint = false }: PanelNavRowProps) {
  const to = page.to ?? "/admin";
  const overview = page.key === "admin-overview";
  const Icon = overview ? Shield : page.icon;
  const label = overview ? "Administration" : page.label;
  const countText = count > 0 ? shareCountBadge(count) : null;
  return (
    <li>
      <Link
        to={to}
        data-sidebar-navigation-row
        data-sidebar-navigation-current={active ? "true" : undefined}
        data-sidebar-panel-row={page.key}
        aria-current={active ? "page" : undefined}
        aria-label={count > 0 ? `${label}, ${count} running` : undefined}
        onClick={(event) => onPanelLinkClick(event, to, onPick)}
        className={cn(
          // 10px outer inset (`px-2.5` on the list) + 14px inner padding (`px-3.5`) puts every icon at 24px from the panel edge.
          "flex w-full min-w-0 items-center gap-2.5 rounded-[9px] px-3.5 font-medium transition-colors duration-150",
          phone ? "min-h-11 text-sm" : "h-9 text-[13px]",
          active ? "bg-sidebar-primary text-sidebar-primary-foreground" : "text-sidebar-foreground hover:bg-sidebar-accent",
        )}
      >
        <Icon className={COLUMN_ICON} strokeWidth={COLUMN_ICON_STROKE} aria-hidden="true" />
        <span className="min-w-0 truncate">{label}</span>
        {countText ? (
          <span
            aria-hidden="true"
            data-sidebar-panel-count
            className={cn(
              "ml-auto inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-[6px] px-1 text-[11px] font-semibold tabular-nums",
              COUNT_CIRCLE_FILL,
            )}
          >
            {countText}
          </span>
        ) : null}
        {withHint ? (
          // `flex-1 basis-0` claims only leftover space after the page name, so a live hint cuts on one line before the name does.
          <span className="ml-auto flex min-w-0 flex-1 basis-0 justify-end overflow-hidden empty:hidden">
            <TileHintFor pageKey={page.key} singleLine />
          </span>
        ) : null}
      </Link>
    </li>
  );
}

function PanelGroup({
  title,
  pages,
  activeRoute,
  onPick,
  phone = false,
  activeFlowRuns = 0,
  withHints = false,
  className,
}: {
  title: string;
  pages: readonly NavNode[];
  activeRoute: string | null;
  onPick: (to: string) => void;
  phone?: boolean;
  activeFlowRuns?: number;
  withHints?: boolean;
  className?: string;
}) {
  const headingId = useId();
  if (pages.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className={className}>
      <h3 id={headingId} className="px-6 pb-[5px] pt-1 text-xs font-medium text-muted-foreground">
        {title}
      </h3>
      <ul role="list" className={cn("flex flex-col px-2.5", !phone && "gap-px")}>
        {pages.map((page) => (
          <PanelNavRow
            key={page.key}
            page={page}
            active={page.to !== undefined && page.to === activeRoute}
            onPick={onPick}
            phone={phone}
            count={page.key === "flows" ? activeFlowRuns : 0}
            withHint={withHints}
          />
        ))}
      </ul>
    </section>
  );
}

export interface SidebarSettingsPanelProps {
  /** Gated main nav tree from `useSidebarNavTree`. */
  nav: readonly NavNode[];
  activeFlowRuns: number;
  onPick: (to: string) => void;
  /** True on a phone sheet: 44px rows and one continuous scroller including Admin. */
  phone?: boolean;
}

/**
 * The Settings panel: Activity and Agents and data on top, Admin under a thin line. On desktop Admin stays pinned at
 * the foot while the top groups scroll; on a phone the whole sheet scrolls as one. Every line comes from the main or
 * Admin tree by key on opaque `bg-sidebar`.
 */
export function SidebarSettingsPanel({ nav, activeFlowRuns, onPick, phone = false }: SidebarSettingsPanelProps) {
  const { pathname } = useLocation();
  const connected = useGatewayStatus().status === "connected";
  const [hadConnected, setHadConnected] = useState(connected);
  if (connected && !hadConnected) setHadConnected(true);
  // Hold the last connected main tree across a transient reconnect so gated entries (Project) never vanish and jump back.
  const [stableNav, setStableNav] = useState(nav);
  if ((connected || !hadConnected) && stableNav !== nav) setStableNav(nav);
  const shownNav = connected || !hadConnected ? nav : stableNav;

  const adminNav = useAdminNavTree();
  const activity = pickNavNodesByKey(shownNav, SETTINGS_ACTIVITY_KEYS);
  const agentsAndData = pickNavNodesByKey(shownNav, SETTINGS_AGENTS_DATA_KEYS);
  const admin = pickNavNodesByKey(adminNav, SETTINGS_ADMIN_KEYS);
  const activeMain = activeNavRoute(shownNav, pathname);
  const activeAdmin = activeNavRoute(adminNav, pathname);
  const adminSection =
    admin.length > 0 ? (
      <div
        data-settings-panel-admin=""
        className={cn(
          "border-t border-sidebar-border bg-sidebar pb-3 pt-2.5",
          phone ? "mt-3" : "shrink-0",
        )}
      >
        <PanelGroup title="Admin" pages={admin} activeRoute={activeAdmin} onPick={onPick} phone={phone} withHints />
      </div>
    ) : null;

  return (
    <div data-settings-panel className="flex min-h-0 flex-1 flex-col bg-sidebar">
      <div
        data-sidebar-panel-scroller=""
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-sidebar pb-2 scrollbar-none"
      >
        <PanelGroup
          title="Activity"
          pages={activity}
          activeRoute={activeMain}
          onPick={onPick}
          phone={phone}
          activeFlowRuns={activeFlowRuns}
        />
        <PanelGroup
          title="Agents and data"
          pages={agentsAndData}
          activeRoute={activeMain}
          onPick={onPick}
          phone={phone}
          className="mt-3"
        />
        {phone ? adminSection : null}
      </div>
      {phone ? null : adminSection}
    </div>
  );
}

export interface SidebarAccountPanelProps {
  operatorCardPath: string;
  onPick: (to: string) => void;
  onClose: () => void;
  onHelp?: () => void;
  onLogout: () => void | Promise<void>;
  /** True on a phone sheet: 44px rows and one continuous scroller. */
  phone?: boolean;
}

/**
 * The person's own panel: Open your contact card, five personal/system Admin pages with live hints, and the shared
 * account foot (Theme, Player One account, Help, Log out).
 */
export function SidebarAccountPanel({
  operatorCardPath,
  onPick,
  onClose,
  onHelp,
  onLogout,
  phone = false,
}: SidebarAccountPanelProps) {
  const { pathname } = useLocation();
  const adminNav = useAdminNavTree();
  const pages = pickNavNodesByKey(adminNav, ACCOUNT_OWN_PANEL_KEYS);
  const activeAdmin = activeNavRoute(adminNav, pathname);
  const body = (
    <>
      <div className="px-4 pb-[18px] pt-[5px]">
        <AccountContactCardLink operatorCardPath={operatorCardPath} onPick={onPick} drawer={phone} />
      </div>
      {pages.length > 0 ? (
        <ul role="list" className={cn("flex flex-col px-2.5", !phone && "gap-1")}>
          {pages.map((page) => (
            <PanelNavRow
              key={page.key}
              page={page}
              active={page.to !== undefined && page.to === activeAdmin}
              onPick={onPick}
              phone={phone}
              withHint
            />
          ))}
        </ul>
      ) : null}
    </>
  );
  const foot = (
    <AccountPanelFoot
      drawer={phone}
      className={phone ? "mt-auto" : undefined}
      onClose={onClose}
      onHelp={onHelp}
      onLogout={onLogout}
    />
  );

  return (
    <div data-account-sidebar-panel className="flex min-h-0 flex-1 flex-col bg-sidebar">
      <div
        data-sidebar-panel-scroller=""
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-sidebar pb-2 scrollbar-none"
      >
        {phone ? <div className="flex min-h-full flex-col bg-sidebar">{body}{foot}</div> : body}
      </div>
      {phone ? null : foot}
    </div>
  );
}
