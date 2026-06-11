import { createContext, useEffect, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createElement } from "react";
import { RefreshCw, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { GatewayClient } from "./client";
import { loadConfig, saveConfig, isConfigured, getSidecarUrl, resolveGatewayUrl, isDirectMode } from "./settings";
import { createSidecarApi } from "./sidecarApi";
import { agentsMonitor, skillsMonitor, memorySystemsMonitor } from "../monitors/instances";
import { checkUiBuildStale, uiBuildKnownStale } from "../lib/ui-build-check";

declare global {
  interface Window {
    gatewayClient?: GatewayClient;
  }
}

// One client for the entire app lifetime
export const gatewayClient = new GatewayClient();
// Expose for console debugging (debug.profile.start, debug.eventloop, etc.)
window.gatewayClient = gatewayClient;

async function tryInitialConnect(): Promise<void> {
  const savedConfig = loadConfig();
  if (!isConfigured(savedConfig)) return;

  // If we have a sidecar token, try to refresh it first (skip in direct mode)
  if (savedConfig.sidecarToken && !isDirectMode()) {
    const apiUrl = getSidecarUrl();
    const sidecarApi = createSidecarApi(apiUrl, () => savedConfig.sidecarToken);
    const response = await sidecarApi.refresh();

    if (response) {
      // Update config with fresh tokens from sidecar
      // Use resolveGatewayUrl to handle empty/missing gatewayUrl with /ws fallback
      const newConfig = {
        ...savedConfig,
        // Shared master gateway token is no longer handed to the browser.
        token: "",
        bootstrapToken: response.bootstrapToken ?? "",
        url: resolveGatewayUrl(response.gatewayUrl),
        sidecarToken: response.token,
      };
      saveConfig(newConfig);
      gatewayClient.connect(newConfig);
      return;
    }

    // Refresh failed -- clear stale gateway credentials so user
    // returns to login instead of connecting to an outdated URL
    saveConfig({ ...savedConfig, url: "", token: "", sidecarToken: "" });
    return;
  }

  // No sidecar token — try with existing config (direct mode fallback)
  gatewayClient.connect(savedConfig);
}

// Start connecting at module load so the sidecar token refresh overlaps with
// React initialisation instead of waiting for the first useEffect to fire.
const initialConnectPromise = tryInitialConnect();

// Subscribe to session lifecycle events on every (re)connect so the UI
// receives `sessions.changed` broadcasts for activity detection.
//
// Also surface the gateway connection state as toasts: one when the live
// connection drops (for any reason) and one when it comes back. Guarded so the
// initial connect is silent and we don't double-toast on the multi-step
// handshake. A stable toast id means the "reconnected" toast replaces the
// still-open "lost" toast rather than stacking.
// A single stable toast id for ALL gateway connection state, so there is only
// ever one gateway toast on screen -- a "reconnected" replaces the open "lost"
// in place, and rapid flaps update that one toast rather than stacking three
// "Gateway reconnected" toasts.
const GATEWAY_CONN_TOAST = "gateway-connection";
// Non-terminal states that mean an established connection has dropped.
const GATEWAY_DOWN_STATUSES = new Set(["reconnecting", "error"]);
let gatewayEverConnected = false;
let gatewayConnectionDown = false;
/** Local wall-clock time the event fired, e.g. "3:20 PM". */
const nowLocalTime = (): string =>
  new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

// Custom toast so the WHOLE thing is click-to-dismiss (sonner 1.7.4 has no
// onClick on standard toasts). Warning icon so a drop-and-recovery draws
// the eye, and it never auto-dismisses -- the operator clears it by
// clicking. Single stable id => only ever one on screen.
//
// When the restart shipped a new UI build (uiStale), the toast carries a red
// Reload button: the running bundle is now out of date and lazy chunks can
// 404 until the page pulls the fresh index.html.
function showGatewayReconnectedToast(reconnectedAt: string, uiStale: boolean): void {
  toast.custom(
    (id) =>
      createElement(
        "div",
        {
          role: "status",
          onClick: () => toast.dismiss(id),
          className:
            "flex items-start gap-3 w-full cursor-pointer rounded-lg border border-border bg-background p-4 shadow-lg",
        },
        createElement(TriangleAlert, {
          className: "w-5 h-5 shrink-0 mt-0.5 text-amber-500",
        }),
        createElement(
          "div",
          { className: "flex-1 min-w-0" },
          createElement(
            "div",
            { className: "text-sm font-medium text-foreground" },
            "Gateway reconnected",
          ),
          createElement(
            "div",
            { className: "text-sm text-muted-foreground" },
            uiStale
              ? `The live connection is back, but the gateway now serves a newer UI than this page. · ${reconnectedAt}`
              : `The live connection is back. · ${reconnectedAt}`,
          ),
          uiStale &&
            createElement(
              "button",
              {
                type: "button",
                onClick: (e: ReactMouseEvent) => {
                  e.stopPropagation();
                  window.location.reload();
                },
                className:
                  "mt-2 inline-flex items-center gap-1.5 rounded-md bg-destructive px-3 py-1.5 text-xs font-medium text-destructive-foreground hover:bg-destructive/90 transition-colors",
              },
              createElement(RefreshCw, { className: "w-3.5 h-3.5" }),
              "Reload",
            ),
        ),
      ),
    { id: GATEWAY_CONN_TOAST, duration: Number.POSITIVE_INFINITY },
  );
}

// Bumped per reconnect episode so a slow staleness probe from an earlier
// episode can never overwrite a newer toast.
let reconnectEpoch = 0;
gatewayClient.onStatus((status) => {
  if (status === "connected") {
    gatewayClient.request("sessions.subscribe").catch(() => {});
    if (gatewayConnectionDown) {
      gatewayConnectionDown = false;
      const reconnectedAt = nowLocalTime();
      const epoch = ++reconnectEpoch;
      showGatewayReconnectedToast(reconnectedAt, uiBuildKnownStale());
      // The gateway just came back, possibly from an update. Ask it which UI
      // build it serves now; if it differs from the loaded bundle, redraw the
      // toast with the red Reload affordance (same id, replaces in place).
      void checkUiBuildStale().then((stale) => {
        if (stale && epoch === reconnectEpoch) showGatewayReconnectedToast(reconnectedAt, true);
      });
    }
    gatewayEverConnected = true;
  } else if (GATEWAY_DOWN_STATUSES.has(status) && gatewayEverConnected && !gatewayConnectionDown) {
    // No "connection lost" toast -- the UI already surfaces the down state
    // (connection indicator). We only arm the reconnect toast so the operator
    // gets a single notification once the connection actually comes back.
    gatewayConnectionDown = true;
  }
});

// When the gateway hot-applies a config change (e.g. the default model moves),
// each agent's *resolved* model can change. Refresh the agents monitor so
// useAgentList consumers (incl. the chat model picker's agentModel) reflect it
// without a page reload.
gatewayClient.on("config.changed", () => {
  void agentsMonitor.refresh().catch(() => {});
});

// React context -- default value is the singleton
export const GatewayContext = createContext<GatewayClient>(gatewayClient);

export function GatewayProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    agentsMonitor.start(gatewayClient);
    skillsMonitor.start(gatewayClient);
    memorySystemsMonitor.start(gatewayClient);

    // Wait for initial connect (started at module load) to finish.
    initialConnectPromise.finally(() => setReady(true));

    return () => {
      agentsMonitor.stop();
      skillsMonitor.stop();
      memorySystemsMonitor.stop();
    };
  }, []);

  // Show nothing until initial auth check is done
  if (!ready) {
    return null;
  }

  return createElement(
    GatewayContext.Provider,
    { value: gatewayClient },
    children,
  );
}
