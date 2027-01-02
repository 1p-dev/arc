import { randomUUID } from "crypto";
import * as path from "path";
import { consumeIssuedFlowdownJobDispatchPermit } from "../../../flowdown/builds/dispatch-permit-registry.js";
import { FLOWDOWN_COMPILER_AGENT_ID } from "../../../flowdown/builds/operator-preflight.js";
import { findFlowdownRevisionResumeTarget } from "../../../flowdown/builds/revision.js";
import { verifyFlowdownWorkflowRequest } from "../../../jobs/flowdown/workflow-verification.js";
import { resolveWorkspaceIdForLocalPathSync } from "../../../jobs/model/coordination-context.js";
import { listJobs, persistJobRecord, publishJobSaved, saveJob } from "../../../jobs/store/jobs.js";
import { appendJobRunId, insertRun, updateRun } from "../../../jobs/store/runs.js";
import { findWorkspaceRefInputProblems } from "../../../orchestration/types.js";
import type {
  FlowdownCompileWorkflow,
  FlowdownCompileWorkflowRequest,
  Job,
  Run,
  SandboxConfig,
  WorkspaceRef,
} from "../../../orchestration/types.js";
import { resolveProjectDefaultWorkspace } from "../../../projects/setup.js";
import { linkEntity } from "../../../projects/store.js";
import { resolveCreationProjectIds } from "../../../projects/store.js";
import {
  narrowStatedOrigin,
  originToRecord,
  type TurnOrigin,
  turnProvenanceStamp,
} from "../../../sessions/message-origin.js";
import { turnReadAnotherSender } from "../../../sessions/team-chat-turn-senders.js";
import { scheduledJobsStamp } from "../../../sessions/turn-scheduled-jobs.js";
import { requireWorkspaceAccess, type WorkspaceCallerContext } from "../../../workspaces/access.js";
import { initLocalWorkspace, jobDirInWorkspace } from "../../../workspaces/files.js";
import { readRunTurnOrigin } from "../../turn-origin.js";
import type { OperatorDeviceTurn } from "../policy/operator-devices.js";
import { JobCreateInput, COORDINATOR_AGENT_ID } from "../registry/tool-schemas.js";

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
  const parts = slug.split("-").filter((part) => part.length > 0 && !/^\d{8,}$/.test(part));
  if (parts.length === 0) {
    return "Untitled Job";
  }
  return toTitleCase(parts.slice(0, 8).join(" "));
}

function clipText(value: string, max: number): string {
  if (value.length <= max) {
    return value;
  }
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

  // `description` becomes the coordinator's entire brief (`Instruction: ...` in
  // the spawn task). When it is missing this falls back to the 160-char label,
  // which reads to the coordinator as the whole job -- so a job created without
  // a description quietly does whatever its label says instead of the work.
  // `descriptionMissing` lets the caller refuse rather than run on a label.
  const description = rawDescription || shortDescription;
  return { slug, title, shortDescription, description, descriptionMissing: !rawDescription };
}

/**
 * The chat a new job's questions go to: the teammate's whose message the turn answers, else the chat creating it. A
 * turn that has read messages from more than one teammate doesn't say which of them asked for the job, so it is the
 * creating chat's: its agent read them all and can pass a question on.
 */
export function resolveJobCreatedBySession(
  callerSessionKey: string | undefined,
  teamChat:
    | {
        direction?: string;
        fromSessionKey?: string;
        toSessionKey?: string;
      }
    | undefined,
  runId?: string,
): string | undefined {
  const fromSessionKey = teamChat?.fromSessionKey?.trim();
  if (
    callerSessionKey &&
    teamChat?.direction === "incoming" &&
    teamChat.toSessionKey === callerSessionKey &&
    fromSessionKey &&
    !turnReadAnotherSender(runId, fromSessionKey)
  ) {
    return fromSessionKey;
  }
  return callerSessionKey;
}

/**
 * The jobs system's own duplicate rule, so a caller creates first and never
 * searches: an OPEN job with the same slug is the answer (refused and named,
 * with the follow-up route); a finished job with the same slug only means the
 * new one takes the next free numbered slug (operator ruling, 2026-09-16).
 */
