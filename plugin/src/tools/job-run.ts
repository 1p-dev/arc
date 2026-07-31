import { randomUUID } from "crypto";
import path from "node:path";
import { JobRunInput } from "../tool-schemas.js";
import {
  appendJobRunId,
  getJob,
  insertRun,
  listRuns,
  persistJobRecord,
  publishJobSaved,
  updateRun,
} from "../registry.js";
import { withJobLock } from "../job-mutex.js";
import type {
  FlowdownCompileWorkflow,
  FlowdownCompileWorkflowRequest,
  Run,
} from "../types.js";
import { listProjectsForEntity } from "../projects.js";
import type { WorkspaceCallerContext } from "../workspace-access.js";
import { verifyFlowdownWorkflowRequest } from "../flowdownWorkflowVerification.js";
import { consumeIssuedFlowdownJobDispatchPermit } from "../flowdownDispatchPermitRegistry.js";
import { clearFlowdownCompileDispatches } from "../flowdownCompileDispatchRegistry.js";
import { reactivateJobIfNeeded } from "./reactivate-job.js";

const MIN_SPAWN_DEPTH = 2;

export function createJobRunTool(
  maxSpawnDepth?: number,
  workspaceDir: string = process.cwd(),
  callerContext: WorkspaceCallerContext = {},
) {
  return {
    name: "job_run",
    label: "Run Job",
    description:
      "Start a NEW run on a job and return a coordinator prompt to pass to teammate(action=start) -- use for a fresh, separate batch of work. " +
      "For a FOLLOW-UP or REVISION of work already done on the job, do NOT start a new run: pass `resumeRunId` (the existing run id from job_status) so that run re-opens and its original coordinator continues in the SAME run, workspace and report.",
    parameters: JobRunInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, task, strategy: rawStrategy, resumeRunId, workflow } = params as {
        jobId: string;
        task: string;
        strategy?: string;
        resumeRunId?: string;
        workflow?: FlowdownCompileWorkflowRequest;
      };
      const strategy = rawStrategy ?? "captain";

      const job = await getJob(jobId);
      if (!job) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "not_found", message: `Job ${jobId} not found.` }) }],
        };
      }

      if (workflow && !resumeRunId) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "flowdown_revision_requires_resume",
              message: "A Flowdown correction must name the existing run in resumeRunId. No new run was created.",
            }),
          }],
        };
      }

      let verifiedRevisionWorkflow: FlowdownCompileWorkflow | undefined;
      if (workflow) {
        if (workflow.kind !== "flowdown-compile" || workflow.operation !== "revise") {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: "flowdown_revision_workflow_invalid",
                message: "job_run accepts typed Flowdown workflow metadata only for operation revise.",
              }),
            }],
          };
        }
        const currentWorkflow = job.team.config.workflow;
        if (!currentWorkflow || currentWorkflow.kind !== "flowdown-compile") {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: "flowdown_revision_job_mismatch",
                message: "This job is not the existing managed compile job for the flow.",
              }),
            }],
          };
        }
        const projects = listProjectsForEntity("job", jobId);
        if (projects.length !== 1) {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: "flowdown_revision_project_invalid",
                message: "The existing Flowdown job must belong to exactly one Project before it can be revised.",
              }),
            }],
          };
        }
        const verification = await verifyFlowdownWorkflowRequest({
          workflow,
          workspaceDir,
          callerContext,
          projectId: projects[0].id,
          allowConsumedByJobId: jobId,
        });
        if (!verification.ok) {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: verification.error,
                message: verification.message,
                ...(verification.preflightStatus
                  ? { preflightStatus: verification.preflightStatus }
                  : {}),
              }),
            }],
          };
        }
        if (
          path.resolve(currentWorkflow.flowPath) !== path.resolve(verification.workflow.flowPath)
          || (currentWorkflow.workspaceId ?? "") !== (verification.workflow.workspaceId ?? "")
        ) {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: "flowdown_revision_job_mismatch",
                message: "The correction belongs to another flow path or Workspace. Resume the job that built that flow.",
              }),
            }],
          };
        }
        verifiedRevisionWorkflow = verification.workflow;
      }

      if (maxSpawnDepth !== undefined && maxSpawnDepth < MIN_SPAWN_DEPTH) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "config_required",
              message: `Job delegation requires agents.defaults.subagents.maxSpawnDepth >= ${MIN_SPAWN_DEPTH} in the gateway config (currently ${maxSpawnDepth}). Without this, the coordinator cannot spawn sub-agents and tasks will not be delegated. Set it in openclaw.json and restart the gateway.`,
            }),
          }],
        };
      }

      // Lock: dedup check + create/reuse is a read-modify-write cycle
      const lockResult = await withJobLock(jobId, async () => {
        const runs = await listRuns(jobId);

        // Explicit continue: the caller named a run to resume (a follow-up /
        // revision on existing work). Re-open it regardless of status and
        // continue in the SAME run + coordinator, bypassing the new-run /
        // active-run-reuse logic below. The coordinator session key is
        // deterministic per (coordinator, job, run), so reusing it resumes the
        // ORIGINAL coordinator session with its full context rather than
        // spawning a fresh one.
        if (resumeRunId) {
          const target = runs.find((r) => r.id === resumeRunId);
          if (!target) {
            return { error: { error: "run_not_found", message: `Run ${resumeRunId} not found on job ${jobId}.` } } as const;
          }
          if (verifiedRevisionWorkflow) {
            if (target.status !== "done" && target.status !== "failed") {
              return {
                error: {
                  error: "flowdown_revision_run_not_terminal",
                  message: "The original Flowdown run must finish before a correction can replace its verified workflow.",
                },
              } as const;
            }
            const liveSibling = runs.find((run) =>
              run.id !== target.id
              && (run.status === "active" || run.status === "planned" || run.status === "pending"));
            if (liveSibling) {
              return {
                error: {
                  error: "flowdown_revision_job_busy",
                  message: `Run ${liveSibling.id} is still active on this job. Finish or cancel it before revising the accepted build.`,
                },
              } as const;
            }

            const previousWorkflow = job.team.config.workflow;
            const previousUpdatedAt = job.updatedAt;
            job.team.config.workflow = verifiedRevisionWorkflow;
            job.updatedAt = new Date().toISOString();
            let consumption: ReturnType<typeof consumeIssuedFlowdownJobDispatchPermit>;
            try {
              consumption = consumeIssuedFlowdownJobDispatchPermit({
                token: verifiedRevisionWorkflow.dispatchPermit.token, // secret-scan-ok: consumes a verified admission nonce.
                jobId,
                persistJob: () => persistJobRecord(job),
              });
            } catch {
              job.team.config.workflow = previousWorkflow;
              job.updatedAt = previousUpdatedAt;
              return {
                error: {
                  error: "flowdown_job_persistence_failed",
                  message: "The revised Flowdown workflow could not be persisted. The existing run was not resumed.",
                },
              } as const;
            }
            if (!consumption.ok) {
              job.team.config.workflow = previousWorkflow;
              job.updatedAt = previousUpdatedAt;
              return {
                error: {
                  error: consumption.reason === "dispatch_permit_consumed"
                    ? "flowdown_dispatch_permit_consumed"
                    : consumption.reason === "dispatch_permit_expired"
                      ? "flowdown_dispatch_permit_expired"
                      : "flowdown_dispatch_permit_not_issued",
                  message: consumption.message,
                },
              } as const;
            }
            clearFlowdownCompileDispatches(jobId);
            publishJobSaved(jobId);
            await reactivateJobIfNeeded(job, new Date().toISOString());
          }
          const sk =
            target.coordinatorSessionKey ??
            `agent:${job.team.coordinator.agentId}:subagent:job-${jobId}-${target.id}`;
          if (target.status !== "active" || target.coordinatorSessionKey !== sk) {
            await updateRun(target.id, { status: "active", coordinatorSessionKey: sk });
            target.status = "active";
            target.coordinatorSessionKey = sk;
          }
          await reactivateJobIfNeeded(job, new Date().toISOString());
          return { run: target, sessionKey: sk, reused: true, resumed: true } as const;
        }

        // Single-active-run guard: for pipeline-style jobs the common mistake
        // is the parent agent spawning a second run while the first is still
        // coordinating. That duplicates every downstream task and burns
        // tokens. Reuse any non-terminal run regardless of instruction text
        // unless the job explicitly opted in to concurrent runs.
        // (See engram: customer V3 postmortem, 2026-04-19.)
        const allowConcurrent = job.team.config?.allowConcurrentRuns === true;
        const activeRun = allowConcurrent
          ? undefined
          : runs.find((r) => r.status === "active" || r.status === "planned" || r.status === "pending");

        // Narrow dedup fallback: identical instruction within 60s (double-click).
        const recent =
          activeRun ??
          runs.find(
            (r) =>
              r.instruction === task &&
              Date.now() - new Date(r.createdAt).getTime() < 60_000,
          );

        let run: Run;
        let reused = false;
        if (recent) {
          run = recent;
          reused = true;
          const sk = `agent:${job.team.coordinator.agentId}:subagent:job-${jobId}-${run.id}`;
          const needsUpdate =
            run.status === "planned" || run.status === "pending" || run.coordinatorSessionKey !== sk;
          if (needsUpdate) {
            await updateRun(run.id, {
              status: "active",
              coordinatorSessionKey: sk,
            });
            run.status = "active";
            run.coordinatorSessionKey = sk;
          }
        } else {
          run = {
            id: randomUUID(),
            jobId,
            instruction: task,
            createdAt: new Date().toISOString(),
            status: "active",
            tasks: [],
            dependsOn: [],
            plan: undefined,
            summary: undefined,
            order: runs.length,
            coordinatorSessionKey: undefined,
          };

          const sk = `agent:${job.team.coordinator.agentId}:subagent:job-${jobId}-${run.id}`;
          run.coordinatorSessionKey = sk;

          await insertRun(run);
          await appendJobRunId(jobId, run.id);
        }

        await reactivateJobIfNeeded(job, new Date().toISOString());

        const sessionKey = run.coordinatorSessionKey!;
        return { run, sessionKey, reused, resumed: false };
      });

      if ("error" in lockResult) {
        return { content: [{ type: "text", text: JSON.stringify(lockResult.error) }] };
      }
      const { run, sessionKey, reused, resumed } = lockResult;

      // Build a short first message for the new coordinator chat. Its full protocol
      // and job context are injected server-side via the before_prompt_build
      // hook (appendSystemContext), so we only need to pass the essentials.
      const suggestedTask = [
        `Coordinate job "${job.title}".`,
        `Job ID: ${jobId}`,
        `Run ID: ${run.id}`,
        `Strategy: ${strategy}`,
        `Instruction: ${task}`,
      ].join("\n");

      const headline = resumed
        ? `Resuming run ${run.id} for job "${job.title}" (${jobId}) -- the follow-up continues in the SAME run + workspace; its original coordinator picks up where it left off.`
        : reused
        ? `Run ${run.id} is already active for job "${job.title}" (${jobId}); reusing it instead of starting a duplicate.`
        : `Run ${run.id} started for job "${job.title}" (${jobId}).`;
      const nextAction = reused ? "send" : "start";

      const summary = [
        headline,
        "",
        "Next step: call teammate with:",
        `  action: "${nextAction}"`,
        ...(nextAction === "start"
          ? [`  agentId: "${job.team.coordinator.agentId}"`]
          : []),
        `  sessionKey: "${sessionKey}"`,
        `  message: <the suggestedTask value below>`,
      ].join("\n");

      return {
        content: [
          { type: "text", text: summary },
          { type: "text", text: JSON.stringify({ coordinatorAgentId: job.team.coordinator.agentId, runId: run.id, coordinationSessionKey: sessionKey, suggestedTask, sessionKey, reused, resumed, nextTool: "teammate", nextAction }) },
        ],
      };
    },
  };
}
