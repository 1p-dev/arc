import { createContext, useEffect, useState, type ReactNode } from "react";
import { createElement } from "react";
import { RefreshCw, TriangleAlert, X } from "lucide-react";
import { toast } from "sonner";
import { GatewayClient } from "./client";
import { loadConfig, saveConfig, isConfigured, getSidecarUrl, resolveGatewayUrl, isDirectMode } from "./settings";
import { createSidecarApi } from "./sidecarApi";
import { invalidateServerConfig } from "./serverConfigCache";
import { invalidateWorkspaceList } from "./workspaceCache";
import { agentsMonitor } from "../monitors/instances";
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

// hardReload() leaves a one-shot `_v` cache-bust param in the URL; strip it on
// the fresh load so it doesn't linger in the address bar or get shared.
if (new URLSearchParams(window.location.search).has("_v")) {
  const cleaned = new URL(window.location.href);
  cleaned.searchParams.delete("_v");
  window.history.replaceState(null, "", cleaned.toString());
}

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
// Also surface REAL gateway restarts as a toast. A dropped websocket alone
// (proxy blip, laptop sleep, reconnect storm) is not a restart and shows
// nothing -- the connection indicator already covers the down state. Restart
// detection compares `snapshot.bootedAtMs` (the UTC instant the gateway
// process booted, constant per boot) across reconnects: a moved marker is a
// real restart. Older gateways without the marker fall back to toasting on
// every reconnect. Guarded so the initial connect is silent and we don't
// double-toast on the multi-step handshake.
// A single stable toast id for ALL gateway connection state, so there is only
// ever one gateway toast on screen -- rapid flaps update that one toast rather
// than stacking three copies.
const GATEWAY_CONN_TOAST = "gateway-connection";
// Non-terminal states that mean an established connection has dropped.
const GATEWAY_DOWN_STATUSES = new Set(["reconnecting", "error"]);
let gatewayEverConnected = false;
let gatewayConnectionDown = false;
/** Local wall-clock time the event fired, e.g. "3:20 PM". */
const nowLocalTime = (): string =>
  new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

// How long the auto-reload countdown runs once the gateway reports a newer UI
// build / version change.
const RELOAD_COUNTDOWN_SECONDS = 5;

// Re-entry guard: a bubbled click (button -> card) or a near-simultaneous
// countdown can call hardReload twice; only the first wins.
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

