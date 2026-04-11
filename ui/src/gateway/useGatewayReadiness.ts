import { useCallback, useEffect, useRef, useState } from "react";
import { useGateway, useGatewayStatus } from "./hooks";

export interface GatewayReadiness {
  /** True while the initial check is in progress after connection. */
  loading: boolean;
  /** Whether the gateway has at least one LLM credential configured. null = not yet checked. */
  hasModels: boolean | null;
  /** Whether the team-orchestration plugin is loaded. null = not yet checked. */
  hasPlugin: boolean | null;
  /** Error message from the readiness check, if any. */
  error: string | null;
  /** Re-run the readiness check (e.g. after config.patch + reconnect). */
  recheck: () => void;
  /** Force the gate back to provider setup (sets hasModels=false, clears cache). */
  forceSetup: () => void;
}

// ---------------------------------------------------------------------------
// localStorage cache for onboard.status -- avoids the "Verifying model
// providers" blocking spinner on page reload when credentials haven't changed.
// ---------------------------------------------------------------------------

const READINESS_CACHE_KEY = "oc:readiness";

interface ReadinessCache {
  hasModels: boolean;
  hasPlugin: boolean;
  ts: number;
}

function loadReadinessCache(): ReadinessCache | null {
  try {
    const raw = localStorage.getItem(READINESS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ReadinessCache;
    if (typeof parsed.hasModels === "boolean" && typeof parsed.ts === "number") {
      return parsed;
    }
  } catch { /* ignore corrupt data */ }
  return null;
}

function saveReadinessCache(hasModels: boolean, hasPlugin: boolean): void {
  const entry: ReadinessCache = { hasModels, hasPlugin, ts: Date.now() };
  try {
    localStorage.setItem(READINESS_CACHE_KEY, JSON.stringify(entry));
  } catch { /* best-effort */ }
}

/**
 * After the gateway connects, checks two things:
 * 1. Does `onboard.status` report credentials? (LLM provider configured)
 * 2. Does `features.methods` include `job.list`? (team-orchestration plugin)
 *
 * On reload, uses cached results from localStorage so the UI renders
 * immediately instead of blocking behind a spinner. The live RPC result
 * updates the cache in the background.
 *
 * Re-checks automatically on every reconnect.
 */
export function useGatewayReadiness(): GatewayReadiness {
  const gw = useGateway();
  const { status } = useGatewayStatus();

  // Seed from cache so the gate opens instantly on reload.
  const cached = useRef(loadReadinessCache()).current;
  const [loading, setLoading] = useState(cached ? false : true);
  const [hasModels, setHasModels] = useState<boolean | null>(cached?.hasModels ?? null);
  const [hasPlugin, setHasPlugin] = useState<boolean | null>(cached?.hasPlugin ?? null);
  const [error, setError] = useState<string | null>(null);

  // Track the check so we can skip stale responses after disconnect.
  const checkIdRef = useRef(0);

  const runCheck = useCallback(async () => {
    if (gw.status !== "connected") return;

    const id = ++checkIdRef.current;
    // Only show loading spinner if we have no cached value to display.
    if (hasModels === null) setLoading(true);
    setError(null);

    // Plugin detection: synchronous, from hello-ok features.
    const methods = gw.features?.methods ?? [];
    const pluginDetected = methods.includes("job.list");
    setHasPlugin(pluginDetected);
    console.debug(
      "[useGatewayReadiness] runCheck",
      { id, pluginDetected, methodsCount: methods.length, cachedHasModels: hasModels },
    );

    // Credential detection: call the plugin's onboard.status RPC.
    const t0 = Date.now();
    try {
      const res = await gw.request("onboard.status", {});
      if (id !== checkIdRef.current) {
        console.debug("[useGatewayReadiness] stale check", { id, current: checkIdRef.current });
        return;
      }

      if (res.ok) {
        const payload = res.payload as { hasCredentials?: boolean };
        const result = payload?.hasCredentials === true;
        console.debug("[useGatewayReadiness] onboard.status ok", {
          id,
          durationMs: Date.now() - t0,
          hasCredentials: result,
        });
        setHasModels(result);
        saveReadinessCache(result, pluginDetected);
      } else {
        // onboard.status not available (plugin not loaded yet?) -- keep
        // whatever value we already have. Don't assume credentials exist
        // and don't poison the cache, otherwise onboarding gets skipped
        // on a fresh install when the plugin is still starting up.
        console.warn("[useGatewayReadiness] onboard.status !ok -- keeping previous hasModels", {
          id,
          durationMs: Date.now() - t0,
          error: (res as { error?: unknown }).error,
          currentHasModels: hasModels,
        });
      }
    } catch (err) {
      if (id !== checkIdRef.current) return;
      // RPC failed entirely (timeout, disconnect) -- keep current state, don't
      // assume configured. Surface the error to the console so operators can
      // see gateway readiness failures without having to attach a debugger.
      console.error("[useGatewayReadiness] onboard.status threw -- keeping previous hasModels", {
        id,
        durationMs: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
        currentHasModels: hasModels,
      });
    } finally {
      if (id === checkIdRef.current) {
        setLoading(false);
      }
    }
  }, [gw, hasModels]);

  // Run check when status transitions to "connected".
  useEffect(() => {
    if (status === "connected") {
      void runCheck();
    } else if (status === "disconnected" || status === "error") {
      // Invalidate in-flight checks but keep the current hasModels/hasPlugin
      // values visible.  Resetting to null would unmount downstream components
      // (e.g. ProviderSetupScreen mid-"restarting" phase) and force the user
      // through setup again on reconnect -- the cause of the double-restart
      // bug on fresh installs.  The live runCheck on the next "connected"
      // transition will update the values anyway.
      checkIdRef.current++;
      setError(null);
    }
  }, [status, runCheck]);

  const forceSetup = useCallback(() => {
    try { localStorage.removeItem(READINESS_CACHE_KEY); } catch { /* best-effort */ }
    setHasModels(false);
  }, []);

  return { loading, hasModels, hasPlugin, error, recheck: runCheck, forceSetup };
}
