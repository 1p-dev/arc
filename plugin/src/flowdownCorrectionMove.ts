import fs from "node:fs";

import { getLatestSuccessfulFlowBuild } from "easy/plugin-sdk/easy-flowdown";
import { parseFlow } from "../../easyclaw/src/flowdown/lib/parser.js";
import type { Job } from "easy/plugin-sdk/easy-orchestration";

/**
 * The one legal move out of "the accepted build is wrong" (#613).
 *
 * A worker that accepts a build and then finds its own artifact defective used
 * to meet three refusals that each pointed at another: resume the compiler
 * session (inactive), dispatch a second coding worker (forbidden because the
 * first exists), retry the reserved task (done tasks cannot be retried). Each
 * refusal was correct and none named the door that was already open --
 * `job_run` with a re-sealed `revise` workflow, which opens a fresh coding
 * worker on the accepted build in a new run of the same job, retrying nothing.
 *
 * The one place that did name it, `findFlowdownRevisionResumeTarget`, only
 * considers `completed` jobs, so a correction discovered while the compile job
 * was still active could not find it at all.
 *
 * Returns the sentence to append to a refusal, or null when there is no
 * accepted build to correct -- in which case the refusal is simply itself and
 * must not invent a move.
 */
export function describeFlowdownCorrectionMove(job: Job | null | undefined): string | null {
  const workflow = job?.team?.config?.workflow;
  if (!job || workflow?.kind !== "flowdown-compile") return null;
  const workspaceId = workflow.workspaceId?.trim();
  if (!workspaceId || !workflow.flowPath) return null;

  let flowName: string;
  try {
    flowName = parseFlow(fs.readFileSync(workflow.flowPath, "utf8"), "FLOW.md").name;
  } catch {
    // The source is unreadable, so the base build cannot be named with
    // certainty. Say nothing rather than point at a build that may not be this
    // flow's -- a wrong next step is worse than none.
    return null;
  }
  if (!flowName) return null;

  const build = getLatestSuccessfulFlowBuild({ workspaceId, flowName });
  if (!build || !build.artifactAvailable) return null;

  const runId = job.runs[job.runs.length - 1];
  return (
    ` This flow already has accepted build ${build.id}.`
    + " To correct it, call `job_run` on job " + job.id
    + (runId ? ` with resumeRunId ${runId}` : "")
    + " and a re-sealed workflow whose `operation` is \"revise\" and whose `baseBuildId` is"
    + ` ${build.id}. That opens one fresh coding worker on the accepted build in a new run of this job,`
    + " so nothing needs retrying and no second worker joins the finished one."
  );
}
