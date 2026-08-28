import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { getDb } from "openclaw/plugin-sdk/easy-orchestration-db";
import { newId } from "./flowRegistry.js";
import { DEFAULT_FLOW_SHAPE, type FlowShape } from "../../flowdown/lib/types.js";
import type { FlowArtifactSpec } from "./flowArtifactRunner.js";
import type { AcceptanceSmokeResult } from "./runtime/flowBuildAcceptance.js";
import { removeFlowBuildArtifactDirectory } from "./flowBuildArtifacts.js";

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
}

export interface ListFlowBuildsParams {
  workspaceId?: string;
  flowName?: string;
  status?: FlowBuildStatus;
  limit?: number;
  offset?: number;
  artifactAvailable?: boolean;
}

export interface CleanupFlowBuildArtifactsParams {
  buildsRoot: string;
  now?: Date;
  failedOlderThanMs?: number;
  unreferencedOlderThanMs?: number;
  keepLatestPerFlow?: number;
  dryRun?: boolean;
}

export interface CleanupFlowBuildArtifactsResult {
  cleaned: Array<{
    buildId: string;
    workspaceId: string;
    flowName: string;
    artifactDir: string;
    reason: "failed_expired" | "unreferenced_expired";
  }>;
  orphanCompileDirsCleaned: string[];
  skipped: Array<{
    buildId: string;
    reason: string;
  }>;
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
    entryPointInputSchema: parseEntryPointSchema(row.entryPointInputSchema),
  };
}

