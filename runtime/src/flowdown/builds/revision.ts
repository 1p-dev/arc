import path from "node:path";
import type { Job } from "../../orchestration/types.js";
import { getFlowBuild, getLatestSuccessfulFlowBuild, type FlowBuild } from "./registry.js";

export type FlowdownRevisionBaseVerification =
  | { ok: true; build: FlowBuild }
  | {
      ok: false;
      reason:
        | "revision_base_not_found"
        | "revision_base_mismatch"
        | "revision_base_stale"
        | "revision_base_artifact_missing";
      message: string;
    };

export type FlowdownRevisionResumeTarget = {
  jobId: string;
  resumeRunId: string;
  baseBuildId: string;
};

/** Find the completed compile lane which owns the latest accepted build. */
export function findFlowdownRevisionResumeTarget(input: {
  jobs: Job[];
  workspaceId: string;
  flowName: string;
  flowPath: string;
}): FlowdownRevisionResumeTarget | null {
  const build = getLatestSuccessfulFlowBuild({
    workspaceId: input.workspaceId,
    flowName: input.flowName,
  });
  if (
    !build ||
    !build.artifactAvailable ||
    build.shape !== "state-machine" ||
    path.resolve(build.flowPath) !== path.resolve(input.flowPath)
  ) {
    return null;
  }

  const candidates = input.jobs
    .filter((job) => {
      const workflow = job.team.config.workflow;
      return (
        job.status === "completed" &&
        job.runs.length > 0 &&
        workflow?.kind === "flowdown-compile" &&
        workflow.verification.workspaceId === input.workspaceId &&
        path.resolve(workflow.verification.flowPath) === path.resolve(input.flowPath)
      );
    })
    .sort((left, right) => {
      const leftMatchesBuild =
        left.team.config.workflow?.verification.sourceHash === build.sourceHash ? 1 : 0;
      const rightMatchesBuild =
        right.team.config.workflow?.verification.sourceHash === build.sourceHash ? 1 : 0;
      return rightMatchesBuild - leftMatchesBuild || right.updatedAt.localeCompare(left.updatedAt);
    });
  const job = candidates[0];
  const resumeRunId = job?.runs.at(-1);
  return job && resumeRunId ? { jobId: job.id, resumeRunId, baseBuildId: build.id } : null;
}

/** Bind an in-place revision to the latest accepted build it is correcting. */
export function verifyFlowdownRevisionBase(input: {
  baseBuildId: string;
  workspaceId: string;
  flowName: string;
  flowPath: string;
}): FlowdownRevisionBaseVerification {
  const build = getFlowBuild(input.baseBuildId);
  if (!build || build.status !== "built") {
    return {
      ok: false,
      reason: "revision_base_not_found",
      message: "The accepted build selected for this revision no longer exists.",
    };
  }
  if (
    build.workspaceId !== input.workspaceId ||
    build.flowName !== input.flowName ||
    path.resolve(build.flowPath) !== path.resolve(input.flowPath) ||
    build.shape !== "state-machine"
  ) {
    return {
      ok: false,
      reason: "revision_base_mismatch",
      message:
        "The selected accepted build belongs to another flow, Workspace, path or runtime shape.",
    };
  }
  if (!build.artifactAvailable) {
    return {
      ok: false,
      reason: "revision_base_artifact_missing",
      message:
        "The selected accepted build no longer has its artifact files and cannot be revised in place.",
    };
  }
  const latest = getLatestSuccessfulFlowBuild({
    workspaceId: input.workspaceId,
    flowName: input.flowName,
  });
  if (!latest || latest.id !== build.id) {
    return {
      ok: false,
      reason: "revision_base_stale",
      message:
        "A newer accepted build now exists, so this revision must be based on that build instead.",
    };
  }
  return { ok: true, build };
}