// When the gateway comes back on a NEWER UI build, the running bundle is stale
// (lazy chunks can 404 until the page pulls the fresh index.html). Count down
// and reload automatically: a toast that animates "Reloading this page in N s"
// with a depleting bar and an immediate "Reload now" button. The stale bundle
// has to go, so EVERY exit reloads -- the ×, a click anywhere on the toast, the
// button, and the countdown all reload; there is no cancel. A reload is safe:
// the composer persists its draft to localStorage.
function ReloadCountdownToast({ reconnectedAt }: { reconnectedAt: string }) {
  const [secondsLeft, setSecondsLeft] = useState(RELOAD_COUNTDOWN_SECONDS);
  // Smooth depleting bar: start full, then collapse to 0 over the whole
  // countdown in one CSS transition (next frame, so the browser paints full
  // first and then animates).
  const [barCollapsed, setBarCollapsed] = useState(false);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setBarCollapsed(true));
    return () => cancelAnimationFrame(raf);
  }, []);
  useEffect(() => {
    if (secondsLeft <= 0) {
      hardReload();
      return;
    }
    const t = setTimeout(() => setSecondsLeft((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [secondsLeft]);

  return createElement(
    "div",
    {
      role: "status",
      // Click anywhere on the toast to reload now. The inner buttons reload too;
      // hardReload's re-entry guard collapses the bubbled double-trigger.
      onClick: () => hardReload(),
      className:
        "relative flex w-[min(360px,86vw)] items-start gap-3 overflow-hidden rounded-lg " +
        "border border-border bg-background p-4 pr-9 shadow-lg cursor-pointer",
    },
    createElement(RefreshCw, { className: "w-5 h-5 shrink-0 mt-0.5 text-amber-500" }),
    createElement(
      "div",
      { className: "flex-1 min-w-0" },
      createElement(
        "div",
        { className: "text-sm font-medium text-foreground" },
        "A newer version is ready",
      ),
      createElement(
        "div",
        { className: "text-sm text-muted-foreground tabular-nums" },
        secondsLeft > 0
          ? `Reloading this page in ${secondsLeft} s · ${reconnectedAt}`
          : `Reloading… · ${reconnectedAt}`,
      ),
      createElement(
        "button",
        {
          type: "button",
          onClick: () => hardReload(),
          className:
            "mt-2.5 inline-flex items-center gap-1.5 rounded-md bg-destructive px-3 py-1.5 " +
            "text-xs font-medium text-destructive-foreground hover:bg-destructive/90 transition-colors",
        },
        createElement(RefreshCw, { className: "w-3.5 h-3.5" }),
        "Reload now",
      ),
    ),
    // Pinned top-right so it never shifts. Closing reloads too -- the stale
    // bundle has to go, so there is no cancel.
    createElement(
      "button",
      {
        type: "button",
        "aria-label": "Reload now",
        onClick: () => hardReload(),
        className:
          "absolute right-1.5 top-1.5 inline-flex h-6 w-6 items-center justify-center rounded-md " +
          "text-muted-foreground hover:bg-muted hover:text-foreground transition-colors",
      },
      createElement(X, { className: "w-3.5 h-3.5" }),
    ),
    // Depleting progress bar along the bottom edge.
    createElement("div", {
      className: "absolute bottom-0 left-0 h-0.5 bg-destructive/70",
      style: {
        width: barCollapsed ? "0%" : "100%",
        transition: `width ${RELOAD_COUNTDOWN_SECONDS}s linear`,
      },
    }),
  );
}

// Rendered `unstyled` so sonner doesn't wrap our card in its own toast chrome.
// We own the whole card at a fixed width so the layout never reflows. On a stale
// UI build we render the auto-reload countdown (ReloadCountdownToast); otherwise
// a plain notice that never auto-dismisses. `restartConfirmed` picks the copy:
// a bootedAtMs-verified restart says "restarted"; the no-marker fallback keeps
// the vaguer "reconnected" so we never claim a restart we can't prove.
function showGatewayReconnectedToast(
  reconnectedAt: string,
  uiStale: boolean,
  restartConfirmed: boolean,
): void {
  toast.custom(
    (id) =>
      uiStale
        ? createElement(ReloadCountdownToast, { reconnectedAt })
        : createElement(
            "div",
            {
              role: "status",
              // A plain reconnect is dismissible (click anywhere; the X stops
              // propagation). A confirmed RESTART is not (#125): the gateway
              // process was replaced, so the notice must stay visible until the
              // operator reloads rather than be swiped away and forgotten.
              onClick: restartConfirmed ? undefined : () => toast.dismiss(id),
              className:
                "relative flex w-[min(360px,86vw)] items-start gap-3 rounded-lg border border-border " +
                "bg-background p-4 pr-9 shadow-lg" +
                (restartConfirmed ? "" : " cursor-pointer"),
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
                restartConfirmed ? "Gateway restarted" : "Gateway reconnected",
              ),
              createElement(
                "div",
                { className: "text-sm text-muted-foreground" },
                restartConfirmed
                  ? `The gateway restarted and is back online. · ${reconnectedAt}`
                  : `The live connection is back. · ${reconnectedAt}`,
              ),
            ),
            restartConfirmed
              ? null
              : createElement(
                  "button",
                  {
                    type: "button",
                    "aria-label": "Dismiss",
                    onClick: (e: { stopPropagation: () => void }) => {
                      e.stopPropagation();
                      toast.dismiss(id);
                    },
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

// bootedAtMs reported by the gateway process on the previous connect. Primed
// on the (silent) initial connect; compared on every reconnect.
let lastGatewayBootMs: number | null = null;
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
    // The hello-ok snapshot is already stored when status flips to connected.
    const bootMs = gatewayClient.snapshot?.bootedAtMs ?? null;
    if (gatewayConnectionDown) {
      gatewayConnectionDown = false;
      // Restart iff the boot marker moved. When either side of the comparison
      // is missing (gateway predates bootedAtMs) we can't tell, so fall back
      // to the old behaviour of toasting on every reconnect -- but with the
      // unconfirmed "reconnected" copy.
      const restartConfirmed =
        bootMs !== null && lastGatewayBootMs !== null && bootMs !== lastGatewayBootMs;
      const markerMissing = bootMs === null || lastGatewayBootMs === null;
      const reconnectedAt = nowLocalTime();
      const epoch = ++reconnectEpoch;
      if (restartConfirmed || markerMissing) {
        showGatewayReconnectedToast(reconnectedAt, uiBuildKnownStale(), restartConfirmed);
      }
      // Re-check the served UI build even when the boot marker says "same
      // process" (belt and braces -- a stale bundle must always offer the
      // reload). If it differs from the loaded bundle, redraw the toast with
      // the red Reload affordance (same id, replaces in place).
      void checkUiBuildStale().then((stale) => {
        if (stale && epoch === reconnectEpoch) {
          showGatewayReconnectedToast(reconnectedAt, true, restartConfirmed);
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
    // skillsMonitor AND memorySystemsMonitor are started lazily on first use
    // (useSkillsMonitor / useMemorySystemsMonitor) -- skills is only needed on
    // the Skills / AgentDetail / PromptTab surfaces and memory-systems only on
    // the Memories page, so starting them here pulled ~205 KB skills.status and
    // ~13 KB memory_systems.list on every route (incl. new-chat) for nothing.

    // Wait for initial connect (started at module load) to finish.
    initialConnectPromise.finally(() => setReady(true));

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
