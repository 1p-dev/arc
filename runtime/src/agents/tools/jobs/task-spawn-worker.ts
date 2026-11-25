// task_spawn_worker: atomic claim + spawn.
//
// Background. The coordinator's "spawn then check" pattern races:
//
//   T0   create worker session -- returns sessionKey immediately
//   T0+  worker session boots, loads prompt
//   T0+  ... LLM call to choose first tool ...
//   T5+  worker calls task_claim -- only NOW is the claim visible
//
// If the coordinator calls `job_status` anywhere in T0..T5, it sees
// status=pending / sessionKey=undefined and concludes "the spawn must
// have failed, no one is on this task". It then spawns AGAIN. The second
// worker boots into a task that the first worker eventually claims, so
// the second worker's task_claim fails and it exits -- wasted LLM time.
//
// Observed live on job fe5f45e3 (2026-05-21): both the plan task and the
// compile task got two spawned workers each; one claim per task succeeded,
// the other failed. The pattern is independent of the false-completion
// announce respawn class that commit f42e731e was meant to prevent --
// this race lives at the spawn-claim seam, not the announce path.
//
// Fix shape: claim BEFORE spawn, in the same tool call. By the time this
// tool returns, `tasks.status === "claimed"` is synchronously true; a
// subsequent claim attempt by any other session fails with "invalid_status".
// The race is eliminated at the seam rather than the LLM-reasoning layer.
//
// Lifecycle:
//   1. Coordinator calls task_spawn_worker({jobId, taskId, agentId, brief, ...})
//   2. Server does a delegated task_claim under the coordinator's session
//      (same path as if the coordinator called task_claim with explicit
//      agentId -- task.assignedTo=<worker>, task.sessionKey=<coordinator>).
//   3. Server registers and spawns a child subagent session on `agentId` with
//      a synthetic sessionKey, passing the brief and a header instructing the
//      worker to task_link_session(taskId, jobId) on boot. The link transfers
//      task.sessionKey from the coordinator to the worker.
//   4. If the spawn fails, the claim is rolled back (status back to
//      pending/approved, assignedTo/sessionKey cleared, activity logged).
//
// Coordinator does not split generic session creation from task_claim for task
// work. This atomic tool owns both. Ad-hoc agent conversations use `teammate`.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { isSamePath } from "../../../canon/paths.js";
import { loadConfig } from "../../../config/config.js";
import { describeFlowdownCorrectionMove } from "../../../flowdown/builds/correction-move.js";
import {
  classifyFlowdownCompileComplexity,
  FLOWDOWN_COMPILER_AGENT_ID,
  verifyFlowdownJobDispatchPermit,
  verifyFlowdownOperatorPreflightPermit,
  verifyFlowdownPrebuildReadinessRecord,
} from "../../../flowdown/builds/operator-preflight.js";
import { verifyFlowdownRevisionBase } from "../../../flowdown/builds/revision.js";
import {
  type FlowdownCompileDispatchStage,
  getFlowdownCompileDispatch,
  isFinishedFlowdownCompilerTask,
  releaseFlowdownCompileDispatch,
  reserveFlowdownCompileDispatch,
  verifyFlowdownCompileContext,
} from "../../../flowdown/compile-dispatch-registry.js";
import { classifyFlowdownIngress, type FlowdownIngressProfile } from "../../../flowdown/ingress/classify.js";
import { parseFlow } from "../../../flowdown/lib/parser.js";
import { authoriseRunMutation } from "../../../jobs/model/task-authorise.js";
import { providerCapacityHold } from "../../../jobs/orchestrator/provider-capacity.js";
import { governorCheck } from "../../../jobs/orchestrator/resource-governor.js";
import { getJob } from "../../../jobs/store/jobs.js";
import { recordTaskSession } from "../../../jobs/store/task-sessions.js";
import { listTasks } from "../../../jobs/store/tasks.js";
import { recordWorkerSpawn, recordWorkerSpawnResult, markWorkerTerminal } from "../../../jobs/store/worker-ledger.js";
import { getTaggedLogger } from "../../../logging/tagged-log.js";
import type { Job } from "../../../orchestration/types.js";
import { narrowStatedOrigin, type TurnOrigin, turnProvenanceStamp } from "../../../sessions/message-origin.js";
import { markWorkerInFlight } from "../../announce-suppression/worker-inflight.js";
import { autoModelUnavailable } from "../../auto-model/available.js";
import { resolveNamedEffortChoice } from "../../session-model-authority.js";
import { readRunTurnOrigin } from "../../turn-origin.js";
import type { OperatorDeviceTurn } from "../policy/operator-devices.js";
import { claimTaskInternal, rollbackClaim } from "./task-claim.js";

const log = getTaggedLogger("task-spawn-worker");

