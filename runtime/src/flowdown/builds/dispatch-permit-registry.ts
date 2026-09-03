import { randomBytes } from "node:crypto";
import path from "node:path";
import { getOrchestrationDb as getDb } from "../../easy-db/orchestration-store.js";
import type { FlowdownJobDispatchPermit, FlowdownPrebuildReadinessRecord } from "../../orchestration/types.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { verifyFlowdownJobDispatchPermit, type FlowdownOperatorPreflight } from "./operator-preflight.js";

type StoredFlowdownDispatchPermit = FlowdownJobDispatchPermit & {
  flowPath: string;
  workspaceId: string;
  issuedAt: number;
  consumedAt: number | null;
  consumedByJobId: string | null;
};

export const FLOWDOWN_DISPATCH_JOB_CREATE_MAX_AGE_MS = 30 * 60_000;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;

export type IssuedFlowdownDispatchVerification =
  | { ok: true; permit: FlowdownJobDispatchPermit }
  | {
      ok: false;
      reason:
        | "dispatch_permit_required"
        | "dispatch_permit_stale"
        | "dispatch_permit_not_issued"
        | "dispatch_permit_expired"
        | "dispatch_permit_consumed";
      message: string;
    };

export function issueFlowdownJobDispatchPermit(input: {
  sourceHash: string;
  reviewHash: string;
  capabilityReportDigest: string;
  externalIngress: boolean;
  readinessReportId: string | null;
  flowPath: string;
  workspaceId: string;
}): FlowdownJobDispatchPermit {
  const permit: FlowdownJobDispatchPermit = {
    version: 1,
    sourceHash: input.sourceHash.toLowerCase(),
    reviewHash: input.reviewHash.toLowerCase(),
    capabilityReportDigest: input.capabilityReportDigest.toLowerCase(),
    capabilitiesReady: true,
    externalIngress: input.externalIngress,
    readinessReportId: input.readinessReportId?.toLowerCase() ?? null,
    token: randomBytes(32).toString("hex"), // secret-scan-ok: short-lived server admission nonce.
  };
  getDb()
    .prepare(
      `INSERT INTO flow_dispatch_permits (
       token, sourceHash, reviewHash, capabilityReportDigest, externalIngress,
       readinessReportId, flowPath, workspaceId, issuedAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      permit.token,
      permit.sourceHash,
      permit.reviewHash,
      permit.capabilityReportDigest,
      permit.externalIngress ? 1 : 0,
      permit.readinessReportId,
      path.resolve(input.flowPath),
      input.workspaceId,
      Date.now(),
    );
  return permit;
}

export function verifyIssuedFlowdownJobDispatchPermit(input: {
  permit: FlowdownJobDispatchPermit | undefined;
  current: FlowdownOperatorPreflight;
  readiness: FlowdownPrebuildReadinessRecord | undefined;
  externalIngress: boolean;
  readinessRequired: boolean;
  flowPath: string;
  workspaceId: string;
  allowConsumedByJobId?: string;
  now?: number;
}): IssuedFlowdownDispatchVerification {
  const structural = verifyFlowdownJobDispatchPermit(
    input.permit,
    input.current,
    input.readiness,
    input.externalIngress,
    input.readinessRequired,
  );
  if (!structural.ok) {
    return structural;
  }

  const stored = getStoredFlowdownDispatchPermit(structural.permit.token);
  if (!stored) {
    return {
      ok: false,
      reason: "dispatch_permit_not_issued",
      message: "The Flowdown dispatch permit was not issued by flowdown_check_capabilities on this instance.",
    };
  }
  const alreadyConsumedByAllowedJob =
    stored.consumedAt !== null && stored.consumedByJobId === input.allowConsumedByJobId;
  if (stored.consumedAt !== null && !alreadyConsumedByAllowedJob) {
    return {
      ok: false,
      reason: "dispatch_permit_consumed",
      message:
        "The Flowdown dispatch permit has already created a job. Re-run the final capability check for another job.",
    };
  }
  const now = input.now ?? Date.now();
  const age = now - stored.issuedAt;
  if (!alreadyConsumedByAllowedJob && (age > FLOWDOWN_DISPATCH_JOB_CREATE_MAX_AGE_MS || age < -MAX_FUTURE_SKEW_MS)) {
    return {
      ok: false,
      reason: "dispatch_permit_expired",
      message:
        "The Flowdown dispatch permit is no longer current. Re-run the final capability check in the build chat.",
    };
  }
  if (
    stored.sourceHash !== structural.permit.sourceHash ||
    stored.reviewHash !== structural.permit.reviewHash ||
    stored.capabilityReportDigest !== structural.permit.capabilityReportDigest ||
    stored.externalIngress !== structural.permit.externalIngress ||
    stored.readinessReportId !== structural.permit.readinessReportId ||
    canonicalPath(stored.flowPath) !== canonicalPath(input.flowPath) ||
    normaliseId(stored.workspaceId) !== normaliseId(input.workspaceId)
  ) {
    return {
      ok: false,
      reason: "dispatch_permit_stale",
      message: "The issued Flowdown dispatch permit belongs to a different source, review, ingress, path or Workspace.",
    };
  }
  return { ok: true, permit: structural.permit };
}

export function consumeIssuedFlowdownJobDispatchPermit(input: {
  token: string;
  jobId: string;
  persistJob: () => void;
  now?: number;
}): IssuedFlowdownDispatchVerification | { ok: true } {
  const now = input.now ?? Date.now();
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = db
      .prepare(
        `UPDATE flow_dispatch_permits
          SET consumedAt = ?, consumedByJobId = ?
        WHERE token = ?
          AND consumedAt IS NULL
          AND issuedAt >= ?
          AND issuedAt <= ?`,
      )
      .run(now, input.jobId, input.token, now - FLOWDOWN_DISPATCH_JOB_CREATE_MAX_AGE_MS, now + MAX_FUTURE_SKEW_MS);
    if (Number(result.changes ?? 0) !== 1) {
      const stored = getStoredFlowdownDispatchPermit(input.token);
      if (stored?.consumedByJobId !== input.jobId) {
        db.exec("ROLLBACK");
        return dispatchConsumptionFailure(input.token);
      }
    }

    input.persistJob();
    db.exec("COMMIT");
    return { ok: true };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the original persistence failure.
    }
    throw error;
  }
}

function dispatchConsumptionFailure(token: string): Exclude<IssuedFlowdownDispatchVerification, { ok: true }> {
  const stored = getStoredFlowdownDispatchPermit(token);
  if (!stored) {
    return {
      ok: false,
      reason: "dispatch_permit_not_issued",
      message: "The Flowdown dispatch permit was not issued on this instance.",
    };
  }
  if (stored.consumedAt !== null) {
    return {
      ok: false,
      reason: "dispatch_permit_consumed",
      message: "The Flowdown dispatch permit has already created a job.",
    };
  }
  return {
    ok: false,
    reason: "dispatch_permit_expired",
    message: "The Flowdown dispatch permit is no longer current.",
  };
}

function getStoredFlowdownDispatchPermit(token: string): StoredFlowdownDispatchPermit | null {
  const row = getDb()
    .prepare(
      `SELECT token, sourceHash, reviewHash, capabilityReportDigest, externalIngress,
            readinessReportId, flowPath, workspaceId, issuedAt, consumedAt, consumedByJobId
       FROM flow_dispatch_permits
      WHERE token = ?`,
    )
    .get(token) as Record<string, unknown> | undefined;
  if (!row) {
    return null;
  }
  return {
    version: 1,
    token: String(row.token), // secret-scan-ok: reads an admission nonce from the private registry.
    sourceHash: String(row.sourceHash),
    reviewHash: String(row.reviewHash),
    capabilityReportDigest: String(row.capabilityReportDigest),
    capabilitiesReady: true,
    externalIngress: row.externalIngress === 1 || row.externalIngress === true,
    readinessReportId: row.readinessReportId == null ? null : textFromUnknown(row.readinessReportId),
    flowPath: String(row.flowPath),
    workspaceId: String(row.workspaceId),
    issuedAt: Number(row.issuedAt),
    consumedAt: row.consumedAt == null ? null : Number(row.consumedAt),
    consumedByJobId: row.consumedByJobId == null ? null : textFromUnknown(row.consumedByJobId),
  };
}

function canonicalPath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function normaliseId(value: string): string {
  return value.trim().toLowerCase();
}
