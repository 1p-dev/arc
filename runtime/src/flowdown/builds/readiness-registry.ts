import { createHash } from "node:crypto";
import path from "node:path";
import { isSamePath } from "../../canon/paths.js";
import { getOrchestrationDb as getDb } from "../../player-one-db/orchestration-store.js";
import type { FlowdownPrebuildReadinessRecord } from "../../orchestration/types.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { verifyFlowdownPrebuildReadinessRecord } from "./operator-preflight.js";

export const FLOWDOWN_READINESS_JOB_CREATE_MAX_AGE_MS = 2 * 60 * 60_000;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;

export type IssuedFlowReadinessReport = FlowdownPrebuildReadinessRecord & {
  phase: "prebuild" | "activation";
  readyForActivation: boolean;
  buildId: string | null;
  flowPath: string;
  workspaceId: string;
  issuedAt: number;
};

type FlowReadinessReportToIssue = Omit<IssuedFlowReadinessReport, "issuedAt" | "readyForActivation" | "buildId"> & {
  readyForActivation?: boolean;
  buildId?: string | null;
};

export type IssuedReadinessVerification =
  | { ok: true; readiness: FlowdownPrebuildReadinessRecord }
  | {
      ok: false;
      reason:
        | "readiness_required"
        | "readiness_not_ready"
        | "readiness_not_issued"
        | "readiness_stale"
        | "readiness_expired";
      message: string;
    };

export type IssuedActivationReadinessVerification =
  | { ok: true; readiness: IssuedFlowReadinessReport }
  | {
      ok: false;
      reason:
        | "activation_readiness_required"
        | "activation_readiness_not_ready"
        | "activation_readiness_not_issued"
        | "activation_readiness_stale"
        | "activation_readiness_expired";
      message: string;
    };

export function saveIssuedFlowReadinessReport(report: FlowReadinessReportToIssue): void {
  const issuedAt = Date.now();
  getDb()
    .prepare(
      `INSERT INTO flow_readiness_reports (
       reportId, phase, readyForBuild, readyForActivation, buildId, sourceHash,
       ingressDigest, flowPath, workspaceId, generatedAt, issuedAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(reportId) DO NOTHING`,
    )
    .run(
      report.reportId.toLowerCase(),
      report.phase,
      report.readyForBuild ? 1 : 0,
      report.readyForActivation ? 1 : 0,
      report.buildId ?? null,
      report.sourceHash,
      report.ingressContractDigest,
      path.resolve(report.flowPath),
      report.workspaceId,
      report.generatedAt,
      issuedAt,
    );
  const stored = getIssuedFlowReadinessReport(report.reportId);
  if (
    !stored ||
    stored.phase !== report.phase ||
    stored.readyForBuild !== report.readyForBuild ||
    stored.readyForActivation !== (report.readyForActivation ?? false) ||
    stored.buildId !== (report.buildId ?? null) ||
    stored.sourceHash !== report.sourceHash ||
    stored.ingressContractDigest !== report.ingressContractDigest ||
    !isSamePath(stored.flowPath, report.flowPath) ||
    normaliseId(stored.workspaceId) !== normaliseId(report.workspaceId) ||
    stored.generatedAt !== report.generatedAt
  ) {
    throw new Error("flow_readiness_report_id_collision");
  }
}

/**
 * The id is derived once, at issue, and every later read is BY id, so its input
 * never crosses two spellings of one path and `canonicalPath` stays the plain
 * lexical normalisation it has always been. Resolving it through the
 * filesystem here would only invalidate every report already in flight.
 * Matching an issued report against a path resolved now is a different
 * question, and the comparisons above ask it through the canon API.
 */
export function deriveIssuedFlowReadinessReportId(input: {
  reportDigest: string;
  sourceHash: string;
  ingressContractDigest: string;
  flowPath: string;
  workspaceId: string;
  generatedAt: string;
  buildId?: string;
}): string {
  return createHash("sha256")
    .update(
      `flowdown-readiness-issuance:v1\0${input.reportDigest}\0${input.sourceHash}\0${input.ingressContractDigest}\0${canonicalPath(input.flowPath)}\0${normaliseId(input.workspaceId)}\0${input.generatedAt}\0${input.buildId ?? ""}`,
    )
    .digest("hex");
}

