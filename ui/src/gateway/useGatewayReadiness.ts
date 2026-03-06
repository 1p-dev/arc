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
}

/**
 * After the gateway connects, checks two things:
 * 1. Does `onboard.status` report credentials? (LLM provider configured)
 * 2. Does `features.methods` include `job.list`? (team-orchestration plugin)
 *
 * Re-checks automatically on every reconnect.
 */
export function useGatewayReadiness(): GatewayReadiness {
  const gw = useGateway();
  const { status } = useGatewayStatus();

  const [loading, setLoading] = useState(true);
  const [hasModels, setHasModels] = useState<boolean | null>(null);
  const [hasPlugin, setHasPlugin] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Track the check so we can skip stale responses after disconnect.
  const checkIdRef = useRef(0);

  const runCheck = useCallback(async () => {
    if (gw.status !== "connected") return;

    const id = ++checkIdRef.current;
    setLoading(true);
    setError(null);

    // Plugin detection: synchronous, from hello-ok features.
    const methods = gw.features?.methods ?? [];
    setHasPlugin(methods.includes("job.list"));

    // Credential detection: call the plugin's onboard.status RPC.
    try {
      const res = await gw.request("onboard.status", {});
      if (id !== checkIdRef.current) return; // stale

      if (res.ok) {
        const payload = res.payload as { hasCredentials?: boolean };
        setHasModels(payload?.hasCredentials === true);
      } else {
        // onboard.status not available (plugin too old?) -- fall back to
        // optimistic: assume credentials exist so we don't block the user.
        setHasModels(true);
      }
    } catch {
      if (id !== checkIdRef.current) return;
      // RPC failed entirely -- assume configured so we don't block.
      setHasModels(true);
      setError("Failed to check credential status");
    } finally {
      if (id === checkIdRef.current) {
        setLoading(false);
      }
    }
  }, [gw]);

  // Run check when status transitions to "connected".
  useEffect(() => {
    if (status === "connected") {
      void runCheck();
    } else if (status === "disconnected" || status === "error") {
      // Reset on disconnect so we re-check on next connect.
      checkIdRef.current++;
      setHasModels(null);
      setHasPlugin(null);
      setError(null);
    }
  }, [status, runCheck]);

  return { loading, hasModels, hasPlugin, error, recheck: runCheck };
}
