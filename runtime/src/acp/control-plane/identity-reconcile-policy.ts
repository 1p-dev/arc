import type { SessionAcpIdentityReconcile, SessionAcpMeta } from "../../config/sessions/types.js";
import { isAcpRuntimeError } from "../runtime/errors.js";

/**
 * Why a startup identity reconcile could not resolve a session. Every code maps
 * to a throw site the sweep can actually reach, so the boot log names a cause
 * an operator can act on instead of a bare `failed=11`.
 */
export const ACP_IDENTITY_RECONCILE_REASONS = [
  /** No ACP runtime backend is registered (the acpx extension never started). */
  "backend_missing",
  /**
   * A backend is registered but reports unhealthy -- the acpx availability
   * probe has not finished yet, or the acpx command is not on the host.
   */
  "backend_unavailable",
  /** The sweep hit `acp.maxConcurrentSessions` before reaching this session. */
  "session_limit",
  /** The session's working directory no longer exists. */
  "workspace_missing",
  /** Runtime isolation is unavailable: the sandbox user or principal is gone. */
  "isolation_unavailable",
  /** The harness credential could not be projected into the runtime. */
  "credential_unavailable",
  /** The session's agent is gone, or is no longer ACP-capable. */
  "agent_unavailable",
  /** The ACP metadata vanished between listing the session and reading it. */
  "session_meta_missing",
  /** acpx could not start or resume a runtime for this session. */
  "runtime_init_failed",
  /** The runtime answered but produced no stable session id. */
  "runtime_unresolved",
  /** Anything else. */
  "runtime_error",
] as const;

export type AcpIdentityReconcileReason = (typeof ACP_IDENTITY_RECONCILE_REASONS)[number];

/**
 * Reasons that say nothing about the session itself: the whole sweep would have
 * failed the same way whichever session it reached first. These never count
 * towards the give-up threshold -- a backend that is merely slow to become
 * healthy must not abandon sessions that are perfectly alive.
 */
const SYSTEMIC_REASONS: ReadonlySet<AcpIdentityReconcileReason> = new Set<AcpIdentityReconcileReason>([
  "backend_missing",
  "backend_unavailable",
  "session_limit",
]);

export function isSystemicAcpIdentityReconcileReason(reason: AcpIdentityReconcileReason): boolean {
  return SYSTEMIC_REASONS.has(reason);
}

/** Consecutive session-scoped failures before the sweep gives up. */
export const ACP_IDENTITY_RECONCILE_MAX_ATTEMPTS = 3;
/** Idle age past which a pending identity is abandoned whatever the reason. */
export const ACP_IDENTITY_RECONCILE_MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
/** Session keys named per reason in the boot summary. */
export const ACP_IDENTITY_RECONCILE_SUMMARY_KEY_LIMIT = 3;

export function classifyAcpIdentityReconcileFailure(error: unknown): AcpIdentityReconcileReason {
  const code = isAcpRuntimeError(error) ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (code === "ACP_BACKEND_MISSING") {
    return "backend_missing";
  }
  if (code === "ACP_BACKEND_UNAVAILABLE") {
    return "backend_unavailable";
  }
  if (code === "ACP_AGENT_NOT_ACP_CAPABLE") {
    return "agent_unavailable";
  }
  // Message probes come before the generic code fallbacks: the concurrency
  // guard and the missing-workspace throw both carry ACP_SESSION_INIT_FAILED
  // and ACP_TURN_FAILED respectively, and only the text separates them.
  if (/max concurrent sessions reached/i.test(message)) {
    return "session_limit";
  }
  if (/working directory does not exist/i.test(message)) {
    return "workspace_missing";
  }
  if (/runtime isolation is unavailable/i.test(message)) {
    return "isolation_unavailable";
  }
  if (/credential projection failed|canonical OAuth projection failed/i.test(message)) {
    return "credential_unavailable";
  }
  if (/ACP metadata is missing|is not ACP-enabled/i.test(message)) {
    return "session_meta_missing";
  }
  if (code === "ACP_SESSION_INIT_FAILED") {
    return "runtime_init_failed";
  }
  return "runtime_error";
}

/**
 * The most recent evidence that anything touched this session, used as the idle
 * clock. Reads the raw persisted numbers rather than a normalised identity: the
 * normaliser substitutes `Date.now()` for a missing stamp, which would make an
 * ancient session read as fresh and never age out.
 */
export function resolveAcpIdentityLastActiveAt(meta: SessionAcpMeta | undefined): number | undefined {
  const candidates = [meta?.identity?.lastUpdatedAt, meta?.lastActivityAt].filter(
    (value): value is number => typeof value === "number" && Number.isFinite(value),
  );
  if (candidates.length === 0) {
    return undefined;
  }
  return Math.max(...candidates);
}

