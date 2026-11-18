import { useEffect, useRef } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { invalidateUiPrefsCache, loadUiPrefs } from "@/gateway/uiPrefsCache";
import { PANELS_SIDE_SOURCE_ID, sendPanelsSide } from "@/hooks/usePanelsSide";
import {
  DEFAULT_PANELS_SIDE,
  getPanelsSide,
  PANELS_SIDE_PREFS_KEY,
  readPanelsSide,
  showPanelsSide,
} from "@/lib/panels-side";

/**
 * Keeps this tab's tab side the instance's: read once connected (and again after a reconnect, when a change may have
 * been missed), and adopted from `ui.prefs.updated` when another tab, a device or an agent changes it. An instance that
 * holds no choice takes this browser's, if it has one, so a side chosen before the key existed on the instance is not
 * lost. Mounted once, by the app, so every chat follows; it draws nothing.
 */
export function PanelsSideSync() {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const previousStatus = useRef<string | null>(null);

  useEffect(
    () =>
      gateway.on("ui.prefs.updated", (raw: unknown) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
        const event = raw as { prefs?: unknown; sourceId?: unknown };
        const prefs = event.prefs;
        if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return;
        if (event.sourceId === PANELS_SIDE_SOURCE_ID || !(PANELS_SIDE_PREFS_KEY in prefs)) return;
        showPanelsSide(readPanelsSide((prefs as Record<string, unknown>)[PANELS_SIDE_PREFS_KEY]));
      }),
    [gateway],
  );

  useEffect(() => {
    const previous = previousStatus.current;
    previousStatus.current = status;
    if (status !== "connected") return;
    const reconnected = previous !== null && previous !== "connected";
    if (reconnected) invalidateUiPrefsCache(gateway);
    let cancelled = false;
    // A choice made while the read is in flight is newer than the read, and wins.
    const before = getPanelsSide();
    loadUiPrefs(gateway, { force: reconnected })
      .then((prefs) => {
        if (cancelled || getPanelsSide() !== before) return;
        const stored = prefs[PANELS_SIDE_PREFS_KEY];
        if (stored === undefined || stored === null) {
          // Nobody has chosen on this instance: this browser's side stands, and is kept there.
          if (before !== DEFAULT_PANELS_SIDE) sendPanelsSide(gateway, before);
          return;
        }
        showPanelsSide(readPanelsSide(stored));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [gateway, status]);

  return null;
}
