import { useCallback, useEffect, useRef, useState } from "react";
import { useGateway, useGatewayStatus } from "./hooks";

export interface GatewayReadiness {
  /** True while the initial check is in progress after connection. */
  loading: boolean;
  /** Whether the runtime has at least one LLM credential configured. null = not yet checked. */
  hasModels: boolean | null;
  /** Whether the team-orchestration plugin is loaded. null = not yet checked. */
  hasPlugin: boolean | null;
  /** Whether first-run user onboarding is complete, from hello-ok or parallel onboarding.status. */
  onboarded?: boolean | null;
  /** True while a parallel onboarding.status probe started by ReadinessProvider is in flight. */
  onboardingPending?: boolean;
  /** True only when the signed-in owner/admin may open Restore before any AI account exists. */
  canRestoreBeforeAccount?: boolean;
  /** Newest full restore still awaiting restart or Go live while no AI account exists. */
  pendingRestoreImportId?: string | null;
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

export const READINESS_CACHE_KEY = "oc:readiness";
// Bump when the cache semantics change so old entries are discarded on load.
export const READINESS_CACHE_VERSION = 2;
// Stale entries past this age are ignored and re-probed live. An upgrade can
// change what onboard.status reports (e.g. a provider migration); a cache older
// than this should never silently drive the gate. See old tracker #103.
const READINESS_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h

interface ReadinessCache {
  v?: number;
  hasModels: boolean;
  hasPlugin: boolean;
  ts: number;
}

const GATE_RECHECK_REASONS = new Set([
  "catalog:player-one-plans",
  "catalog:discovery",
  "catalog:router.accounts.named",
]);

// Exported for regression tests (old tracker #103 item 2). Internal otherwise.
export function loadReadinessCache(): ReadinessCache | null {
  try {
    const raw = localStorage.getItem(READINESS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ReadinessCache;
    if (typeof parsed.hasModels !== "boolean" || typeof parsed.ts !== "number") return null;
    // Discard entries from an older cache version or past the TTL. This is the
    // upgrade-safety guard: a stale {hasModels:false} from before an upgrade must
    // not survive to pin the onboarding/provider-setup page (old tracker #103).
    if (parsed.v !== READINESS_CACHE_VERSION) return null;
    if (Date.now() - parsed.ts > READINESS_CACHE_TTL_MS) return null;
    return parsed;
  } catch { /* ignore corrupt data */ }
  return null;
}

export function saveReadinessCache(hasModels: boolean, hasPlugin: boolean): void {
  const entry: ReadinessCache = { v: READINESS_CACHE_VERSION, hasModels, hasPlugin, ts: Date.now() };
  try {
    localStorage.setItem(READINESS_CACHE_KEY, JSON.stringify(entry));
  } catch { /* best-effort */ }
}

/**
 * After the runtime connects, checks two things:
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

  // Seed from cache so the gate opens instantly on reload -- but ASYMMETRICALLY.
  // A cached `true` (configured) fast-paths past the spinner: the safe, common
  // case. A cached `false` is NOT trusted to drive the gate -- we seed null and
  // force a live onboard.status before showing the provider-setup page. This is
  // the upgrade-safety guard for old tracker #103: a stale "not configured" from
  // a transient pre-credential/boot window at upgrade can otherwise pin the
  // onboarding screen even after the backend reports configured. Worst case for a
  // genuinely-unconfigured tenant is a brief spinner; we never wrongly assert
  // "configured" from cache (that would skip onboarding into a chat that can't run).
  const cached = useRef(loadReadinessCache()).current;
  const initialHelloOnboarding = status === "connected" ? gw.snapshot?.onboarding : undefined;
  const seedHasModels =
    typeof initialHelloOnboarding?.hasCredentials === "boolean"
      ? initialHelloOnboarding.hasCredentials
      : cached?.hasModels === true
        ? true
        : null;
  const seedOnboarded =
    typeof initialHelloOnboarding?.onboarded === "boolean"
      ? initialHelloOnboarding.onboarded
      : null;
  const seedCanRestoreBeforeAccount =
    initialHelloOnboarding?.hasCredentials === false &&
    initialHelloOnboarding?.canRestoreBeforeAccount === true;
  const seedPendingRestoreImportId =
    seedCanRestoreBeforeAccount && typeof initialHelloOnboarding?.pendingRestoreImportId === "string"
      ? initialHelloOnboarding.pendingRestoreImportId
      : null;
  const [loading, setLoading] = useState(seedHasModels !== null ? false : true);
  const [hasModels, setHasModels] = useState<boolean | null>(seedHasModels);
  const [hasPlugin, setHasPlugin] = useState<boolean | null>(
    status === "connected" ? (gw.features?.methods ?? []).includes("job.list") : (cached?.hasPlugin ?? null),
  );
  const [onboarded, setOnboarded] = useState<boolean | null>(seedOnboarded);
  const [onboardingPending, setOnboardingPending] = useState(false);
  const [canRestoreBeforeAccount, setCanRestoreBeforeAccount] = useState(seedCanRestoreBeforeAccount);
  const [pendingRestoreImportId, setPendingRestoreImportId] = useState<string | null>(seedPendingRestoreImportId);
  const [error, setError] = useState<string | null>(null);

  // Derive readiness from hello-ok's snapshot.onboarding at render time so
  // OnboardingGate and BootstrapGate open in the same commit as "connected",
  // avoiding a blank frame and eliminating serial onboard.status -> onboarding.status
  // round-trips on cold localStorage. Key on connId (falling back to the
  // onboarding object reference in unit stubs) rather than gw.snapshot itself:
  // periodic `health` events replace gw.snapshot with a shallow copy carrying
  // the original connect-time onboarding block, which must never overwrite a
  // later live recheck() or forceSetup().
  const helloOnboarding = status === "connected" ? gw.snapshot?.onboarding : undefined;
  const helloOnboardingKey = helloOnboarding ? (gw.serverInfo?.connId ?? helloOnboarding) : null;
  const [appliedOnboardingKey, setAppliedOnboardingKey] = useState<string | object | null>(
    initialHelloOnboarding ? (gw.serverInfo?.connId ?? initialHelloOnboarding) : null,
  );
  if (status === "connected" && helloOnboarding && appliedOnboardingKey !== helloOnboardingKey) {
    setAppliedOnboardingKey(helloOnboardingKey);
    setHasModels(helloOnboarding.hasCredentials);
    setOnboarded(helloOnboarding.onboarded);
    const nextCanRestore =
      helloOnboarding.hasCredentials === false && helloOnboarding.canRestoreBeforeAccount === true;
    setCanRestoreBeforeAccount(nextCanRestore);
    setPendingRestoreImportId(
      nextCanRestore && typeof helloOnboarding.pendingRestoreImportId === "string"
        ? helloOnboarding.pendingRestoreImportId
        : null,
    );
    setHasPlugin((gw.features?.methods ?? []).includes("job.list"));
    setOnboardingPending(false);
    setLoading(false);
    setError(null);
  }

  // Track the check so we can skip stale responses after disconnect.
  const checkIdRef = useRef(0);
  const hasModelsRef = useRef(hasModels);
  hasModelsRef.current = hasModels;

  const runLiveOnboardCheck = useCallback(async (probeOnboardingInParallel: boolean) => {
    if (gw.status !== "connected") return;

    const id = ++checkIdRef.current;
    // Only show loading spinner if we have no cached value to display.
    if (hasModelsRef.current === null) setLoading(true);
    setError(null);

    // Plugin detection: synchronous, from hello-ok features.
    const methods = gw.features?.methods ?? [];
    const pluginDetected = methods.includes("job.list");
    setHasPlugin(pluginDetected);
    console.debug(
      "[useGatewayReadiness] runCheck",
      { id, pluginDetected, methodsCount: methods.length, cachedHasModels: hasModelsRef.current },
    );

    if (probeOnboardingInParallel) {
      setOnboardingPending(true);
      void gw
        .request("onboarding.status", {})
        .then((res) => {
          if (id !== checkIdRef.current || !res.ok) return;
          const payload = res.payload as { onboarded?: boolean } | undefined;
          setOnboarded(Boolean(payload?.onboarded));
        })
        .catch(() => {
          // Leave onboarded null so BootstrapGate's own retry loop takes over.
        })
        .finally(() => {
          if (id === checkIdRef.current) setOnboardingPending(false);
        });
    }

    // Credential detection: call the runtime's onboard.status RPC.
    const t0 = Date.now();
    try {
      const res = await gw.request("onboard.status", {});
      if (id !== checkIdRef.current) {
        console.debug("[useGatewayReadiness] stale check", { id, current: checkIdRef.current });
        return;
      }

      if (res.ok) {
        const payload = res.payload as {
          hasCredentials?: boolean;
          canRestoreBeforeAccount?: boolean;
          pendingRestoreImportId?: string;
        };
        const result = payload?.hasCredentials === true;
        console.debug("[useGatewayReadiness] onboard.status ok", {
          id,
          durationMs: Date.now() - t0,
          hasCredentials: result,
        });
        setHasModels(result);
        const nextCanRestore = !result && payload?.canRestoreBeforeAccount === true;
        setCanRestoreBeforeAccount(nextCanRestore);
        setPendingRestoreImportId(
          nextCanRestore && typeof payload?.pendingRestoreImportId === "string"
            ? payload.pendingRestoreImportId
            : null,
        );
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
          currentHasModels: hasModelsRef.current,
        });
      }
    } catch (err) {
      if (id !== checkIdRef.current) return;
      // RPC failed entirely (timeout, disconnect) -- keep current state, don't
      // assume configured. Surface the error to the console so operators can
      // see runtime readiness failures without having to attach a debugger.
      console.error("[useGatewayReadiness] onboard.status threw -- keeping previous hasModels", {
        id,
        durationMs: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
        currentHasModels: hasModelsRef.current,
      });
    } finally {
      if (id === checkIdRef.current) {
        setLoading(false);
      }
    }
  }, [gw]);

  // Explicit live recheck (e.g. after adding a provider on OnboardingGate).
  const recheck = useCallback(() => {
    void runLiveOnboardCheck(false);
  }, [runLiveOnboardCheck]);

  // Run check when status transitions to "connected".
  useEffect(() => {
    if (status === "connected") {
      const snapOnboarding = gw.snapshot?.onboarding;
      if (
        typeof snapOnboarding?.hasCredentials === "boolean" &&
        typeof snapOnboarding?.onboarded === "boolean"
      ) {
        const pluginDetected = (gw.features?.methods ?? []).includes("job.list");
        saveReadinessCache(snapOnboarding.hasCredentials, pluginDetected);
        return;
      }
      // Fallback when hello-ok omits snapshot.onboarding: run onboard.status
      // and onboarding.status in parallel rather than serially across gates.
      void runLiveOnboardCheck(true);
    } else if (status === "disconnected" || status === "error") {
      // Invalidate in-flight checks but keep the current hasModels/hasPlugin
      // values visible.  Resetting to null would unmount downstream components
      // (e.g. ProviderSetupScreen mid-"restarting" phase) and force the user
      // through setup again on reconnect -- the cause of the double-restart
      // bug on fresh installs.  The live runCheck on the next "connected"
      // transition will update the values anyway.
      checkIdRef.current++;
      setOnboardingPending(false);
      setError(null);
    }
  }, [status, gw, runLiveOnboardCheck]);

  const forceSetup = useCallback(() => {
    try { localStorage.removeItem(READINESS_CACHE_KEY); } catch { /* best-effort */ }
    setHasModels(false);
    setPendingRestoreImportId(null);
  }, []);

  // When blocked on the first-run provider gate (`hasModels === false`), a hosted
  // install's background Player One claim plan check can land after `hello-ok` and
  // broadcast `catalog:player-one-plans`. Recheck live so the user enters the
  // welcome chat with no reload. Deliberately ignores `catalog:providers.connect`
  // so AddAccountDialog is never unmounted before its last step completes.
  useEffect(() => {
    if (status !== "connected" || hasModels !== false || typeof gw.on !== "function") {
      return;
    }
    return gw.on("config.changed", (payload: unknown) => {
      const reasons = (payload as { reasons?: unknown } | null)?.reasons;
      if (!Array.isArray(reasons) || !reasons.some((r) => typeof r === "string" && GATE_RECHECK_REASONS.has(r))) {
        return;
      }
      void runLiveOnboardCheck(false);
    });
  }, [status, hasModels, gw, runLiveOnboardCheck]);

  return {
    loading,
    hasModels,
    hasPlugin,
    onboarded,
    onboardingPending,
    canRestoreBeforeAccount,
    pendingRestoreImportId,
    error,
    recheck,
    forceSetup,
  };
}