const TASK_LINK_HEADER = (taskId: string, jobId: string) =>
  `[[oc:worker-task-init]] {"taskId":"${taskId}","jobId":"${jobId}"}\n\n` +
  `IMPORTANT FIRST STEPS, in order, before any other work:\n` +
  `  1. skills_load(["job-worker"]) -- REQUIRED. This is your operating contract (claim/work/write/close, how to use the workspace tools). Follow it.\n` +
  `  2. task_link_session({ taskId: "${taskId}", jobId: "${jobId}" }) -- this task is already claimed for you (delegated by the coordinator); do NOT call task_claim.\n\n` +
  `Then do the work per that contract and the WORKSPACE CONTRACT below, and close with task_complete or task_fail.\n\n`;

/**
 * Authoritative workspace contract, injected by the SERVER from the job's
 * resolved workspace so it is always present and always correct -- not
 * dependent on the coordinator remembering to type the workspaceId/basePath
 * into the free-text brief.
 *
 * Why this exists: on job 005b8509 two workers reached for the always-available
 * raw `read`/`write`/`exec` tools and treated the workspaceId UUID as a folder
 * name (`workspaces/<uuid>/...`). The real workspace localPath is
 * `workspaces/default`, so those writes landed in a phantom directory the
 * workspace tools never read -- the synthesis step couldn't find their findings.
 * The brief DID carry the ids; the gap was that nothing pinned the worker to the
 * workspace tools or corrected the UUID-as-path assumption. This block does both.
 */
function buildWorkspaceContractBlock(job: Job | null): string {
  const ws = job?.workspaces?.[0];
  if (!ws || ws.provider !== "local" || !ws.workspaceId) {
    return "";
  }
  const basePath = ws.path ?? "";
  const absDir = ws.uri ? (basePath ? `${ws.uri.replace(/[/\\]+$/, "")}/${basePath}` : ws.uri) : "";
  const lines = [
    `--- WORKSPACE CONTRACT (authoritative -- read before writing anything) ---`,
    `Read and write ALL job files with the workspace tools, using these EXACT values:`,
    `  workspaceId: ${ws.workspaceId}`,
    `  basePath:    ${basePath}`,
    ``,
    `  workspace_write_file({ workspaceId: "${ws.workspaceId}", basePath: "${basePath}", path: "findings/your-output.md", content })`,
    `  workspace_read_file({ workspaceId: "${ws.workspaceId}", basePath: "${basePath}", path: "context.md" })`,
    ``,
    `The workspaceId is a HANDLE, not a folder name. Do NOT turn it into a filesystem`,
    `path (there is no "workspaces/${ws.workspaceId}/..." directory) and do NOT use raw`,
    `read/write/exec for job files -- those land outside the job workspace, are invisible`,
    `to the coordinator and the other workers, and your output is lost.`,
  ];
  if (absDir) {
    lines.push(
      `(For shell inspection only, the real directory is ${absDir} -- note it is NOT`,
      `named after the workspaceId.)`,
    );
  }
  lines.push(``);
  return lines.join("\n");
}

const BRIEF_MARKER = `--- BRIEF FOLLOWS ---\n`;

type SpawnFn = (params: {
  requesterSessionKey: string;
  /** The spawning turn, so a worker a denied turn starts is stamped (`tools/policy/operator-devices.ts`). */
  requesterDeviceTurn?: OperatorDeviceTurn;
  task: string;
  /** The chat's name and one-line description: the job task's own. */
  title?: string;
  description?: string;
  agentId: string;
  sessionKey?: string;
  label?: string;
  model?: string;
  thinking?: string;
  /** Start the worker on Auto (never beside `model` or `thinking`). */
  autoModel?: true;
  routeRole?: string;
  cleanup?: "delete" | "keep";
  expectsCompletionMessage?: boolean;
  suppressCompletionAnnounce?: boolean;
  inputProvenance?: {
    kind: string;
    sourceSessionKey?: string;
    sourceTool?: string;
  } & ReturnType<typeof turnProvenanceStamp>;
  teamChat?: {
    record: {
      threadId: string;
      replyId?: string;
      replyTo?: string[];
      fromAgentId: string;
      fromSessionKey: string;
      toAgentId: string;
      toSessionKey?: string;
      deliveryMode: "wake" | "next-turn";
      direction: "incoming" | "outgoing" | "notice";
      runId?: string;
      jobId?: string;
      taskId?: string;
    };
    captureReply?: boolean;
  };
}) => Promise<{ runId: string; childSessionKey: string }>;

// Maps the required taskType to a model-routing capability role. undefined =
// no special route (worker runs on the agent default). Fail-open.
function routeRoleForTaskType(taskType: string | undefined): string | undefined {
  switch (taskType) {
    case "coding":
      return "coding";
    case "research":
      return "reasoning";
    default:
      return undefined;
  }
}

