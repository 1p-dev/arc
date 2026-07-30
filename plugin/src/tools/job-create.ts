import { randomUUID } from "crypto";
import fs from "node:fs";
import * as path from "path";
import { parseFlow } from "../../../flowdown/lib/parser.js";
import { JobCreateInput, COORDINATOR_AGENT_ID } from "../tool-schemas.js";
import {
  insertRun,
  listJobs,
  persistJobRecord,
  publishJobSaved,
  saveJob,
  updateRun,
} from "../registry.js";
import { initLocalWorkspace, jobDirInWorkspace } from "../workspace.js";
import { resolveWorkspaceIdForLocalPathSync } from "../coordination-context.js";
import type {
  FlowdownCompileWorkflow,
  FlowdownCompileWorkflowRequest,
  Job,
  Run,
  SandboxConfig,
  WorkspaceRef,
} from "../types.js";
import { linkEntity } from "../projects.js";
import { resolveProjectDefaultWorkspace } from "../project-setup.js";
import { requireWorkspaceAccess, type WorkspaceCallerContext } from "../workspace-access.js";
import {
  classifyFlowdownCompileComplexity,
  FLOWDOWN_COMPILER_AGENT_ID,
  verifyFlowdownOperatorPreflightPermit,
} from "../flowdownOperatorPreflight.js";
import {
  classifyFlowdownIngress,
  type FlowdownIngressProfile,
} from "../flowdownIngress.js";
import { verifyIssuedFlowReadinessReport } from "../flowReadinessRegistry.js";
import {
  consumeIssuedFlowdownJobDispatchPermit,
  verifyIssuedFlowdownJobDispatchPermit,
} from "../flowdownDispatchPermitRegistry.js";
import { resolveAgentFlowPath } from "./flowdown-lint.js";
import { resolveCreationProjectIds } from "./project-context.js";

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function toSlug(value: string): string {
  const normalized = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const slug = normalized
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "job";
}

function looksLikeSlugOrId(value: string): boolean {
  return /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(value) || /[0-9a-f]{8,}/i.test(value);
}

function toTitleCase(value: string): string {
  return value
    .split(" ")
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
}

function humanTitleFromSlug(slug: string): string {
  const parts = slug
    .split("-")
    .filter((part) => part.length > 0 && !/^\d{8,}$/.test(part));
  if (parts.length === 0) return "Untitled Job";
  return toTitleCase(parts.slice(0, 8).join(" "));
}

function clipText(value: string, max: number): string {
  if (value.length <= max) return value;
  const clipped = value.slice(0, max);
  const boundary = Math.max(clipped.lastIndexOf(". "), clipped.lastIndexOf(", "), clipped.lastIndexOf(" "));
  const cut = boundary > Math.floor(max * 0.6) ? clipped.slice(0, boundary).trimEnd() : clipped.trimEnd();
  return `${cut}...`;
}

function buildJobMetadata(input: { title: string; description: string; slug?: string; shortDescription?: string }) {
  const rawTitle = normalizeWhitespace(input.title || "");
  const rawDescription = normalizeWhitespace(input.description || "");
  const explicitSlug = normalizeWhitespace(input.slug || "");
  const autoSlugSeed = rawTitle || rawDescription || "job";
  let slug = toSlug(explicitSlug || autoSlugSeed);
  if (!explicitSlug) {
    const cleaned = slug
      .split("-")
      .filter((part) => !/^\d{7,}$/.test(part))
      .join("-");
    slug = cleaned || toSlug(autoSlugSeed.replace(/\d+/g, " "));
  }

  const titleSource = rawTitle && !looksLikeSlugOrId(rawTitle) ? rawTitle : humanTitleFromSlug(slug);
  const title = clipText(titleSource, 90);

  const shortSource = normalizeWhitespace(input.shortDescription || rawDescription || `Work for ${title}`);
  const shortDescription = clipText(shortSource, 160);

  const description = rawDescription || shortDescription;
  return { slug, title, shortDescription, description };
}

export function resolveJobCreatedBySession(
  callerSessionKey: string | undefined,
  teamChat:
    | {
        direction?: string;
        fromSessionKey?: string;
        toSessionKey?: string;
      }
    | undefined,
): string | undefined {
  const fromSessionKey = teamChat?.fromSessionKey?.trim();
  if (
    callerSessionKey &&
    teamChat?.direction === "incoming" &&
    teamChat.toSessionKey === callerSessionKey &&
    fromSessionKey
  ) {
    return fromSessionKey;
  }
  return callerSessionKey;
}

