import { createContext, useEffect, useState, type ReactNode } from "react";
import { createElement } from "react";
import { toast } from "../components/ui/sonner";
import { GatewayClient } from "./client";
import { hasStoredDeviceToken } from "./device-identity";
import { loadConfig, isConfigured, isDirectMode } from "./settings";
import { discardSessionAfterRevoke, refreshSession, startSessionRenewal } from "./sessionRefresh";
import type { GatewayConfig } from "./types";
import { wireModelChoiceEvents } from "./modelCatalogRevision";
import { refreshProvidersAfterConfigChange } from "./providerChanges";
import { agentsMonitor } from "../monitors/instances";
import { probeUiBuild, uiBuildKnownStale, type UiBuildStatus } from "../lib/ui-build-check";

declare global {
  interface Window {
    gatewayClient?: GatewayClient;
  }
}

// One client for the entire app lifetime
export const gatewayClient = new GatewayClient();
// Expose for console debugging (debug.profile.start, debug.eventloop, etc.)
window.gatewayClient = gatewayClient;

// hardReload() leaves a one-shot `_v` cache-bust param in the URL; strip it on
// the fresh load so it doesn't linger in the address bar or get shared.
if (new URLSearchParams(window.location.search).has("_v")) {
  const cleaned = new URL(window.location.href);
  cleaned.searchParams.delete("_v");
  window.history.replaceState(null, "", cleaned.toString());
}

/**
 * Whether this browser can safely open the WebSocket immediately on its stored
 * per-device token while the Player One auth refresh runs in parallel.
 *
 * Requires BOTH:
 *  - a stamped, unexpired session on the browser's own clock (an expired or
 *    legacy unstamped session waits for `/api/auth/refresh` first so a lapsed
 *    browser never opens a socket before sign-out), and
 *  - a stored v1 device identity + per-device gateway token (so the WS connect
 *    authenticates cryptographically with the device token rather than needing
 *    a freshly minted bootstrapToken from `/api/auth/refresh`).
 */
function canConnectWithDeviceToken(config: GatewayConfig, now = Date.now()): boolean {
  return (
    typeof config.sidecarExpiresAtMs === "number" &&
    Number.isFinite(config.sidecarExpiresAtMs) &&
    config.sidecarExpiresAtMs > now &&
    hasStoredDeviceToken()
  );
}

// Whether GatewayProvider can render immediately on first mount rather than
// returning null while initialConnectPromise waits for `/api/auth/refresh`.
// Flipped to false synchronously before the first await on the non-fast path.
let initialRenderReady = true;

async function tryInitialConnect(): Promise<void> {
  const savedConfig = loadConfig();
  if (!isConfigured(savedConfig)) return;

  // If we have a Player One auth token, refresh it (skip in direct mode).
  // Every tab shares that token, so the refresh runs once across them and
  // only a session the server has ended signs out (sessionRefresh.ts, #892).
  if (savedConfig.sidecarToken && !isDirectMode()) {
    if (canConnectWithDeviceToken(savedConfig)) {
      const revokeEpochBefore = gatewayClient.revokeEpoch ?? 0;
      const refreshPromise = refreshSession(savedConfig.sidecarToken);
      gatewayClient.connect(savedConfig, {
        awaitBootstrapConfig: async () => {
          const outcome = await refreshPromise;
          if ((gatewayClient.revokeEpoch ?? 0) !== revokeEpochBefore) return null;
          return outcome.kind === "signed-out" ? null : outcome.config;
        },
      });
      const connectGen = gatewayClient.connectionGeneration;
      const outcome = await refreshPromise;
      if ((gatewayClient.revokeEpoch ?? 0) !== revokeEpochBefore) {
        discardSessionAfterRevoke(outcome);
        return;
      }
      if (outcome.kind === "signed-out") {
        gatewayClient.disconnect();
      } else {
        gatewayClient.updateConfig?.(outcome.config, {
          generation: connectGen,
          revokeEpoch: revokeEpochBefore,
        });
      }
      return;
    }

    initialRenderReady = false;
    const outcome = await refreshSession(savedConfig.sidecarToken);
    if (outcome.kind !== "signed-out") gatewayClient.connect(outcome.config);
    return;
  }

  // No Player One auth token. Try the existing config as a direct-mode fallback.
  gatewayClient.connect(savedConfig);
}

// Start connecting at module load so the Player One auth token refresh overlaps with
// React initialisation instead of waiting for the first useEffect to fire.
// Exported so a test can await one tab's load-time sign-in.
export const initialConnectPromise = tryInitialConnect();