export const TaskSpawnWorkerInput = {
  type: "object",
  required: ["jobId", "taskId", "agentId", "brief", "taskType"],
  properties: {
    jobId: { type: "string", description: "Job ID containing the task." },
    taskId: {
      type: "string",
      description:
        "Task to claim and dispatch. Must be in `pending` or `approved` status; the tool fails fast if another session already claimed it.",
    },
    agentId: {
      type: "string",
      description:
        "Worker agent id from this coordinator's Available Agents list (e.g. `general`, `flowdown-compiler`). " +
        "The server rejects agents outside the job's Project.",
    },
    brief: {
      type: "string",
      description:
        "Task brief for the worker. Include the deliverable, constraints, and any files/links the worker needs. A header is prepended automatically instructing the worker to call task_link_session first; you do NOT need to include that instruction yourself.",
    },
    label: {
      type: "string",
      description: "Optional session label shown in the team-tab sidebar.",
    },
    taskType: {
      type: "string",
      enum: ["coding", "research", "general"],
      description:
        'REQUIRED. The worker\'s kind of work, so its MODEL is routed to match the domain: "coding" = build / write / test / debug / refactor / review code; "research" = research / analysis / deep reasoning; "general" = everything else (writing, design, ops, comms, planning, mixed). coding/research get a catalogue-graded model strong at that work; general uses the agent default. Pick the closest; use "general" when unsure. This is the NORMAL way a worker gets a model that fits its work -- leave the model to it.',
    },
    model: {
      type: "string",
      description:
        "Optional, and OMITTED for nearly every task. Name a model only when the operator asked for a particular one, or when a skill, job brief, AGENTS.md or team page you are following names one for this work. Absent either, leave it off: taskType already routes the worker to a model strong at that domain, under the operator's own routing rules, and a model is not to be picked because the task feels hard or a dearer one might do better. When one of those two cases does apply: this pins the worker's session to the named model (provider/model-id, a bare id, or an alias) above taskType, exactly as an operator pinning it from the dashboard would. Strict -- a model this instance's catalogue does not carry is refused by name and no worker is spawned; an unavailable one falls back down the usual chain. models(action=list) shows what this instance carries.",
    },
    assignmentReason: {
      type: "string",
      description:
        "Why this agent gets the task. Required when the job names agents for its work (as members, or by id in the brief or the task) and `agentId` is not one of them: the spawn is refused without it, before any claim. Also give it when you send `general` coding or research work while a specialist for that domain is on the roster; that assignment is flagged to the operator either way. Stored on the task and shown to the operator. One sentence.",
    },
    effort: {
      type: "string",
      enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max", "adaptive"],
      description:
        "Optional. The reasoning effort this worker runs at. Travels with `model`, is equally strict, and is omitted on the same rule: name a level only when the operator asked for one or your instructions require it, otherwise let the model's routing entry and the instance defaults decide.",
    },
    auto: {
      type: "boolean",
      description:
        "Optional. Start the worker on Auto: before its first turn the decision model reads the brief and picks the worker's model and effort, from the connected models and the operator's routing. Use it when the operator asked for Auto, or the job brief, a skill, AGENTS.md or a team page you are following says to; otherwise leave it off and let taskType route. Never with `model` or `effort`. Refused, before the claim, when no decision model is connected.",
    },
  },
} as const;

/**
 * The turn calling the tool, by the spawn's own rule (`agents/subagent-spawn.ts`): the origin its run holds, an origin
 * the runtime stated for it narrowed by that, never widened. A call with neither is a turn nothing stamped, outside.
 */
function spawningTurnOf(callerDeviceTurn: OperatorDeviceTurn | undefined): TurnOrigin {
  const runId = callerDeviceTurn?.runId?.trim();
  const stated = callerDeviceTurn?.origin;
  if (!runId) {
    return stated ?? { passedOn: true };
  }
  const held = readRunTurnOrigin(runId);
  return stated ? narrowStatedOrigin(stated, held) : held;
}

