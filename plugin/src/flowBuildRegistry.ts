import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { getDb } from "./db.js";
import { newId } from "./flowRegistry.js";
import type { FlowArtifactSpec } from "./flowArtifactRunner.js";

export type FlowBuildStatus = "built" | "failed";

export interface FlowBuild {
  id: string;
  workspaceId: string;
  flowName: string;
  flowPath: string;
  sourceHash: string | null;
  artifact: FlowArtifactSpec;
  compileReport?: unknown;
  specHashes: Record<string, string>;
  status: FlowBuildStatus;
  createdAt: string;
}

export interface CreateFlowBuildParams {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  sourceText?: string;
  artifact: FlowArtifactSpec;
  compileReport?: unknown;
  specHashes?: Record<string, string>;
  status?: FlowBuildStatus;
}

export interface ListFlowBuildsParams {
  workspaceId?: string;
  flowName?: string;
  status?: FlowBuildStatus;
  limit?: number;
  offset?: number;
}

function sql(value: unknown): SQLInputValue {
  return (value === undefined ? null : value) as SQLInputValue;
}

function nowIso(): string {
  return new Date().toISOString();
}

function rowToBuild(row: Record<string, unknown>): FlowBuild {
  return {
    id: row.id as string,
    workspaceId: row.workspaceId as string,
    flowName: row.flowName as string,
    flowPath: row.flowPath as string,
    sourceHash: (row.sourceHash as string) ?? null,
    artifact: JSON.parse((row.artifact as string) || "{}") as FlowArtifactSpec,
    compileReport: row.compileReport ? JSON.parse(row.compileReport as string) : undefined,
    specHashes: JSON.parse((row.specHashes as string) || "{}") as Record<string, string>,
    status: row.status as FlowBuildStatus,
    createdAt: row.createdAt as string,
  };
}

export function createFlowBuild(params: CreateFlowBuildParams): FlowBuild {
  const artifact = normaliseArtifact(params.artifact);
  const build: FlowBuild = {
    id: `flow_build_${newId()}`,
    workspaceId: requiredString(params.workspaceId, "workspaceId"),
    flowName: requiredString(params.flowName, "flowName"),
    flowPath: requiredString(params.flowPath, "flowPath"),
    sourceHash: computeSourceHash(params.flowPath, params.sourceText),
    artifact,
    compileReport: params.compileReport,
    specHashes: normaliseSpecHashes(params.specHashes),
    status: params.status ?? "built",
    createdAt: nowIso(),
  };

  const db = getDb();
  db.prepare(
    `INSERT INTO flow_builds (
      id, workspaceId, flowName, flowPath, sourceHash,
      artifact, compileReport, specHashes, status, createdAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sql(build.id),
    sql(build.workspaceId),
    sql(build.flowName),
    sql(build.flowPath),
    sql(build.sourceHash),
    JSON.stringify(build.artifact),
    build.compileReport === undefined ? null : JSON.stringify(build.compileReport),
    JSON.stringify(build.specHashes),
    sql(build.status),
    sql(build.createdAt),
  );

  return build;
}

export function getFlowBuild(buildId: string): FlowBuild | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM flow_builds WHERE id = ?")
    .get(buildId) as Record<string, unknown> | undefined;
  return row ? rowToBuild(row) : null;
}

export function getLatestSuccessfulFlowBuild(params: {
  workspaceId: string;
  flowName: string;
}): FlowBuild | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT * FROM flow_builds
       WHERE workspaceId = ? AND flowName = ? AND status = 'built'
       ORDER BY createdAt DESC, id DESC
       LIMIT 1`,
    )
    .get(params.workspaceId, params.flowName) as Record<string, unknown> | undefined;
  return row ? rowToBuild(row) : null;
}

export function listFlowBuilds(params: ListFlowBuildsParams = {}): FlowBuild[] {
  const clauses: string[] = [];
  const args: SQLInputValue[] = [];
  if (params.workspaceId) {
    clauses.push("workspaceId = ?");
    args.push(params.workspaceId);
  }
  if (params.flowName) {
    clauses.push("flowName = ?");
    args.push(params.flowName);
  }
  if (params.status) {
    clauses.push("status = ?");
    args.push(params.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 500);
  const offset = Math.max(params.offset ?? 0, 0);
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM flow_builds ${where} ORDER BY createdAt DESC, id DESC LIMIT ${limit} OFFSET ${offset}`)
    .all(...args) as Record<string, unknown>[];
  return rows.map(rowToBuild);
}

function computeSourceHash(flowPath: string, sourceText?: string): string | null {
  if (typeof sourceText === "string") return sha256(sourceText);
  const resolved = nodePath.resolve(flowPath);
  if (!nodeFs.existsSync(resolved) || !nodeFs.statSync(resolved).isFile()) return null;
  return sha256(nodeFs.readFileSync(resolved, "utf8"));
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normaliseSpecHashes(value: unknown): Record<string, string> {
  if (value == null) return {};
  if (!isPlainObject(value)) throw new Error("specHashes must be an object of string values");
  const out: Record<string, string> = {};
  for (const [key, hash] of Object.entries(value)) {
    if (typeof hash !== "string") throw new Error("specHashes must be an object of string values");
    out[key] = hash;
  }
  return out;
}

function normaliseArtifact(value: FlowArtifactSpec | undefined): FlowArtifactSpec {
  if (!value || typeof value !== "object") throw new Error("artifact is required");
  const command = requiredString(value.command, "artifact.command");
  const args = value.args == null ? [] : value.args;
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
    throw new Error("artifact.args must be an array of strings");
  }
  if (value.cwd != null && typeof value.cwd !== "string") {
    throw new Error("artifact.cwd must be a string");
  }
  if (value.env != null && (!isPlainObject(value.env) || Object.values(value.env).some((v) => typeof v !== "string"))) {
    throw new Error("artifact.env must be an object of string values");
  }
  return {
    command,
    args,
    cwd: value.cwd,
    env: value.env,
  };
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