export type AcpIdentityReconcileOutcome = {
  record: SessionAcpIdentityReconcile;
  /** Set when this failure is the one that gave up on the session. */
  abandonedBy: "idle" | "attempts" | null;
};

export function resolveAcpIdentityReconcileOutcome(params: {
  reason: AcpIdentityReconcileReason;
  previous: SessionAcpIdentityReconcile | undefined;
  lastActiveAt: number | undefined;
  now: number;
  maxAttempts?: number;
  maxIdleMs?: number;
}): AcpIdentityReconcileOutcome {
  const maxAttempts = params.maxAttempts ?? ACP_IDENTITY_RECONCILE_MAX_ATTEMPTS;
  const maxIdleMs = params.maxIdleMs ?? ACP_IDENTITY_RECONCILE_MAX_IDLE_MS;
  const attempts = (params.previous?.attempts ?? 0) + 1;
  const firstFailedAt = params.previous?.firstFailedAt ?? params.now;
  const idleFor = params.lastActiveAt === undefined ? undefined : params.now - params.lastActiveAt;
  const abandonedByIdle = idleFor !== undefined && idleFor >= maxIdleMs;
  const abandonedByAttempts =
    !abandonedByIdle && !isSystemicAcpIdentityReconcileReason(params.reason) && attempts >= maxAttempts;
  const abandonedBy: AcpIdentityReconcileOutcome["abandonedBy"] = abandonedByIdle
    ? "idle"
    : abandonedByAttempts
      ? "attempts"
      : null;
  return {
    record: {
      attempts,
      lastReason: params.reason,
      lastAttemptAt: params.now,
      firstFailedAt,
      ...(abandonedBy ? { abandonedAt: params.now } : {}),
    },
    abandonedBy,
  };
}

export type AcpIdentityReconcileFailureGroup = {
  reason: AcpIdentityReconcileReason;
  count: number;
  /** Up to ACP_IDENTITY_RECONCILE_SUMMARY_KEY_LIMIT keys, for the boot line. */
  sessionKeys: string[];
};

export type AcpIdentityReconcileSummary = {
  /** Pending identities seen, including the ones skipped as abandoned. */
  checked: number;
  resolved: number;
  /** Attempts that threw. */
  failed: number;
  /** Attempts that completed without producing a stable session id. */
  unresolved: number;
  /** Identities given up on during this sweep. */
  abandoned: number;
  /** Identities given up on by an earlier sweep and not attempted. */
  skipped: number;
  failures: AcpIdentityReconcileFailureGroup[];
  /** Pending identities per agent, abandoned ones included. */
  pendingByAgent: Record<string, number>;
  /** Oldest activity stamp across the pending identities. */
  oldestPendingAt?: number;
};

function formatDay(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function formatFailureGroup(group: AcpIdentityReconcileFailureGroup): string {
  const shown = group.sessionKeys.slice(0, ACP_IDENTITY_RECONCILE_SUMMARY_KEY_LIMIT);
  const remaining = group.count - shown.length;
  if (shown.length === 0) {
    return `${group.reason}=${group.count}`;
  }
  const keys = remaining > 0 ? [...shown, `+${remaining} more`] : shown;
  return `${group.reason}=${group.count} (${keys.join(", ")})`;
}

/** One line, whatever the outcome: counts, the population, and the reasons. */
export function formatAcpIdentityReconcileSummary(params: {
  rendererVersion: string;
  result: AcpIdentityReconcileSummary;
}): string {
  const { result } = params;
  const parts = [
    `acp startup identity reconcile (renderer=${params.rendererVersion}): ` +
      `checked=${result.checked} resolved=${result.resolved} failed=${result.failed} ` +
      `unresolved=${result.unresolved} abandoned=${result.abandoned} skipped=${result.skipped}`,
  ];
  const agents = Object.entries(result.pendingByAgent).toSorted(([a], [b]) => a.localeCompare(b));
  if (agents.length > 0) {
    parts.push(`pending by agent: ${agents.map(([agent, count]) => `${agent}=${count}`).join(" ")}`);
  }
  if (result.oldestPendingAt !== undefined) {
    parts.push(`oldest pending ${formatDay(result.oldestPendingAt)}`);
  }
  if (result.failures.length > 0) {
    parts.push(`reasons: ${result.failures.map(formatFailureGroup).join("; ")}`);
  }
  return parts.join("; ");
}

export function resolveAcpIdentityReconcileLogLevel(result: AcpIdentityReconcileSummary): "warn" | "info" {
  return result.failed > 0 || result.unresolved > 0 || result.abandoned > 0 ? "warn" : "info";
}
