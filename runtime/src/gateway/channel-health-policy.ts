import type { ChannelId } from "../channels/plugins/types.js";

export type ChannelHealthSnapshot = {
  running?: boolean;
  connected?: boolean;
  enabled?: boolean;
  configured?: boolean;
  restartPending?: boolean;
  busy?: boolean;
  activeRuns?: number;
  lastRunActivityAt?: number | null;
  lastEventAt?: number | null;
  lastTransportActivityAt?: number | null;
  lastStartAt?: number | null;
  reconnectAttempts?: number;
  mode?: string;
  healthState?: string;
};

/**
 * Health states that mean the account's credentials are revoked and it cannot
 * work again until a manual re-link — the channel adapter reports this when the
 * upstream has invalidated the session (WhatsApp: a 401 `logged-out`). Neither
 * the health monitor nor the channel manager may auto-restart an account in this
 * state: reconnecting with revoked credentials can never succeed, and each
 * attempt just hammers the upstream API — which, for WhatsApp, deepens the
 * account's link throttle.
 *
 * A Web-session `conflict` (WhatsApp 440) is deliberately NOT terminal: those
 * credentials stay valid and the session self-heals once the competing client
 * yields, so it is left to the bounded auto-restart loop (capped attempts +
 * health-monitor rate limit) rather than being killed permanently.
 */
export const TERMINAL_AUTH_HEALTH_STATES: ReadonlySet<string> = new Set(["logged-out"]);
export const CHANNEL_PLUGIN_ERROR_HEALTH_STATE = "plugin-error";
export const CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE = "restart-exhausted";
export const MAX_CHANNEL_RESTART_ATTEMPTS = 10;

export function isTerminalAuthHealthState(healthState: string | undefined | null): boolean {
  return healthState != null && TERMINAL_AUTH_HEALTH_STATES.has(healthState);
}

/** Accounts in these states need an operator or plugin/configuration change. */
export function isTerminalChannelHealthState(healthState: string | undefined | null): boolean {
  return (
    isTerminalAuthHealthState(healthState) ||
    healthState === CHANNEL_PLUGIN_ERROR_HEALTH_STATE ||
    healthState === CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE
  );
}

export function describeTerminalChannelRecovery(healthState: string | undefined | null): string {
  if (healthState === CHANNEL_PLUGIN_ERROR_HEALTH_STATE) {
    return "plugin or configuration fix required";
  }
  if (healthState === CHANNEL_RESTART_EXHAUSTED_HEALTH_STATE) {
    return "explicit start or configuration fix required";
  }
  return "manual re-link required";
}

export type ChannelHealthEvaluationReason =
  | "healthy"
  | "unmanaged"
  | "not-running"
  | "busy"
  | "stuck"
  | "startup-connect-grace"
  | "disconnected"
  | "stale-socket";

export type ChannelHealthEvaluation = {
  healthy: boolean;
  reason: ChannelHealthEvaluationReason;
};

export type ChannelHealthPolicy = {
  channelId: ChannelId;
  now: number;
  staleEventThresholdMs: number;
  channelConnectGraceMs: number;
};

export type ChannelRestartReason =
  | "gave-up"
  | "stopped"
  | "stale-socket"
  | "stuck"
  | "disconnected";

function isManagedAccount(snapshot: ChannelHealthSnapshot): boolean {
  return snapshot.enabled !== false && snapshot.configured !== false;
}

const BUSY_ACTIVITY_STALE_THRESHOLD_MS = 25 * 60_000;
// Keep these shared between the background health monitor and on-demand readiness
// probes so both surfaces evaluate channel lifecycle windows consistently.
export const DEFAULT_CHANNEL_STALE_EVENT_THRESHOLD_MS = 30 * 60_000;
export const DEFAULT_CHANNEL_CONNECT_GRACE_MS = 120_000;