// Once that has settled, keep the session alive while this tab is in use. A
// renewal the server refuses signs this tab out at once rather than at its next
// render. Exported as its stop function, so a test can end one tab's renewal.
export const sessionRenewal: Promise<() => void> = initialConnectPromise
  .catch(() => undefined)
  .then(() =>
    startSessionRenewal(
      () => gatewayClient.disconnect(),
      () => gatewayClient.revokeEpoch ?? 0,
    ),
  );

// Subscribe to session lifecycle events on every (re)connect so the UI
// receives `sessions.changed` broadcasts for activity detection.
//
// Also surface REAL runtime restarts as a toast. A dropped websocket alone
// (proxy blip, laptop sleep, reconnect storm) is not a restart and shows
// nothing -- the connection indicator already covers the down state. Restart
// detection compares `snapshot.bootedAtMs` (the UTC instant the runtime
// process booted, constant per boot) across reconnects: a moved marker is a
// real restart. Older runtimes without the marker fall back to toasting on
// every reconnect. Guarded so the initial connect is silent and we don't
// double-toast on the multi-step handshake.
// A single stable toast id for ALL runtime connection state, so there is only
// ever one runtime toast on screen -- rapid flaps update that one toast rather
// than stacking three copies.
const GATEWAY_CONN_TOAST = "gateway-connection";
// Non-terminal states that mean an established connection has dropped.
const GATEWAY_DOWN_STATUSES = new Set(["reconnecting", "error"]);
let gatewayEverConnected = false;
let gatewayConnectionDown = false;
/** Local wall-clock time the event fired, e.g. "3:20 PM". */
const nowLocalTime = (): string =>
  new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

// Re-entry guard: a bubbled click (button -> toast) can call hardReload twice;
// only the first wins.
let hardReloadStarted = false;

/**
 * Reload hard enough to escape every cache layer that could re-serve the stale
 * bundle: drop any Cache Storage (service-worker / PWA) entries, then navigate
 * to a cache-busted URL so a proxy or browser that ignored index.html's
 * `Cache-Control: no-store` still pulls the fresh document (and its freshly
 * hashed /assets/). replace() keeps the bust param out of history; the SPA
 * router ignores it and it is stripped on the next load (see top of file).
 */
function hardReload(): void {
  if (hardReloadStarted) return;
  hardReloadStarted = true;
  const go = () => {
    const url = new URL(window.location.href);
    url.searchParams.set("_v", Date.now().toString(36));
    window.location.replace(url.toString());
  };
  if ("caches" in window) {
    void caches
      .keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .catch(() => {})
      .finally(go);
  } else {
    go();
  }
}

// Reconnect notices are always an OFFER, never an action: the page reloads only
// when the operator asks for it. A newer served UI build used to start a
// five-second countdown and hard-reload the tab on its own, which tore the page
// away mid-task -- on 2026-08-13 it destroyed an in-progress update walkthrough
// seconds after the gate opened it. A stale bundle is a nuisance the operator
// can clear when it suits them (and lazyWithRetry still force-reloads once if a
// route chunk actually 404s), so it is not worth taking the page from under
// them.
//
// `restartConfirmed` picks the copy: a bootedAtMs-verified restart says
// "restarted"; the no-marker fallback stays deliberately vague. A stale bundle
// says so plainly and puts the reload on its action button.
//
// An `unknown` build status keeps the vague copy -- we have not earned the
// right to announce a new version -- but still carries the Reload action. A
// probe only fails when the runtime is unreachable or overloaded, which is
// precisely when a roll is likely and when the operator most needs a way out;
// staying silent there is what left a stale tab wedged on 2026-08-13.
function showGatewayReconnectedToast(
  reconnectedAt: string,
  uiBuild: UiBuildStatus,
  restartConfirmed: boolean,
): void {
  const uiStale = uiBuild === "stale";
  const title = uiStale
    ? "A newer version is ready"
    : restartConfirmed
      ? "Runtime restarted"
      : "Runtime reconnected";
  const description = uiStale
    ? `Reload when you are ready to pick it up. · ${reconnectedAt}`
    : restartConfirmed
      ? `The runtime restarted and is back online. · ${reconnectedAt}`
      : `The live connection is back. · ${reconnectedAt}`;

  toast.warning(title, {
    id: GATEWAY_CONN_TOAST,
    duration: Number.POSITIVE_INFINITY,
    dismissible: true,
    closeButton: true,
    description,
    ...(uiStale || uiBuild === "unknown" || restartConfirmed
      ? {
          action: {
            label: "Reload",
            onClick: hardReload,
          },
        }
      : {}),
  });
}

