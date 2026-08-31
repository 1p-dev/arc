// Agent tool: flow_build.
//
// The flowdown-compiler worker needs to call flow.build to register a
// compiled artifact (smoke gate + atomic trigger registration + build
// row in flow_builds). Before this tool existed, every worker had to
// either:
//   1. Use `flowdown rpc flow.build` — which fails from worker context
//      because the CLI's auto-discovery of EASY_GATEWAY_URL +
//      OPENCLAW_GATEWAY_TOKEN doesn't fire there;
//   2. Hand-roll a WebSocket gateway client at /tmp/easy-rpc.mjs or
//      /tmp/gateway-rpc.mjs, copying the UI's Ed25519 device-pairing
//      handshake — see the worker session traces under
//      `~/.openclaw/agents/flowdown-compiler/sessions/` for the
//      multiple times this got reinvented (2026-05-15);
//   3. Call /tools/invoke with `flow_runs_start` for the smoke run and
//      then sqlite3-write a `flow_builds` row directly — bypasses
//      validation + trigger registration + the build's audit fields.
//
// All three paths added 5-12 minutes of worker exploration per compile
// and produced inconsistent results. This tool wraps the same
// `runFlowBuild` implementation the gateway RPC uses, so workers just
// call it like any other tool — no env-var dance, no hand-rolled
// WebSocket, no DB hackery.
//
// Pairs with `flow_runs_start` (fire a built flow) and `flow_runs_get`
// (status check) to give the worker the full compile-and-verify loop
// from a single tool surface.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseFlow } from "../../../flowdown/lib/parser.js";
import { bindFlowdownCompilePlan, getFlowdownCompileDispatch, verifyFlowdownCompileContext } from "../../../flowdown/compile-dispatch-registry.js";
import { describeFlowdownCorrectionMove } from "../../../flowdown/builds/correction-move.js";
import { findFlowdownRevisionResumeTarget, verifyFlowdownRevisionBase } from "../../../flowdown/builds/revision.js";

import { getTaggedLogger } from "../../../logging/tagged-log.js";

import { FLOWDOWN_COMPILER_AGENT_ID, verifyFlowdownOperatorPreflightPermit } from "../../../flowdown/builds/operator-preflight.js";
import {
  assertFlowdownModernBuildAcceptance,
  createFlowdownCompilerBuildAdmission,
  runFlowBuild,
} from "../flowRuntimeGateway.js";
import { flowProjectEntityId } from "../../../projects/store.js";
import { ensureProjectEntityLinked } from "../../../projects/entity-links.js";
import { getJob, getJobIdForSession, listJobs } from "../../../jobs/store/jobs.js";
import { listRuns } from "../../../jobs/store/runs.js";
import { listTasks } from "../../../jobs/store/tasks.js";
import { resolveCreationProjectIds } from "../../../projects/store.js";
import { getWorkerRunBySession } from "../../../jobs/store/worker-ledger.js";

const log = getTaggedLogger("flow-build");

type ToolResult =
  | { status: "ok"; [k: string]: unknown }
  | { status: "error"; error: string; message: string; [k: string]: unknown };

function ok(data: Record<string, unknown> = {}): ToolResult {
  return { status: "ok", ...data };
}

function err(code: string, message: string): ToolResult {
  return { status: "error", error: code, message };
}

type FlowBuildRunner = typeof runFlowBuild;