export function resolveSlugAgainstExisting(
  existing: ReadonlyArray<{ id: string; title: string; slug?: string; status: string }>,
  slug: string,
): { kind: "open"; job: { id: string; title: string; status: string } } | { kind: "slug"; slug: string } {
  const slugOf = (job: { title: string; slug?: string }) => job.slug ?? toSlug(job.title);
  const sameSlug = existing.filter((job) => slugOf(job) === slug);
  const openTwin = sameSlug.find((job) => job.status === "active");
  if (openTwin) {
    return { kind: "open", job: { id: openTwin.id, title: openTwin.title, status: openTwin.status } };
  }
  if (sameSlug.length === 0) {
    return { kind: "slug", slug };
  }
  const taken = new Set(existing.map(slugOf));
  let suffix = 2;
  while (taken.has(`${slug}-${suffix}`)) {
    suffix += 1;
  }
  return { kind: "slug", slug: `${slug}-${suffix}` };
}

export type StartJobCoordinator = (params: {
  requesterSessionKey: string;
  /** The creating turn, so a coordinator a denied turn starts is stamped (`tools/policy/operator-devices.ts`). */
  requesterDeviceTurn?: OperatorDeviceTurn;
  task: string;
  /** The coordinator chat's name and one-line description: the job's own,
   *  so the chat is not titled by the first line of its task (which the
   *  strip's popup would then show twice, as the title and as the task). */
  title: string;
  description?: string;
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
  } & ReturnType<typeof turnProvenanceStamp>;
}) => Promise<{ runId: string; childSessionKey: string }>;

/**
 * The turn creating a job, by the spawn's own rule (`agents/subagent-spawn.ts`, `task-spawn-worker.ts`): the origin
 * its run holds, an origin the runtime stated for it narrowed by that, never widened, so a stated `direct` cannot
 * stand for a run that holds a group's or a caller's (A-1127-14 review). A call with neither is a turn nothing
 * stamped, outside.
 */
export function jobCreatingTurnOrigin(callerDeviceTurn: OperatorDeviceTurn | undefined): TurnOrigin {
  const runId = callerDeviceTurn?.runId?.trim();
  const stated = callerDeviceTurn?.origin;
  if (!runId) {
    return stated ?? { passedOn: true };
  }
  const held = readRunTurnOrigin(runId);
  return stated ? narrowStatedOrigin(stated, held) : held;
}

/**
 * Pure. What the coordinator's first task carries: the creating turn's origin, the one the job keeps, so an outside
 * turn's coordinator stays outside and one nothing stamped is outside too (`sessions/message-origin.ts`).
 */
export function coordinatorStartProvenance(
  callerSessionKey: string,
  creatingTurnOrigin: TurnOrigin,
): Parameters<StartJobCoordinator>[0]["inputProvenance"] {
  return {
    kind: "inter_session",
    sourceSessionKey: callerSessionKey,
    sourceTool: "job_create",
    ...turnProvenanceStamp(creatingTurnOrigin),
  };
}

export const MAX_RESUME_ATTEMPTS_CEILING = 10;

/**
 * `config.maxResumeAttempts` as the store will hold it: an integer from 0 to
 * `MAX_RESUME_ATTEMPTS_CEILING`, or undefined for the platform default. Anything
 * else is a typed refusal, so a caller passing "3", 2.5 or -1 learns the shape
 * instead of running on the default it did not ask for.
 */
export function resolveMaxResumeAttemptsInput(raw: unknown): { value?: number; error?: string } {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > MAX_RESUME_ATTEMPTS_CEILING) {
    return {
      error:
        `\`config.maxResumeAttempts\` must be an integer from 0 to ${MAX_RESUME_ATTEMPTS_CEILING} ` +
        `(0 = never auto-resume; omit it for the platform default). Got ${JSON.stringify(raw)}. No job was created.`,
    };
  }
  return { value: raw };
}

