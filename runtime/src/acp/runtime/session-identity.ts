import type {
  SessionAcpIdentity,
  SessionAcpIdentityReconcile,
  SessionAcpIdentitySource,
  SessionAcpMeta,
} from "../../config/sessions/types.js";
import type { AcpRuntimeHandle, AcpRuntimeStatus } from "./types.js";

function normalizeText(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function normalizeIdentityState(value: unknown): SessionAcpIdentity["state"] | undefined {
  if (value !== "pending" && value !== "resolved") {
    return undefined;
  }
  return value;
}

function normalizeIdentitySource(value: unknown): SessionAcpIdentitySource | undefined {
  if (value !== "ensure" && value !== "status" && value !== "event") {
    return undefined;
  }
  return value;
}

function normalizeTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeReconcile(
  reconcile: SessionAcpIdentityReconcile | undefined,
): SessionAcpIdentityReconcile | undefined {
  if (!reconcile) {
    return undefined;
  }
  const lastReason = normalizeText(reconcile.lastReason);
  const lastAttemptAt = normalizeTimestamp(reconcile.lastAttemptAt);
  const firstFailedAt = normalizeTimestamp(reconcile.firstFailedAt);
  const abandonedAt = normalizeTimestamp(reconcile.abandonedAt);
  const attempts = normalizeTimestamp(reconcile.attempts);
  if (!lastReason || lastAttemptAt === undefined || attempts === undefined) {
    return undefined;
  }
  return {
    attempts: Math.max(0, Math.floor(attempts)),
    lastReason,
    lastAttemptAt,
    firstFailedAt: firstFailedAt ?? lastAttemptAt,
    ...(abandonedAt === undefined ? {} : { abandonedAt }),
  };
}

function normalizeIdentity(identity: SessionAcpIdentity | undefined): SessionAcpIdentity | undefined {
  if (!identity) {
    return undefined;
  }
  const state = normalizeIdentityState(identity.state);
  const source = normalizeIdentitySource(identity.source);
  const acpxRecordId = normalizeText(identity.acpxRecordId);
  const acpxSessionId = normalizeText(identity.acpxSessionId);
  const agentSessionId = normalizeText(identity.agentSessionId);
  const lastUpdatedAt = normalizeTimestamp(identity.lastUpdatedAt);
  const reconcile = normalizeReconcile(identity.reconcile);
  const hasAnyId = Boolean(acpxRecordId || acpxSessionId || agentSessionId);
  if (!state && !source && !hasAnyId && lastUpdatedAt === undefined && !reconcile) {
    return undefined;
  }
  const resolved = Boolean(acpxSessionId || agentSessionId);
  const normalizedState = state ?? (resolved ? "resolved" : "pending");
  return {
    state: normalizedState,
    ...(acpxRecordId ? { acpxRecordId } : {}),
    ...(acpxSessionId ? { acpxSessionId } : {}),
    ...(agentSessionId ? { agentSessionId } : {}),
    source: source ?? "status",
    lastUpdatedAt: lastUpdatedAt ?? Date.now(),
    // A resolved identity carries no reconcile bookkeeping: the sweep is done
    // with it, so the record is dropped rather than left to age.
    ...(reconcile && normalizedState !== "resolved" ? { reconcile } : {}),
  };
}

export function resolveSessionIdentityFromMeta(meta: SessionAcpMeta | undefined): SessionAcpIdentity | undefined {
  if (!meta) {
    return undefined;
  }
  return normalizeIdentity(meta.identity);
}

export function identityHasStableSessionId(identity: SessionAcpIdentity | undefined): boolean {
  return Boolean(identity?.acpxSessionId || identity?.agentSessionId);
}

export function resolveRuntimeResumeSessionId(identity: SessionAcpIdentity | undefined): string | undefined {
  if (!identity) {
    return undefined;
  }
  return normalizeText(identity.acpxSessionId) ?? normalizeText(identity.agentSessionId);
}

export function isSessionIdentityPending(identity: SessionAcpIdentity | undefined): boolean {
  if (!identity) {
    return true;
  }
  return identity.state === "pending";
}

export function identityEquals(left: SessionAcpIdentity | undefined, right: SessionAcpIdentity | undefined): boolean {
  const a = normalizeIdentity(left);
  const b = normalizeIdentity(right);
  if (!a && !b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return (
    a.state === b.state &&
    a.acpxRecordId === b.acpxRecordId &&
    a.acpxSessionId === b.acpxSessionId &&
    a.agentSessionId === b.agentSessionId &&
    a.source === b.source
  );
}

export function mergeSessionIdentity(params: {
  current: SessionAcpIdentity | undefined;
  incoming: SessionAcpIdentity | undefined;
  now: number;
}): SessionAcpIdentity | undefined {
  const current = normalizeIdentity(params.current);
  const incoming = normalizeIdentity(params.incoming);
  if (!current) {
    if (!incoming) {
      return undefined;
    }
    return { ...incoming, lastUpdatedAt: params.now };
  }
  if (!incoming) {
    return current;
  }

  const currentResolved = current.state === "resolved";
  const incomingResolved = incoming.state === "resolved";
  const allowIncomingValue = !currentResolved || incomingResolved;
  const nextRecordId = allowIncomingValue && incoming.acpxRecordId ? incoming.acpxRecordId : current.acpxRecordId;
  const nextAcpxSessionId =
    allowIncomingValue && incoming.acpxSessionId ? incoming.acpxSessionId : current.acpxSessionId;
  const nextAgentSessionId =
    allowIncomingValue && incoming.agentSessionId ? incoming.agentSessionId : current.agentSessionId;

  const nextResolved = Boolean(nextAcpxSessionId || nextAgentSessionId);
  const nextState: SessionAcpIdentity["state"] = nextResolved
    ? "resolved"
    : currentResolved
      ? "resolved"
      : incoming.state;
  const nextSource = allowIncomingValue ? incoming.source : current.source;
  const next: SessionAcpIdentity = {
    state: nextState,
    ...(nextRecordId ? { acpxRecordId: nextRecordId } : {}),
    ...(nextAcpxSessionId ? { acpxSessionId: nextAcpxSessionId } : {}),
    ...(nextAgentSessionId ? { agentSessionId: nextAgentSessionId } : {}),
    source: nextSource,
    lastUpdatedAt: params.now,
    // Startup-sweep bookkeeping survives a merge that leaves the identity
    // pending and is dropped the moment it resolves.
    ...(nextState !== "resolved" && current.reconcile ? { reconcile: current.reconcile } : {}),
  };
  return next;
}

export function resolveSessionIdentityReconcile(
  identity: SessionAcpIdentity | undefined,
): SessionAcpIdentityReconcile | undefined {
  return normalizeIdentity(identity)?.reconcile;
}

/**
 * Attach startup-sweep bookkeeping to a pending identity, synthesising the
 * identity when the session has none at all (legacy metadata). The state is
 * left `pending` on purpose: only the startup sweep reads the record, so every
 * other consumer -- rendering, dispatch -- behaves exactly as before.
 */
export function applySessionIdentityReconcile(params: {
  identity: SessionAcpIdentity | undefined;
  reconcile: SessionAcpIdentityReconcile;
  now: number;
}): SessionAcpIdentity {
  const current = normalizeIdentity(params.identity);
  return {
    state: "pending",
    ...(current?.acpxRecordId ? { acpxRecordId: current.acpxRecordId } : {}),
    ...(current?.acpxSessionId ? { acpxSessionId: current.acpxSessionId } : {}),
    ...(current?.agentSessionId ? { agentSessionId: current.agentSessionId } : {}),
    source: current?.source ?? "status",
    lastUpdatedAt: current?.lastUpdatedAt ?? params.now,
    reconcile: params.reconcile,
  };
}

export function createIdentityFromEnsure(params: {
  handle: AcpRuntimeHandle;
  now: number;
}): SessionAcpIdentity | undefined {
  const acpxRecordId = normalizeText((params.handle as { acpxRecordId?: unknown }).acpxRecordId);
  const acpxSessionId = normalizeText(params.handle.backendSessionId);
  const agentSessionId = normalizeText(params.handle.agentSessionId);
  if (!acpxRecordId && !acpxSessionId && !agentSessionId) {
    return undefined;
  }
  return {
    state: "pending",
    ...(acpxRecordId ? { acpxRecordId } : {}),
    ...(acpxSessionId ? { acpxSessionId } : {}),
    ...(agentSessionId ? { agentSessionId } : {}),
    source: "ensure",
    lastUpdatedAt: params.now,
  };
}

export function createIdentityFromStatus(params: {
  status: AcpRuntimeStatus | undefined;
  now: number;
}): SessionAcpIdentity | undefined {
  if (!params.status) {
    return undefined;
  }
  const details = params.status.details;
  const acpxRecordId =
    normalizeText((params.status as { acpxRecordId?: unknown }).acpxRecordId) ?? normalizeText(details?.acpxRecordId);
  const acpxSessionId =
    normalizeText(params.status.backendSessionId) ??
    normalizeText(details?.backendSessionId) ??
    normalizeText(details?.acpxSessionId);
  const agentSessionId = normalizeText(params.status.agentSessionId) ?? normalizeText(details?.agentSessionId);
  if (!acpxRecordId && !acpxSessionId && !agentSessionId) {
    return undefined;
  }
  const resolved = Boolean(acpxSessionId || agentSessionId);
  return {
    state: resolved ? "resolved" : "pending",
    ...(acpxRecordId ? { acpxRecordId } : {}),
    ...(acpxSessionId ? { acpxSessionId } : {}),
    ...(agentSessionId ? { agentSessionId } : {}),
    source: "status",
    lastUpdatedAt: params.now,
  };
}

export function resolveRuntimeHandleIdentifiersFromIdentity(identity: SessionAcpIdentity | undefined): {
  backendSessionId?: string;
  agentSessionId?: string;
} {
  if (!identity) {
    return {};
  }
  return {
    ...(identity.acpxSessionId ? { backendSessionId: identity.acpxSessionId } : {}),
    ...(identity.agentSessionId ? { agentSessionId: identity.agentSessionId } : {}),
  };
}
