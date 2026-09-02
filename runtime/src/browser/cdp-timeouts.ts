export const CDP_HTTP_REQUEST_TIMEOUT_MS = 1500;
export const CDP_WS_HANDSHAKE_TIMEOUT_MS = 5000;
export const CDP_JSON_NEW_TIMEOUT_MS = 1500;

export const CHROME_REACHABILITY_TIMEOUT_MS = 500;
export const CHROME_WS_READY_TIMEOUT_MS = 800;
export const CHROME_BOOTSTRAP_PREFS_TIMEOUT_MS = 10_000;
export const CHROME_BOOTSTRAP_EXIT_TIMEOUT_MS = 5000;
export const CHROME_LAUNCH_READY_WINDOW_MS = 15_000;
export const CHROME_LAUNCH_READY_POLL_MS = 200;
export const CHROME_STOP_TIMEOUT_MS = 2500;
export const CHROME_STOP_PROBE_TIMEOUT_MS = 200;
export const CHROME_STDERR_HINT_MAX_CHARS = 2000;
export const CHROME_EXIT_LOG_STDERR_GRACE_MS = 250;

export const PROFILE_HTTP_REACHABILITY_TIMEOUT_MS = 300;
export const PROFILE_WS_REACHABILITY_MIN_TIMEOUT_MS = 200;
export const PROFILE_WS_REACHABILITY_MAX_TIMEOUT_MS = 2000;
export const PROFILE_ATTACH_RETRY_TIMEOUT_MS = 1200;
/**
 * A second look at a browser we hold a live handle for, before it is replaced
 * (#625). One 300 ms miss on a busy but living browser is not a dead browser;
 * a dead one (process exited) is still replaced at once.
 */
export const PROFILE_TRACKED_HTTP_RECHECK_TIMEOUT_MS = 3000;
export const PROFILE_POST_RESTART_WS_TIMEOUT_MS = 600;
/**
 * The raw snapshot/screenshot paths ask the page renderer for `1` first; a
 * renderer that cannot answer within this is reported as unresponsive rather
 * than waited on (#625).
 */
export const CDP_RENDERER_PROBE_TIMEOUT_MS = 10_000;
/**
 * Any single page-level CDP command on those paths. Sits below the 65 s client
 * transport ceiling so the diagnosis, not the transport timeout, is what fires.
 */
export const CDP_PAGE_COMMAND_TIMEOUT_MS = 45_000;
export const CHROME_MCP_ATTACH_READY_WINDOW_MS = 8000;
export const CHROME_MCP_ATTACH_READY_POLL_MS = 200;

function normalizeTimeoutMs(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(1, Math.floor(value));
}

export function resolveCdpReachabilityTimeouts(params: {
  profileIsLoopback: boolean;
  timeoutMs?: number;
  remoteHttpTimeoutMs: number;
  remoteHandshakeTimeoutMs: number;
}): { httpTimeoutMs: number; wsTimeoutMs: number } {
  const normalized = normalizeTimeoutMs(params.timeoutMs);
  if (params.profileIsLoopback) {
    const httpTimeoutMs = normalized ?? PROFILE_HTTP_REACHABILITY_TIMEOUT_MS;
    const wsTimeoutMs = Math.max(
      PROFILE_WS_REACHABILITY_MIN_TIMEOUT_MS,
      Math.min(PROFILE_WS_REACHABILITY_MAX_TIMEOUT_MS, httpTimeoutMs * 2),
    );
    return { httpTimeoutMs, wsTimeoutMs };
  }

  if (normalized !== undefined) {
    return {
      httpTimeoutMs: Math.max(normalized, params.remoteHttpTimeoutMs),
      wsTimeoutMs: Math.max(normalized * 2, params.remoteHandshakeTimeoutMs),
    };
  }
  return {
    httpTimeoutMs: params.remoteHttpTimeoutMs,
    wsTimeoutMs: params.remoteHandshakeTimeoutMs,
  };
}