export function evaluateChannelHealth(
  snapshot: ChannelHealthSnapshot,
  policy: ChannelHealthPolicy,
): ChannelHealthEvaluation {
  if (!isManagedAccount(snapshot)) {
    return { healthy: true, reason: "unmanaged" };
  }
  if (!snapshot.running) {
    return { healthy: false, reason: "not-running" };
  }
  const activeRuns =
    typeof snapshot.activeRuns === "number" && Number.isFinite(snapshot.activeRuns)
      ? Math.max(0, Math.trunc(snapshot.activeRuns))
      : 0;
  const isBusy = snapshot.busy === true || activeRuns > 0;
  const lastStartAt =
    typeof snapshot.lastStartAt === "number" && Number.isFinite(snapshot.lastStartAt)
      ? snapshot.lastStartAt
      : null;
  const lastRunActivityAt =
    typeof snapshot.lastRunActivityAt === "number" && Number.isFinite(snapshot.lastRunActivityAt)
      ? snapshot.lastRunActivityAt
      : null;
  const lastTransportActivityAt =
    typeof snapshot.lastTransportActivityAt === "number" &&
    Number.isFinite(snapshot.lastTransportActivityAt)
      ? snapshot.lastTransportActivityAt
      : null;
  const busyStateInitializedForLifecycle =
    lastStartAt == null || (lastRunActivityAt != null && lastRunActivityAt >= lastStartAt);

  // Runtime snapshots are patch-merged, so a restarted lifecycle can temporarily
  // inherit stale busy fields from the previous instance. Ignore busy short-circuit
  // until run activity is known to belong to the current lifecycle.
  if (isBusy) {
    if (!busyStateInitializedForLifecycle) {
      // Fall through to normal startup/disconnect checks below.
    } else {
      const runActivityAge =
        lastRunActivityAt == null
          ? Number.POSITIVE_INFINITY
          : Math.max(0, policy.now - lastRunActivityAt);
      if (runActivityAge < BUSY_ACTIVITY_STALE_THRESHOLD_MS) {
        return { healthy: true, reason: "busy" };
      }
      return { healthy: false, reason: "stuck" };
    }
  }
  if (snapshot.lastStartAt != null) {
    const upDuration = policy.now - snapshot.lastStartAt;
    if (upDuration < policy.channelConnectGraceMs) {
      return { healthy: true, reason: "startup-connect-grace" };
    }
  }
  if (snapshot.connected === false) {
    return { healthy: false, reason: "disconnected" };
  }
  // App-level events are not socket liveness: quiet Slack/Discord workspaces can
  // go idle while their upstream clients maintain heartbeats internally.
  const shouldCheckStaleSocket = snapshot.connected === true && lastTransportActivityAt != null;
  if (shouldCheckStaleSocket) {
    if (lastStartAt != null && lastTransportActivityAt < lastStartAt) {
      const lifecycleTransportGap = Math.max(0, policy.now - lastStartAt);
      if (lifecycleTransportGap <= policy.staleEventThresholdMs) {
        return { healthy: true, reason: "healthy" };
      }
      return { healthy: false, reason: "stale-socket" };
    }
    const transportActivityAge = policy.now - lastTransportActivityAt;
    if (transportActivityAge > policy.staleEventThresholdMs) {
      return { healthy: false, reason: "stale-socket" };
    }
  }
  return { healthy: true, reason: "healthy" };
}

export function resolveChannelRestartReason(
  snapshot: ChannelHealthSnapshot,
  evaluation: ChannelHealthEvaluation,
): ChannelRestartReason {
  if (evaluation.reason === "stale-socket") {
    return "stale-socket";
  }
  if (evaluation.reason === "not-running") {
    return snapshot.reconnectAttempts && snapshot.reconnectAttempts >= MAX_CHANNEL_RESTART_ATTEMPTS
      ? "gave-up"
      : "stopped";
  }
  if (evaluation.reason === "disconnected") {
    return "disconnected";
  }
  return "stuck";
}