export function createTaskSpawnWorkerTool(
  callerAgentId?: string,
  callerSessionKey?: string,
  spawn?: SpawnFn,
  /** The turn calling the tool, for whether its worker may reach the operator's paired devices. */
  callerDeviceTurn?: OperatorDeviceTurn,
) {
  return {
    name: "task_spawn_worker",
    label: "Spawn Task Worker",
    description:
      "Atomically claim a task (delegated to a worker agent) and spawn the worker subagent in one server-side call. " +
      "Use this instead of creating a generic agent chat and claiming separately. It eliminates the start-then-check " +
      "race where the coordinator sees a still-`pending` task in the seconds between spawn and the worker's own claim, " +
      "and accidentally spawns a duplicate worker. By the time this tool returns, the task is already claimed; a " +
      "concurrent claim attempt will fail with invalid_status. Before using this tool to replace a prior worker, call " +
      "worker_list with includeTerminal=true and prefer continuing or waking the existing session with teammate(action=send). Start a replacement " +
      "only when no reusable worker session exists. Flowdown jobs re-check their stored operator pre-flight permit before claim or spawn; a changed FLOW.md or REVIEW.md must return to the build chat instead of using job_request_input.",
    parameters: TaskSpawnWorkerInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { jobId, taskId, agentId, brief, label, taskType, model, effort, auto, assignmentReason } = params as {
        jobId: string;
        taskId: string;
        agentId: string;
        brief: string;
        label?: string;
        taskType?: string;
        model?: string;
        effort?: string;
        auto?: unknown;
        assignmentReason?: unknown;
      };
      // taskType is the required, coordinator-facing classification; the
      // capability route it implies is derived here (fail-open).
      const routeRole = routeRoleForTaskType(taskType);
      const namedModel = typeof model === "string" && model.trim() ? model.trim() : undefined;
      const namedEffortRaw = typeof effort === "string" && effort.trim() ? effort.trim() : undefined;
      // Refuse a level BEFORE the claim: a rollback is a worse answer than a
      // refusal, and this one needs no catalogue. The model's own check needs
      // one and stays inside the spawn, where every spawn path gets it.
      const namedEffort = namedEffortRaw ? resolveNamedEffortChoice(namedEffortRaw) : undefined;
      if (namedEffort && !namedEffort.ok) {
        return err("invalid_effort", namedEffort.refusal.message);
      }
      // Auto chooses both, from the brief; and only while a decision model
      // can answer, which is checked here, before the claim, as well as where
      // the start flag is written.
      const startOnAuto = auto === true;
      if (startOnAuto) {
        if (namedModel || namedEffortRaw) {
          return err(
            "invalid_params",
            "auto chooses the model and the effort: name neither beside it, or leave auto off.",
          );
        }
        const unavailable = autoModelUnavailable({ cfg: loadConfig(), agentId });
        if (unavailable) {
          return err("auto_unavailable", unavailable);
        }
      }
      let flowdownStage: FlowdownCompileDispatchStage | null = null;
      let flowdownPlanHash: string | undefined;

      if (!spawn) {
        return err(
          "not_available",
          "task_spawn_worker requires the subagent runtime, which is not available in this tool registration context. This is a wiring bug -- report it.",
        );
      }
      if (!callerSessionKey) {
        return err(
          "no_session",
          "task_spawn_worker requires the caller's sessionKey to delegate the claim. The plugin tool factory did not capture it.",
        );
      }

      // #502 (c1): consult provider capacity before spawning, exactly as
      // `resumeJob` does. Without this, an awake coordinator re-dispatches
      // workers into a fully rate-limited instance: each dies on its first
      // model call, the stale sweep resets the task, and the recovery ladder
      // spends its attempts on a condition that clears by itself.
      //
      // Same semantics as the resume gate, deliberately. A hold WITH a clock
      // refuses and names the instant, so the coordinator can wait rather than
      // burn a worker. A hold with NO clock falls through: every account being
      // unusable for a reason waiting cannot fix (disabled, billing, revoked
      // auth) belongs in front of the operator through the existing
      // budget-and-escalate path, not hidden in a silent wait. The gate itself
      // fails OPEN, so a gate that cannot read the store never stops work.
      const capacityHold = await providerCapacityHold();
      if (capacityHold && capacityHold.retryAt !== null) {
        const retryAtIso = new Date(capacityHold.retryAt).toISOString();
        const waitMin = Math.max(1, Math.round((capacityHold.retryAt - Date.now()) / 60_000));
        return err(
          "provider_capacity",
          `Every provider is rate-limited; capacity returns at ${retryAtIso} (about ${waitMin}m). ` +
            `The worker was NOT spawned and the task is untouched -- spawn again after that instant ` +
            `rather than retrying now, which would fail on its first model call.`,
        );
      }

      // Flowdown compilation is the one job class with an operator-present
      // pre-flight. The permit is stored on the job at creation, then checked
      // again here before any claim or worker spawn. The compiler agent id is
      // also a guard so an ordinary job cannot bypass creation checks by
      // dispatching directly to the compiler later.
      const job = await getJob(jobId);
      const workflow = job?.team.config.workflow;
      const requiresFlowdownPermit =
        job !== null &&
        (agentId === FLOWDOWN_COMPILER_AGENT_ID ||
          workflow?.kind === "flowdown-compile" ||
          job.team.members.some((member) => member.agentId === FLOWDOWN_COMPILER_AGENT_ID));
      if (requiresFlowdownPermit) {
        if (!workflow || workflow.kind !== "flowdown-compile") {
          return err(
            "flowdown_preflight_required",
            "This Flowdown worker cannot start without the structured operator pre-flight permit stored by job_create. Return to the build chat and create a permitted compile job; do not use job_request_input for this known setup gap.",
          );
        }
        const verification = verifyFlowdownOperatorPreflightPermit(workflow.flowPath, workflow.operatorPreflight);
        if (!verification.ok) {
          const code =
            verification.reason === "permit_invalid" ? "flowdown_preflight_required" : "flowdown_preflight_stale";
          return err(
            code,
            `${verification.message} No task was claimed and no worker was started. Return to the build chat; do not use job_request_input for this foreseeable pre-flight gap.`,
          );
        }
        let ingressProfile: FlowdownIngressProfile;
        let complexity: ReturnType<typeof classifyFlowdownCompileComplexity>;
        let flowName: string;
        try {
          const parsedFlow = parseFlow(fs.readFileSync(workflow.flowPath, "utf8"), "FLOW.md");
          ingressProfile = classifyFlowdownIngress(parsedFlow);
          complexity = classifyFlowdownCompileComplexity(parsedFlow);
          flowName = parsedFlow.name;
        } catch {
          return err(
            "flowdown_preflight_stale",
            "The Flowdown source cannot be read for dispatch. No task was claimed and no worker was started.",
          );
        }
        const snapshot = workflow.verification;
        const operation = workflow.operation ?? "compile";
        const snapshotOperation = snapshot?.operation ?? "compile";
        const baseBuildId = workflow.baseBuildId?.trim() || null;
        if (
          !snapshot ||
          snapshot.version !== 1 ||
          !Number.isFinite(Date.parse(snapshot.verifiedAt)) ||
          snapshot.sourceHash !== verification.current.sourceHash ||
          snapshot.reviewHash !== verification.current.reviewHash ||
          !isSamePath(snapshot.flowPath, workflow.flowPath) ||
          snapshot.workspaceId !== (workflow.workspaceId ?? "") ||
          snapshot.externalIngress !== ingressProfile.external ||
          snapshot.readinessRequired !== ingressProfile.readinessRequired ||
          snapshot.capabilityReportDigest !== workflow.dispatchPermit.capabilityReportDigest ||
          snapshotOperation !== operation ||
          (snapshot.baseBuildId ?? null) !== baseBuildId ||
          JSON.stringify(snapshot.complexity) !== JSON.stringify(complexity)
        ) {
          return err(
            "flowdown_dispatch_permit_stale",
            "The server-verified Flowdown dispatch snapshot is missing or no longer matches this workflow. No task was claimed and no worker was started.",
          );
        }
        if (agentId !== FLOWDOWN_COMPILER_AGENT_ID) {
          return err(
            "flowdown_worker_agent_invalid",
            "Flowdown compile jobs use only the flowdown-compiler worker identity. No task was claimed and no worker was started.",
          );
        }
        if (operation === "revise") {
          if (taskType !== "coding") {
            return err(
              "flowdown_revision_planner_not_allowed",
              "A focused correction uses one coding worker in the existing run. Do not add a planner or repeat the structural compile.",
            );
          }
          const revisionBase = verifyFlowdownRevisionBase({
            baseBuildId: baseBuildId ?? "",
            workspaceId: workflow.workspaceId ?? "",
            flowName,
            flowPath: workflow.flowPath,
          });
          if (!revisionBase.ok) {
            return err(`flowdown_${revisionBase.reason}`, revisionBase.message);
          }
        } else if (complexity.mode === "simple" && taskType !== "coding") {
          return err(
            "flowdown_planner_not_allowed",
            "This source is server-classified as simple, so a separate reasoning planner is not allowed. Spawn the Flowdown coding worker directly; it writes the compact plan and compiles in one context.",
          );
        }
        if (
          operation === "compile" &&
          complexity.mode === "complex" &&
          taskType !== "research" &&
          taskType !== "coding"
        ) {
          return err(
            "flowdown_worker_task_type_invalid",
            "A Flowdown worker must be the coding compiler, except that a complex source may first use one research planner.",
          );
        }
        flowdownStage = taskType === "research" ? "planner" : "compiler";
        const existingStage = getFlowdownCompileDispatch(jobId, flowdownStage);
        if (existingStage) {
          return await flowdownStageAlreadyDispatched(flowdownStage, existingStage.taskId, jobId, job);
        }
        if (operation === "compile" && complexity.mode === "complex" && flowdownStage === "compiler") {
          const planner = getFlowdownCompileDispatch(jobId, "planner");
          if (!planner) {
            return err(
              "flowdown_planner_required",
              "This source is server-classified as complex. Its single reasoning planner must complete and persist the compact plan.md context before the coding worker can start.",
            );
          }
          if (planner.sourceHash !== snapshot.sourceHash) {
            return err(
              "flowdown_dispatch_permit_stale",
              "The recorded Flowdown planning stage belongs to another source revision. No task was claimed and no worker was started.",
            );
          }
          const tasks = await listTasks(jobId);
          const plannerTask = tasks.find((candidate) => candidate.id === planner.taskId);
          if (!plannerTask || plannerTask.status !== "done") {
            return err(
              "flowdown_planner_incomplete",
              "The complex-flow planner has not completed successfully. Resume that planner; do not spawn the coding worker or another planner.",
            );
          }
          const compileTask = tasks.find((candidate) => candidate.id === taskId);
          if (compileTask && !compileTask.dependsOn.includes(planner.taskId)) {
            return err(
              "flowdown_compile_dependency_required",
              "The complex-flow compile task must depend on the completed planner task. No task was claimed and no worker was started.",
            );
          }
          const context = verifyFlowdownCompileContext(job, snapshot.sourceHash);
          if (!context.ok) {
            return err(
              "flowdown_compile_context_invalid",
              `${context.reason} No coding worker was started. Resume the existing planner instead of opening a job input callback.`,
            );
          }
          flowdownPlanHash = context.planHash;
        }
        let verifiedReadiness = workflow.readiness;
        if (ingressProfile.readinessRequired) {
          const readinessVerification = verifyFlowdownPrebuildReadinessRecord(
            workflow.readiness,
            verification.current.sourceHash,
          );
          if (!readinessVerification.ok) {
            const code =
              readinessVerification.reason === "readiness_not_ready"
                ? "flowdown_readiness_not_ready"
                : readinessVerification.reason === "readiness_stale"
                  ? "flowdown_readiness_stale"
                  : "flowdown_readiness_required";
            return err(
              code,
              `${readinessVerification.message} No task was claimed and no worker was started. Return to the build chat; do not use job_request_input for this foreseeable readiness gap.`,
            );
          }
          verifiedReadiness = readinessVerification.readiness;
          if (
            snapshot.readinessReportId !== verifiedReadiness.reportId ||
            snapshot.ingressContractDigest !== verifiedReadiness.ingressContractDigest
          ) {
            return err(
              "flowdown_readiness_stale",
              "The stored readiness result no longer matches the server-verified ingress snapshot. No task was claimed and no worker was started.",
            );
          }
        } else {
          verifiedReadiness = undefined;
          if (snapshot.readinessReportId !== null || snapshot.ingressContractDigest !== null) {
            return err(
              "flowdown_dispatch_permit_stale",
              "The stored workflow has readiness evidence for an ingress type that was not verified. No task was claimed and no worker was started.",
            );
          }
        }
        const dispatchVerification = verifyFlowdownJobDispatchPermit(
          workflow.dispatchPermit,
          verification.current,
          verifiedReadiness,
          ingressProfile.external,
          ingressProfile.readinessRequired,
        );
        if (!dispatchVerification.ok) {
          return err(
            dispatchVerification.reason === "dispatch_permit_stale"
              ? "flowdown_dispatch_permit_stale"
              : "flowdown_dispatch_permit_required",
            `${dispatchVerification.message} No task was claimed and no worker was started. Return to the build chat; do not use job_request_input for this known dispatch gap.`,
          );
        }
      }

      // Lane check: the caller must be this run's coordinator. Refuses
      // a coordinator from one run spawning a worker for a task that
      // belongs to a sibling run on the same job (the c2a0c2e6 class).
      const preCheckTasks = await listTasks(jobId);
      const preCheckTask = preCheckTasks.find((t) => t.id === taskId);
      if (preCheckTask) {
        const auth = await authoriseRunMutation(jobId, preCheckTask.runId, callerSessionKey);
        if (!auth.ok) {
          log.warn(
            {
              evt: "task-mutation-refused",
              tool: "task_spawn_worker",
              job: jobId,
              task: taskId,
              run: preCheckTask.runId,
              session: callerSessionKey,
            },
            auth.reason ?? "cross-lane spawn",
          );
          return err("not_authorised", auth.reason ?? "Cross-lane spawn refused.");
        }
      }

      // Load governor (#138 Phase 3): while conserving, worker spawns are
      // paced (min interval between spawns); at high pressure the claim
      // below refuses outright. Checked BEFORE the claim so a paced refusal
      // needs no rollback.
      const pacing = await governorCheck("worker-pacing", { sessionKey: callerSessionKey });
      if (pacing && !pacing.allow) {
        return err(
          "resource_pressure",
          pacing.reason ?? "Memory pressure: worker spawns are being paced by the load governor. Retry shortly.",
        );
      }

      // Step 1: delegated claim. Uses the same claimTaskInternal helper as
      // the regular task_claim tool, so dependency / plan-approval /
      // status / agent-registration / activity-log / task_sessions rules
      // are identical. callerAgentId is whatever spawned us (coordinator);
      // explicitAgentId is the worker we're delegating to. The mismatch
      // marks this as a delegated claim and records the coordinator's
      // session as role=claim in task_sessions.
      const claim = await claimTaskInternal({
        jobId,
        taskId,
        callerAgentId,
        callerSessionKey,
        explicitAgentId: agentId,
        assignmentReason,
        taskType,
      });
      if (!claim.ok) {
        if (claim.blocked) {
          return ok({
            blocked: true,
            waitingOn: claim.blocked.waitingOn,
            message: "Task is blocked on unfinished dependencies; resolve those before spawning a worker.",
          });
        }
        // A refused claim used to leave no server-side trace at all, while
        // its authorisation sibling above logs every refusal: a coordinator
        // reading not_found back had nothing in the pod log to match it to
        // (#718). Same shape as the sibling, so the two read together.
        log.warn(
          {
            evt: "task-claim-refused",
            tool: "task_spawn_worker",
            job: jobId,
            task: taskId,
            agent: agentId,
            session: callerSessionKey,
            error: claim.error,
          },
          claim.message ?? "task claim refused",
        );
        return err(claim.error, claim.message);
      }

      let flowdownStageReserved = false;
      if (flowdownStage && workflow) {
        const reservation = reserveFlowdownCompileDispatch({
          jobId,
          stage: flowdownStage,
          taskId,
          sourceHash: workflow.verification.sourceHash,
          planHash: flowdownPlanHash,
        });
        if (!reservation.ok) {
          await rollbackClaim({
            jobId,
            taskId,
            callerAgentId,
            callerSessionKey,
            reason: `Flowdown ${flowdownStage} stage was already dispatched to task ${reservation.existing.taskId}`,
          });
          return await flowdownStageAlreadyDispatched(flowdownStage, reservation.existing.taskId, jobId, job);
        }
        flowdownStageReserved = true;
      }

      // Step 2: spawn the worker through the core subagent registry. The
      // synthetic sessionKey keeps the job/task routing convention while the
      // registry adds parent-child control, lifecycle and reactivation. The message header is the task-link
      // instruction; the brief follows it. The worker is expected to
      // call task_link_session on boot to transfer the claim from the
      // coordinator's session to its own.
      //
      // The key follows the platform's job-worker convention
      // `agent:<id>:subagent:job-<jobId>-<runId>` (see
      // deriveRoutingContextFromSessionKey in the runtime's
      // agents/routing/providers.ts). That is what makes the worker run derive
      // taskKind="job" so it matches the operator's `task=job` routing rule (and
      // its fallback chain). A bare-uuid subagent key derives taskKind="run",
      // which misses that rule and falls through to the single-model default
      // chain with NO failover -- so a transient provider overload on the primary
      // surfaces with nowhere to go and jams the worker. The trailing uuid keeps
      // each worker session unique (multiple tasks per run).
      const workerSessionKey = `agent:${agentId}:subagent:job-${jobId}-${claim.task.runId}-${randomUUID()}`;
      const replyId = randomUUID();
      // Resolve the job's workspace and inject the authoritative workspace
      // contract into the header. This pins the worker to the workspace tools
      // with the correct workspaceId/basePath regardless of what the free-text
      // brief says -- the server-side fix for the job 005b8509 phantom-dir bug.
      const workspaceBlock = buildWorkspaceContractBlock(job);
      const message = `${TASK_LINK_HEADER(taskId, jobId)}${workspaceBlock}${BRIEF_MARKER}${brief.trim()}`;
      let spawnReturned = false;
      try {
        recordWorkerSpawn({
          jobId,
          runId: claim.task.runId,
          taskId,
          agentId,
          workerSessionKey,
          parentSessionKey: callerSessionKey,
          coordinatorSessionKey: callerSessionKey,
          // Legacy column name; the value is now the cosmetic reply correlation
          // exposed to the worker and coordinator.
          spawnIdempotencyKey: replyId,
        });
        const result = await spawn({
          requesterSessionKey: callerSessionKey,
          ...(callerDeviceTurn ? { requesterDeviceTurn: callerDeviceTurn } : {}),
          task: message,
          // The chat is named after the job task, not after the task text's
          // first line, which is the worker-init envelope (operator,
          // 2026-09-16). The description is the task's, cut to a sentence's
          // worth by the spawn.
          title: claim.task.title,
          ...(claim.task.description?.trim()
            ? { description: claim.task.description.trim().split(/\r?\n/, 1)[0] }
            : {}),
          sessionKey: workerSessionKey,
          agentId,
          label,
          // A named model pins the worker session exactly as an operator's
          // dashboard pin would, and outranks the taskType route below it
          // (agents/session-model-authority.ts). A model the catalogue does
          // not carry is refused by name inside the spawn, which lands in the
          // catch below with the claim rolled back.
          ...(namedModel ? { model: namedModel } : {}),
          ...(namedEffort?.ok ? { thinking: namedEffort.effort } : {}),
          ...(startOnAuto ? { autoModel: true as const } : {}),
          ...(routeRole ? { routeRole } : {}),
          cleanup: "keep",
          expectsCompletionMessage: false,
          // task_complete/task_fail/task_drop deliver the authoritative event
          // through the durable session-input queue. Never infer a second
          // completion from the worker's final assistant text.
          suppressCompletionAnnounce: true,
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: callerSessionKey,
            sourceTool: "task_spawn_worker",
            // The spawning turn's origin, as its run holds it: a worker of an outside turn stays outside, and one
            // with no stamp is outside too (`sessions/message-origin.ts`).
            ...turnProvenanceStamp(spawningTurnOf(callerDeviceTurn)),
          },
          teamChat: {
            record: {
              threadId: `job:${jobId}:task:${taskId}`,
              replyId,
              fromAgentId: callerAgentId || "coordinator",
              fromSessionKey: callerSessionKey,
              toAgentId: agentId,
              toSessionKey: workerSessionKey,
              deliveryMode: "wake",
              direction: "incoming",
              jobId,
              taskId,
            },
          },
        });
        spawnReturned = true;
        if (result.childSessionKey !== workerSessionKey) {
          throw new Error(`Subagent registry returned unexpected worker session ${result.childSessionKey}.`);
        }
        recordWorkerSpawnResult(workerSessionKey, result.runId);

        // Surface the worker on the Team tab immediately: listJobSessions
        // derives worker rows from task_sessions, and until the booted worker
        // calls task_link_session (a whole LLM turn after spawn) nothing
        // carried its sessionKey -- the tab showed no worker for tens of
        // seconds. The later link row for the same (sessionKey, taskId) just
        // bumps lastActiveAt; listJobSessions dedups the pair.
        recordTaskSession({
          jobId,
          taskId,
          sessionKey: workerSessionKey,
          agentId,
          role: "spawn",
        });

        // Record the worker as in flight for this coordinator so ending the
        // dispatch turn cannot post a false "task completed" announce to the
        // operator chat.
        // Cleared when the worker calls task_complete/fail/drop. See
        // announce-suppression/worker-inflight.ts + the record beside it.
        markWorkerInFlight(callerSessionKey, workerSessionKey);

        // Fetch the freshly claimed task so the response shows the
        // post-claim shape (assignedTo, claimedAt, etc.) without an
        // extra job_status round-trip on the coordinator side. Reuse the
        // `job` resolved above for the workspace contract.
        const refreshed = job ? listTasks(jobId) : null;
        const task = refreshed ? (await refreshed).find((t) => t.id === taskId) : claim.task;

        return ok({
          taskId,
          agentId,
          claimDelegated: true,
          workerSessionKey,
          runId: result.runId,
          replyId,
          label: label ?? null,
          task,
          plan: claim.plan,
          message:
            `Task ${taskId} claimed (delegated to ${agentId}) and worker session spawned at ${workerSessionKey}. ` +
            `Wait for the worker's task lifecycle event before considering this task done. Do NOT call task_spawn_worker again for the same task -- the claim is already held and a second worker would fail to claim and exit.`,
        });
      } catch (error) {
        // Spawn failed but the claim already succeeded. Roll it back so
        // the task isn't stuck "claimed" with no worker on it (which
        // would only get cleaned up after the orchestrator's 15min
        // stuck-task scan reset).
        const detail = (error as Error)?.message ?? String(error);
        if (flowdownStageReserved && flowdownStage && !spawnReturned) {
          releaseFlowdownCompileDispatch(jobId, flowdownStage, taskId);
        }
        markWorkerTerminal({
          workerSessionKey,
          status: "failed",
          error: `spawn_failed: ${detail}`,
        });
        await rollbackClaim({
          jobId,
          taskId,
          callerAgentId,
          callerSessionKey,
          reason: `task_spawn_worker rolled back: spawn failed (${detail})`,
        });
        return err(
          "spawn_failed",
          `Worker spawn failed; claim has been rolled back so the task is back to pending. Detail: ${detail}`,
        );
      }
    },
  };
}

