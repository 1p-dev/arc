import { randomUUID } from "crypto";
import { isSamePath } from "../../../canon/paths.js";
import { getLatestSuccessfulFlowBuild } from "../../../flowdown/builds/registry.js";
import { replaceFlowdownJobWorkflow } from "../../../jobs/flowdown/workflow-replacement.js";
import { verifyFlowdownWorkflowRequest } from "../../../jobs/flowdown/workflow-verification.js";
import { reactivateJobIfNeeded } from "../../../jobs/model/reactivate.js";
import { withJobLock } from "../../../jobs/orchestrator/job-mutex.js";
import { getJob } from "../../../jobs/store/jobs.js";
import { appendJobRunId, insertRun, listRuns, updateRun } from "../../../jobs/store/runs.js";
import type { FlowdownCompileWorkflow, FlowdownCompileWorkflowRequest, Run } from "../../../orchestration/types.js";
import { listProjectsForEntity } from "../../../projects/store.js";
import type { WorkspaceCallerContext } from "../../../workspaces/access.js";
import { agentHoldsTeammateSendInstead, teammateToolOfSession } from "../../team-chat/reply-tool.js";
import { TEAMMATE_SEND_TOOL_NAME, TEAMMATE_TOOL_NAME } from "../policy/teammate-tools.js";
import { JobRunInput } from "../registry/tool-schemas.js";

const MIN_SPAWN_DEPTH = 2;

/**
 * The `teammate` call `job_run` tells its caller to make next.
 *
 * `teammate` takes `agentId`, `title` and `description` on `start` only and
 * refuses them on `send`, so a run that already has its coordinator chat (a
 * reused or re-opened run) is told to send the message and nothing else. Naming
 * them for a send cost the caller a refused call on mai on 2026-11-11.
 */
export function teammateNextStepLines(
  nextAction: "start" | "send",
  coordinatorAgentId: string,
  sessionKey: string,
  tool: TeammateNextTool = TEAMMATE_TOOL_NAME,
): string[] {
  if (!tool) {
    // Only `teammate` starts a chat, and this agent does not hold it.
    return [
      "Next step: starting the coordinator chat takes teammate, which this agent does not hold. Hand the values below to the session that gave you this work, to start it with",
      `  action: "start", agentId: "${coordinatorAgentId}", sessionKey: "${sessionKey}", and the suggested message, title and description.`,
    ];
  }
  if (tool === TEAMMATE_SEND_TOOL_NAME) {
    return [
      `Next step: call ${TEAMMATE_SEND_TOOL_NAME} with:`,
      `  sessionKey: "${sessionKey}"`,
      `  message: <the suggestedTask value below>`,
    ];
  }
  return [
    "Next step: call teammate with:",
    `  action: "${nextAction}"`,
    ...(nextAction === "start" ? [`  agentId: "${coordinatorAgentId}"`] : []),
    `  sessionKey: "${sessionKey}"`,
    `  message: <the suggestedTask value below>`,
    ...(nextAction === "start"
      ? [
          `  title: <the suggestedTitle value below>`,
          `  description: <the suggestedDescription value below, when present>`,
        ]
      : []),
  ];
}

/** The tool the next step names, or none when it is a start and the agent does not hold `teammate`. */
export type TeammateNextTool = typeof TEAMMATE_TOOL_NAME | typeof TEAMMATE_SEND_TOOL_NAME | undefined;

/**
 * Which tool the caller's next step names: a send goes with the tool its
 * session takes (`teammateToolOfSession`: the send-only form for a session
 * that starts no others), and a start with `teammate`, the one tool that
 * starts a chat, unless the agent holds the send-only form in its place (a
 * coding agent), which is told to hand the start on.
 */
export function teammateNextTool(
  nextAction: "start" | "send",
  caller: Pick<WorkspaceCallerContext, "agentId" | "sessionKey">,
): TeammateNextTool {
  if (!caller.agentId) {
    return TEAMMATE_TOOL_NAME;
  }
  if (nextAction === "send") {
    return teammateToolOfSession({ agentId: caller.agentId, sessionKey: caller.sessionKey });
  }
  return agentHoldsTeammateSendInstead(caller.agentId) ? undefined : TEAMMATE_TOOL_NAME;
}

