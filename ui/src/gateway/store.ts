import { createContext, useEffect, useState, type ReactNode } from "react";
import { createElement } from "react";
import { GatewayClient } from "./client";
import { loadConfig, saveConfig, isConfigured, getApiUrl, resolveGatewayUrl, isDirectMode } from "./settings";
import { createSidecarApi } from "./sidecarApi";
import { agentsMonitor, skillsMonitor } from "../monitors/instances";
import { primeProviderUsage } from "./providerUsage";

// One client for the entire app lifetime
export const gatewayClient = new GatewayClient();

async function tryInitialConnect(): Promise<void> {
  const savedConfig = loadConfig();
  if (!isConfigured(savedConfig)) return;

  // If we have a sidecar token, try to refresh it first (skip in direct mode)
  if (savedConfig.sidecarToken && !isDirectMode()) {
    const apiUrl = getApiUrl();
    const sidecarApi = createSidecarApi(apiUrl, () => savedConfig.sidecarToken);
    const response = await sidecarApi.refresh();

    if (response) {
      // Update config with fresh tokens from sidecar
      // Use resolveGatewayUrl to handle empty/missing gatewayUrl with /ws fallback
      const newConfig = {
        ...savedConfig,
        token: response.gatewayToken,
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

// React context -- default value is the singleton
export const GatewayContext = createContext<GatewayClient>(gatewayClient);

export function GatewayProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let primedForCurrentConnection = false;
    const unsubStatus = gatewayClient.onStatus((status) => {
      if (status === "connected") {
        if (!primedForCurrentConnection) {
          primedForCurrentConnection = true;
          void primeProviderUsage(gatewayClient);
        }
        return;
      }
      primedForCurrentConnection = false;
    });
    if (gatewayClient.status === "connected") {
      primedForCurrentConnection = true;
      void primeProviderUsage(gatewayClient);
    }

    agentsMonitor.start(gatewayClient);
    skillsMonitor.start(gatewayClient);

    // Wait for initial connect (started at module load) to finish.
    initialConnectPromise.finally(() => setReady(true));

    return () => {
      unsubStatus();
      agentsMonitor.stop();
      skillsMonitor.stop();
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
