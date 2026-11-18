import { useSyncExternalStore } from "react";
import { getPanelsSide, subscribePanelsSide, type PanelsSide } from "@/lib/panels-side";

/** The side of the chat the tabs open on, read only: what a layout needs, with no gateway behind it. */
export function usePanelsSideValue(): PanelsSide {
  return useSyncExternalStore(subscribePanelsSide, getPanelsSide, getPanelsSide);
}