export function createJobCreateTool(
  callerAgentId?: string,
  callerSessionKey?: string,
  maxSpawnDepth?: number,
  /** A function is read as the job is created, since a turn goes on reading messages after its tools are built. */
  createdBySession?: string | (() => string | undefined),
  startCoordinator?: StartJobCoordinator,
  workspaceDir: string = process.cwd(),
  callerContext: WorkspaceCallerContext = {},
  /**
   * The turn calling the tool. A job it may not reach the operator's paired
   * devices from is marked for good, and its coordinator and workers with it.
   */
  callerDeviceTurn?: OperatorDeviceTurn,
) {
  return {
    name: "job_create",
    label: "Create Job",
    description:
      "Create a new job. By default, creates a run and durably starts its coordinator in the same tool call (set autoRun: false to create without running). A job with a flowdown-compiler member must be a genuinely fresh compile and include a current typed workflow permit from the operator-present build-chat pre-flight; an existing accepted build returns its original job/run revision target instead of creating a replacement. Missing or stale permits stop creation before anything is written. The job is created in this chat's Project; to run one in another Project, move the chat with project_current first. When workspaces is omitted, the job uses the Project's default Workspace. Each declared Workspace needs provider and uri; a workspaceId on its own is refused at creation. An explicit local Workspace wins when it is registered and the caller, coordinator, and every declared worker have manage access in that Project. If any required Workspace access or the Project default is unavailable, creation stops before writing anything and explains how to repair it.",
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
          maxResumeAttempts?: unknown;
          sandbox?: SandboxConfig;
        };
        workspaces?: WorkspaceRef[];
        autoRun?: boolean;
        strategy?: string;
        workflow?: FlowdownCompileWorkflowRequest;
      };
      const metadata = buildJobMetadata(input);
      // `description` is required by the schema, but nothing downstream enforced
      // it, and the fallback made the omission invisible: the job ran with its
      // 160-char label as the coordinator's whole brief, so it did whatever the
      // label said instead of the work. Refuse instead. Failing here costs one
      // corrected call; running costs a whole job doing the wrong thing, and
      // the mistake only surfaces when someone reads the output.
      if (metadata.descriptionMissing) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "error",
                error: "description_required",
                message:
                  "`description` is required and was empty -- it becomes the coordinator's entire brief. " +
                  "Pass the full task in `description` (`shortDescription` is only a one-line label for lists, " +
                  "and there is no `instruction` parameter). No job was created.",
              }),
            },
          ],
        };
      }
      // The resume cap is a safety setting the orchestrator enforces
      // (jobs/model/safety.ts), and until 0.3.231 nothing could set it: the
      // documented "0 = never auto-resume" was unreachable from any tenant.
      // Validated here, before any write, because the schema's bounds are
      // advice to the model and not a guarantee at this boundary.
      const maxResumeAttempts = resolveMaxResumeAttemptsInput(input.config?.maxResumeAttempts);
      if (maxResumeAttempts.error) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "error",
                error: "invalid_max_resume_attempts",
                message: maxResumeAttempts.error,
              }),
            },
          ],
        };
      }
      // A declared Workspace is checked for SHAPE here, with the other
      // input-shape refusals, so the refusal precedes every side effect this
      // tool has -- the mkdir, the job record, and the Flowdown dispatch
      // permit it would otherwise consume. `{ workspaceId }` with no
      // provider/uri passed straight through the local-provider branches
      // below and was stored verbatim; the job read as created and the
      // invalidity surfaced minutes later as poll errors, a failed
      // before_prompt_build hook and flowdown_compile_context_stale.
      const workspaceProblems = findWorkspaceRefInputProblems(input.workspaces ?? []);
      if (workspaceProblems.length > 0) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "error",
                error: "workspace_ref_invalid",
                message:
                  `Every entry in \`workspaces\` needs \`provider\` and \`uri\`: ` +
                  workspaceProblems.map((problem) => `workspaces[${problem.index}] ${problem.message}`).join("; ") +
                  ". No job was created.",
                problems: workspaceProblems,
              }),
            },
          ],
        };
      }
      const autoRun = input.autoRun !== false;
      const MIN_SPAWN_DEPTH = 2;
      if (autoRun && maxSpawnDepth !== undefined && maxSpawnDepth < MIN_SPAWN_DEPTH) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "error",
                error: "coordinator_spawn_depth_unavailable",
                message: `Job delegation requires agents.defaults.subagents.maxSpawnDepth >= ${MIN_SPAWN_DEPTH} in the gateway config (currently ${maxSpawnDepth}). No job was created.`,
              }),
            },
          ],
        };
      }
      if (autoRun && (!callerSessionKey || !startCoordinator)) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "error",
                error: "coordinator_start_unavailable",
                message: "The coordinator runtime is unavailable, so no job was created.",
              }),
            },
          ],
        };
      }
      let projectIds: string[];
      try {
        // The job belongs to the Project of the chat that asked for it, and
        // there is no parameter to send it elsewhere. A job created into
        // another Project half-worked: the workers were scoped to it and wrote
        // fine, but the coordinator is spawned as a child of THIS session and
        // inherits THIS Project (`inheritSessionProjectId`, subagent-spawn), so
        // every coordinator-side read of the job's own Workspace came back
        // `workspace_in_another_project`. The coordinator could not verify what
        // its workers produced and closed on their word alone (#629). Matching
        // the two is the whole fix; to run a job in another Project, move the
        // chat with `project_current` and create it from there.
        projectIds = resolveCreationProjectIds({ sessionKey: callerSessionKey });
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "error",
                error: "project_not_found",
                message: (error as Error).message,
              }),
            },
          ],
        };
      }
      if (projectIds.length !== 1) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "error",
                error: "job_requires_single_project",
                message: "A job must resolve to exactly one Project before its Workspace access can be checked.",
              }),
            },
          ],
        };
      }

      const hasFlowdownCompilerMember = (input.members ?? []).some(
        (member) => member.agentId.trim() === FLOWDOWN_COMPILER_AGENT_ID,
      );
      const requestsFlowdownWorkflow = input.workflow !== undefined;
      let verifiedWorkflow: FlowdownCompileWorkflow | undefined;
      let verifiedFlowName: string | undefined;
      if (hasFlowdownCompilerMember || requestsFlowdownWorkflow) {
        if (!input.workflow || input.workflow.kind !== "flowdown-compile") {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "error",
                  error: "flowdown_preflight_required",
                  message:
                    "A Flowdown compiler job requires a structured workflow permit from flowdown_check_capabilities. Complete operator pre-flight interactively in the build chat before creating the job.",
                }),
              },
            ],
          };
        }
        if ((input.workflow.operation ?? "compile") !== "compile") {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "error",
                  error: "flowdown_revision_requires_resume",
                  message:
                    "A correction to an accepted flow must resume its existing job and run with job_run(resumeRunId, workflow). No new job was created.",
                }),
              },
            ],
          };
        }

        const workflowVerification = await verifyFlowdownWorkflowRequest({
          workflow: input.workflow,
          workspaceDir,
          callerContext,
          projectId: projectIds[0],
        });
        if (!workflowVerification.ok) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "error",
                  error: workflowVerification.error,
                  message: `${workflowVerification.message} No job was created.`,
                  ...(workflowVerification.preflightStatus
                    ? { preflightStatus: workflowVerification.preflightStatus }
                    : {}),
                }),
              },
            ],
          };
        }
        verifiedWorkflow = workflowVerification.workflow;
        verifiedFlowName = workflowVerification.flowName;
      }

      const existing = await listJobs();
      if (verifiedWorkflow?.operation === "compile" && verifiedFlowName) {
        const revisionTarget = findFlowdownRevisionResumeTarget({
          jobs: existing,
          workspaceId: verifiedWorkflow.verification.workspaceId,
          flowName: verifiedFlowName,
          flowPath: verifiedWorkflow.verification.flowPath,
        });
        if (revisionTarget) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "error",
                  error: "flowdown_revision_requires_resume",
                  message: `This flow already has an accepted build. Resume job ${revisionTarget.jobId}, run ${revisionTarget.resumeRunId}, with job_run and operation revise against base build ${revisionTarget.baseBuildId}. No new job was created.`,
                  ...revisionTarget,
                  nextTool: "job_run",
                }),
              },
            ],
          };
        }
      }
      // The duplicate check is the jobs system's own, so a caller creates
      // first and searches never: an OPEN job with the same name is refused
      // and named, with the follow-up route; a finished job with the same name
      // only means the new one takes a numbered slug (operator ruling,
      // 2026-09-16).
      const slugRuling = resolveSlugAgainstExisting(existing, metadata.slug);
      if (slugRuling.kind === "open") {
        const openTwin = slugRuling.job;
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "error",
                error: "job_exists",
                message: `An open job with slug "${metadata.slug}" already exists: "${openTwin.title}" (${openTwin.id}). Read it with job_status; for more work on it call job_run with resumeRunId; for a genuinely different job give it a distinct title.`,
                existingJobId: openTwin.id,
                existingStatus: openTwin.status,
                nextTool: "job_status",
              }),
            },
          ],
        };
      }
      metadata.slug = slugRuling.slug;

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
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "error",
                  error: "project_default_workspace_unavailable",
                  message: error instanceof Error ? error.message : String(error),
                  projectId: projectIds[0],
                  repair: "Run project_admin with action set_default_workspace, or choose an explicit Workspace.",
                }),
              },
            ],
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
        if (item.provider !== "local" || !item.uri?.trim()) {
          continue;
        }
        const matchedWorkspaceId = resolveWorkspaceIdForLocalPathSync(item.uri);
        if (!matchedWorkspaceId) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "error",
                  error: "workspace_not_registered",
                  message: "Register the local path as a Workspace before assigning it to a Project Job.",
                }),
              },
            ],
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
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "error",
                  error: message.split(":", 1)[0],
                  message,
                  workspaceId: matchedWorkspaceId,
                }),
              },
            ],
          };
        }
        explicitWorkspaceIds.set(index, matchedWorkspaceId);
        workspaceIdsByIndex.set(index, matchedWorkspaceId);
      }

      // The creator's owner access is not proof that the job team can use the
      // same Workspace. Check every agent before mkdir, persistence, or spawn.
      // This rejects private agent Workspaces while allowing standalone
      // Workspaces connected to the job Project with manage access.
      const jobAgentIds = [
        ...new Set([
          COORDINATOR_AGENT_ID,
          ...(input.members ?? []).map((member) => member.agentId.trim()).filter(Boolean),
        ]),
      ];
      for (const [workspaceIndex, workspaceId] of workspaceIdsByIndex) {
        for (const agentId of jobAgentIds) {
          try {
            await requireWorkspaceAccess(workspaceId, { agentId, projectId: projectIds[0] }, "manage");
          } catch (error) {
            const cause = error instanceof Error ? error.message : String(error);
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    status: "error",
                    error: "job_workspace_agent_manage_access_required",
                    message: `Job agent "${agentId}" needs write access to Workspace ${workspaceId} before this job can start. Use a standalone Workspace linked to the job Project with manage access, or grant the required write access first. Owner-bound agent Workspaces cannot be shared with a job team.`,
                    cause,
                    agentId,
                    workspaceId,
                    workspaceIndex,
                    projectId: projectIds[0],
                    requiredAccess: "manage",
                  }),
                },
              ],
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
            if (!matchedWorkspaceId) {
              throw new Error("workspace_not_registered");
            }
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
            if (!projectDefaultWorkspace) {
              throw new Error("project_default_workspace_unavailable");
            }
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

      // Where the creating turn came from: the job keeps it for good, and when
      // it is outside, so do its coordinator and workers, whoever runs it later.
      const creatingTurnOrigin = jobCreatingTurnOrigin(callerDeviceTurn);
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
          // The members given here are the ones the job was created to use, and
          // stay marked so: a claim that passes them over needs a reason (#641).
          members: (input.members ?? []).map((member) => ({ ...member, named: true })),
          config: {
            planApproval: input.config?.planApproval ?? false,
            maxSpawnDepth: input.config?.maxSpawnDepth,
            maxPingPongTurns: input.config?.maxPingPongTurns,
            requirePlanning: input.config?.requirePlanning ?? false,
            maxResumeAttempts: maxResumeAttempts.value,
            sandbox: input.config?.sandbox?.enabled ? input.config.sandbox : undefined,
            workflow: verifiedWorkflow,
          },
        },
        runs: [],
        createdByAgent: callerAgentId || undefined,
        createdBySession:
          (typeof createdBySession === "function" ? createdBySession() : createdBySession) ||
          callerSessionKey ||
          undefined,
        origin: originToRecord(creatingTurnOrigin),
        ...(creatingTurnOrigin.ownerAuthorityWithheld === true ? { ownerAuthorityWithheld: true as const } : {}),
        // And the scheduled jobs it descends from: every later turn of the job carries them (`jobs/store/job-origin.ts`).
        ...scheduledJobsStamp(creatingTurnOrigin),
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
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "error",
                  error: "flowdown_job_persistence_failed",
                  message:
                    "The Flowdown job could not be persisted. Its dispatch permit was not consumed, so the same reviewed request can be retried.",
                }),
              },
            ],
          };
        }
        if (!consumption.ok) {
          const error =
            consumption.reason === "dispatch_permit_consumed"
              ? "flowdown_dispatch_permit_consumed"
              : consumption.reason === "dispatch_permit_expired"
                ? "flowdown_dispatch_permit_expired"
                : "flowdown_dispatch_permit_not_issued";
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error,
                  message: `${consumption.message} Re-run flowdown_check_capabilities in the build chat. No job was created.`,
                }),
              },
            ],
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
      await insertRun(run);
      await appendJobRunId(job.id, run.id);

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
          ...(callerDeviceTurn ? { requesterDeviceTurn: callerDeviceTurn } : {}),
          task: suggestedTask,
          title: job.title,
          ...(job.shortDescription ? { description: job.shortDescription } : {}),
          agentId: job.team.coordinator.agentId,
          sessionKey: runSessionKey,
          label: job.title,
          ...(verifiedWorkflow ? { routeRole: "reasoning" } : {}),
          cleanup: "keep",
          expectsCompletionMessage: false,
          suppressCompletionAnnounce: true,
          inputProvenance: coordinatorStartProvenance(callerSessionKey!, creatingTurnOrigin),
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
