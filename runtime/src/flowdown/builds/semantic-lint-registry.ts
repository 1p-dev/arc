import { randomUUID } from "node:crypto";
import path from "node:path";
import { getOrchestrationDb as getDb } from "../../player-one-db/orchestration-store.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import type { LintResult } from "../lib/types.js";

export type FlowdownSemanticLintStatus = "pending" | "pass" | "fail" | "incomplete";

export type FlowdownSemanticLintRecord = {
  id: string;
  sourceHash: string;
  reviewHash: string;
  flowPath: string;
  workspaceId: string;
  status: FlowdownSemanticLintStatus;
  results: LintResult[];
  error: string | null;
  createdAt: number;
  completedAt: number | null;
};

export type CurrentFlowdownSemanticLint =
  | FlowdownSemanticLintRecord
  | {
      status: "missing" | "stale";
      id: null;
      sourceHash: string;
      reviewHash: string;
      flowPath: string;
      workspaceId: string;
      results: [];
      error: string | null;
      createdAt: null;
      completedAt: null;
    };

function invalidStoredPassResult(result: LintResult): boolean {
  if (result.rule === "Z1") {
    return result.status === "error" || result.status === "warning";
  }
  return result.status === "error" || result.status === "skip";
}

export function startFlowdownSemanticLint(input: {
  sourceHash: string;
  reviewHash: string;
  flowPath: string;
  workspaceId: string;
  now?: number;
}): FlowdownSemanticLintRecord {
  const record: FlowdownSemanticLintRecord = {
    id: randomUUID(),
    sourceHash: input.sourceHash.toLowerCase(),
    reviewHash: input.reviewHash.toLowerCase(),
    flowPath: path.resolve(input.flowPath),
    workspaceId: input.workspaceId.trim(),
    status: "pending",
    results: [],
    error: null,
    createdAt: input.now ?? Date.now(),
    completedAt: null,
  };
  getDb()
    .prepare(
      `INSERT INTO flow_semantic_lint_results (
       id, sourceHash, reviewHash, flowPath, workspaceId, status, results, error, createdAt, completedAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      record.id,
      record.sourceHash,
      record.reviewHash,
      record.flowPath,
      record.workspaceId,
      record.status,
      JSON.stringify(record.results),
      record.error,
      record.createdAt,
      record.completedAt,
    );
  return record;
}

export function completeFlowdownSemanticLint(input: {
  id: string;
  status: Exclude<FlowdownSemanticLintStatus, "pending">;
  results?: LintResult[];
  error?: string | null;
  now?: number;
}): void {
  const results = input.results ?? [];
  const status =
    input.status === "pass" && (results.length === 0 || results.some(invalidStoredPassResult))
      ? "incomplete"
      : input.status;
  getDb()
    .prepare(
      `UPDATE flow_semantic_lint_results
        SET status = ?, results = ?, error = ?, completedAt = ?
      WHERE id = ? AND status = 'pending'`,
    )
    .run(status, JSON.stringify(results), input.error ?? null, input.now ?? Date.now(), input.id);
}

export function inspectCurrentFlowdownSemanticLint(input: {
  sourceHash: string;
  reviewHash: string;
  flowPath: string;
  workspaceId: string;
}): CurrentFlowdownSemanticLint {
  const flowPath = path.resolve(input.flowPath);
  const workspaceId = input.workspaceId.trim();
  const exact = getDb()
    .prepare(
      `SELECT id, sourceHash, reviewHash, flowPath, workspaceId, status, results, error, createdAt, completedAt
       FROM flow_semantic_lint_results
      WHERE sourceHash = ? AND reviewHash = ? AND flowPath = ? AND workspaceId = ?
      ORDER BY createdAt DESC
      LIMIT 1`,
    )
    .get(input.sourceHash.toLowerCase(), input.reviewHash.toLowerCase(), flowPath, workspaceId) as
    | Record<string, unknown>
    | undefined;
  if (exact) {
    return storedRecord(exact);
  }

  const previous = getDb()
    .prepare(
      `SELECT id
       FROM flow_semantic_lint_results
      WHERE flowPath = ? AND workspaceId = ?
      ORDER BY createdAt DESC
      LIMIT 1`,
    )
    .get(flowPath, workspaceId) as Record<string, unknown> | undefined;
  return {
    status: previous ? "stale" : "missing",
    id: null,
    sourceHash: input.sourceHash.toLowerCase(),
    reviewHash: input.reviewHash.toLowerCase(),
    flowPath,
    workspaceId,
    results: [],
    error: previous ? "The source or review changed after semantic lint completed." : null,
    createdAt: null,
    completedAt: null,
  };
}

function storedRecord(row: Record<string, unknown>): FlowdownSemanticLintRecord {
  let results: LintResult[] = [];
  let resultsValid = false;
  try {
    const parsed = JSON.parse(textFromUnknown(row.results ?? "[]"));
    if (Array.isArray(parsed)) {
      results = parsed as LintResult[];
      resultsValid = true;
    }
  } catch {
    // A damaged result is incomplete, never a pass.
  }
  const storedStatus = String(row.status);
  let status: FlowdownSemanticLintStatus =
    storedStatus === "pending" || storedStatus === "pass" || storedStatus === "fail" ? storedStatus : "incomplete";
  if (status === "pass" && (!resultsValid || results.length === 0 || results.some(invalidStoredPassResult))) {
    status = "incomplete";
  }
  return {
    id: String(row.id),
    sourceHash: String(row.sourceHash),
    reviewHash: String(row.reviewHash),
    flowPath: String(row.flowPath),
    workspaceId: String(row.workspaceId),
    status,
    results,
    error: row.error == null ? null : textFromUnknown(row.error),
    createdAt: Number(row.createdAt),
    completedAt: row.completedAt == null ? null : Number(row.completedAt),
  };
}
