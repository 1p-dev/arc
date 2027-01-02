import { rollbackClaim } from "../../agents/tools/jobs/task-claim.js";
import { consumeIssuedFlowdownJobDispatchPermit } from "../../flowdown/builds/dispatch-permit-registry.js";
import type { FlowdownCompileDispatch } from "../../flowdown/compile-dispatch-registry.js";
import {
  clearFinishedFlowdownCompilerDispatch,
  clearFlowdownCompileDispatches,
  refreshFlowdownCompileDispatches,
} from "../../flowdown/compile-dispatch-registry.js";
import type { FlowdownCompileWorkflow, Job } from "../../orchestration/types.js";
import { persistJobRecord, publishJobSaved } from "../store/jobs.js";
import { isWorkerTerminal, listWorkerRuns, markWorkerTerminal } from "../store/worker-ledger.js";

export type FlowdownWorkflowReplacementMode = "clear-stages" | "refresh-active-stage";

export type FlowdownWorkflowReplacementResult =
  | { ok: true }
  | {
      ok: false;
      error:
        | "flowdown_job_persistence_failed"
        | "flowdown_dispatch_permit_consumed"
        | "flowdown_dispatch_permit_expired"
        | "flowdown_dispatch_permit_not_issued";
      message: string;
    };

/**
 * Retire the tasks and worker sessions that belonged to stages we just cleared.
 *
 * Clearing a stage row on its own leaves the lane inconsistent: the claimed task
 * and its running worker session survive, still believing they own a compile
 * stage whose reservation has been deleted. That worker cannot accept a build --
 * the seal check has no dispatch to match it against -- and the coordinator's
 * recovery ladder prefers steering an existing session over spawning a new one,
 * so it steers straight back into the refusal and spends the one
 * authorised acceptance retry (#458).
 */
export async function retireClearedFlowdownStages(jobId: string, cleared: FlowdownCompileDispatch[]): Promise<void> {
  for (const stage of cleared) {
    for (const worker of listWorkerRuns({ jobId, taskId: stage.taskId, includeTerminal: true })) {
      if (isWorkerTerminal(worker.status)) {
        continue;
      }
      // `retired`, not `cancelled`: an operator's `job_cancel` is a pause that
      // `job_resume` reverses by returning its workers to `running`, and this
      // session must never come back that way. Its stage reservation is gone,
      // so a revived row would be a phantom that can only ever be refused.
      markWorkerTerminal({
        workerSessionKey: worker.workerSessionKey,
        status: "retired",
        error: `the Flowdown ${stage.stage} stage this session held was cleared when the job's workflow was re-sealed; dispatch a fresh stage rather than resuming this session`,
      });
    }
    await rollbackClaim({
      jobId,
      taskId: stage.taskId,
      reason: `Flowdown ${stage.stage} stage cleared by a re-sealed workflow`,
    });
  }
}

/** Replace one job's verified Flowdown snapshot and its stage binding atomically. */
export async function replaceFlowdownJobWorkflow(input: {
  job: Job;
  workflow: FlowdownCompileWorkflow;
  mode: FlowdownWorkflowReplacementMode;
  allowReactivate?: boolean;
}): Promise<FlowdownWorkflowReplacementResult> {
  const previousWorkflow = input.job.team.config.workflow;
  const previousUpdatedAt = input.job.updatedAt;
  input.job.team.config.workflow = input.workflow;
  input.job.updatedAt = new Date().toISOString();

  let consumption: ReturnType<typeof consumeIssuedFlowdownJobDispatchPermit>;
  let clearedStages: FlowdownCompileDispatch[] = [];
  try {
    consumption = consumeIssuedFlowdownJobDispatchPermit({
      token: input.workflow.dispatchPermit.token, // secret-scan-ok: consumes a verified admission nonce.
      jobId: input.job.id,
      persistJob: () => {
        if (!persistJobRecord(input.job, { allowReactivate: input.allowReactivate })) {
          throw new Error("job_terminal_reactivation_refused");
        }
        if (input.mode === "clear-stages") {
          clearedStages = clearFlowdownCompileDispatches(input.job.id);
        } else {
          // A live run is not the same as a live stage. A compiler stage whose
          // task is already done has nothing in flight to keep, and carrying
          // it onto the new seal refused every fresh worker and every build
          // after it (#763), so it is cleared here as a terminal run's would be.
          clearedStages = clearFinishedFlowdownCompilerDispatch(input.job.id);
          refreshFlowdownCompileDispatches(input.job.id, input.workflow.verification.sourceHash);
        }
      },
    });
  } catch {
    input.job.team.config.workflow = previousWorkflow;
    input.job.updatedAt = previousUpdatedAt;
    return {
      ok: false,
      error: "flowdown_job_persistence_failed",
      message: "The refreshed Flowdown workflow could not be persisted. The existing job was not resumed.",
    };
  }

  if (!consumption.ok) {
    input.job.team.config.workflow = previousWorkflow;
    input.job.updatedAt = previousUpdatedAt;
    return {
      ok: false,
      error:
        consumption.reason === "dispatch_permit_consumed"
          ? "flowdown_dispatch_permit_consumed"
          : consumption.reason === "dispatch_permit_expired"
            ? "flowdown_dispatch_permit_expired"
            : "flowdown_dispatch_permit_not_issued",
      message: consumption.message,
    };
  }

  await retireClearedFlowdownStages(input.job.id, clearedStages);
  publishJobSaved(input.job.id);
  return { ok: true };
}
