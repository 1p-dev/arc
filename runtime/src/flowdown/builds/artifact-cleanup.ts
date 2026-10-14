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
import { getOrchestrationDb as getDb } from "../../player-one-db/orchestration-store.js";
import { removeFlowBuildArtifactDirectory } from "./artifacts.js";
import {
  findExpiredOrphanCompileDirs,
  flowBuildArtifactDirectory,
  isPathInside,
  markFlowBuildArtifactCleaned,
  rowToFlowBuild,
} from "./registry.js";

export interface CleanupFlowBuildArtifactsParams {
  buildsRoot: string;
  now?: Date;
  failedOlderThanMs?: number;
  unreferencedOlderThanMs?: number;
  keepLatestPerFlow?: number;
  /**
   * Explicit "remove these builds", named by the operator. A named build is an
   * instruction rather than the periodic sweep's guess, so it skips the two
   * gates that exist to protect a sweep from itself -- the retention floor and
   * the retention window -- and keeps every gate that protects something real:
   * a build a run still points at, and an artifact directory outside the build
   * root. Named ids that are unknown or already cleaned are reported, never
   * silently dropped, and the orphan compile-directory sweep does not run: an
   * explicit list means these builds and nothing else.
   */
  buildIds?: string[];
  dryRun?: boolean;
}

export interface CleanupFlowBuildArtifactsResult {
  cleaned: Array<{
    buildId: string;
    workspaceId: string;
    flowName: string;
    artifactDir: string;
    reason: "failed_expired" | "unreferenced_expired" | "removed_by_request";
  }>;
  orphanCompileDirsCleaned: string[];
  skipped: Array<{
    buildId: string;
    reason: string;
    /** What was refused and which supported call removes the build anyway. */
    message?: string;
  }>;
}

type FlowSourcePresence = "present" | "gone" | "unknown";

/**
 * Is the flow this build was compiled from still on disk?
 *
 * The floor of one accepted build per flow exists to keep a LIVE flow runnable:
 * its latest build is the only thing `flow.runs.start` can run without a
 * recompile. A flow whose source has been deleted has nothing left to protect,
 * which is why a throwaway flow's last build could never be swept (the full
 * shakedown of 2026-09-04, finding F2: seven probe builds accumulated on the
 * tenant because every supported path refused).
 *
 * "The file is missing" and "the filesystem holding it is not readable right
 * now" look identical through one `existsSync`, and treating an unmounted
 * workspace as a deleted flow would sweep the only build of a live flow. So
 * `gone` requires POSITIVE evidence that the tree around it is readable: the
 * flow's own directory answers, or its parent does. Two rungs is the limit --
 * further up says less and less about this flow. Everything else is `unknown`,
 * and `unknown` keeps the floor.
 */
function flowSourcePresence(flowPath: string): FlowSourcePresence {
  if (typeof flowPath !== "string" || !flowPath.trim() || !nodePath.isAbsolute(flowPath)) {
    return "unknown";
  }
  if (nodeFs.existsSync(flowPath)) {
    return "present";
  }
  const flowDir = nodePath.dirname(flowPath);
  if (nodeFs.existsSync(flowDir)) {
    return "gone";
  }
  const flowsDir = nodePath.dirname(flowDir);
  return flowsDir !== flowDir && nodeFs.existsSync(flowsDir) ? "gone" : "unknown";
}

/**
 * `null` means "sweep by policy"; a set means "these builds and nothing else".
 * An empty set is therefore a deliberate no-op rather than a full sweep -- the
 * safe direction for a destructive verb, and `flow.builds.cleanup` refuses an
 * empty array outright so the caller hears about it (#548's lesson: an argument
 * a destructive RPC does not understand must never widen what it does).
 */
function normaliseBuildIds(buildIds: string[] | undefined): Set<string> | null {
  if (!Array.isArray(buildIds)) {
    return null;
  }
  const ids = buildIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter((id) => id !== "");
  return new Set(ids);
}

