/**
 * Boot autostart filter for permanently-hosted apps.
 *
 * Pure predicate so the "which apps come back on boot" rule is unit-testable.
 * The reconcile loop itself lives in host-site.ts (reconcileHostApps), where the
 * registry + supervisor wiring is.
 */
import type { AppSpec, AppState, SiteKind } from "./types.js";

export interface AutostartCandidate {
  kind?: SiteKind;
  permanent?: boolean;
  app?: Partial<AppSpec>;
  appState?: AppState;
}

/**
 * Relaunch on boot when the entry is a permanent app set to autostart -- UNLESS
 * it was intentionally stopped, or it has already given up (capped-out
 * "failed"). A failed app stays down until the operator/heal restarts it (which
 * clears the failure), so a broken site can't crash-loop the box on every boot.
 */
export function shouldAutostart(m: AutostartCandidate): boolean {
  if (m.kind !== "app" || m.permanent !== true) {
    return false;
  }
  if (m.app?.autostart !== true) {
    return false;
  }
  const status = m.appState?.status;
  return status !== "stopped" && status !== "failed";
}