function ok(data: Record<string, unknown>) {
  return {
    content: [{ type: "text", text: JSON.stringify({ status: "ok", ...data }, null, 2) }],
  };
}

function err(code: string, message: string) {
  return {
    content: [{ type: "text", text: JSON.stringify({ status: "error", error: code, message }) }],
  };
}

async function flowdownStageAlreadyDispatched(
  stage: FlowdownCompileDispatchStage,
  taskId: string,
  jobId: string,
  job?: Job | null,
) {
  const label = stage === "planner" ? "reasoning planner" : "coding worker";
  // #613: correct on its own, but it used to be a dead end when the accepted
  // build was the thing that needed correcting -- "resume that worker" is no
  // help once that worker is finished. Name the revision door when there is an
  // accepted build to revise.
  const correction = describeFlowdownCorrectionMove(job) ?? "";
  if (stage === "compiler") {
    // #763: when the reserved task is done, "resume that worker" is not merely
    // unhelpful, it is the move that loops. The coordinator had the finished
    // worker claim a new task, and flow_build then refused that worker on the
    // finished stage, for seven cycles. Say the stage has finished and name the
    // re-seal, which clears it.
    const reserved = (await listTasks(jobId)).find((candidate) => candidate.id === taskId);
    if (isFinishedFlowdownCompilerTask(reserved)) {
      return err(
        "flowdown_compiler_already_dispatched",
        `This Flowdown job's single coding worker was dispatched on task ${taskId}, and that task ${reserved ? "is already done" : "no longer exists"}, so its compile stage has finished. That worker has nothing left to resume, and a second coding worker is not allowed under this seal. Only a re-seal opens a fresh compile stage: return this to the build chat, which re-seals the workflow and calls job_run on this job's run, and that clears the finished stage.${correction}`,
      );
    }
  }
  return err(
    stage === "planner" ? "flowdown_planner_already_dispatched" : "flowdown_compiler_already_dispatched",
    `This Flowdown job already dispatched its single ${label} on task ${taskId}. Resume that worker when needed; a second ${label} is not allowed.${correction}`,
  );
}
