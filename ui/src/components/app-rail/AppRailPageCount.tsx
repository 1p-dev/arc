import { shareCountBadge } from "@/components/sharing/share-counts";
import type { AppRailPage } from "./app-rail-types";

/** The number at the end of a page's row. Quiet on purpose: a pill on the rail counts chats or what needs the person. */
export function AppRailPageCount({ page }: { page: AppRailPage }) {
  const shown = page.count && shareCountBadge(page.count.value);
  if (!shown) return null;
  return (
    <span aria-hidden="true" data-app-rail-page-count className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">
      {shown}
    </span>
  );
}
