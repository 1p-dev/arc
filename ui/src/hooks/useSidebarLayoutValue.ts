import { useSyncExternalStore } from "react";
import { getSidebarLayout, subscribeSidebarLayout, type SidebarLayout } from "@/lib/sidebar-layout";

/** The sidebar layout, read only: what shell components need, with no gateway behind it. */
export function useSidebarLayoutValue(): SidebarLayout {
  return useSyncExternalStore(subscribeSidebarLayout, getSidebarLayout, getSidebarLayout);
}