function parseEntryPointSchema(value: unknown): Record<string, unknown> | null {
  if (value == null || typeof value !== "string" || value.trim() === "") return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseAcceptance(value: unknown): AcceptanceSmokeResult | null {
  if (value == null || typeof value !== "string" || value.trim() === "") return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return isPlainObject(parsed) ? parsed as unknown as AcceptanceSmokeResult : null;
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
  const acceptedRevision = status === "built"
    ? normaliseAcceptedRevision(params.acceptedRevision) ?? nextAcceptedRevision(db, params.workspaceId, params.flowName)
    : null;
  const build: FlowBuild = {
    id: `flow_build_${newId()}`,
    workspaceId: requiredString(params.workspaceId, "workspaceId"),
    flowName: requiredString(params.flowName, "flowName"),
    flowPath: requiredString(params.flowPath, "flowPath"),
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
    sourceHash: onDiskSourceHash
      ?? params.sourceHash
      ?? computeFlowSourceHash(params.flowPath, params.sourceText)
      ?? null,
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
    entryPointInputSchema: params.entryPointInputSchema ?? null,
  };

  db.prepare(
    `INSERT INTO flow_builds (
      id, workspaceId, flowName, flowPath, executionProjectId, shape, runtimeVersion, sourceHash,
      artifact, compileReport, acceptance, specHashes, status, createdAt,
      acceptedAt, acceptedRevision, artifactAvailable, cleanedAt, supersededAt,
      supersededBy, entryPointInputSchema
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
       ORDER BY COALESCE(acceptedRevision, 0) DESC, createdAt DESC, id DESC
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
  if (params.artifactAvailable !== undefined) {
    clauses.push("artifactAvailable = ?");
    args.push(params.artifactAvailable ? 1 : 0);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 500);
  const offset = Math.max(params.offset ?? 0, 0);
  const db = getDb();
  const rows = db
    .prepare(`SELECT * FROM flow_builds ${where} ORDER BY COALESCE(acceptedRevision, 0) DESC, createdAt DESC, id DESC LIMIT ${limit} OFFSET ${offset}`)
    .all(...args) as Record<string, unknown>[];
  return rows.map(rowToBuild);
}

export function cleanupFlowBuildArtifacts(params: CleanupFlowBuildArtifactsParams): CleanupFlowBuildArtifactsResult {
  const now = params.now ?? new Date();
  const failedOlderThanMs = params.failedOlderThanMs ?? 14 * 24 * 60 * 60 * 1000;
  const unreferencedOlderThanMs = params.unreferencedOlderThanMs ?? 90 * 24 * 60 * 60 * 1000;
  const keepLatestPerFlow = Math.max(1, params.keepLatestPerFlow ?? 10);
  const buildsRoot = nodePath.resolve(params.buildsRoot);
  const db = getDb();
  const allBuilds = (db
    .prepare(
      `SELECT * FROM flow_builds
       ORDER BY workspaceId, flowName, COALESCE(acceptedRevision, 0) DESC, createdAt DESC, id DESC`,
    )
    .all() as Record<string, unknown>[])
    .map(rowToBuild);
  const builds = allBuilds.filter((build) => build.artifactAvailable);
  const knownArtifactDirs = new Set(
    allBuilds
      .map(getArtifactDirectory)
      .filter((dir): dir is string => typeof dir === "string"),
  );

  const referenced = new Set(
    (db
      .prepare("SELECT DISTINCT buildId FROM flow_runs WHERE buildId IS NOT NULL AND buildId != ''")
      .all() as Array<{ buildId: string }>)
      .map((row) => row.buildId),
  );

  const retainedByFlow = new Map<string, Set<string>>();
  for (const build of builds.filter((build) => build.status === "built")) {
    const key = `${build.workspaceId}\u0000${build.flowName}`;
    let retained = retainedByFlow.get(key);
    if (!retained) {
      retained = new Set<string>();
      retainedByFlow.set(key, retained);
    }
    if (retained.size < keepLatestPerFlow) retained.add(build.id);
  }

  const result: CleanupFlowBuildArtifactsResult = { cleaned: [], orphanCompileDirsCleaned: [], skipped: [] };
  for (const build of builds) {
    if (referenced.has(build.id)) {
      result.skipped.push({ buildId: build.id, reason: "referenced_by_run" });
      continue;
    }
    const retained = retainedByFlow.get(`${build.workspaceId}\u0000${build.flowName}`);
    if (build.status === "built" && retained?.has(build.id)) {
      result.skipped.push({ buildId: build.id, reason: "retained_latest_build" });
      continue;
    }

    const ageMs = now.getTime() - Date.parse(build.acceptedAt ?? build.createdAt);
    const reason = build.status === "failed" ? "failed_expired" : "unreferenced_expired";
    const threshold = build.status === "failed" ? failedOlderThanMs : unreferencedOlderThanMs;
    if (!Number.isFinite(ageMs) || ageMs < threshold) {
      result.skipped.push({ buildId: build.id, reason: "not_old_enough" });
      continue;
    }

    const artifactDir = getArtifactDirectory(build);
    if (!artifactDir) {
      result.skipped.push({ buildId: build.id, reason: "artifact_directory_unknown" });
      continue;
    }
    if (!isPathInside(buildsRoot, artifactDir)) {
      result.skipped.push({ buildId: build.id, reason: "artifact_directory_outside_builds_root" });
      continue;
    }

    if (!params.dryRun) {
      removeFlowBuildArtifactDirectory(artifactDir);
      markFlowBuildArtifactCleaned(build.id, now.toISOString());
    }
    result.cleaned.push({
      buildId: build.id,
      workspaceId: build.workspaceId,
      flowName: build.flowName,
      artifactDir,
      reason,
    });
  }

  for (const orphanDir of findExpiredOrphanCompileDirs({
    buildsRoot,
    now,
    olderThanMs: failedOlderThanMs,
    knownArtifactDirs,
  })) {
    if (!params.dryRun) {
      removeFlowBuildArtifactDirectory(orphanDir);
    }
    result.orphanCompileDirsCleaned.push(orphanDir);
  }

  return result;
}

export function markFlowBuildArtifactCleaned(buildId: string, cleanedAt = nowIso()): void {
  const db = getDb();
  db.prepare("UPDATE flow_builds SET artifactAvailable = 0, cleanedAt = ? WHERE id = ?").run(cleanedAt, buildId);
}

export function computeFlowSourceHash(flowPath: string, sourceText?: string): string | null {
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

function normaliseAcceptedRevision(value: unknown): number | null {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new Error("acceptedRevision must be a positive integer");
  }
  return Number(value);
}

function nextAcceptedRevision(
  db: ReturnType<typeof getDb>,
  workspaceId: string,
  flowName: string,
): number {
  const row = db.prepare(
    `SELECT MAX(acceptedRevision) AS revision
       FROM flow_builds
      WHERE workspaceId = ? AND flowName = ? AND status = 'built'`,
  ).get(workspaceId, flowName) as { revision?: number | null } | undefined;
  const previous = Number(row?.revision ?? 0);
  if (!Number.isSafeInteger(previous) || previous < 0 || previous >= Number.MAX_SAFE_INTEGER) {
    throw new Error("Cannot allocate the next accepted flow build revision.");
  }
  return previous + 1;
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
  if (value.integrityHash != null && !/^[a-f0-9]{64}$/u.test(value.integrityHash)) {
    throw new Error("artifact.integrityHash must be a SHA-256 digest");
  }
  if (value.integrityVersion != null && value.integrityVersion !== 2) {
    throw new Error("artifact.integrityVersion must be 2");
  }
  if (
    value.executableFiles != null
    && (!Array.isArray(value.executableFiles)
      || value.executableFiles.some((entry) => typeof entry !== "string"))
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
  };
}

function getArtifactDirectory(build: FlowBuild): string | null {
  if (typeof build.artifact.cwd === "string" && build.artifact.cwd.trim()) {
    return nodePath.resolve(build.artifact.cwd);
  }
  const executableArg = (build.artifact.args ?? []).find((arg) => /\.(?:mjs|cjs|js)$/i.test(arg));
  if (!executableArg || !nodePath.isAbsolute(executableArg)) return null;
  return nodePath.dirname(executableArg);
}

function findExpiredOrphanCompileDirs(params: {
  buildsRoot: string;
  now: Date;
  olderThanMs: number;
  knownArtifactDirs: Set<string>;
}): string[] {
  if (!nodeFs.existsSync(params.buildsRoot) || !nodeFs.statSync(params.buildsRoot).isDirectory()) return [];
  const dirs: string[] = [];
  for (const entry of nodeFs.readdirSync(params.buildsRoot, { withFileTypes: true })) {
    if (
      !entry.isDirectory()
      || (!entry.name.startsWith("flow_compile_") && !entry.name.startsWith("flow_build_"))
    ) continue;
    const dir = nodePath.resolve(params.buildsRoot, entry.name);
    if (!isPathInside(params.buildsRoot, dir)) continue;
    if (params.knownArtifactDirs.has(dir)) continue;
    const statePath = nodePath.join(dir, "compile-state.json");
    const state = readCompileStateIfPresent(statePath);
    if (state?.status === "running") continue;
    const time = state?.updatedAt ? Date.parse(state.updatedAt) : nodeFs.statSync(dir).mtimeMs;
    if (!Number.isFinite(time) || params.now.getTime() - time < params.olderThanMs) continue;
    dirs.push(dir);
  }
  return dirs;
}

function readCompileStateIfPresent(statePath: string): { status?: string; updatedAt?: string } | null {
  if (!nodeFs.existsSync(statePath)) return null;
  try {
    const parsed = JSON.parse(nodeFs.readFileSync(statePath, "utf8")) as unknown;
    return isPlainObject(parsed) ? {
      status: typeof parsed.status === "string" ? parsed.status : undefined,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : undefined,
    } : null;
  } catch {
    return null;
  }
}

function isPathInside(parent: string, child: string): boolean {
  const relative = nodePath.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !nodePath.isAbsolute(relative));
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
