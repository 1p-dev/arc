import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { isWithin } from "../../canon/paths.js";
import { resolvePathViaExistingAncestorSync } from "../../infra/boundary-path.js";
import { getOrchestrationDb as getDb } from "../../player-one-db/orchestration-store.js";
import { isMessageOrigin, type MessageOrigin } from "../../sessions/message-origin.js";
import { DEFAULT_FLOW_SHAPE, type FlowShape } from "../lib/types.js";
import { newId } from "../store/runs.js";
import type { AcceptanceSmokeResult } from "./acceptance.js";
import { type FlowArtifactSpec, normaliseRuntimeAgents } from "./artifact-spec.js";

// Artifact cleanup is its own module beside this one (artifact-cleanup.ts):
// same rows, but it deletes directories. It lived in the plugin for two series
// because the module it deletes them with did; both are here now, so the five
// helpers it needs are ordinary sibling exports again and are OFF THE SEAM --
// no plugin module has any business with them.

export type FlowBuildStatus = "built" | "failed";

export interface FlowBuild {
  id: string;
  workspaceId: string;
  flowName: string;
  flowPath: string;
  /**
   * One durable execution authority for automatic starts. A flow may belong
   * to several Projects, so event-time membership inference is ambiguous.
   */
  executionProjectId: string | null;
  /** v6: the canonical shape of this build, propagated to its runs. */
  shape: FlowShape;
  /** v6: content hash of the flowdown-runtime vendored into the flow at build
   *  time (null for pre-vendoring builds). Pins + identifies the runtime. */
  runtimeVersion: string | null;
  sourceHash: string | null;
  artifact: FlowArtifactSpec;
  compileReport?: unknown;
  /** Compact evidence from every acceptance case run for this build. */
  acceptance: AcceptanceSmokeResult | null;
  specHashes: Record<string, string>;
  status: FlowBuildStatus;
  createdAt: string;
  acceptedAt: string | null;
  /** Monotonic per-flow authority order. Wall-clock acceptedAt is evidence time only. */
  acceptedRevision: number | null;
  artifactAvailable: boolean;
  cleanedAt: string | null;
  /**
   * When a later accepted build for the same flow replaced this one, and which.
   * Authority still comes from `acceptedRevision` ordering -- these record that
   * decision so a single row can be read on its own (#613). Null on the live
   * accepted build and on every never-accepted row.
   */
  supersededAt: string | null;
  supersededBy: string | null;
  /**
   * When the flow this build belongs to was deleted (`flowdown.deleteFlow`).
   * A retired build is history: past runs keep pointing at it, but no lookup
   * that starts a run returns it, so a deleted flow cannot be started by name.
   */
  retiredAt: string | null;
  /**
   * The origin of the turn that built this flow, as the runtime recorded it (`maker-origin.ts`); null when none was
   * recorded. Only the operator's makes the flow's runs inside.
   */
  makerOrigin?: MessageOrigin | null;
  /**
   * JSON Schema for the direct-invocation input (from manifest.entryPoint.inputSchema).
   * Present when the source FLOW.md declared a `## Entry Point` section.
   * Used by flow_runs_start to validate `input` before spawning the artifact.
   */
  entryPointInputSchema?: Record<string, unknown> | null;
}

export interface CreateFlowBuildParams {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  /** Project authority sealed onto this build for automatic trigger starts. */
  executionProjectId?: string | null;
  /** v6 shape; defaults to state-machine (the compiled-artifact shape). */
  shape?: FlowShape;
  /** v6: runtime content hash recorded after vendoring the runtime into the flow. */
  runtimeVersion?: string | null;
  sourceHash?: string | null;
  sourceText?: string;
  /** Server-captured source hash which must still match at the DB write boundary. */
  expectedSourceHash?: string;
  artifact: FlowArtifactSpec;
  compileReport?: unknown;
  acceptance?: AcceptanceSmokeResult | null;
  specHashes?: Record<string, string>;
  status?: FlowBuildStatus;
  acceptedAt?: string | null;
  /** Internal/import-only override. Normal accepted builds allocate this server-side. */
  acceptedRevision?: number | null;
  /** Optional: populated from the build's manifest.entryPoint.inputSchema. */
  entryPointInputSchema?: Record<string, unknown> | null;
  /** The building turn's origin, from the runtime's admission only (`maker-origin.ts`); never from a caller's params. */
  makerOrigin?: MessageOrigin | null;
}

