import { useId } from "react";
import { ChevronRight } from "lucide-react";
import { Link } from "react-router-dom";
import type { NavNode } from "@/components/nav/nav-tree";
import { useAdminNavTree } from "@/components/nav/use-admin-nav-tree";
import { cn } from "@/lib/utils";
import { HUB_LABEL, HUB_WELL, TILE_BASE, TILE_CHIP, WELL_ROW } from "@/pages/admin/hub/hub-classes";
import { TileHintFor } from "@/pages/admin/hub/tile-hints";
import { accountPanelPages, ADMIN_OVERVIEW_ROW } from "./account-panel-pages";
import { onPanelLinkClick } from "./panel-link";

/**
 * The account panel's Admin part, the hub mockups' flyout (option B, operator 2026-11-15): big tiles for the pages
 * used most, each the page's icon on its chip, its name and, where the hubs wire one, its live hint at the foot; then
 * a short list on the recessed track of Runtime and the Admin Overview, name only, as the Overview's "More in" rows,
 * so the whole panel fits an 800px window. The look is the hubs' own (`hub-classes.ts`), so a tile here and on a hub
 * are the same object.
 */
export function AccountPanelAdmin({ drawer, onPick }: { drawer: boolean; onPick: (to: string) => void }) {
  const headingId = useId();
  const { tiles, rows } = accountPanelPages(useAdminNavTree());
  return (
    <section aria-labelledby={headingId} data-account-panel-admin className="flex flex-col gap-2">
      <h3 id={headingId} className={cn(HUB_LABEL, "px-0.5")}>
        Admin
      </h3>
      <ul role="list" className="grid grid-cols-2 gap-2">
        {tiles.map((page) => (
          <li key={page.key} className="flex min-w-0">
            <PanelTile page={page} onPick={onPick} />
          </li>
        ))}
      </ul>
      <ul role="list" className={cn(HUB_WELL, "flex flex-col gap-0.5 rounded-[14px] p-1.5")}>
        {rows.map((page) => (
          <li key={page.key}>
            <PanelRow page={page} drawer={drawer} onPick={onPick} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function PanelTile({ page, onPick }: { page: NavNode; onPick: (to: string) => void }) {
  const to = page.to ?? "/admin";
  return (
    <Link
      to={to}
      data-account-panel-tile={page.key}
      onClick={(event) => onPanelLinkClick(event, to, onPick)}
      className={cn(TILE_BASE, "min-h-[96px] w-full min-w-0 flex-col items-start gap-2 rounded-[14px] p-3")}
    >
      <span className={cn(TILE_CHIP, "h-9 w-9 rounded-[11px]")}>
        <page.icon className="h-[18px] w-[18px]" strokeWidth={1.75} aria-hidden="true" />
      </span>
      <span className="text-sm font-semibold leading-snug">{page.label}</span>
      <span className="mt-auto empty:hidden">
        <TileHintFor pageKey={page.key} />
      </span>
    </Link>
  );
}

function PanelRow({ page, drawer, onPick }: { page: NavNode; drawer: boolean; onPick: (to: string) => void }) {
  const to = page.to ?? "/admin";
  const overview = page.key === "admin-overview";
  return (
    <Link
      to={to}
      data-account-panel-row={page.key}
      onClick={(event) => onPanelLinkClick(event, to, onPick)}
      className={cn(WELL_ROW, "gap-2.5 px-2", drawer ? "min-h-11" : "min-h-10")}
    >
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] bg-card text-sidebar-foreground">
        <page.icon className="h-4 w-4" strokeWidth={2} aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1 truncate text-sm font-medium">{overview ? ADMIN_OVERVIEW_ROW.label : page.label}</span>
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={2} aria-hidden="true" />
    </Link>
  );
}
