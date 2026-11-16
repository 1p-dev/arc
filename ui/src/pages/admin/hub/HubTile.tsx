import { ChevronRight } from "lucide-react";
import { Link } from "react-router-dom";
import type { NavNode } from "@/components/nav/nav-tree";
import { HUB_TILE, OVERVIEW_TILE, TILE_CHIP } from "./hub-classes";
import { TileHintFor } from "./tile-hints";

/**
 * One of a section's most-used pages as a big tile: its icon, its name, its
 * line (`tileLine` in the Admin tree) and, where the page has one, a live hint
 * at its foot. The whole tile is the link. `hub` is the hub page's size,
 * `overview` the Overview panels' smaller one. On a phone the tiles stack one
 * to a row, the icon beside the words, so a section is a short column rather
 * than a tall one.
 */
export function HubTile({ page, size }: { page: NavNode; size: "hub" | "overview" }) {
  const hub = size === "hub";
  return (
    <Link to={page.to ?? "/admin"} data-admin-hub-tile={page.key} className={hub ? HUB_TILE : OVERVIEW_TILE}>
      <span className="flex shrink-0 items-start justify-between gap-3 sm:w-full">
        {hub ? (
          <span className={`${TILE_CHIP} h-12 w-12 rounded-lg sm:h-[60px] sm:w-[60px] sm:rounded-xl`}>
            <page.icon className="h-6 w-6 sm:h-[30px] sm:w-[30px]" strokeWidth={1.75} aria-hidden="true" />
          </span>
        ) : (
          <span className={`${TILE_CHIP} h-10 w-10 rounded-[12px] sm:h-[46px] sm:w-[46px] sm:rounded-lg`}>
            <page.icon className="h-5 w-5 sm:h-[23px] sm:w-[23px]" strokeWidth={1.75} aria-hidden="true" />
          </span>
        )}
        {hub ? (
          <ChevronRight className="hidden h-[18px] w-[18px] shrink-0 text-muted-foreground sm:block" strokeWidth={2} aria-hidden="true" />
        ) : null}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className={hub ? "text-base font-semibold leading-snug" : "text-sm font-semibold leading-snug"}>{page.label}</span>
        {page.tileLine ? (
          <span className={`text-pretty text-muted-foreground ${hub ? "text-sm" : "text-xs leading-relaxed"}`}>{page.tileLine}</span>
        ) : null}
        <span className="mt-1.5 empty:hidden sm:mt-auto sm:pt-2">
          <TileHintFor pageKey={page.key} />
        </span>
      </span>
      {hub ? (
        <ChevronRight className="h-4 w-4 shrink-0 self-center text-muted-foreground sm:hidden" strokeWidth={2} aria-hidden="true" />
      ) : null}
    </Link>
  );
}
