import { useCallback } from "react";
import type { GatewayClient } from "@/gateway/client";
import { useGateway } from "@/gateway/hooks";
import { patchCachedUiPrefs } from "@/gateway/uiPrefsCache";
import { usePanelsSideValue } from "@/hooks/usePanelsSideValue";
import {
  PANELS_SIDE_PREFS_KEY,
  readUnsentPanelsSide,
  showPanelsSide,
  writeUnsentPanelsSide,
  type PanelsSide,
} from "@/lib/panels-side";

/** Per-tab id sent with every write, so the tab can tell its own echo apart (`PanelsSideSync`). */
export const PANELS_SIDE_SOURCE_ID = (() => {
  try {
    return crypto.randomUUID();
  } catch {
    return `panels-side-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
})();

/**
 * Writes `side` to the instance's ui.prefs, optimistically: the tab has already shown it. Until the instance takes it,
 * it is marked as unsent in this browser, so a write that fails (offline, a dropped connection, a tab closed mid-write)
 * is sent again when `PanelsSideSync` next connects, rather than lost to the instance's older value.
 */
export function sendPanelsSide(gateway: GatewayClient, side: PanelsSide): void {
  writeUnsentPanelsSide(side);
  patchCachedUiPrefs(gateway, { [PANELS_SIDE_PREFS_KEY]: side });
  const taken = (answer: { ok?: boolean } | undefined) => {
    if (answer?.ok && readUnsentPanelsSide() === side) writeUnsentPanelsSide(null);
  };
  try {
    void gateway
      .request("ui.prefs.set", { prefs: { [PANELS_SIDE_PREFS_KEY]: side }, sourceId: PANELS_SIDE_SOURCE_ID })
      .then(taken, () => {});
  } catch {
    /* not connected: sent when the instance is back */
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
