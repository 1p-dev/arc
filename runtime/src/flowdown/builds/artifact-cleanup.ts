/**
 * Sweeping build artifact directories off disk: expired failed builds,
 * long-unreferenced ones, and orphaned compile directories.
 *
 * Split out of the build registry because it is a different responsibility
 * with a different dependency. The registry is rows; this reads the same rows
 * to decide what to delete and then touches the FILESYSTEM through
 * `removeFlowBuildArtifactDirectory`. That one edge is what kept it in the
 * plugin for two series while the artifact module was still plugin code: a
 * runtime registry could not import it. The artifact module moved in series
 * 17i and this followed it home in the same commit, which is why the six
 * helpers the registry had to export for it are private again.
 */

import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { getOrchestrationDb as getDb } from "../../easy-db/orchestration-store.js";
import { removeFlowBuildArtifactDirectory } from "./artifacts.js";
import {
  findExpiredOrphanCompileDirs,
  flowBuildArtifactDirectory,
  isPathInside,
  markFlowBuildArtifactCleaned,
  nowIso,
  rowToFlowBuild,
} from "./registry.js";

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

export function cleanupFlowBuildArtifacts(
  params: CleanupFlowBuildArtifactsParams,
): CleanupFlowBuildArtifactsResult {
  const now = params.now ?? new Date();
  const failedOlderThanMs = params.failedOlderThanMs ?? 14 * 24 * 60 * 60 * 1000;
  const unreferencedOlderThanMs = params.unreferencedOlderThanMs ?? 90 * 24 * 60 * 60 * 1000;
  const keepLatestPerFlow = Math.max(1, params.keepLatestPerFlow ?? 10);
  const buildsRoot = nodePath.resolve(params.buildsRoot);
  const db = getDb();
  const allBuilds = (
    db
      .prepare(
        `SELECT * FROM flow_builds
       ORDER BY workspaceId, flowName, COALESCE(acceptedRevision, 0) DESC, createdAt DESC, id DESC`,
      )
      .all() as Record<string, unknown>[]
  ).map(rowToFlowBuild);
  const builds = allBuilds.filter((build) => build.artifactAvailable);
  const knownArtifactDirs = new Set(
    allBuilds
      .map(flowBuildArtifactDirectory)
      .filter((dir): dir is string => typeof dir === "string"),
  );

  const referenced = new Set(
    (
      db
        .prepare(
          "SELECT DISTINCT buildId FROM flow_runs WHERE buildId IS NOT NULL AND buildId != ''",
        )
        .all() as Array<{ buildId: string }>
    ).map((row) => row.buildId),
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

  const result: CleanupFlowBuildArtifactsResult = {
    cleaned: [],
    orphanCompileDirsCleaned: [],
    skipped: [],
  };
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

    const artifactDir = flowBuildArtifactDirectory(build);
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