async function verifyFlowdownBuildSeal(input: {
  sessionKey?: string;
  agentId?: string;
  params: Record<string, unknown>;
}): Promise<ToolResult | null> {
  const jobId = input.sessionKey ? getJobIdForSession(input.sessionKey) : null;
  const job = jobId ? await getJob(jobId) : null;
  const workflow = job?.team.config.workflow;

  // A compiler outside a permitted job must not bypass job_create and the
  // operator-present pre-flight by calling flow_build directly.
  if (!workflow || workflow.kind !== "flowdown-compile") {
    const workspaceId = typeof input.params.workspaceId === "string"
      ? input.params.workspaceId.trim()
      : "";
    const flowName = typeof input.params.flowName === "string"
      ? input.params.flowName.trim()
      : "";
    const flowPath = typeof input.params.flowPath === "string"
      ? input.params.flowPath
      : "";
    if (workspaceId && flowName && flowPath) {
      const revisionTarget = findFlowdownRevisionResumeTarget({
        jobs: await listJobs(),
        workspaceId,
        flowName,
        flowPath,
      });
      if (revisionTarget) {
        return {
          status: "error",
          error: "flowdown_revision_requires_resume",
          message:
            `This accepted flow must be revised through its original compile lane. Resume job ${revisionTarget.jobId}, run ${revisionTarget.resumeRunId}, with job_run and operation revise against base build ${revisionTarget.baseBuildId}. No build was accepted.`,
          ...revisionTarget,
          nextTool: "job_run",
        };
      }
    }
    return err(
      "flowdown_preflight_required",
      "flow_build requires the current Flowdown job's server-verified pre-flight. Return to the build chat and use the managed Flowdown compile path; do not request this known input from the job system.",
    );
  }

  if (input.agentId !== FLOWDOWN_COMPILER_AGENT_ID) {
    return err(
      "flowdown_build_caller_invalid",
      "flow_build is reserved for this job's coding-worker agent. Coordinators, planners and ordinary chat agents cannot accept a build.",
    );
  }

  const requestedFlowPath = typeof input.params.flowPath === "string"
    ? path.resolve(input.params.flowPath)
    : "";
  const sealedFlowPath = path.resolve(workflow.flowPath);
  const requestedWorkspaceId = typeof input.params.workspaceId === "string"
    ? input.params.workspaceId.trim()
    : "";
  const sealedWorkspaceId = workflow.workspaceId?.trim() ?? "";
  if (
    requestedFlowPath !== sealedFlowPath
    || requestedWorkspaceId !== sealedWorkspaceId
  ) {
    return err(
      "flowdown_build_scope_mismatch",
      "flow_build does not match the Flowdown source and Workspace sealed onto this job. No build row or trigger change was accepted.",
    );
  }

  const current = verifyFlowdownOperatorPreflightPermit(
    workflow.flowPath,
    workflow.operatorPreflight,
  );
  if (!current.ok) {
    return err(
      current.reason === "permit_invalid"
        ? "flowdown_preflight_required"
        : "flowdown_preflight_stale",
      `${current.message} No build row or trigger change was accepted. Return to the build chat; do not request this foreseeable input from the job system.`,
    );
  }

  const snapshot = workflow.verification;
  const operation = workflow.operation ?? "compile";
  const snapshotOperation = snapshot?.operation ?? "compile";
  const baseBuildId = workflow.baseBuildId?.trim() || null;
  if (
    !snapshot
    || snapshot.version !== 1
    || snapshot.sourceHash !== current.current.sourceHash
    || snapshot.reviewHash !== current.current.reviewHash
    || snapshot.flowPath !== workflow.flowPath
    || snapshot.workspaceId !== sealedWorkspaceId
    || workflow.operatorPreflight.sourceHash !== snapshot.sourceHash
    || workflow.operatorPreflight.reviewHash !== snapshot.reviewHash
    || snapshotOperation !== operation
    || (snapshot.baseBuildId ?? null) !== baseBuildId
  ) {
    return err(
      "flowdown_dispatch_permit_stale",
      "The Flowdown job's server-verified source or review snapshot is missing or stale. No build row or trigger change was accepted.",
    );
  }
  if (
    typeof input.params.sourceText === "string"
    && createHash("sha256").update(input.params.sourceText).digest("hex") !== snapshot.sourceHash
  ) {
    return err(
      "flowdown_build_source_mismatch",
      "flow_build supplied sourceText that does not match the source sealed onto this job. No build row or trigger change was accepted.",
    );
  }

  // Two different failures used to share one code and one message, and the
  // message named the caller for both. A cleared stage therefore told a
  // perfectly valid worker that its session was not recognised, which is the
  // opposite of what the coordinator needed to hear (#458). Separate them, and
  // say which one it is in the journal, because neither is diagnosable after
  // the fact from the tenant's state alone.
  const compilerDispatch = getFlowdownCompileDispatch(jobId!, "compiler");
  if (!compilerDispatch) {
    log.info(
      { evt: "flowdown-build-refused", job: jobId ?? undefined, session: input.sessionKey, reason: "stage_unreserved" },
      "flow_build refused: no compile stage is reserved on this job",
    );
    return err(
      "flowdown_build_stage_unreserved",
      "This job has no reserved Flowdown compile stage, so no session can accept a build for it -- re-sealing the workflow clears the stage. Dispatch a fresh coding worker for the compile stage with task_spawn_worker; do not retry from the previous worker session. No build row or trigger change was written.",
    );
  }
  if (compilerDispatch.sourceHash !== snapshot.sourceHash) {
    log.info(
      { evt: "flowdown-build-refused", job: jobId ?? undefined, session: input.sessionKey, reason: "stage_source_mismatch" },
      "flow_build refused: the reserved compile stage belongs to another source revision",
    );
    return err(
      "flowdown_build_stage_stale",
      "The reserved Flowdown compile stage belongs to another source revision than the one sealed onto this job. Dispatch a fresh compile stage for the current seal. No build row or trigger change was written.",
    );
  }
  const worker = input.sessionKey ? getWorkerRunBySession(input.sessionKey) : null;
  if (
    !worker
    || worker.jobId !== jobId
    || worker.taskId !== compilerDispatch.taskId
    || worker.agentId !== FLOWDOWN_COMPILER_AGENT_ID
  ) {
    log.info(
      {
        evt: "flowdown-build-refused",
        job: jobId ?? undefined,
        session: input.sessionKey,
        reason: worker ? "caller_not_the_reserved_worker" : "caller_has_no_worker_row",
        reservedTask: compilerDispatch.taskId,
        callerTask: worker?.taskId ?? null,
      },
      "flow_build refused: the caller is not this job's reserved coding worker",
    );
    return err(
      "flowdown_build_caller_invalid",
      "flow_build is reserved for this job's single coding-worker session. A coordinator or reasoning-planner session cannot accept a build, and no build row or trigger change was written.",
    );
  }
  const [tasks, runs] = await Promise.all([
    listTasks(jobId!),
    listRuns(jobId!),
  ]);
  const task = tasks.find((candidate) => candidate.id === compilerDispatch.taskId);
  const run = runs.find((candidate) => candidate.id === worker.runId);
  if (
    job!.status !== "active"
    || worker.status !== "running"
    || !task
    || task.runId !== worker.runId
    || task.status !== "claimed"
    || task.assignedTo !== FLOWDOWN_COMPILER_AGENT_ID
    || (Boolean(task.sessionKey) && task.sessionKey !== input.sessionKey)
    || !run
    || run.status !== "active"
  ) {
    return err(
      "flowdown_build_caller_inactive",
      "The sealed Flowdown compiler job, run, task or worker session is no longer active. No build row or trigger change was written; the coordinator must retry and resume this job's existing compiler task and session."
      // #613: resuming is impossible once that session has ended, and this
      // refusal was one of the three that left a corrected artifact nowhere to
      // go. If the flow already has an accepted build, revision is the door.
      + (describeFlowdownCorrectionMove(job) ?? ""),
    );
  }
  if (input.params.status !== "failed") {
    assertFlowdownModernBuildAcceptance(input.params);
  }
  if (operation === "revise") {
    let flowName: string;
    try {
      flowName = parseFlow(fs.readFileSync(workflow.flowPath, "utf8"), "FLOW.md").name;
    } catch {
      return err(
        "flowdown_preflight_stale",
        "The revised Flowdown source can no longer be read. No build row or trigger change was accepted.",
      );
    }
    const revisionBase = verifyFlowdownRevisionBase({
      baseBuildId: baseBuildId ?? "",
      workspaceId: sealedWorkspaceId,
      flowName,
      flowPath: workflow.flowPath,
    });
    if (!revisionBase.ok) {
      return err(`flowdown_${revisionBase.reason}`, revisionBase.message);
    }
  } else {
    const context = verifyFlowdownCompileContext(job!, snapshot.sourceHash);
    if (!context.ok) {
      return err(
        "flowdown_compile_context_stale",
        `${context.reason} No build row or trigger change was accepted; correct the compile context before its binding point, or return to the coordinator for a fresh compile stage.`,
      );
    }
    const boundDispatch = compilerDispatch.planHash
      ? compilerDispatch
      : bindFlowdownCompilePlan({
          jobId: jobId!,
          taskId: compilerDispatch.taskId,
          planHash: context.planHash,
        });
    if (!boundDispatch || boundDispatch.planHash !== context.planHash) {
      return err(
        "flowdown_compile_context_stale",
        "The Flowdown plan.md changed or became invalid after the compiler context was bound. No build row or trigger change was accepted; return to the coordinator for a fresh compile stage.",
      );
    }
  }

  return null;
}