export function getIssuedFlowReadinessReport(reportId: string): IssuedFlowReadinessReport | null {
  const row = getDb()
    .prepare(
      `SELECT reportId, phase, readyForBuild, readyForActivation, buildId, sourceHash,
            ingressDigest, flowPath, workspaceId, generatedAt, issuedAt
       FROM flow_readiness_reports
      WHERE reportId = ?`,
    )
    .get(reportId) as Record<string, unknown> | undefined;
  if (!row) {
    return null;
  }
  return {
    version: 1,
    reportId: String(row.reportId),
    phase: String(row.phase) as IssuedFlowReadinessReport["phase"],
    readyForBuild: row.readyForBuild === 1 || row.readyForBuild === true,
    readyForActivation: row.readyForActivation === 1 || row.readyForActivation === true,
    buildId: typeof row.buildId === "string" && row.buildId ? row.buildId : null,
    sourceHash: String(row.sourceHash),
    ingressContractDigest: textFromUnknown(row.ingressDigest ?? ""),
    flowPath: String(row.flowPath),
    workspaceId: String(row.workspaceId),
    generatedAt: String(row.generatedAt),
    issuedAt: Number(row.issuedAt),
  };
}

export function verifyIssuedFlowReadinessReport(input: {
  readiness: FlowdownPrebuildReadinessRecord | undefined;
  sourceHash: string;
  flowPath: string;
  workspaceId: string;
  ingressContractDigest: string;
  requireFresh: boolean;
  now?: number;
}): IssuedReadinessVerification {
  const structural = verifyFlowdownPrebuildReadinessRecord(input.readiness, input.sourceHash);
  if (!structural.ok) {
    return {
      ok: false,
      reason: structural.reason,
      message: structural.message,
    };
  }
  const issued = getIssuedFlowReadinessReport(structural.readiness.reportId);
  if (!issued) {
    return {
      ok: false,
      reason: "readiness_not_issued",
      message: "The readiness report id was not issued by flowdown_check_readiness on this instance.",
    };
  }
  if (!issued.readyForBuild || issued.phase !== "prebuild") {
    return {
      ok: false,
      reason: "readiness_not_ready",
      message: "The issued readiness report is not a ready prebuild result.",
    };
  }
  if (
    issued.sourceHash !== input.sourceHash ||
    issued.ingressContractDigest !== input.ingressContractDigest ||
    !isSamePath(issued.flowPath, input.flowPath) ||
    normaliseId(issued.workspaceId) !== normaliseId(input.workspaceId) ||
    issued.generatedAt !== structural.readiness.generatedAt
  ) {
    return {
      ok: false,
      reason: "readiness_stale",
      message: "The issued readiness report does not match this source, ingress contract, path or Workspace.",
    };
  }
  if (input.requireFresh) {
    const now = input.now ?? Date.now();
    const age = now - issued.issuedAt;
    if (age > FLOWDOWN_READINESS_JOB_CREATE_MAX_AGE_MS || age < -MAX_FUTURE_SKEW_MS) {
      return {
        ok: false,
        reason: "readiness_expired",
        message: "The issued readiness report is too old for a new compile job. Re-run it in the build chat.",
      };
    }
  }
  return { ok: true, readiness: structural.readiness };
}

export function verifyIssuedFlowActivationReadinessReport(input: {
  reportId: unknown;
  sourceHash: string;
  buildId: string;
  flowPath: string;
  workspaceId: string;
  ingressContractDigest: string;
  requireFresh: boolean;
  now?: number;
}): IssuedActivationReadinessVerification {
  if (typeof input.reportId !== "string" || !input.reportId.trim()) {
    return {
      ok: false,
      reason: "activation_readiness_required",
      message: "External ingress stays disabled until flowdown_check_readiness phase=activation issues a ready report.",
    };
  }
  const issued = getIssuedFlowReadinessReport(input.reportId.trim().toLowerCase());
  if (!issued) {
    return {
      ok: false,
      reason: "activation_readiness_not_issued",
      message: "The activation readiness report id was not issued by flowdown_check_readiness on this instance.",
    };
  }
  if (issued.phase !== "activation" || !issued.readyForActivation || !issued.buildId) {
    return {
      ok: false,
      reason: "activation_readiness_not_ready",
      message: "The issued report is not a ready activation result bound to an accepted build.",
    };
  }
  if (
    issued.sourceHash !== input.sourceHash ||
    issued.buildId !== input.buildId ||
    issued.ingressContractDigest !== input.ingressContractDigest ||
    !isSamePath(issued.flowPath, input.flowPath) ||
    normaliseId(issued.workspaceId) !== normaliseId(input.workspaceId)
  ) {
    return {
      ok: false,
      reason: "activation_readiness_stale",
      message:
        "The issued activation report does not match this source, accepted build, ingress contract, path or Workspace.",
    };
  }
  if (input.requireFresh) {
    const now = input.now ?? Date.now();
    const age = now - issued.issuedAt;
    if (age > FLOWDOWN_READINESS_JOB_CREATE_MAX_AGE_MS || age < -MAX_FUTURE_SKEW_MS) {
      return {
        ok: false,
        reason: "activation_readiness_expired",
        message: "The issued activation report has expired. Re-run activation readiness.",
      };
    }
  }
  return { ok: true, readiness: issued };
}

function canonicalPath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function normaliseId(value: string): string {
  return value.trim().toLowerCase();
}