// bootedAtMs reported by the runtime process on the previous connect. Primed
// on the (silent) initial connect; compared on every reconnect.
let lastGatewayBootMs: number | null = null;
// Bumped per reconnect episode so a slow staleness probe from an earlier
// episode can never overwrite a newer toast.
let reconnectEpoch = 0;
gatewayClient.onStatus((status) => {
  if (status === "connected") {
    gatewayClient.request("sessions.subscribe").catch(() => {});
    // The hello-ok snapshot is already stored when status flips to connected.
    const bootMs = gatewayClient.snapshot?.bootedAtMs ?? null;
    if (gatewayConnectionDown) {
      gatewayConnectionDown = false;
      // Restart iff the boot marker moved. When either side of the comparison
      // is missing (runtime predates bootedAtMs) we can't tell, so fall back
      // to the old behaviour of toasting on every reconnect -- but with the
      // unconfirmed "reconnected" copy.
      const restartConfirmed =
        bootMs !== null && lastGatewayBootMs !== null && bootMs !== lastGatewayBootMs;
      const markerMissing = bootMs === null || lastGatewayBootMs === null;
      const reconnectedAt = nowLocalTime();
      const epoch = ++reconnectEpoch;
      if (restartConfirmed || markerMissing) {
        // Not probed yet this episode, so the honest status is "unknown"
        // unless a previous probe already settled it.
        showGatewayReconnectedToast(
          reconnectedAt,
          uiBuildKnownStale() ? "stale" : "unknown",
          restartConfirmed,
        );
      }
      // Re-check the served UI build even when the boot marker says "same
      // process" (belt and braces -- a stale bundle must always offer the
      // reload). If it differs from the loaded bundle, redraw the toast with
      // the newer-version copy and its Reload action (same id, replaces in
      // place). Offered, never taken: nothing here reloads on its own.
      void probeUiBuild().then((status) => {
        if (epoch !== reconnectEpoch) return;
        if (status === "stale") {
          showGatewayReconnectedToast(reconnectedAt, "stale", restartConfirmed);
          return;
        }
        // Settle the copy of a toast that is already on screen. An
        // inconclusive probe on a same-process reconnect must not invent one:
        // that would nag on every flaky-connection blip.
        if (restartConfirmed || markerMissing) {
          showGatewayReconnectedToast(reconnectedAt, status, restartConfirmed);
        }
      });
    }
    lastGatewayBootMs = bootMs;
    gatewayEverConnected = true;
  } else if (GATEWAY_DOWN_STATUSES.has(status) && gatewayEverConnected && !gatewayConnectionDown) {
    // No "connection lost" toast -- the UI already surfaces the down state
    // (connection indicator). We only arm the reconnect toast so the operator
    // gets a single notification once the connection actually comes back.
    gatewayConnectionDown = true;
  }
});

// When the runtime hot-applies a config change (e.g. the default model moves),
// each agent's *resolved* model can change. Refresh the agents monitor so
// useAgentList consumers (incl. the chat model picker's agentModel) reflect it
// without a page reload.
gatewayClient.on("config.changed", (event) => {
  refreshProvidersAfterConfigChange(event);
  void agentsMonitor.refresh().catch(() => {});
});

// The model-choice revision: every event that can move a chat's model or
// effort (reconnect, config, routing table, cooldowns) bumps it, and the model
// picker's readers (the catalogue list, the single-model lookups, the route,
// the chat's own settings) refetch on it. Which events count lives in one
// place, `wireModelChoiceEvents`. Wired after the config handler above so the
// provider projections are fresh when the readers refetch. A routing change
// had to be on that list: it moves `models.list`'s routing-derived fields
// (`routed`, `availability`) without touching config, and the picker kept a
// pre-change snapshot while the routing page updated live.
wireModelChoiceEvents(gatewayClient);

// React context -- default value is the singleton
export const GatewayContext = createContext<GatewayClient>(gatewayClient);

export function GatewayProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(initialRenderReady);

  useEffect(() => {
    agentsMonitor.start(gatewayClient);
    // skillsMonitor AND memorySystemsMonitor are started lazily on first use
    // (useSkillsMonitor / useMemorySystemsMonitor) -- skills is only needed on
    // the Skills / AgentDetail / PromptTab surfaces and memory-systems only on
    // the Memories page, so starting them here pulled ~205 KB skills.status and
    // ~13 KB memory_systems.list on every route (incl. new-chat) for nothing.

    // Wait for initial connect (started at module load) only when it is
    // holding back on the auth refresh (no stored device token or expired/
    // unstamped session). On the device-token fast path we render at once.
    if (!initialRenderReady) {
      initialConnectPromise.finally(() => setReady(true));
    }

    return () => {
      agentsMonitor.stop();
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
