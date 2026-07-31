import path from "node:path";

import {
  getFlowBuild,
  getLatestSuccessfulFlowBuild,
  type FlowBuild,
} from "./flowBuildRegistry.js";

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
    build.workspaceId !== input.workspaceId
    || build.flowName !== input.flowName
    || path.resolve(build.flowPath) !== path.resolve(input.flowPath)
    || build.shape !== "state-machine"
  ) {
    return {
      ok: false,
      reason: "revision_base_mismatch",
      message: "The selected accepted build belongs to another flow, Workspace, path or runtime shape.",
    };
  }
  if (!build.artifactAvailable) {
    return {
      ok: false,
      reason: "revision_base_artifact_missing",
      message: "The selected accepted build no longer has its artifact files and cannot be revised in place.",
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
      message: "A newer accepted build now exists, so this revision must be based on that build instead.",
    };
  }
  return { ok: true, build };
}
