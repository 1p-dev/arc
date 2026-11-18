import { useCallback } from "react";
import type { GatewayClient } from "@/gateway/client";
import { useGateway } from "@/gateway/hooks";
import { patchCachedUiPrefs } from "@/gateway/uiPrefsCache";
import { usePanelsSideValue } from "@/hooks/usePanelsSideValue";
import { PANELS_SIDE_PREFS_KEY, showPanelsSide, type PanelsSide } from "@/lib/panels-side";

/** Per-tab id sent with every write, so the tab can tell its own echo apart (`PanelsSideSync`). */
export const PANELS_SIDE_SOURCE_ID = (() => {
  try {
    return crypto.randomUUID();
  } catch {
    return `panels-side-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
})();

/** Writes `side` to the instance's ui.prefs, optimistically: the tab has already shown it. */
export function sendPanelsSide(gateway: GatewayClient, side: PanelsSide): void {
  patchCachedUiPrefs(gateway, { [PANELS_SIDE_PREFS_KEY]: side });
  try {
    void gateway
      .request("ui.prefs.set", { prefs: { [PANELS_SIDE_PREFS_KEY]: side }, sourceId: PANELS_SIDE_SOURCE_ID })
      .catch(() => {});
  } catch {
    /* not connected: this browser keeps it until the instance is back */
  }
}

/**
 * The side of the chat the tabs open on and the way to change it (`lib/panels-side.ts`). The change shows at once in
 * this tab and is written to the instance's ui.prefs, as the chat text size and the status corner's widgets are.
 */
export function usePanelsSide(): [PanelsSide, (side: PanelsSide) => void] {
  const gateway = useGateway();
  const side = usePanelsSideValue();
  const choose = useCallback(
    (next: PanelsSide) => {
      showPanelsSide(next);
      sendPanelsSide(gateway, next);
    },
    [gateway],
  );
  return [side, choose];
}
