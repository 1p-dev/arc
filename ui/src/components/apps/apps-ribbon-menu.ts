import { fetchSavedRail } from "@/components/app-rail/app-rail-api";
import type { SavedRailEntry } from "@/components/app-rail/app-rail-order";
import { listAppPages } from "@/components/pages/apps-pages-api";
import { DEFAULT_DASHBOARD_PAGE_ID, pageAppRefKey, type AppPage } from "@/components/pages/page-types";
import type { GatewayClient } from "@/gateway/client";
import { listMenuKeys } from "./apps-list-api";

/** Page ids currently shown on the ribbon (unhidden `page` entries in `apps.rail.get`). */
export function ribbonPageIds(savedRail: readonly SavedRailEntry[]): Set<string> {
  return new Set(
    savedRail.filter((entry) => entry.kind === "page" && !entry.hidden).map((entry) => entry.ref),
  );
}

/**
 * The app keys currently shown on the ribbon as single-app pages: every non-dashboard one-item whole-app page whose
 * page id is present and not hidden in `savedRail`, intersected with `placedKeys` (so missing apps stay off).
 *
 * Default placements still list Live arc so the classic / Compact Sidebar menu keeps showing it on a new installation,
 * whereas a never-arranged ribbon starts empty (`apps.rail.get` answers `[]`). Filtering `placedKeys` by the live
 * ribbon keeps the Manage > Apps "On the menu" switch truthful without changing stored placements or arranged ribbons.
 */
export function ribbonMenuKeys(
  placedKeys: readonly string[],
  pages: readonly AppPage[],
  savedRail: readonly SavedRailEntry[],
): string[] {
  const onRailPageIds = ribbonPageIds(savedRail);
  const railAppKeys = new Set<string>();
  for (const page of pages) {
    if (page.id === DEFAULT_DASHBOARD_PAGE_ID || !onRailPageIds.has(page.id)) continue;
    if (page.items.length !== 1) continue;
    const only = page.items[0];
    if (only.what.kind !== "app" || only.what.view !== undefined) continue;
    railAppKeys.add(pageAppRefKey(only.what.ref));
  }
  return placedKeys.filter((key) => railAppKeys.has(key));
}

/**
 * Reads which apps are currently on the ribbon menu. When `placedKeys` is already in hand (right after `apps.place`
 * or `apps.unplace`), reuses it instead of calling `apps.placements` a second time.
 */
export async function listRibbonMenuKeys(
  gateway: Pick<GatewayClient, "request">,
  placedKeys?: readonly string[],
): Promise<string[]> {
  const [placed, pages, savedRail] = await Promise.all([
    placedKeys !== undefined ? Promise.resolve(placedKeys) : listMenuKeys(gateway),
    listAppPages(gateway),
    fetchSavedRail(gateway),
  ]);
  return ribbonMenuKeys(placed, pages, savedRail);
}