export function createFlowBuildTool(
  sessionKey?: string,
  agentId?: string,
  runBuild: FlowBuildRunner = runFlowBuild,
) {
  return {
    name: "flow_build",
    label: "Build Flow",
    description:
      "Register a compiled flow artifact (the v4 build acceptance gate). Spawns the artifact under " +
      "FLOWDOWN_ACCEPTANCE_SMOKE=1 and executes every acceptance case independently, " +
      "writes a flow_builds row, and atomically registers any triggerSubscriptions from the manifest. " +
      "Pass `workspaceId`, `flowName`, an absolute `flowPath` (relative paths break trigger registration), " +
      "the `artifact` spec ({command, args, cwd}), and one or more independent `smokeRuns` cases " +
      "({name?, input?, trigger?, tape?, expectedResult:{code}}). State-machine cases require the exact successful result code. Legacy top-level `smokeTape` and `smokeInput` are rejected. " +
      "Returns {build, acceptance, triggers}. Use this in compile " +
      "workers — never hand-roll a WebSocket gateway client. For an AGENT-shape flow (`shape: agent` in " +
      "the FLOW.md) OMIT `artifact`: the build instantiates the shared concierge backbone for you (no codegen).",
    parameters: {
      type: "object",
      required: ["workspaceId", "flowName", "flowPath"],
      properties: {
        workspaceId: { type: "string", description: "Target workspace id." },
        flowName: { type: "string", description: "Flow name (matches the directory under flows/)." },
        flowPath: {
          type: "string",
          description:
            "Absolute path to the FLOW.md source. Relative paths cause empty trigger registration " +
            "because the gateway can't re-read the source during trigger setup.",
        },
        artifact: {
          type: "object",
          description: "Artifact spec: {command, args?, cwd?, env?}. Required for state-machine flows; OMIT for agent flows (auto-instantiated from the backbone).",
          properties: {
            command: { type: "string" },
            args: { type: "array", items: { type: "string" } },
            cwd: { type: "string" },
            env: { type: "object" },
          },
        },
        smokeTape: {
          type: "array",
          description:
            "Rejected legacy field. Put the case-local tape inside smokeRuns[].tape.",
          items: { type: "object" },
        },
        smokeRuns: {
          type: "array",
          description:
            "Ordered, independent acceptance cases. Every item starts a separate runtime run; cases are never " +
            "flattened together. Supply input directly, or trigger:{payload:{...}} to derive the real trigger " +
            "start envelope from triggerSubscriptions. Tape entries drive asks/replies for that case only. " +
            "Every state-machine case names its intended successful branch as expectedResult:{code}. Every reached agent call requires an exact {for:'call_agent:conversation=<id>:step=<step>',payload:<schema-valid reply>} fixture. Every reached child flow requires {for:'ask_flow:flowName=<name>[:step=<step>]',payload:<schema-valid result>}. Missing fixtures fail before provider or child dispatch. Human prose replies still use the real suspend/resume path.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Short case label used in acceptance evidence and failures." },
              input: { type: "object", description: "Explicit start input for this case." },
              trigger: {
                type: "object",
                description: "Trigger fixture, normally {payload:{...}}. The matching triggerSubscriptions declaration is added to the start input.",
                properties: {
                  payload: { type: "object" },
                },
              },
              tape: {
                type: "array",
                description: "Case-local ask/await payloads and prose replies.",
                items: { type: "object" },
              },
              expectedResult: {
                type: "object",
                description:
                  "Exact successful business outcome expected from this case. Required for state-machine builds; use a handled positive code, not an error-shaped code.",
                required: ["code"],
                properties: {
                  code: { type: "string" },
                },
              },
            },
          },
        },
        smokeInput: {
          type: "object",
          description: "Rejected legacy field. Put the case input inside smokeRuns[].input.",
        },
        sourceText: { type: "string", description: "Optional FLOW.md content for the build's audit trail." },
        triggerSubscriptions: {
          type: "array",
          description: "Trigger subscriptions to register on acceptance.",
          items: { type: "object" },
        },
        bindings: {
          type: "object",
          description: "Bindings spec (e.g. credentials env-var declarations).",
        },
        compileReport: {
          type: "object",
          description: "Compiler-supplied report (compiled-with version, decisions, etc.) for audit.",
        },
        specHashes: {
          type: "object",
          description: "Hash map for spec change detection.",
        },
        status: {
          type: "string",
          description: "'built' (default — runs smoke) or 'failed' (records the failed-build row without smoke).",
        },
        smokeTimeoutMs: {
          type: "number",
          description: "Smoke run timeout in ms (clamped to a sane range by the runtime).",
        },
        triggerState: {
          type: "string",
          enum: ["active", "draft", "disabled"],
          description:
            "Initial trigger state. External ingress is always staged inert: omit this or pass 'disabled', " +
            "then use the activation readiness check before flow_triggers_set_state. 'active' is accepted only for non-external triggers such as schedules.",
        },
        project_id: {
          type: "string",
          description: "Optional project id or name. Defaults to the current chat's project.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>): Promise<ToolResult> {
      // Guard against the LLM-misfire pattern where the worker emits
      // flow_build when it meant flow_triggers_list / flowdown_scan_scripts.
      // Symptom: artifact.command is a no-op shell ("true", "false",
      // "echo", ":") OR the workspaceId / flowName / flowPath look
      // like placeholder values ("bad", "x", "/x"). These calls
      // would otherwise insert real failed-build rows in flow_builds
      // and pollute the audit trail. Reject WITHOUT recording.
      const artifact = params.artifact as { command?: unknown } | undefined;
      const command = typeof artifact?.command === "string" ? artifact.command.trim() : "";
      const NOOP_COMMANDS = new Set(["true", "false", "echo", ":", "noop"]);
      if (NOOP_COMMANDS.has(command)) {
        return err(
          "rejected_placeholder_artifact",
          `flow_build rejected: artifact.command="${command}" is a no-op shell, which indicates an accidental call. ` +
          `If you meant to list triggers, call flow_triggers_list. If you meant to scan helper scripts, call ` +
          `flowdown_scan_scripts. Note: stale trigger rows clean themselves on the next accepted flow_build — you do NOT ` +
          `need a pre-build cleanup. Re-check your tool name and arguments before retrying. No flow_builds row was written.`,
        );
      }
      const ws = typeof params.workspaceId === "string" ? params.workspaceId : "";
      const flowName = typeof params.flowName === "string" ? params.flowName : "";
      const flowPath = typeof params.flowPath === "string" ? params.flowPath : "";
      if (
        ws === "bad" || ws === "x" || ws.length < 8 ||
        flowName === "x" || flowName === "test" || flowName.length < 2 ||
        flowPath === "/x" || flowPath.length < 8
      ) {
        return err(
          "rejected_placeholder_artifact",
          `flow_build rejected: workspaceId/flowName/flowPath look like placeholder values ` +
          `(ws="${ws}", flowName="${flowName}", flowPath="${flowPath}"). ` +
          `Re-check your tool name and arguments before retrying. No flow_builds row was written.`,
        );
      }

      try {
        // Recheck immediately before resolving the final project context and
        // entering the accepted-build mutation boundary. runFlowBuild also
        // checks that FLOW.md stays unchanged across smoke and commit.
        const sealError = await verifyFlowdownBuildSeal({ sessionKey, agentId, params });
        if (sealError) return sealError;
        const projectIds = resolveCreationProjectIds({
          projectId: params.project_id,
          sessionKey,
        });
        const executionProjectId = projectIds[0];
        if (!executionProjectId || projectIds.length !== 1) {
          throw new Error("flow_build requires exactly one execution Project.");
        }
        const result = await runBuild(
          { ...params, executionProjectId },
          createFlowdownCompilerBuildAdmission(),
        );
        ensureProjectEntityLinked("flow", flowProjectEntityId(ws, flowName), projectIds);
        return ok({
          build: result.build,
          acceptance: result.acceptance,
          triggers: result.triggers,
          credentials: result.credentials,
        });
      } catch (e) {
        return err("flow_build_failed", (e as Error).message);
      }
    },
  };
}
