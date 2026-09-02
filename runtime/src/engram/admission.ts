import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";
import { isEngramAgentId } from "./runtime-policy.js";

export const ENGRAM_ADMISSION_REQUIRED_ERROR = "engram_coordinator_admission_required";

type AdmissionKind = "launch" | "health" | "continuation";

type AdmissionClaim = {
  kind: AdmissionKind;
  queueId: string;
  sessionKey: string;
  leaseOwner: string;
  expiresAt: number;
  idempotencyKey?: string;
  db: DatabaseSync;
  now: () => number;
  state: "fresh" | "reserved";
};

type ExecutionAdmission = {
  kind: AdmissionKind;
  queueId: string;
  sessionKey: string;
};

type QueueAdmissionRow = {
  id: string;
  status: string;
  session_key: string | null;
  lease_owner: string | null;
  lease_expires_at: number | null;
  health_check_deadline: number | null;
};

const claims = new WeakMap<object, AdmissionClaim>();
const executionAdmission = new AsyncLocalStorage<ExecutionAdmission>();

function required(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${label}_required`);
  return trimmed;
}

function createOpaqueCapability(claim: AdmissionClaim): object {
  const capability = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(capability, "toJSON", {
    value: () => {
      throw new Error("engram_admission_is_not_serializable");
    },
  });
  Object.freeze(capability);
  claims.set(capability, claim);
  return capability;
}

function readQueueRow(claim: AdmissionClaim): QueueAdmissionRow | null {
  return (
    (claim.db
      .prepare(
        `SELECT id, status, session_key, lease_owner, lease_expires_at, health_check_deadline
           FROM engram_queue
          WHERE id = ?`,
      )
      .get(claim.queueId) as QueueAdmissionRow | undefined) ?? null
  );
}

function assertClaimState(claim: AdmissionClaim): void {
  const row = readQueueRow(claim);
  const now = claim.now();
  if (
    !row ||
    row.session_key !== claim.sessionKey ||
    row.lease_owner !== claim.leaseOwner ||
    row.lease_expires_at === null ||
    row.lease_expires_at <= now ||
    claim.expiresAt <= now
  ) {
    throw new Error("engram_admission_prepared_run_not_active");
  }
  if (claim.kind === "launch") {
    if (row.status !== "launching" && row.status !== "running") {
      throw new Error("engram_admission_prepared_run_not_active");
    }
    return;
  }
  if (claim.kind === "health") {
    if (
      row.status !== "running" ||
      row.health_check_deadline === null ||
      row.health_check_deadline !== claim.expiresAt
    ) {
      throw new Error("engram_admission_health_check_not_active");
    }
    return;
  }
  if (row.status !== "running") {
    throw new Error("engram_admission_continuation_not_active");
  }
}

function requireClaim(params: { capability?: object; sessionKey: string }): AdmissionClaim {
  const capability = params.capability;
  if (!capability || typeof capability !== "object") {
    throw new Error(ENGRAM_ADMISSION_REQUIRED_ERROR);
  }
  const claim = claims.get(capability);
  if (!claim || claim.sessionKey !== params.sessionKey) {
    throw new Error(ENGRAM_ADMISSION_REQUIRED_ERROR);
  }
  assertClaimState(claim);
  return claim;
}

export function createEngramLaunchAdmission(
  params: {
    queueId: string;
    sessionKey: string;
    leaseOwner: string;
    expiresAt: number;
    now?: () => number;
  },
  db: DatabaseSync,
): object {
  return createOpaqueCapability({
    kind: "launch",
    queueId: required(params.queueId, "queue_id"),
    sessionKey: required(params.sessionKey, "session_key"),
    leaseOwner: required(params.leaseOwner, "lease_owner"),
    expiresAt: params.expiresAt,
    db,
    now: params.now ?? Date.now,
    state: "fresh",
  });
}

export function createEngramHealthAdmission(
  params: {
    queueId: string;
    sessionKey: string;
    leaseOwner: string;
    healthCheckDeadline: number;
    idempotencyKey: string;
    now?: () => number;
  },
  db: DatabaseSync,
): object {
  return createOpaqueCapability({
    kind: "health",
    queueId: required(params.queueId, "queue_id"),
    sessionKey: required(params.sessionKey, "session_key"),
    leaseOwner: required(params.leaseOwner, "lease_owner"),
    expiresAt: params.healthCheckDeadline,
    idempotencyKey: required(params.idempotencyKey, "idempotency_key"),
    db,
    now: params.now ?? Date.now,
    state: "fresh",
  });
}

export function createEngramContinuationAdmission(
  params: {
    queueId: string;
    sessionKey: string;
    leaseOwner: string;
    expiresAt: number;
    idempotencyKey: string;
    now?: () => number;
  },
  db: DatabaseSync,
): object {
  return createOpaqueCapability({
    kind: "continuation",
    queueId: required(params.queueId, "queue_id"),
    sessionKey: required(params.sessionKey, "session_key"),
    leaseOwner: required(params.leaseOwner, "lease_owner"),
    expiresAt: params.expiresAt,
    idempotencyKey: required(params.idempotencyKey, "idempotency_key"),
    db,
    now: params.now ?? Date.now,
    state: "fresh",
  });
}

export function preflightEngramRunAdmission(params: {
  agentId: string | undefined;
  sessionKey: string;
  capability?: object;
}): void {
  if (!isEngramAgentId(params.agentId)) {
    if (params.capability !== undefined) {
      throw new Error("engram_admission_target_mismatch");
    }
    return;
  }
  requireClaim(params);
}

export function reserveEngramHealthAdmission(params: {
  agentId: string | undefined;
  sessionKey: string;
  idempotencyKey: string;
  capability?: object;
}): void {
  if (!isEngramAgentId(params.agentId)) {
    return;
  }
  const claim = requireClaim(params);
  if (
    claim.kind !== "health" ||
    claim.state !== "fresh" ||
    claim.idempotencyKey !== params.idempotencyKey
  ) {
    throw new Error(ENGRAM_ADMISSION_REQUIRED_ERROR);
  }
  claim.state = "reserved";
}

export function reserveEngramSessionInputAdmission(params: {
  agentId: string | undefined;
  sessionKey: string;
  idempotencyKey: string;
  capability?: object;
}): void {
  if (!isEngramAgentId(params.agentId)) {
    return;
  }
  const claim = requireClaim(params);
  if (
    (claim.kind !== "health" && claim.kind !== "continuation") ||
    claim.state !== "fresh" ||
    claim.idempotencyKey !== params.idempotencyKey
  ) {
    throw new Error(ENGRAM_ADMISSION_REQUIRED_ERROR);
  }
  claim.state = "reserved";
}

export function releaseReservedEngramHealthAdmission(capability: object | undefined): void {
  if (!capability) {
    return;
  }
  const claim = claims.get(capability);
  if (claim?.kind === "health" && claim.state === "reserved") {
    claims.delete(capability);
  }
}

export function releaseReservedEngramSessionInputAdmission(capability: object | undefined): void {
  if (!capability) {
    return;
  }
  const claim = claims.get(capability);
  if ((claim?.kind === "health" || claim?.kind === "continuation") && claim.state === "reserved") {
    claims.delete(capability);
  }
}

export async function withEngramRunAdmission<T>(
  params: {
    agentId: string | undefined;
    sessionKey: string | undefined;
    capability?: object;
  },
  run: () => Promise<T>,
): Promise<T> {
  if (!isEngramAgentId(params.agentId)) {
    if (params.capability !== undefined) {
      throw new Error("engram_admission_target_mismatch");
    }
    return await run();
  }
  const sessionKey = required(params.sessionKey ?? "", "session_key");
  const claim = requireClaim({ capability: params.capability, sessionKey });
  const expectedState = claim.kind === "launch" ? "fresh" : "reserved";
  if (claim.state !== expectedState) {
    throw new Error(ENGRAM_ADMISSION_REQUIRED_ERROR);
  }
  claims.delete(params.capability!);
  return await executionAdmission.run(
    { kind: claim.kind, queueId: claim.queueId, sessionKey: claim.sessionKey },
    run,
  );
}

export function assertEngramExecutionAdmission(params: {
  agentId: string | undefined;
  sessionKey: string | undefined;
}): void {
  if (!isEngramAgentId(params.agentId)) return;
  const active = executionAdmission.getStore();
  if (!active || !params.sessionKey || active.sessionKey !== params.sessionKey) {
    throw new Error(ENGRAM_ADMISSION_REQUIRED_ERROR);
  }
}
