import { createContext, useEffect, useState, type ReactNode } from "react";
import { createElement } from "react";
import { toast } from "sonner";
import { GatewayClient } from "./client";
import { loadConfig, saveConfig, isConfigured, getSidecarUrl, resolveGatewayUrl, isDirectMode } from "./settings";
import { createSidecarApi } from "./sidecarApi";
import { agentsMonitor, skillsMonitor, memorySystemsMonitor } from "../monitors/instances";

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
const GATEWAY_CONN_TOAST = "gateway-connection";
// Non-terminal states that mean an established connection has dropped.
const GATEWAY_DOWN_STATUSES = new Set(["reconnecting", "error"]);
let gatewayEverConnected = false;
let gatewayConnectionDown = false;
gatewayClient.onStatus((status, error) => {
  if (status === "connected") {
    gatewayClient.request("sessions.subscribe").catch(() => {});
    if (gatewayConnectionDown) {
      gatewayConnectionDown = false;
      toast.success("Gateway reconnected", {
        id: GATEWAY_CONN_TOAST,
        description: "The live connection is back.",
      });
    }
    gatewayEverConnected = true;
  } else if (GATEWAY_DOWN_STATUSES.has(status) && gatewayEverConnected && !gatewayConnectionDown) {
    gatewayConnectionDown = true;
    toast.error("Gateway connection lost", {
      id: GATEWAY_CONN_TOAST,
      description: error || "Trying to reconnect…",
      duration: Number.POSITIVE_INFINITY,
    });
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