export function cleanupFlowBuildArtifacts(params: CleanupFlowBuildArtifactsParams): CleanupFlowBuildArtifactsResult {
  const now = params.now ?? new Date();
  const failedOlderThanMs = params.failedOlderThanMs ?? 14 * 24 * 60 * 60 * 1000;
  const unreferencedOlderThanMs = params.unreferencedOlderThanMs ?? 90 * 24 * 60 * 60 * 1000;
  // The floor of one is deliberate and it stays: a live flow's only build is the
  // only artifact its next run can use. What lifts it is never a smaller number
  // here -- it is the flow being gone, or the operator naming the build.
  const keepLatestPerFlow = Math.max(1, params.keepLatestPerFlow ?? 10);
  const targetedBuildIds = normaliseBuildIds(params.buildIds);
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
    allBuilds.map(flowBuildArtifactDirectory).filter((dir): dir is string => typeof dir === "string"),
  );

  const referenced = new Set(
    (
      db.prepare("SELECT DISTINCT buildId FROM flow_runs WHERE buildId IS NOT NULL AND buildId != ''").all() as Array<{
        buildId: string;
      }>
    ).map((row) => row.buildId),
  );

  const sourcePresenceByPath = new Map<string, FlowSourcePresence>();
  const presenceFor = (flowPath: string): FlowSourcePresence => {
    let presence = sourcePresenceByPath.get(flowPath);
    if (!presence) {
      presence = flowSourcePresence(flowPath);
      sourcePresenceByPath.set(flowPath, presence);
    }
    return presence;
  };

  const retainedByFlow = new Map<string, Set<string>>();
  for (const build of builds.filter((build) => build.status === "built")) {
    // A flow whose source is gone retains nothing: there is no live flow to keep
    // runnable. An unreadable source is NOT gone -- see flowSourcePresence.
    if (presenceFor(build.flowPath) === "gone") {
      continue;
    }
    const key = `${build.workspaceId}\u0000${build.flowName}`;
    let retained = retainedByFlow.get(key);
    if (!retained) {
      retained = new Set<string>();
      retainedByFlow.set(key, retained);
    }
    if (retained.size < keepLatestPerFlow) {
      retained.add(build.id);
    }
  }

  const result: CleanupFlowBuildArtifactsResult = {
    cleaned: [],
    orphanCompileDirsCleaned: [],
    skipped: [],
  };
  if (targetedBuildIds) {
    // Say what happened to every id the caller named. A named id that matches no
    // row, or a build whose artifact went in an earlier sweep, is an answer --
    // not an empty `cleaned` array the operator has to interpret.
    const byId = new Map(allBuilds.map((build) => [build.id, build]));
    for (const buildId of targetedBuildIds) {
      const build = byId.get(buildId);
      if (!build) {
        result.skipped.push({
          buildId,
          reason: "build_not_found",
          message: `No flow build with id ${buildId}. List them with flow.builds.list.`,
        });
        continue;
      }
      if (!build.artifactAvailable) {
        result.skipped.push({
          buildId,
          reason: "artifact_already_cleaned",
          message:
            `Build ${buildId} has no artifact directory left (cleaned ${build.cleanedAt ?? "earlier"}). ` +
            "The row stays in the database with artifactAvailable false, by design: it is the record of a run's provenance.",
        });
      }
    }
  }

  for (const build of builds) {
    const targeted = targetedBuildIds?.has(build.id) ?? false;
    if (targetedBuildIds && !targeted) {
      continue;
    }
    if (referenced.has(build.id)) {
      result.skipped.push({
        buildId: build.id,
        reason: "referenced_by_run",
        message:
          `Build ${build.id} is pinned by at least one run of ${build.workspaceId}/${build.flowName}, and a run's ` +
          "artifact is its provenance. Clear that flow's run history first -- " +
          `flow.runs.clear { workspaceId: "${build.workspaceId}", flowName: "${build.flowName}" } -- then repeat this call.`,
      });
      continue;
    }
    const retained = retainedByFlow.get(`${build.workspaceId}\u0000${build.flowName}`);
    if (!targeted && build.status === "built" && retained?.has(build.id)) {
      result.skipped.push({
        buildId: build.id,
        reason: "retained_latest_build",
        message:
          `Build ${build.id} is among the latest ${keepLatestPerFlow} build(s) of ${build.flowName}, whose source is ` +
          "still on disk; the floor keeps a live flow runnable without a recompile. To remove it anyway, name it: " +
          `flow.builds.cleanup { buildIds: ["${build.id}"] }. Deleting the flow source also lifts the floor.`,
      });
      continue;
    }

    const ageMs = now.getTime() - Date.parse(build.acceptedAt ?? build.createdAt);
    const reason = targeted
      ? ("removed_by_request" as const)
      : build.status === "failed"
        ? ("failed_expired" as const)
        : ("unreferenced_expired" as const);
    const threshold = build.status === "failed" ? failedOlderThanMs : unreferencedOlderThanMs;
    if (!targeted && (!Number.isFinite(ageMs) || ageMs < threshold)) {
      result.skipped.push({
        buildId: build.id,
        reason: "not_old_enough",
        message:
          `Build ${build.id} is inside its retention window. Lower the window for this call, or name the build: ` +
          `flow.builds.cleanup { buildIds: ["${build.id}"] }.`,
      });
      continue;
    }

    const artifactDir = flowBuildArtifactDirectory(build);
    if (!artifactDir) {
      result.skipped.push({
        buildId: build.id,
        reason: "artifact_directory_unknown",
        message: `Build ${build.id} records no artifact directory, so there is nothing on disk to remove.`,
      });
      continue;
    }
    if (!isPathInside(buildsRoot, artifactDir)) {
      // Never overridable, by anyone, for any reason: this sweep deletes
      // directories, and the build root is the only place it may delete them.
      result.skipped.push({
        buildId: build.id,
        reason: "artifact_directory_outside_builds_root",
        message:
          `Build ${build.id} points at ${artifactDir}, outside the Flowdown build root. Cleanup never deletes outside ` +
          "that root, and naming the build does not change that.",
      });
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

  if (targetedBuildIds) {
    return result;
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
