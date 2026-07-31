import { clearFlowdownCompileDispatches, refreshFlowdownCompileDispatches } from "./flowdownCompileDispatchRegistry.js";
import { consumeIssuedFlowdownJobDispatchPermit } from "./flowdownDispatchPermitRegistry.js";
import { persistJobRecord, publishJobSaved } from "./registry.js";
import type { FlowdownCompileWorkflow, Job } from "./types.js";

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

/** Replace one job's verified Flowdown snapshot and its stage binding atomically. */
export function replaceFlowdownJobWorkflow(input: {
  job: Job;
  workflow: FlowdownCompileWorkflow;
  mode: FlowdownWorkflowReplacementMode;
}): FlowdownWorkflowReplacementResult {
  const previousWorkflow = input.job.team.config.workflow;
  const previousUpdatedAt = input.job.updatedAt;
  input.job.team.config.workflow = input.workflow;
  input.job.updatedAt = new Date().toISOString();

  let consumption: ReturnType<typeof consumeIssuedFlowdownJobDispatchPermit>;
  try {
    consumption = consumeIssuedFlowdownJobDispatchPermit({
      token: input.workflow.dispatchPermit.token, // secret-scan-ok: consumes a verified admission nonce.
      jobId: input.job.id,
      persistJob: () => {
        persistJobRecord(input.job);
        if (input.mode === "clear-stages") {
          clearFlowdownCompileDispatches(input.job.id);
        } else {
          refreshFlowdownCompileDispatches(
            input.job.id,
            input.workflow.verification.sourceHash,
          );
        }
      },
    });
  } catch {
    input.job.team.config.workflow = previousWorkflow;
    input.job.updatedAt = previousUpdatedAt;
    return {
      ok: false,
      error: "flowdown_job_persistence_failed",
      message:
        "The refreshed Flowdown workflow could not be persisted. The existing job was not resumed.",
    };
  }

  if (!consumption.ok) {
    input.job.team.config.workflow = previousWorkflow;
    input.job.updatedAt = previousUpdatedAt;
    return {
      ok: false,
      error: consumption.reason === "dispatch_permit_consumed"
        ? "flowdown_dispatch_permit_consumed"
        : consumption.reason === "dispatch_permit_expired"
          ? "flowdown_dispatch_permit_expired"
          : "flowdown_dispatch_permit_not_issued",
      message: consumption.message,
    };
  }

  publishJobSaved(input.job.id);
  return { ok: true };
}