export type StartJobCoordinator = (params: {
  requesterSessionKey: string;
  task: string;
  agentId: string;
  sessionKey: string;
  label: string;
  routeRole?: string;
  cleanup: "keep";
  expectsCompletionMessage: false;
  suppressCompletionAnnounce: true;
  inputProvenance: {
    kind: "inter_session";
    sourceSessionKey: string;
    sourceTool: "job_create";
  };
}) => Promise<{ runId: string; childSessionKey: string }>;

export function createJobCreateTool(
  callerAgentId?: string,
  callerSessionKey?: string,
  maxSpawnDepth?: number,
  createdBySessionKey?: string,
  startCoordinator?: StartJobCoordinator,
  workspaceDir: string = process.cwd(),
  callerContext: WorkspaceCallerContext = {},
) {
  return {
    name: "job_create",
    label: "Create Job",
    description:
      "Create a new job. By default, creates a run and durably starts its coordinator in the same tool call (set autoRun: false to create without running). A job with a flowdown-compiler member must include a current typed workflow permit from the operator-present build-chat pre-flight; missing or stale permits stop creation before anything is written. When workspaces is omitted, the job uses the single resolved Project's default Workspace. An explicit local Workspace wins when it is registered and the caller, coordinator, and every declared worker have manage access in that Project. If any required Workspace access or the Project default is unavailable, creation stops before writing anything and explains how to repair it.",
    parameters: JobCreateInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as {
        title: string;
        slug?: string;
        shortDescription?: string;
        description: string;
        members?: Array<{ agentId: string; role: string; capabilities?: string[] }>;
        config?: {
          planApproval?: boolean;
          maxSpawnDepth?: number;
          maxPingPongTurns?: number;
          requirePlanning?: boolean;
          sandbox?: SandboxConfig;
        };
        workspaces?: WorkspaceRef[];
        autoRun?: boolean;
        strategy?: string;
        project_id?: string;
        workflow?: FlowdownCompileWorkflowRequest;
      };
      const metadata = buildJobMetadata(input);
      const autoRun = input.autoRun !== false;
      const MIN_SPAWN_DEPTH = 2;
      if (autoRun && maxSpawnDepth !== undefined && maxSpawnDepth < MIN_SPAWN_DEPTH) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "coordinator_spawn_depth_unavailable",
              message: `Job delegation requires agents.defaults.subagents.maxSpawnDepth >= ${MIN_SPAWN_DEPTH} in the gateway config (currently ${maxSpawnDepth}). No job was created.`,
            }),
          }],
        };
      }
      if (autoRun && (!callerSessionKey || !startCoordinator)) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "coordinator_start_unavailable",
              message: "The coordinator runtime is unavailable, so no job was created.",
            }),
          }],
        };
      }
      let projectIds: string[];
      try {
        projectIds = resolveCreationProjectIds({ projectId: input.project_id, sessionKey: callerSessionKey });
      } catch (error) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "project_not_found", message: (error as Error).message }) }],
        };
      }
      if (projectIds.length !== 1) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              error: "job_requires_single_project",
              message: "A job must resolve to exactly one Project before its Workspace access can be checked.",
            }),
          }],
        };
      }

      const hasFlowdownCompilerMember = (input.members ?? [])
        .some((member) => member.agentId.trim() === FLOWDOWN_COMPILER_AGENT_ID);
      const requestsFlowdownWorkflow = input.workflow !== undefined;
      let verifiedWorkflow: FlowdownCompileWorkflow | undefined;
      if (hasFlowdownCompilerMember || requestsFlowdownWorkflow) {
        if (!input.workflow || input.workflow.kind !== "flowdown-compile") {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: "flowdown_preflight_required",
                message:
                  "A Flowdown compiler job requires a structured workflow permit from flowdown_check_capabilities. Complete operator pre-flight interactively in the build chat before creating the job.",
              }),
            }],
          };
        }

        let resolvedFlowPath: string;
        let flowWorkspaceRoot: string;
        try {
          const resolution = await resolveAgentFlowPath({
            rawPath: input.workflow.flowPath,
            workspaceId: input.workflow.workspaceId,
            workspaceDir,
            context: { ...callerContext, projectId: projectIds[0] },
          });
          resolvedFlowPath = resolution.resolved;
          flowWorkspaceRoot = resolution.workspaceRoot;
        } catch (error) {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: "flowdown_preflight_invalid",
                message: `The Flowdown source could not be resolved for this Project: ${error instanceof Error ? error.message : String(error)}. No job was created.`,
              }),
            }],
          };
        }

        const verification = verifyFlowdownOperatorPreflightPermit(
          resolvedFlowPath,
          input.workflow.operatorPreflight,
        );
        if (!verification.ok) {
          const error = verification.reason === "permit_invalid"
            ? "flowdown_preflight_required"
            : verification.reason === "permit_stale"
              ? "flowdown_preflight_stale"
              : verification.reason === "preflight_incomplete"
                ? "flowdown_preflight_incomplete"
                : "flowdown_preflight_invalid";
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error,
                message: `${verification.message} No job was created.`,
                preflightStatus: verification.current?.status,
              }),
            }],
          };
        }

        let ingressProfile: FlowdownIngressProfile;
        let complexity: ReturnType<typeof classifyFlowdownCompileComplexity>;
        try {
          const parsedFlow = parseFlow(fs.readFileSync(resolvedFlowPath, "utf8"), "FLOW.md");
          ingressProfile = classifyFlowdownIngress(parsedFlow);
          complexity = classifyFlowdownCompileComplexity(parsedFlow);
        } catch {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: "flowdown_preflight_stale",
                message: "The Flowdown source could not be read and classified. Return to the build chat and repeat pre-flight. No job was created.",
              }),
            }],
          };
        }
        const canonicalWorkspaceId = resolveWorkspaceIdForLocalPathSync(flowWorkspaceRoot)
          ?? input.workflow.workspaceId?.trim()
          ?? "";
        let verifiedReadiness = input.workflow.readiness;
        if (ingressProfile.readinessRequired) {
          const readinessVerification = verifyIssuedFlowReadinessReport({
            readiness: input.workflow.readiness,
            sourceHash: verification.current.sourceHash,
            flowPath: resolvedFlowPath,
            workspaceId: canonicalWorkspaceId,
            ingressContractDigest: input.workflow.readiness?.ingressContractDigest ?? "",
            requireFresh: true,
          });
          if (!readinessVerification.ok) {
            const error = readinessVerification.reason === "readiness_not_ready"
              ? "flowdown_readiness_not_ready"
              : readinessVerification.reason === "readiness_stale"
                ? "flowdown_readiness_stale"
                : readinessVerification.reason === "readiness_not_issued"
                  ? "flowdown_readiness_not_issued"
                  : readinessVerification.reason === "readiness_expired"
                    ? "flowdown_readiness_expired"
                    : "flowdown_readiness_required";
            return {
              content: [{
                type: "text",
                text: JSON.stringify({
                  error,
                  message: `${readinessVerification.message} Complete the ingress check interactively in the build chat. No job was created.`,
                }),
              }],
            };
          }
          verifiedReadiness = readinessVerification.readiness;
        } else {
          verifiedReadiness = undefined;
        }

        const dispatchVerification = verifyIssuedFlowdownJobDispatchPermit({
          permit: input.workflow.dispatchPermit,
          current: verification.current,
          readiness: verifiedReadiness,
          externalIngress: ingressProfile.external,
          readinessRequired: ingressProfile.readinessRequired,
          flowPath: resolvedFlowPath,
          workspaceId: canonicalWorkspaceId,
        });
        if (!dispatchVerification.ok) {
          const error = dispatchVerification.reason === "dispatch_permit_stale"
            ? "flowdown_dispatch_permit_stale"
            : dispatchVerification.reason === "dispatch_permit_not_issued"
              ? "flowdown_dispatch_permit_not_issued"
              : dispatchVerification.reason === "dispatch_permit_expired"
                ? "flowdown_dispatch_permit_expired"
                : dispatchVerification.reason === "dispatch_permit_consumed"
                  ? "flowdown_dispatch_permit_consumed"
              : "flowdown_dispatch_permit_required";
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error,
                message: `${dispatchVerification.message} No job was created.`,
              }),
            }],
          };
        }

        verifiedWorkflow = {
          kind: "flowdown-compile",
          flowPath: resolvedFlowPath,
          workspaceId: canonicalWorkspaceId || undefined,
          operatorPreflight: {
            version: 1,
            sourceHash: verification.current.sourceHash,
            reviewHash: verification.current.reviewHash,
            token: verification.current.token!, // secret-scan-ok: carries a verified admission nonce.
          },
          readiness: verifiedReadiness,
          dispatchPermit: dispatchVerification.permit,
          verification: {
            version: 1,
            verifiedAt: new Date().toISOString(),
            sourceHash: verification.current.sourceHash,
            reviewHash: verification.current.reviewHash,
            capabilityReportDigest: dispatchVerification.permit.capabilityReportDigest,
            externalIngress: ingressProfile.external,
            readinessRequired: ingressProfile.readinessRequired,
            readinessReportId: verifiedReadiness?.reportId ?? null,
            ingressContractDigest: verifiedReadiness?.ingressContractDigest ?? null,
            flowPath: resolvedFlowPath,
            workspaceId: canonicalWorkspaceId,
            complexity,
          },
        };
      }

      const existing = await listJobs();
      if (existing.some((j) => (j.slug ?? toSlug(j.title)) === metadata.slug)) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "job_exists", message: `A job with slug "${metadata.slug}" already exists.` }) }],
        };
      }

      const id = randomUUID();
      const now = new Date().toISOString();
      const requested = input.workspaces?.length ? input.workspaces : [{ provider: "local", uri: "" } as WorkspaceRef];
      const needsProjectDefault = requested.some(
        (workspace) => workspace.provider === "local" && !workspace.uri?.trim(),
      );
      let projectDefaultWorkspace: Awaited<ReturnType<typeof resolveProjectDefaultWorkspace>> | null = null;
      if (needsProjectDefault) {
        try {
          projectDefaultWorkspace = await resolveProjectDefaultWorkspace(projectIds[0]);
        } catch (error) {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: "project_default_workspace_unavailable",
                message: error instanceof Error ? error.message : String(error),
                projectId: projectIds[0],
                repair: "Run project_admin with action set_default_workspace, or choose an explicit Workspace.",
              }),
            }],
          };
        }
      }

      // Validate every registered explicit Workspace before creating any Job
      // directories. A Job writes beneath that Workspace, so use-only access
      // is insufficient. Resolve the ID from the URI rather than trusting an
      // undeclared caller-supplied workspaceId.
      const explicitWorkspaceIds = new Map<number, string>();
      const workspaceIdsByIndex = new Map<number, string>();
      if (projectDefaultWorkspace) {
        for (let index = 0; index < requested.length; index += 1) {
          const item = requested[index];
          if (item.provider === "local" && !item.uri?.trim()) {
            workspaceIdsByIndex.set(index, projectDefaultWorkspace.id);
          }
        }
      }
      for (let index = 0; index < requested.length; index += 1) {
        const item = requested[index];
        if (item.provider !== "local" || !item.uri?.trim()) continue;
        const matchedWorkspaceId = resolveWorkspaceIdForLocalPathSync(item.uri);
        if (!matchedWorkspaceId) {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: "workspace_not_registered",
                message: "Register the local path as a Workspace before assigning it to a Project Job.",
              }),
            }],
          };
        }
        try {
          await requireWorkspaceAccess(
            matchedWorkspaceId,
            {
              agentId: callerAgentId,
              sessionKey: callerSessionKey,
              projectId: projectIds[0],
            },
            "manage",
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: message.split(":", 1)[0],
                message,
                workspaceId: matchedWorkspaceId,
              }),
            }],
          };
        }
        explicitWorkspaceIds.set(index, matchedWorkspaceId);
        workspaceIdsByIndex.set(index, matchedWorkspaceId);
      }

      // The creator's owner access is not proof that the job team can use the
      // same Workspace. Check every agent before mkdir, persistence, or spawn.
      // This rejects private agent Workspaces while allowing standalone
      // Workspaces connected to the job Project with manage access.
      const jobAgentIds = [...new Set([
        COORDINATOR_AGENT_ID,
        ...(input.members ?? []).map((member) => member.agentId.trim()).filter(Boolean),
      ])];
      for (const [workspaceIndex, workspaceId] of workspaceIdsByIndex) {
        for (const agentId of jobAgentIds) {
          try {
            await requireWorkspaceAccess(
              workspaceId,
              { agentId, projectId: projectIds[0] },
              "manage",
            );
          } catch (error) {
            const cause = error instanceof Error ? error.message : String(error);
            return {
              content: [{
                type: "text",
                text: JSON.stringify({
                  error: "job_workspace_agent_manage_access_required",
                  message: `Job agent "${agentId}" needs write access to Workspace ${workspaceId} before this job can start. Use a standalone Workspace linked to the job Project with manage access, or grant the required write access first. Owner-bound agent Workspaces cannot be shared with a job team.`,
                  cause,
                  agentId,
                  workspaceId,
                  workspaceIndex,
                  projectId: projectIds[0],
                  requiredAccess: "manage",
                }),
              }],
            };
          }
        }
      }

      const workspaces: WorkspaceRef[] = [];
      for (let index = 0; index < requested.length; index += 1) {
        const item = requested[index];
        if (item.provider === "local") {
          const explicitUri = typeof item.uri === "string" && item.uri.trim().length > 0;

          if (explicitUri) {
            // The preflight resolved this URI to an accessible registered
            // Workspace. The job lives inside that Workspace; compute the
            // convention basePath (jobs/<YYYY>/<Month>/<slug>) so the UI Plan
            // tab and file links resolve correctly.
            const matchedWorkspaceId = explicitWorkspaceIds.get(index);
            if (!matchedWorkspaceId) throw new Error("workspace_not_registered");
            // When the URI matches a registered workspace, compute the
            // convention basePath AND mkdir it. The empty-URI branch
            // creates the subdir via initLocalWorkspace(jobAbsPath); the
            // explicit-URI branch used to only init the workspace root,
            // leaving the scoped subdir missing -- which then ENOENT'd
            // any UI tab that tried to stat it.
            const jobAbsPath = jobDirInWorkspace(item.uri, metadata.slug);
            const jobRelPath = path.relative(item.uri, jobAbsPath).replace(/\\/g, "/");
            await initLocalWorkspace(id, jobAbsPath);
            workspaces.push({
              provider: "local",
              uri: item.uri,
              mountPath: item.mountPath,
              label: item.label,
              workspaceId: matchedWorkspaceId,
              path: jobRelPath,
            });
          } else {
            // Default: create a subdirectory under the default workspace's
            // jobs/ tree. Storage shape MUST match the explicit-URI branch
            // above: uri = workspace ROOT, path = relative job subdir.
            // Historically this branch set uri = jobAbsPath (the full
            // job-scoped path) AND path = jobRelPath, with the subdir
            // duplicated between them; that broke URI-keyed matching in
            // updatePlanTimestampForWorkspace (and any other consumer that
            // expects `uri` to mean "workspace root"). See engram inbox
            // 2026-05-20-workspace-scoping-four-pieces.md.
            if (!projectDefaultWorkspace) throw new Error("project_default_workspace_unavailable");
            const jobAbsPath = jobDirInWorkspace(projectDefaultWorkspace.localPath, metadata.slug);
            const jobRelPath = path.relative(projectDefaultWorkspace.localPath, jobAbsPath).replace(/\\/g, "/");
            await initLocalWorkspace(id, jobAbsPath);
            workspaces.push({
              provider: "local",
              uri: projectDefaultWorkspace.localPath,
              mountPath: item.mountPath,
              label: item.label,
              workspaceId: projectDefaultWorkspace.id,
              path: jobRelPath,
            });
          }
        } else {
          workspaces.push(item);
        }
      }

      const coordinationSessionKey = `agent:${COORDINATOR_AGENT_ID}:subagent:job-${id}-init`;

      const job: Job = {
        id,
        slug: metadata.slug,
        title: metadata.title,
        shortDescription: metadata.shortDescription,
        description: metadata.description,
        status: "active",
        createdAt: now,
        updatedAt: now,
        workspaces,
        team: {
          coordinator: {
            agentId: COORDINATOR_AGENT_ID,
            role: "coordinator",
            mode: "delegate",
          },
          members: input.members ?? [],
          config: {
            planApproval: input.config?.planApproval ?? false,
            maxSpawnDepth: input.config?.maxSpawnDepth,
            maxPingPongTurns: input.config?.maxPingPongTurns,
            requirePlanning: input.config?.requirePlanning ?? false,
            sandbox: input.config?.sandbox?.enabled ? input.config.sandbox : undefined,
            workflow: verifiedWorkflow,
          },
        },
        runs: [],
        createdByAgent: callerAgentId || undefined,
        createdBySession: createdBySessionKey || callerSessionKey || undefined,
        plan: undefined,
        planUpdatedAt: undefined,
      };

      if (verifiedWorkflow) {
        let consumption: ReturnType<typeof consumeIssuedFlowdownJobDispatchPermit>;
        try {
          consumption = consumeIssuedFlowdownJobDispatchPermit({
            token: verifiedWorkflow.dispatchPermit.token, // secret-scan-ok: consumes a verified admission nonce.
            jobId: id,
            persistJob: () => persistJobRecord(job),
          });
        } catch {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: "flowdown_job_persistence_failed",
                message: "The Flowdown job could not be persisted. Its dispatch permit was not consumed, so the same reviewed request can be retried.",
              }),
            }],
          };
        }
        if (!consumption.ok) {
          const error = consumption.reason === "dispatch_permit_consumed"
            ? "flowdown_dispatch_permit_consumed"
            : consumption.reason === "dispatch_permit_expired"
              ? "flowdown_dispatch_permit_expired"
              : "flowdown_dispatch_permit_not_issued";
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error,
                message: `${consumption.message} Re-run flowdown_check_capabilities in the build chat. No job was created.`,
              }),
            }],
          };
        }
        publishJobSaved(job.id);
      } else {
        await saveJob(job);
      }
      linkEntity("job", id, projectIds);

      if (!autoRun) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ...job, coordinationSessionKey }, null, 2) }],
        };
      }

      const strategy = input.strategy ?? "captain";
      const run: Run = {
        id: randomUUID(),
        jobId: id,
        instruction: job.description,
        createdAt: now,
        status: "active",
        tasks: [],
        dependsOn: [],
        plan: undefined,
        summary: undefined,
        order: 0,
        coordinatorSessionKey: undefined,
      };

      const runSessionKey = `agent:${COORDINATOR_AGENT_ID}:subagent:job-${id}-${run.id}`;
      run.coordinatorSessionKey = runSessionKey;

      // Don't pre-create a Setup & Plan task. The coordinator decides on
      // wake whether the job actually needs a planning phase (see
      // job-coordinator skill, Step 0.5 triviality gate). Pre-spawning
      // forces every trivial job through a drop-then-create dance and
      // adds an unhandled-failure alert vector for no benefit. The
      // coordinator's first turn calls job_status, classifies the job,
      // and creates the right tasks itself.
      job.runs.push(run.id);
      job.updatedAt = now;

      await insertRun(run);
      await saveJob(job);

      // The full coordinator protocol is injected server-side via the
      // before_prompt_build hook (appendSystemContext), so we only pass
      // the essentials here to keep the spawn call small.
      const suggestedTask = [
        `Coordinate job "${job.title}".`,
        `Job ID: ${id}`,
        `Run ID: ${run.id}`,
        `Strategy: ${strategy}`,
        `Instruction: ${job.description}`,
      ].join("\n");

      let coordinatorStart: Awaited<ReturnType<StartJobCoordinator>>;
      try {
        coordinatorStart = await startCoordinator!({
          requesterSessionKey: callerSessionKey!,
          task: suggestedTask,
          agentId: job.team.coordinator.agentId,
          sessionKey: runSessionKey,
          label: job.title,
          ...(verifiedWorkflow ? { routeRole: "reasoning" } : {}),
          cleanup: "keep",
          expectsCompletionMessage: false,
          suppressCompletionAnnounce: true,
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: callerSessionKey!,
            sourceTool: "job_create",
          },
        });
        if (coordinatorStart.childSessionKey !== runSessionKey) {
          throw new Error("The coordinator started in an unexpected session.");
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await updateRun(run.id, {
          status: "failed",
          summary: `Coordinator start failed: ${message}`,
        });
        const details = {
          status: "error",
          error: "coordinator_start_failed",
          message,
          jobId: job.id,
          runId: run.id,
          coordinatorSessionKey: runSessionKey,
          coordinationSessionKey: runSessionKey,
          sessionKey: runSessionKey,
        };
        return {
          content: [{ type: "text", text: JSON.stringify(details) }],
          details,
          isError: true,
        };
      }

      const summary = [
        `Job "${job.title}" created (ID: ${job.id}).`,
        `Run ${run.id} is active.`,
        `Coordinator accepted in ${runSessionKey}.`,
      ].join("\n");

      const details = {
        status: "accepted",
        jobId: job.id,
        runId: run.id,
        coordinatorRunId: coordinatorStart.runId,
        coordinatorAgentId: job.team.coordinator.agentId,
        coordinatorSessionKey: runSessionKey,
        coordinationSessionKey: runSessionKey,
        sessionKey: runSessionKey,
        suggestedTask,
      };

      return {
        content: [
          { type: "text", text: summary },
          { type: "text", text: JSON.stringify(details) },
        ],
        details,
      };
    },
  };
}