export function createJobRunTool(
  maxSpawnDepth?: number,
  workspaceDir: string = process.cwd(),
  callerContext: WorkspaceCallerContext = {},
) {
  return {
    name: "job_run",
    label: "Run Job",
    description:
      "Start a NEW run on a job and return a coordinator prompt, with the chat's title and description (the job's own), to pass to teammate(action=start) -- use for a fresh, separate batch of work. " +
      "For a FOLLOW-UP or REVISION of work already done on the job, do NOT start a new run: pass `resumeRunId` (the existing run id from job_status) so that run re-opens and its original coordinator continues in the SAME run, workspace and report.",
    parameters: JobRunInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const {
        jobId,
        task,
        strategy: rawStrategy,
        resumeRunId,
        workflow,
        supersedeActiveStage,
      } = params as {
        jobId: string;
        task: string;
        strategy?: string;
        resumeRunId?: string;
        workflow?: FlowdownCompileWorkflowRequest;
        supersedeActiveStage?: boolean;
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
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "flowdown_revision_requires_resume",
                message: "A Flowdown correction must name the existing run in resumeRunId. No new run was created.",
              }),
            },
          ],
        };
      }

      let verifiedReplacementWorkflow: FlowdownCompileWorkflow | undefined;
      if (workflow) {
        if (
          workflow.kind !== "flowdown-compile" ||
          (workflow.operation !== "compile" && workflow.operation !== "revise")
        ) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "flowdown_workflow_invalid",
                  message:
                    "job_run accepts a re-sealed Flowdown workflow for a pre-acceptance compile correction or an accepted-build revision.",
                }),
              },
            ],
          };
        }
        const currentWorkflow = job.team.config.workflow;
        if (!currentWorkflow || currentWorkflow.kind !== "flowdown-compile") {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "flowdown_revision_job_mismatch",
                  message: "This job is not the existing managed compile job for the flow.",
                }),
              },
            ],
          };
        }
        const projects = listProjectsForEntity("job", jobId);
        if (projects.length !== 1) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "flowdown_revision_project_invalid",
                  message: "The existing Flowdown job must belong to exactly one Project before it can be revised.",
                }),
              },
            ],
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
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: verification.error,
                  message: verification.message,
                  ...(verification.preflightStatus ? { preflightStatus: verification.preflightStatus } : {}),
                }),
              },
            ],
          };
        }
        if (
          !isSamePath(currentWorkflow.flowPath, verification.workflow.flowPath) ||
          (currentWorkflow.workspaceId ?? "") !== (verification.workflow.workspaceId ?? "")
        ) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "flowdown_revision_job_mismatch",
                  message:
                    "The correction belongs to another flow path or Workspace. Resume the job that built that flow.",
                }),
              },
            ],
          };
        }
        if (verification.workflow.operation === "compile") {
          if ((currentWorkflow.operation ?? "compile") !== "compile") {
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    error: "flowdown_compile_correction_job_mismatch",
                    message: "A pre-acceptance compile correction cannot replace an accepted-build revision workflow.",
                  }),
                },
              ],
            };
          }
          const accepted = getLatestSuccessfulFlowBuild({
            workspaceId: verification.workflow.verification.workspaceId,
            flowName: verification.flowName,
          });
          if (accepted) {
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    error: "flowdown_revision_base_required",
                    message: `This flow already has accepted build ${accepted.id}. Resume it with operation revise and that baseBuildId.`,
                  }),
                },
              ],
            };
          }
        }
        verifiedReplacementWorkflow = verification.workflow;
      }

      if (maxSpawnDepth !== undefined && maxSpawnDepth < MIN_SPAWN_DEPTH) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "config_required",
                message: `Job delegation requires agents.defaults.subagents.maxSpawnDepth >= ${MIN_SPAWN_DEPTH} in the gateway config (currently ${maxSpawnDepth}). Without this, the coordinator cannot spawn sub-agents and tasks will not be delegated. Set it in 1p.json and restart the gateway.`,
              }),
            },
          ],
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
            return {
              error: { error: "run_not_found", message: `Run ${resumeRunId} not found on job ${jobId}.` },
            } as const;
          }
          if (verifiedReplacementWorkflow) {
            const runIsTerminal = target.status === "done" || target.status === "failed";
            // A live run used to be a dead end. `job_provide_input` is the only
            // other door and it opens ONLY while the job is awaiting an answer,
            // so a correction discovered after that window closed had nowhere
            // to go: job_run said "not terminal", provide_input said "not
            // pending", and the caller had to talk a subagent into killing its
            // own run to get unstuck. Supersede is that missing door, made
            // explicit so it cannot be taken by accident.
            if (!runIsTerminal && !supersedeActiveStage) {
              const sealed =
                job.team.config.workflow?.kind === "flowdown-compile" ? job.team.config.workflow.verification : null;
              return {
                error: {
                  error: "flowdown_correction_run_not_terminal",
                  message:
                    "This run is still live, so job_run will not silently replace its seal. Answer through job_provide_input (with the workflow attached) while the job is awaiting operator input; otherwise re-send this call with supersedeActiveStage: true, which supersedes the in-flight stage and keeps its worker.",
                  runStatus: target.status,
                  awaitingOperatorInput: Boolean(job.orchestrator?.pendingReview),
                  sealedSourceHash: sealed?.sourceHash ?? null,
                  sealedReviewHash: sealed?.reviewHash ?? null,
                  suppliedSourceHash: verifiedReplacementWorkflow.verification.sourceHash,
                  suppliedReviewHash: verifiedReplacementWorkflow.verification.reviewHash,
                  nextAction: job.orchestrator?.pendingReview
                    ? `job_provide_input({ jobId: "${jobId}", answer: "<decision>", workflow: <this same workflow> })`
                    : `job_run({ jobId: "${jobId}", resumeRunId: "${target.id}", workflow: <this same workflow>, supersedeActiveStage: true })`,
                },
              } as const;
            }
            const liveSibling = runs.find(
              (run) =>
                run.id !== target.id &&
                (run.status === "active" || run.status === "planned" || run.status === "pending"),
            );
            if (liveSibling) {
              return {
                error: {
                  error: "flowdown_revision_job_busy",
                  message: `Run ${liveSibling.id} is still active on this job. Finish it before replacing the sealed Flowdown workflow.`,
                },
              } as const;
            }

            // Mode follows the SITUATION, not the tool. A terminal run's
            // workers are already gone, so clearing costs nothing. A live one
            // still holds a healthy worker with a finished manifest and passing
            // tests, and clearing throws all of it away to rebuild an identical
            // artifact. Refreshing rebinds the same lane instead; `flow_build`
            // independently re-checks the submitted source against the new seal
            // (flowdown_build_source_mismatch), so a stale artifact still
            // cannot slip through.
            const replacement = await replaceFlowdownJobWorkflow({
              job,
              workflow: verifiedReplacementWorkflow,
              mode: runIsTerminal ? "clear-stages" : "refresh-active-stage",
            });
            if (!replacement.ok) {
              return {
                error: {
                  error: replacement.error,
                  message: replacement.message,
                },
              } as const;
            }
            await reactivateJobIfNeeded(job, new Date().toISOString());
          }
          const sk =
            target.coordinatorSessionKey ?? `agent:${job.team.coordinator.agentId}:subagent:job-${jobId}-${target.id}`;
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
          runs.find((r) => r.instruction === task && Date.now() - new Date(r.createdAt).getTime() < 60_000);

        let run: Run;
        let reused = false;
        if (recent) {
          run = recent;
          reused = true;
          const sk = `agent:${job.team.coordinator.agentId}:subagent:job-${jobId}-${run.id}`;
          const needsUpdate = run.status === "planned" || run.status === "pending" || run.coordinatorSessionKey !== sk;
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
      const nextTool = teammateNextTool(nextAction, callerContext);

      const summary = [
        headline,
        "",
        ...teammateNextStepLines(nextAction, job.team.coordinator.agentId, sessionKey, nextTool),
      ].join("\n");

      return {
        content: [
          { type: "text", text: summary },
          {
            type: "text",
            text: JSON.stringify({
              coordinatorAgentId: job.team.coordinator.agentId,
              runId: run.id,
              coordinationSessionKey: sessionKey,
              suggestedTask,
              // The chat's name and description are the job's own, not the
              // task's first line (see StartJobCoordinator). Only a start
              // names a chat; a send goes to one that already has its name.
              ...(nextAction === "start"
                ? {
                    suggestedTitle: job.title,
                    ...(job.shortDescription ? { suggestedDescription: job.shortDescription } : {}),
                  }
                : {}),
              sessionKey,
              reused,
              resumed,
              ...(nextTool ? { nextTool } : {}),
              nextAction,
            }),
          },
        ],
      };
    },
  };
}
