import { createContext, useEffect, useState, type ReactNode } from "react";
import { createElement } from "react";
import { RefreshCw, TriangleAlert, X } from "lucide-react";
import { toast } from "sonner";
import { GatewayClient } from "./client";
import { loadConfig, saveConfig, isConfigured, getSidecarUrl, resolveGatewayUrl, isDirectMode } from "./settings";
import { createSidecarApi } from "./sidecarApi";
import { invalidateServerConfig } from "./serverConfigCache";
import { invalidateWorkspaceList } from "./workspaceCache";
import { agentsMonitor, memorySystemsMonitor } from "../monitors/instances";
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

// Rendered `unstyled` so sonner doesn't wrap our card in its own toast chrome
// (that double border/padding is what made the old toast look and size oddly).
// We own the whole card: a fixed width so the layout never reflows when the
// copy changes, a dedicated × to dismiss (NOT whole-card click, which made a
// near-miss on the action dismiss the toast), and an amber icon so a
// drop-and-recovery draws the eye. It never auto-dismisses.
//
// When the restart shipped a new UI build (uiStale), the card gains one red
// Reload row: the running bundle is now out of date and lazy chunks can 404
// until the page pulls the fresh index.html. Keeping both variants' copy to a
// single short line means the stale upgrade only adds that one row, so the card
// barely grows and the action stays put under the cursor.
function showGatewayReconnectedToast(reconnectedAt: string, uiStale: boolean): void {
  toast.custom(
    (id) =>
      createElement(
        "div",
        {
          role: "status",
          // Click anywhere on the toast to dismiss it, not just the X. Inner
          // buttons stop propagation so they keep their own behaviour.
          onClick: () => toast.dismiss(id),
          className:
            "relative flex w-[min(360px,86vw)] items-start gap-3 rounded-lg border border-border " +
            "bg-background p-4 pr-9 shadow-lg cursor-pointer",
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
              ? `A newer version is ready. · ${reconnectedAt}`
              : `The live connection is back. · ${reconnectedAt}`,
          ),
          uiStale &&
            createElement(
              "button",
              {
                type: "button",
                onClick: (e: { stopPropagation: () => void }) => { e.stopPropagation(); window.location.reload(); },
                className:
                  "mt-2.5 inline-flex items-center gap-1.5 rounded-md bg-destructive px-3 py-1.5 " +
                  "text-xs font-medium text-destructive-foreground hover:bg-destructive/90 transition-colors",
              },
              createElement(RefreshCw, { className: "w-3.5 h-3.5" }),
              "Reload",
            ),
        ),
        // Stable dismiss target, pinned top-right so it never moves when the
        // Reload row appears below.
        createElement(
          "button",
          {
            type: "button",
            "aria-label": "Dismiss",
            onClick: (e: { stopPropagation: () => void }) => { e.stopPropagation(); toast.dismiss(id); },
            className:
              "absolute right-1.5 top-1.5 inline-flex h-6 w-6 items-center justify-center rounded-md " +
              "text-muted-foreground hover:bg-muted hover:text-foreground transition-colors",
          },
          createElement(X, { className: "w-3.5 h-3.5" }),
        ),
      ),
    { id: GATEWAY_CONN_TOAST, duration: Number.POSITIVE_INFINITY, unstyled: true },
  );
}

// Bumped per reconnect episode so a slow staleness probe from an earlier
// episode can never overwrite a newer toast.
let reconnectEpoch = 0;
gatewayClient.onStatus((status) => {
  if (status === "connected") {
    // Drop the cached config snapshot + workspace list so the post-(re)connect
    // refreshes fetch fresh rather than a pre-disconnect copy that may be stale
    // after a gateway restart.
    invalidateServerConfig();
    invalidateWorkspaceList();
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
  // The snapshot just changed server-side -- drop the cache before the monitor
  // refetches so it sees the new config (and not the 5 s-TTL'd old copy).
  invalidateServerConfig();
  void agentsMonitor.refresh().catch(() => {});
});

// React context -- default value is the singleton
export const GatewayContext = createContext<GatewayClient>(gatewayClient);

export function GatewayProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    agentsMonitor.start(gatewayClient);
    // skillsMonitor is started lazily on first use (useSkillsMonitor) -- it is
    // only needed on the Skills / AgentDetail / PromptTab surfaces, so starting
    // it here pulled ~205 KB skills.status on every route (incl. new-chat) for
    // nothing. See useSkillsMonitor in monitors/hooks.ts.
    memorySystemsMonitor.start(gatewayClient);

    // Wait for initial connect (started at module load) to finish.
    initialConnectPromise.finally(() => setReady(true));

    return () => {
      agentsMonitor.stop();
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