export interface ListFlowBuildsParams {
  workspaceId?: string;
  flowName?: string;
  status?: FlowBuildStatus;
  limit?: number;
  offset?: number;
  artifactAvailable?: boolean;
}

function sql(value: unknown): SQLInputValue {
  return (value === undefined ? null : value) as SQLInputValue;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function rowToFlowBuild(row: Record<string, unknown>): FlowBuild {
  return {
    id: row.id as string,
    workspaceId: row.workspaceId as string,
    flowName: row.flowName as string,
    flowPath: row.flowPath as string,
    executionProjectId: (row.executionProjectId as string) ?? null,
    shape: ((row.shape as string) || DEFAULT_FLOW_SHAPE) as FlowShape,
    runtimeVersion: (row.runtimeVersion as string) ?? null,
    sourceHash: (row.sourceHash as string) ?? null,
    artifact: JSON.parse((row.artifact as string) || "{}") as FlowArtifactSpec,
    compileReport: row.compileReport ? JSON.parse(row.compileReport as string) : undefined,
    acceptance: parseAcceptance(row.acceptance),
    specHashes: JSON.parse((row.specHashes as string) || "{}") as Record<string, string>,
    status: row.status as FlowBuildStatus,
    createdAt: row.createdAt as string,
    acceptedAt: (row.acceptedAt as string) ?? null,
    acceptedRevision: row.acceptedRevision == null ? null : Number(row.acceptedRevision),
    artifactAvailable: row.artifactAvailable == null ? true : Number(row.artifactAvailable) !== 0,
    cleanedAt: (row.cleanedAt as string) ?? null,
    supersededAt: (row.supersededAt as string) ?? null,
    supersededBy: (row.supersededBy as string) ?? null,
    retiredAt: (row.retiredAt as string) ?? null,
    entryPointInputSchema: parseEntryPointSchema(row.entryPointInputSchema),
    makerOrigin: isMessageOrigin(row.makerOrigin) ? row.makerOrigin : null,
  };
}

function parseEntryPointSchema(value: unknown): Record<string, unknown> | null {
  if (value == null || typeof value !== "string" || value.trim() === "") {
    return null;
  }
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseAcceptance(value: unknown): AcceptanceSmokeResult | null {
  if (value == null || typeof value !== "string" || value.trim() === "") {
    return null;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return isPlainObject(parsed) ? (parsed as unknown as AcceptanceSmokeResult) : null;
  } catch {
    return null;
  }
}

export function createFlowBuild(params: CreateFlowBuildParams): FlowBuild {
  const artifact = normaliseArtifact(params.artifact);
  const createdAt = nowIso();
  const status = params.status ?? "built";
  const db = getDb();
  const onDiskSourceHash = computeFlowSourceHash(params.flowPath);
  if (params.expectedSourceHash && onDiskSourceHash !== params.expectedSourceHash) {
    throw new Error(
      "Flowdown source changed during acceptance. Re-run operator pre-flight and compile the current source.",
    );
  }
  const acceptedRevision =
    status === "built"
      ? (normaliseAcceptedRevision(params.acceptedRevision) ??
        nextAcceptedRevision(db, params.workspaceId, params.flowName))
      : null;
  const build: FlowBuild = {
    id: `flow_build_${newId()}`,
    workspaceId: requiredString(params.workspaceId, "workspaceId"),
    flowName: requiredString(params.flowName, "flowName"),
    // Stored at its real location, not as the caller spelled it. A build row
    // outlives the route: the Workspace it came from may be registered through
    // a symlink, and a chart mountPath change or a re-homed install can change
    // which route the resolver hands out. The row is written once and read for
    // years, so it records the file rather than the route of the day. Reads
    // compare through the canon API either way.
    flowPath: resolvePathViaExistingAncestorSync(requiredString(params.flowPath, "flowPath")),
    executionProjectId: params.executionProjectId?.trim() || null,
    shape: params.shape ?? DEFAULT_FLOW_SHAPE,
    runtimeVersion: params.runtimeVersion ?? null,
    // Store the hash of the ON-DISK FLOW.md at build time. The trigger registry
    // (subscriptionsFromLatestAcceptedBuild) keeps a build's triggers only while
    // build.sourceHash === computeFlowSourceHash(flowPath) — i.e. the on-disk bytes.
    // If we instead store sha256(sourceText) (the compiler's possibly CRLF/whitespace
    // -normalised source) or a manifest-supplied hash, a perfectly good fresh build
    // silently shows NO triggers in flowdown.triggers.list (the bug the e2e harnesses
    // worked around by switching to flow.runs.start). Prefer the on-disk hash; fall
    // back to the supplied hash / sourceText only when the file can't be read.
    sourceHash:
      onDiskSourceHash ?? params.sourceHash ?? computeFlowSourceHash(params.flowPath, params.sourceText) ?? null,
    artifact,
    compileReport: params.compileReport,
    acceptance: params.acceptance ?? null,
    specHashes: normaliseSpecHashes(params.specHashes),
    status,
    createdAt,
    acceptedAt: params.acceptedAt === undefined ? (status === "built" ? createdAt : null) : params.acceptedAt,
    acceptedRevision,
    artifactAvailable: true,
    cleanedAt: null,
    supersededAt: null,
    supersededBy: null,
    retiredAt: null,
    entryPointInputSchema: params.entryPointInputSchema ?? null,
    makerOrigin: isMessageOrigin(params.makerOrigin) ? params.makerOrigin : null,
  };

  db.prepare(
    `INSERT INTO flow_builds (
      id, workspaceId, flowName, flowPath, executionProjectId, shape, runtimeVersion, sourceHash,
      artifact, compileReport, acceptance, specHashes, status, createdAt,
      acceptedAt, acceptedRevision, artifactAvailable, cleanedAt, supersededAt,
      supersededBy, entryPointInputSchema, makerOrigin
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sql(build.id),
    sql(build.workspaceId),
    sql(build.flowName),
    sql(build.flowPath),
    sql(build.executionProjectId),
    sql(build.shape),
    sql(build.runtimeVersion),
    sql(build.sourceHash),
    JSON.stringify(build.artifact),
    build.compileReport === undefined ? null : JSON.stringify(build.compileReport),
    build.acceptance === null ? null : JSON.stringify(build.acceptance),
    JSON.stringify(build.specHashes),
    sql(build.status),
    sql(build.createdAt),
    sql(build.acceptedAt),
    sql(build.acceptedRevision),
    build.artifactAvailable ? 1 : 0,
    sql(build.cleanedAt),
    sql(build.supersededAt),
    sql(build.supersededBy),
    build.entryPointInputSchema ? JSON.stringify(build.entryPointInputSchema) : null,
    sql(build.makerOrigin),
  );

  // #613: record what the ordering already decided. A newly accepted build makes
  // every older accepted build for the same flow no longer the live one, and
  // until now that was legible only by comparing revisions across rows -- so an
  // accepted row read on its own looked current when it was not. Strictly-lower
  // revisions only, so restoring a backup out of order cannot mark a newer build
  // superseded by an older one, and `supersededAt IS NULL` keeps the first
  // superseder recorded rather than the most recent.
  if (build.acceptedRevision != null) {
    db.prepare(
      `UPDATE flow_builds
          SET supersededAt = ?, supersededBy = ?
        WHERE workspaceId = ? AND flowName = ? AND id != ?
          AND acceptedAt IS NOT NULL
          AND supersededAt IS NULL
          AND COALESCE(acceptedRevision, 0) < ?`,
    ).run(
      sql(build.createdAt),
      sql(build.id),
      sql(build.workspaceId),
      sql(build.flowName),
      sql(build.id),
      build.acceptedRevision,
    );
  }

  return build;
}

export function getFlowBuild(buildId: string): FlowBuild | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM flow_builds WHERE id = ?").get(buildId) as Record<string, unknown> | undefined;
  return row ? rowToFlowBuild(row) : null;
}

export function getLatestSuccessfulFlowBuild(params: { workspaceId: string; flowName: string }): FlowBuild | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT * FROM flow_builds
       WHERE workspaceId = ? AND flowName = ? AND status = 'built' AND retiredAt IS NULL
       ORDER BY COALESCE(acceptedRevision, 0) DESC, createdAt DESC, id DESC
       LIMIT 1`,
    )
    .get(params.workspaceId, params.flowName) as Record<string, unknown> | undefined;
  return row ? rowToFlowBuild(row) : null;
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
  if (params.artifactAvailable !== undefined) {
    clauses.push("artifactAvailable = ?");
    args.push(params.artifactAvailable ? 1 : 0);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 500);
  const offset = Math.max(params.offset ?? 0, 0);
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT * FROM flow_builds ${where} ORDER BY COALESCE(acceptedRevision, 0) DESC, createdAt DESC, id DESC LIMIT ${limit} OFFSET ${offset}`,
    )
    .all(...args) as Record<string, unknown>[];
  return rows.map(rowToFlowBuild);
}

/** Retire every build of a deleted flow; returns how many were retired. */
export function retireFlowBuilds(params: { workspaceId: string; flowName: string }, retiredAt = nowIso()): number {
  const db = getDb();
  const result = db
    .prepare("UPDATE flow_builds SET retiredAt = ? WHERE workspaceId = ? AND flowName = ? AND retiredAt IS NULL")
    .run(retiredAt, params.workspaceId, params.flowName);
  return Number(result.changes ?? 0);
}

/**
 * True when the flow has only retired builds: it was deleted, so a start by
 * name is refused as `flow_deleted` rather than as "never compiled".
 */
export function isDeletedFlow(params: { workspaceId: string; flowName: string }): boolean {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT
         SUM(CASE WHEN retiredAt IS NULL THEN 1 ELSE 0 END) AS live,
         SUM(CASE WHEN retiredAt IS NOT NULL THEN 1 ELSE 0 END) AS retired
       FROM flow_builds WHERE workspaceId = ? AND flowName = ?`,
    )
    .get(params.workspaceId, params.flowName) as { live: number | null; retired: number | null } | undefined;
  return Number(row?.retired ?? 0) > 0 && Number(row?.live ?? 0) === 0;
}

export function markFlowBuildArtifactCleaned(buildId: string, cleanedAt = nowIso()): void {
  const db = getDb();
  db.prepare("UPDATE flow_builds SET artifactAvailable = 0, cleanedAt = ? WHERE id = ?").run(cleanedAt, buildId);
}

export function computeFlowSourceHash(flowPath: string, sourceText?: string): string | null {
  if (typeof sourceText === "string") {
    return sha256(sourceText);
  }
  const resolved = nodePath.resolve(flowPath);
  if (!nodeFs.existsSync(resolved) || !nodeFs.statSync(resolved).isFile()) {
    return null;
  }
  return sha256(nodeFs.readFileSync(resolved, "utf8"));
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normaliseSpecHashes(value: unknown): Record<string, string> {
  if (value == null) {
    return {};
  }
  if (!isPlainObject(value)) {
    throw new Error("specHashes must be an object of string values");
  }
  const out: Record<string, string> = {};
  for (const [key, hash] of Object.entries(value)) {
    if (typeof hash !== "string") {
      throw new Error("specHashes must be an object of string values");
    }
    out[key] = hash;
  }
  return out;
}

function normaliseAcceptedRevision(value: unknown): number | null {
  if (value == null) {
    return null;
  }
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new Error("acceptedRevision must be a positive integer");
  }
  return Number(value);
}

function nextAcceptedRevision(db: ReturnType<typeof getDb>, workspaceId: string, flowName: string): number {
  const row = db
    .prepare(
      `SELECT MAX(acceptedRevision) AS revision
       FROM flow_builds
      WHERE workspaceId = ? AND flowName = ? AND status = 'built'`,
    )
    .get(workspaceId, flowName) as { revision?: number | null } | undefined;
  const previous = row?.revision ?? 0;
  if (!Number.isSafeInteger(previous) || previous < 0 || previous >= Number.MAX_SAFE_INTEGER) {
    throw new Error("Cannot allocate the next accepted flow build revision.");
  }
  return previous + 1;
}

function normaliseArtifact(value: FlowArtifactSpec | undefined): FlowArtifactSpec {
  if (!value || typeof value !== "object") {
    throw new Error("artifact is required");
  }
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
  if (value.integrityHash != null && !/^[a-f0-9]{64}$/u.test(value.integrityHash)) {
    throw new Error("artifact.integrityHash must be a SHA-256 digest");
  }
  if (value.integrityVersion != null && value.integrityVersion !== 2) {
    throw new Error("artifact.integrityVersion must be 2");
  }
  if (
    value.executableFiles != null &&
    (!Array.isArray(value.executableFiles) || value.executableFiles.some((entry) => typeof entry !== "string"))
  ) {
    throw new Error("artifact.executableFiles must be an array of strings");
  }
  if (value.integrityVersion === 2 && !Array.isArray(value.executableFiles)) {
    throw new Error("artifact.executableFiles is required for integrity version 2");
  }
  return {
    command,
    args,
    cwd: value.cwd,
    env: value.env,
    integrityHash: value.integrityHash,
    integrityVersion: value.integrityVersion,
    executableFiles: value.executableFiles,
    runtimeAgents: normaliseRuntimeAgents(value.runtimeAgents),
  };
}

export function flowBuildArtifactDirectory(build: FlowBuild): string | null {
  if (typeof build.artifact.cwd === "string" && build.artifact.cwd.trim()) {
    return nodePath.resolve(build.artifact.cwd);
  }
  const executableArg = (build.artifact.args ?? []).find((arg) => /\.(?:mjs|cjs|js)$/i.test(arg));
  if (!executableArg || !nodePath.isAbsolute(executableArg)) {
    return null;
  }
  return nodePath.dirname(executableArg);
}

export function findExpiredOrphanCompileDirs(params: {
  buildsRoot: string;
  now: Date;
  olderThanMs: number;
  knownArtifactDirs: Set<string>;
}): string[] {
  if (!nodeFs.existsSync(params.buildsRoot) || !nodeFs.statSync(params.buildsRoot).isDirectory()) {
    return [];
  }
  const dirs: string[] = [];
  for (const entry of nodeFs.readdirSync(params.buildsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || (!entry.name.startsWith("flow_compile_") && !entry.name.startsWith("flow_build_"))) {
      continue;
    }
    const dir = nodePath.resolve(params.buildsRoot, entry.name);
    if (!isPathInside(params.buildsRoot, dir)) {
      continue;
    }
    if (params.knownArtifactDirs.has(dir)) {
      continue;
    }
    const statePath = nodePath.join(dir, "compile-state.json");
    const state = readCompileStateIfPresent(statePath);
    if (state?.status === "running") {
      continue;
    }
    const time = state?.updatedAt ? Date.parse(state.updatedAt) : nodeFs.statSync(dir).mtimeMs;
    if (!Number.isFinite(time) || params.now.getTime() - time < params.olderThanMs) {
      continue;
    }
    dirs.push(dir);
  }
  return dirs;
}

function readCompileStateIfPresent(statePath: string): { status?: string; updatedAt?: string } | null {
  if (!nodeFs.existsSync(statePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(nodeFs.readFileSync(statePath, "utf8")) as unknown;
    return isPlainObject(parsed)
      ? {
          status: typeof parsed.status === "string" ? parsed.status : undefined,
          updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : undefined,
        }
      : null;
  } catch {
    return null;
  }
}

/**
 * Through the canon API: `artifact-cleanup.ts` passes the builds root
 * (`statePath("flowdown-builds")`, resolver-derived) against a directory
 * resolved from a PERSISTED build record's `artifact.cwd`. Raw, a mismatch
 * marked the build "artifact_directory_outside_builds_root" and its directory
 * was never reclaimed.
 */
export function isPathInside(parent: string, child: string): boolean {
  return isWithin(parent, child);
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
