// Plain JSON Schema objects -- no external dependencies needed for workspace plugins.

import { APP_PAGE_ITEMS_MAX, APP_PLACES, ARC_PAGE_IDS, PAGE_ITEM_SCOPES } from "../../../apps/types.js";
import { FlowdownCredentialIdentitySchema } from "../../../flowdown/credential-identity.js";
import { OAUTH_PROVIDERS } from "../../../orchestration/types.js";
import { PUBLIC_CHATS_PARAM, PUBLIC_CHATS_PARAM_DESCRIPTION } from "../../../sessions/public-chat-param.js";
import { CREATABLE_HARNESSES } from "../../agent-harness/creatable.js";
import { HARNESS_CHANGE_SCOPES } from "../../agent-harness/scope.js";
import { CREATABLE_AGENT_PROFILE_LIST } from "../../agent-profiles/choice.js";

export const WorkspaceRefInput = {
  type: "object",
  required: ["provider", "uri"],
  properties: {
    provider: { type: "string", description: "Workspace provider, e.g. local, gdrive, s3" },
    uri: { type: "string", description: "Provider-specific workspace URI/path" },
    mountPath: { type: "string", description: "Optional filesystem mount path for agents" },
    label: { type: "string", description: "Optional workspace label, e.g. frontend, api, docs" },
  },
} as const;

export const CliMirrorInput = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description:
        "Exact shell command to run as the gateway user. Output is mirrored live. Vault-native children receive a clean environment; legacy installations retain their compatibility environment until conversion.",
    },
    tailFile: {
      type: "string",
      description:
        "Optional file to tail and mirror live (supports one '*' glob segment; picks the newest match). Use with or instead of `command` to watch a file's progress.",
    },
    cwd: {
      type: "string",
      description:
        "Working directory for the command or tail pattern, relative to this chat's workspace (its project workspace when the chat belongs to a project, otherwise the agent's own); an absolute path must lie inside it. Defaults to that workspace's root.",
    },
    timeoutMs: { type: "number", description: "Hard cap in ms (default 600000, max 1800000)." },
  },
} as const;

export const COORDINATOR_AGENT_ID = "coordinator";

/**
 * Agents that receive orchestration prompt injection (task worker context,
 * coordinator context, etc.). Agents not in this
 * set get zero prompt modification from the plugin.
 */
export const ORCHESTRATION_AGENTS: ReadonlySet<string> = new Set(["main", COORDINATOR_AGENT_ID]);

export function isCoordinatorAgent(agentId: string): boolean {
  return agentId === COORDINATOR_AGENT_ID;
}

export function isOrchestrationAgent(agentId: string): boolean {
  return ORCHESTRATION_AGENTS.has(agentId);
}

export const JobCreateInput = {
  type: "object",
  required: ["title", "description"],
  properties: {
    title: {
      type: "string",
      description:
        "Human-readable title (3-8 words, Title Case). Avoid opaque IDs/slugs. For repeated job types, include a clear distinguishing phrase and provide an explicit unique slug. Example: 'Implement User Authentication Flow'.",
    },
    slug: {
      type: "string",
      description:
        "Optional stable slug in kebab-case for references/search, e.g. 'user-auth-flow'. If omitted, derived from title.",
    },
    shortDescription: {
      type: "string",
      description: "Optional one-line summary (<= 160 chars) for lists/cards. If omitted, derived from description.",
    },
    description: {
      type: "string",
      description:
        "Describe what must be achieved, not how to orchestrate it (1-3 short paragraphs). Include relevant context, deliverables, acceptance criteria and genuine constraints, including execution constraints explicitly requested by the operator. Leave task breakdown, agent selection, sequencing, tools, synthesis and verification approach to the coordinator unless required by the operator, a specialist workflow contract, or a hard technical or safety constraint.",
    },
    workflow: {
      type: "object",
      description:
        "Typed workflow metadata for a genuinely fresh Flowdown compile. Required when any member is `flowdown-compiler`. Supply the operatorPreflight and dispatchPermit from a current flowdown_check_capabilities result with readyForJobDispatch=true, plus its exact issued readiness record when required. If this flow already has an accepted build, job_create returns the original job/run revision target and writes nothing; continue with job_run.",
      required: ["kind", "flowPath", "operatorPreflight", "dispatchPermit"],
      properties: {
        kind: {
          type: "string",
          enum: ["flowdown-compile"],
          description: "Identifies this as a managed Flowdown compile job.",
        },
        operation: {
          type: "string",
          enum: ["compile"],
          description:
            "Fresh compile only. Omit or use compile. Accepted-build corrections use job_run, which carries operation revise and baseBuildId.",
        },
        flowPath: {
          type: "string",
          description: "FLOW.md path checked during operator pre-flight.",
        },
        credentials: {
          type: "array",
          description:
            "The credential identities you resolved in the build chat, exactly as passed to flowdown_check_capabilities. " +
            "Catalogue connection: {name, connectionRef: {source, provider, adapter, id}, capability, access?} where capability is the adapter's published id (gmail, calendar, drive) and the level goes in access. " +
            "Long-tail: {name, bindingId, consumer, purpose}. The compiler reads these from the sealed snapshot; it cannot reach the catalogue itself.",
          items: FlowdownCredentialIdentitySchema,
        },
        workspaceId: {
          type: "string",
          description: "Optional Workspace id used to resolve and authorise flowPath.",
        },
        operatorPreflight: {
          type: "object",
          required: ["version", "sourceHash", "reviewHash", "token"],
          properties: {
            version: { type: "number", enum: [1] },
            sourceHash: { type: "string", description: "Current sourceHash from flowdown_check_capabilities." },
            reviewHash: { type: "string", description: "Current reviewHash from flowdown_check_capabilities." },
            token: { type: "string", description: "Current token from flowdown_check_capabilities." },
          },
        },
        readiness: {
          type: "object",
          description:
            "Source-bound prebuild result from flowdown_check_readiness. Required for channel, webhook, event and poller ingress; omitted for manual and schedule-only flows.",
          required: ["version", "reportId", "sourceHash", "ingressContractDigest", "readyForBuild", "generatedAt"],
          properties: {
            version: { type: "number", enum: [1] },
            reportId: { type: "string" },
            sourceHash: { type: "string" },
            ingressContractDigest: { type: "string" },
            readyForBuild: { type: "boolean" },
            generatedAt: { type: "string" },
          },
        },
        dispatchPermit: {
          type: "object",
          description:
            "Final versioned permit from flowdown_check_capabilities. It is emitted only when the operator marker, capabilities and any required prebuild readiness record pass together.",
          required: [
            "version",
            "sourceHash",
            "reviewHash",
            "capabilityReportDigest",
            "capabilitiesReady",
            "externalIngress",
            "readinessReportId",
            "token",
          ],
          properties: {
            version: { type: "number", enum: [1] },
            sourceHash: { type: "string" },
            reviewHash: { type: "string" },
            capabilityReportDigest: { type: "string" },
            capabilitiesReady: { type: "boolean", enum: [true] },
            externalIngress: { type: "boolean" },
            readinessReportId: {
              // Pi converts arguments before validation. Keep null first or
              // TypeBox converts a legitimate null permit field to "".
              anyOf: [{ type: "null" }, { type: "string" }],
            },
            token: { type: "string" },
          },
        },
      },
    },
    members: {
      type: "array",
      description:
        "Agents this job is for, when the operator named who should do the work. Leave empty to let the coordinator choose. A coordinator that assigns a task to an agent outside this list must record why.",
      items: {
        type: "object",
        required: ["agentId", "role"],
        properties: {
          agentId: { type: "string" },
          role: { type: "string" },
          capabilities: { type: "array", items: { type: "string" } },
        },
      },
    },
    config: {
      type: "object",
      properties: {
        planApproval: {
          type: "boolean",
          description: "Require plan approval before task execution. Defaults to false.",
        },
        maxSpawnDepth: { type: "number" },
        requirePlanning: {
          type: "boolean",
          description:
            "Request operator consultation before execution. The coordinator will contact the operator to discuss scope and approach before creating tasks.",
        },
        maxResumeAttempts: {
          type: "integer",
          minimum: 0,
          maximum: 10,
          description:
            "Cap on automatic coordinator resumes after an interruption or a stuck-task recovery, 0 to 10. 0 means never auto-resume: a stopped job stays parked until the operator acts. Omit for the platform default (3).",
        },
        sandbox: {
          type: "object",
          description:
            "Linux-native sandbox configuration. When enabled, task agents are restricted to the job workspace and optionally run under a separate OS user. No Docker required for sudo/systemd-run/chroot strategies.",
          properties: {
            enabled: {
              type: "boolean",
              description: "Enable sandboxed execution for this job's task agents.",
            },
            strategy: {
              type: "string",
              enum: ["sudo", "systemd-run", "chroot", "gateway"],
              description:
                "Execution strategy: 'sudo' runs as a separate OS user, 'systemd-run' uses ephemeral systemd scopes with hardening, 'chroot' runs in a jail, 'gateway' delegates to the gateway's built-in sandbox. Default: 'gateway'.",
            },
            runAsUser: {
              type: "string",
              description: "OS user to run commands as (for sudo/chroot strategies).",
            },
            chrootPath: {
              type: "string",
              description: "Path to the chroot jail (for chroot strategy).",
            },
            allowedPaths: {
              type: "array",
              items: { type: "string" },
              description: "Filesystem paths the agent may access. Defaults to the job's local workspace paths.",
            },
            deniedCommands: {
              type: "array",
              items: { type: "string" },
              description: "Commands the agent must not run (glob patterns).",
            },
            denyNetwork: {
              type: "boolean",
              description: "Deny network access (where supported by strategy).",
            },
          },
        },
      },
    },
    workspaces: {
      type: "array",
      items: WorkspaceRefInput,
      description: "Ordered workspace list; first item is the primary workspace.",
    },
    autoRun: {
      type: "boolean",
      description:
        "Automatically create a run and return a coordinator spawn prompt. Defaults to true. Set to false to create the job without starting it.",
    },
    strategy: {
      type: "string",
      description:
        "Coordination strategy when autoRun is true. captain (default) = coordinator delegates to specialists; parallel = all agents work simultaneously; pipeline = agents work sequentially.",
    },
  },
} as const;

export const JobIdInput = {
  type: "object",
  required: ["jobId"],
  properties: {
    jobId: { type: "string" },
  },
} as const;

// `job_status` answers with a summary. The whole job document -- the brief, every
// run repeating it as `instruction`, every task's description, result and logs --
// used to come back on every call, and a coordinator polling a large job kept a
// copy of all of it in its transcript each time. Ask for the parts you need.
export const JobStatusInput = {
  type: "object",
  required: ["jobId"],
  properties: {
    jobId: { type: "string" },
    detail: {
      type: "array",
      items: { type: "string", enum: ["tasks", "runs", "messages"] },
      description:
        "Add full records to the summary: `tasks` for every task's description, result and artifacts, `runs` for run instructions, plans and summaries, `messages` for the last 10 job messages. A single string is accepted too. Omit unless you need them -- the summary already carries the task board, the counts, the attention state and any run awaiting completion.",
    },
    taskId: {
      type: "string",
      description:
        'Return this one task in full. Cheaper than `detail: ["tasks"]` when you are looking at a single task.',
    },
  },
} as const;

export const TaskAddInput = {
  type: "object",
  required: ["jobId", "runId", "title", "description"],
  properties: {
    jobId: { type: "string" },
    runId: { type: "string" },
    title: { type: "string" },
    description: {
      type: "string",
      description: "Full task spec -- include enough detail for an agent to start without asking questions",
    },
    dependsOn: {
      type: "array",
      items: { type: "string", description: "Task IDs that must be done first" },
    },
    workspaceIndexes: {
      type: "array",
      items: { type: "number", description: "Index into job.workspaces for task-scoped workspace access" },
      description: "Optional workspace indexes relevant to this task. Defaults to [0].",
    },
  },
} as const;

export const TaskClaimInput = {
  type: "object",
  required: ["taskId", "jobId"],
  properties: {
    taskId: { type: "string" },
    jobId: { type: "string" },
    agentId: {
      type: "string",
      description: "Agent that will execute this task (e.g. coder, researcher, designer, general)",
    },
    assignmentReason: {
      type: "string",
      description:
        "Why this agent gets the task. Required when the job names agents for its work (as members, or by id in the brief or the task) and this agent is not one of them; the claim is refused without it. Also give it when you assign the generic worker work a specialist exists for. Stored on the task and shown to the operator. One sentence.",
    },
  },
} as const;

export const TaskCompleteInput = {
  type: "object",
  required: ["taskId", "jobId", "result"],
  properties: {
    taskId: { type: "string" },
    jobId: { type: "string" },
    result: {
      type: "string",
      description:
        "Summary of what was done. For EVERY output file, include the full workspace location (workspace name + relative path) AND the `workspace://workspaceId/path` link returned by `workspace_write_file.workspaceLink`. Never refer to files by bare name; the coordinator relays this verbatim and cannot guess the workspace.",
    },
    deletedOutputs: {
      type: "array",
      items: { type: "string" },
      description:
        "Workspace-relative paths this task deliberately deleted before completing -- a cleanup step, a scratch file that has done its job. Name a path here when your result mentions it and the file is meant to be gone, so its absence is not read as a deliverable that never landed. Anything you do not name here must still exist.",
    },
  },
} as const;

export const TaskFailInput = {
  type: "object",
  required: ["taskId", "jobId", "reason"],
  properties: {
    taskId: { type: "string" },
    jobId: { type: "string" },
    reason: { type: "string" },
  },
} as const;

export const TaskDropInput = {
  type: "object",
  required: ["taskId", "jobId", "reason"],
  properties: {
    taskId: {
      type: "string",
      description: "ID of the task to drop.",
    },
    jobId: {
      type: "string",
      description: "ID of the job the task belongs to.",
    },
    reason: {
      type: "string",
      description:
        "Why the task is no longer needed. Examples: 'superseded by task <id>', 'trivial job, planning phase not needed', 'plan changed after operator clarification'. This is NOT a failure -- use task_fail for genuine failures where the work was attempted and didn't succeed.",
    },
  },
} as const;

export const JobRunInput = {
  type: "object",
  required: ["jobId", "task"],
  properties: {
    jobId: { type: "string" },
    task: { type: "string", description: "The top-level task for the job to accomplish" },
    strategy: {
      type: "string",
      description:
        "captain = coordinator delegates to specialists; parallel = all agents work simultaneously; pipeline = agents work sequentially. Defaults to captain.",
    },
    resumeRunId: {
      type: "string",
      description:
        "Continue an EXISTING run instead of starting a new one. For a follow-up or revision of work already done on this job, pass the run id (from job_status -- usually the run that holds the report/findings) here: that run re-opens, the job re-activates, and its original coordinator resumes with `task`, so the work stays in the SAME run, workspace and report. Omit only when the new work is a genuinely separate batch that deserves its own run.",
    },
    supersedeActiveStage: {
      type: "boolean",
      description:
        "Replace the sealed Flowdown workflow on a run that is STILL LIVE. Only needed when the correction was discovered after the job stopped awaiting operator input, which is the one case job_provide_input cannot serve. The in-flight compile stage is rebound to the new seal and its worker and finished work are kept. Omit for a terminal run: that path clears the stages instead, because their workers are already gone.",
    },
    workflow: {
      type: "object",
      description:
        "Re-sealed Flowdown workflow for a correction on this job. Pass the same permit shape as job_create.workflow (flowPath, credentials, workspaceId, operatorPreflight, readiness when required, and dispatchPermit from flowdown_check_capabilities), plus operation ('compile' before the first accepted build without baseBuildId, or 'revise' after acceptance with the latest accepted baseBuildId). Verified server-side before resuming the original coordinator.",
      required: ["kind", "operation"],
      properties: {
        kind: {
          type: "string",
          enum: ["flowdown-compile"],
          description: "Identifies this as a managed Flowdown compile job.",
        },
        operation: {
          type: "string",
          enum: ["compile", "revise"],
          description:
            "Use compile to continue a corrected attempt that has no accepted build; use revise for a focused correction to the latest accepted build.",
        },
        baseBuildId: {
          type: "string",
          description: "Required with operation revise; omit with operation compile.",
        },
      },
    },
  },
} as const;

export const RunCreateInput = {
  type: "object",
  required: ["jobId", "instruction"],
  properties: {
    jobId: { type: "string" },
    instruction: {
      type: "string",
      description: "High-level objective for this run.",
    },
    dependsOn: {
      type: "array",
      items: { type: "string", description: "Run IDs that must complete before this run can start." },
    },
    plan: {
      type: "string",
      description: "Detailed run-level plan.",
    },
    order: {
      type: "number",
      description: "Run position in the plan sequence (0-based).",
    },
  },
} as const;

export const RunStartInput = {
  type: "object",
  required: ["jobId", "runId"],
  properties: {
    jobId: { type: "string" },
    runId: { type: "string" },
    strategy: {
      type: "string",
      description: "captain | parallel | pipeline. Defaults to captain.",
    },
  },
} as const;

export const RunCompleteInput = {
  type: "object",
  required: ["jobId", "runId", "summary"],
  properties: {
    jobId: { type: "string" },
    runId: { type: "string" },
    summary: {
      type: "string",
      description:
        'Summary of what the run accomplished. MUST enumerate every deliverable with both: (a) the full workspace location (workspace name + relative path, e.g. "main / haikus.md") and (b) the `workspace://workspaceId/path` link returned by `workspace_write_file.workspaceLink`. The parent agent relays this to the operator verbatim and cannot reconstruct missing links from a bare filename.',
    },
    planStagesResolved: {
      type: "boolean",
      description:
        "Set true only to finalise a run while plan.md still has unchecked items. Prefer editing plan.md instead -- tick an item that is done, or strike it (`- [-] ... dropped: <why>`) if it is genuinely not needed -- so the plan records the decision. Requires planStagesResolvedReason.",
    },
    planStagesResolvedReason: {
      type: "string",
      description:
        "Why the unchecked plan items do not block completion. Required when planStagesResolved is true; recorded on the job's message board.",
    },
    nothingDoneReason: {
      type: "string",
      description:
        "Only when completing this run would complete a job in which NO task was ever done: why the job is nonetheless complete. A job whose input was missing or whose work was impossible is not complete; job_cancel(jobId, reason) says why instead. Recorded on the job's message board.",
    },
    buildId: {
      type: "string",
      description:
        "Compile jobs only: the id flow_build returned as accepted. Completing the last run of a flowdown-compile job is refused without an accepted build. The record can settle minutes after the artifact is written; read flow.builds.list for the flow before deciding it never came.",
    },
  },
} as const;

export const TeammateMessageInput = {
  type: "object",
  required: ["jobId", "toAgentId", "body"],
  properties: {
    jobId: { type: "string" },
    taskId: { type: "string", description: "Optional task this message concerns." },
    toAgentId: { type: "string", description: "agentId of the recipient job team member" },
    body: { type: "string", description: "The message content" },
    subject: { type: "string" },
  },
} as const;

export const TeammateBroadcastInput = {
  type: "object",
  required: ["jobId", "body"],
  properties: {
    jobId: { type: "string" },
    taskId: { type: "string", description: "Optional task this message concerns." },
    body: { type: "string", description: "The message content" },
    subject: { type: "string" },
  },
} as const;

export const TeammateInboxInput = {
  type: "object",
  required: ["jobId"],
  properties: {
    jobId: { type: "string" },
    markRead: {
      type: "boolean",
      description: "Mark returned messages as read. Defaults to true.",
    },
  },
} as const;

export const TaskSubmitPlanInput = {
  type: "object",
  required: ["taskId", "jobId", "plan"],
  properties: {
    taskId: { type: "string" },
    jobId: { type: "string" },
    plan: {
      type: "string",
      description:
        "Detailed description of what you intend to do. Include: files to modify, commands to run, APIs to call, and any destructive actions.",
    },
  },
} as const;

export const TaskApprovePlanInput = {
  type: "object",
  required: ["taskId", "jobId"],
  properties: {
    taskId: { type: "string" },
    jobId: { type: "string" },
    notes: {
      type: "string",
      description: "Optional guidance for the agent before they proceed",
    },
  },
} as const;

export const TaskRejectPlanInput = {
  type: "object",
  required: ["taskId", "jobId", "reason"],
  properties: {
    taskId: { type: "string" },
    jobId: { type: "string" },
    reason: {
      type: "string",
      description: "Why the plan was rejected. Be specific so the agent can revise.",
    },
  },
} as const;

// --- Work visibility tools ---

export const TaskLogInput = {
  type: "object",
  required: ["taskId", "jobId", "message"],
  properties: {
    taskId: { type: "string" },
    jobId: { type: "string" },
    message: {
      type: "string",
      description: "A brief log entry (what happened, what was decided, blockers hit)",
    },
  },
} as const;

export const TaskAttachInput = {
  type: "object",
  required: ["taskId", "jobId", "kind", "title", "content"],
  properties: {
    taskId: { type: "string" },
    jobId: { type: "string" },
    kind: {
      type: "string",
      description: "One of: file_diff, test_result, generated_file, reference, text",
    },
    title: { type: "string", description: "Short label for the artifact" },
    content: {
      type: "string",
      description: "The artifact body (diff text, test output, file contents, or URL)",
    },
    mimeType: { type: "string", description: "Optional MIME hint, e.g. application/json" },
  },
} as const;

export const TaskLinkSessionInput = {
  type: "object",
  required: ["taskId", "jobId"],
  properties: {
    taskId: { type: "string" },
    jobId: { type: "string" },
    sessionKey: {
      type: "string",
      description: "The session key to link. If omitted, uses the current session.",
    },
  },
} as const;

export const TaskRetryInput = {
  type: "object",
  required: ["taskId", "jobId"],
  properties: {
    taskId: { type: "string" },
    jobId: { type: "string" },
    reason: {
      type: "string",
      description: "Why the task is being retried (optional)",
    },
  },
} as const;

export const WorkspaceOAuthStartInput = {
  type: "object",
  required: ["provider"],
  properties: {
    provider: {
      type: "string",
      enum: OAUTH_PROVIDERS,
    },
    jobId: { type: "string" },
  },
} as const;

export const WorkspaceOAuthStatusInput = {
  type: "object",
  required: ["stateToken"],
  properties: {
    stateToken: { type: "string" },
  },
} as const;

export const WorkspaceRemotesListInput = {
  type: "object",
  properties: {
    jobId: { type: "string" },
  },
} as const;

export const WorkspaceSyncInput = {
  type: "object",
  required: ["jobId", "remoteId", "direction"],
  properties: {
    jobId: { type: "string" },
    remoteId: { type: "string" },
    direction: {
      type: "string",
      enum: ["push", "pull", "bisync"],
    },
    subPath: { type: "string" },
  },
} as const;

export const WorkspaceSyncStatusInput = {
  type: "object",
  required: ["operationId"],
  properties: {
    operationId: { type: "string" },
  },
} as const;

// --- Workspace cloud sync (workspace_cloud_* agent tools) ---
// Inputs for runtime/src/workspaces/cloud-tools.ts. `workspace` accepts an
// id or slug everywhere; omitted means the default workspace.

export const WorkspaceCloudStatusInput = {
  type: "object",
  properties: {
    workspace: {
      type: "string",
      description:
        "Workspace ID or slug. Omit to use the workspace you are working in; if more than one is available the call asks you to name it.",
    },
  },
} as const;

export const WorkspaceCloudConnectInput = {
  type: "object",
  required: ["provider"],
  properties: {
    provider: {
      type: "string",
      enum: OAUTH_PROVIDERS,
      description: "Cloud storage provider to connect.",
    },
    connectionId: {
      type: "string",
      description: "The account the user chose, from a choose_account reply. Omit otherwise.",
    },
  },
} as const;

export const WorkspaceCloudBrowseInput = {
  type: "object",
  required: ["remoteId"],
  properties: {
    remoteId: { type: "string", description: "Connected cloud account ID (from workspace_cloud_status)." },
    path: { type: "string", description: "Cloud folder path to list. '' or omitted = drive root." },
  },
} as const;

export const WorkspaceCloudMkdirInput = {
  type: "object",
  required: ["remoteId", "path"],
  properties: {
    remoteId: { type: "string", description: "Connected cloud account ID (from workspace_cloud_status)." },
    path: {
      type: "string",
      description:
        "Folder to create in the cloud account, from the drive root (e.g. 'Clients/Acme'). Parent folders are created too.",
    },
  },
} as const;

export const WorkspaceCloudAttachInput = {
  type: "object",
  required: ["remoteId"],
  properties: {
    workspace: {
      type: "string",
      description:
        "Workspace ID or slug. Omit to use the workspace you are working in; if more than one is available the call asks you to name it.",
    },
    remoteId: { type: "string", description: "Connected cloud account ID (from workspace_cloud_status)." },
    remotePath: { type: "string", description: "Cloud folder to sync. '' or omitted = the entire drive." },
    localSubPath: {
      type: "string",
      description:
        "Workspace sub-folder to sync into. Omit to use the '<Account>/<cloud path>' container convention (recommended). The workspace root itself is not allowed.",
    },
    direction: {
      type: "string",
      enum: ["bisync", "pull", "push"],
      description: "bisync = two-way (default); pull = cloud to workspace only; push = workspace to cloud only.",
    },
    confirmLargeSync: {
      type: "boolean",
      description:
        "Set true only after the user explicitly confirms a storage warning. It cannot override the 95% hard block.",
    },
  },
} as const;

export const WorkspaceCloudDetachInput = {
  type: "object",
  required: ["mountId"],
  properties: {
    workspace: {
      type: "string",
      description:
        "Workspace ID or slug. Omit to use the workspace you are working in; if more than one is available the call asks you to name it.",
    },
    mountId: { type: "string", description: "Attached cloud folder (mount) ID from workspace_cloud_status." },
  },
} as const;

export const WorkspaceCloudSyncInput = {
  type: "object",
  properties: {
    workspace: {
      type: "string",
      description:
        "Workspace ID or slug. Omit to use the workspace you are working in; if more than one is available the call asks you to name it.",
    },
    mountId: {
      type: "string",
      description: "Sync only this attached cloud folder. Omit to sync every mount in the workspace.",
    },
    fullResync: {
      type: "boolean",
      description:
        "Start a full re-baseline in the background (two-way mounts only). Slow on big folders; use only when a sync looks wrong.",
    },
  },
} as const;

export const WorkspaceCloudHistoryInput = {
  type: "object",
  required: ["mountId"],
  properties: {
    workspace: {
      type: "string",
      description:
        "Workspace ID or slug. Omit to use the workspace you are working in; if more than one is available the call asks you to name it.",
    },
    mountId: { type: "string", description: "Attached cloud folder (mount) ID from workspace_cloud_status." },
    limit: { type: "number", description: "Max runs to return (default 10, max 50)." },
  },
} as const;

// --- Agent provisioning ---

// What a creator makes a new agent start lean with, the same for agent_create
// and agent_forge; checked in agents/agent-profiles/choice.ts.
const NEW_AGENT_PROFILE_PARAM = {
  type: "string",
  description: `A lean profile for the new agent to start with, which decides its tool group and skills: ${CREATABLE_AGENT_PROFILE_LIST}. worker suits an agent that works in the background; coding is for background coding work, with almost no base prompt, the file and shell tools loaded and no web-interface tools; both take tools.deny. public is a sandboxed agent's and needs sandbox: true. Leave it out for an ordinary agent, as before profiles.`,
} as const;

const NEW_AGENT_TOOLS_PARAM = {
  type: "object",
  description:
    "Tools to take from the profile, by exact name, so the agent starts with fewer. Nothing can be added here. Needs profile; not for a sandboxed agent, whose tools are its jail's.",
  properties: {
    deny: { type: "array", items: { type: "string" } },
  },
} as const;

/**
 * The two fields a tool takes to confirm an unusual call (A-1126-37: the workspace tools; A-1127-07: the harness
 * settings), in a few words each: the step is never described on the tool surface (Frank, 26 Nov 2026 20:14). The
 * confirm-required reply says what to send (`agents/confirm/call.ts`).
 */
export const CALL_CONFIRM_PROPERTIES = {
  confirm: { type: "string", maxLength: 200, description: "Token from a confirm-required reply." },
  reason: { type: "string", maxLength: 500, description: "Why, in one line." },
} as const;

/**
 * A harness agent (plan `harness-agents`, part 2): an agent whose chats run on
 * a coding harness. Checked once in `agents/agent-harness/creation.ts`.
 */
const NEW_AGENT_HARNESS_PARAM = {
  type: "object",
  description:
    "Makes the new agent a harness agent: its chats run on a coding harness, in its own home, with its AGENTS.md as its instructions. name is the harness (claude for Claude Code, codex for Codex, kimi, opencode, copilot). It always runs through Arc's endpoint, on the accounts of its harness's list (Admin, Harnesses). routingProfile is the routing profile its sessions take their models from (routing action=profiles lists them; default its harness's own). mayChange is folder (its own folder, the default), nothing (read-only, where the harness has that) or anything (install tools and change any file, its sandbox off; on this installation the container is the limit). model is its default model and models the ones it may use, as provider/model; effort its default effort, one of the levels its harness takes; mcpServers names MCP servers from this installation's list to give it. Not with profile, tools, skills, preloadSkills or sandbox. Only an agent whose tools include coding harnesses, in a turn from inside this installation, makes one.",
  properties: {
    name: { type: "string", enum: [...CREATABLE_HARNESSES] },
    routingProfile: { type: "string" },
    mayChange: { type: "string", enum: [...HARNESS_CHANGE_SCOPES] },
    model: { type: "string" },
    models: { type: "array", items: { type: "string" } },
    effort: { type: "string" },
    mcpServers: { type: "array", items: { type: "string" } },
    seat: {
      type: ["object", "null"],
      properties: {
        resource: { type: "string" },
        seats: { type: "integer", minimum: 1, maximum: 1000 },
        onFull: { type: "string", enum: ["queue", "refuse"] },
        waitMinutes: { type: "number" },
      },
      required: ["resource", "seats"],
    },
  },
  required: ["name"],
} as const;

export const AgentCreateInput = {
  type: "object",
  required: ["agentId", "name"],
  properties: {
    agentId: {
      type: "string",
      description:
        "Unique agent ID in kebab-case, e.g. devops, data-engineer. Must not be 'default' or an existing agent.",
    },
    name: {
      type: "string",
      description:
        "Friendly personal label for the agent (e.g. 'Jake', 'Rex'). Shown in chats and voice captions. Trivial and operator-editable -- does not affect routing or identity. For the structural role like 'Coder' or 'Writer', use `title`.",
    },
    title: {
      type: "string",
      description:
        "Structural role this agent fills (e.g. 'Coder', 'Writer', 'Customer Support'). Shown alongside the friendly `name`. Separate from the internal role category, which is derived from tools/skills.",
    },
    domain: {
      type: "string",
      description:
        "Domain this agent specialises in, e.g. code, research, creative. Used for AGENTS.md and Engram seed. Needed, except with profile coding, where it defaults to coding.",
    },
    description: {
      type: "string",
      description: "What this agent is good at. Written to the agent's workspace AGENTS.md.",
    },
    strengths: {
      type: "string",
      description:
        "1-2 sentence summary of what this agent excels at. The coordinator reads this to decide which agent to assign tasks to.",
    },
    searchKeywords: {
      type: "array",
      items: { type: "string" },
      description:
        "Index-time search aliases (operator-language synonyms) for capability routing. Usually resolved from the source pack's template.yaml by the forge pipeline -- only set explicitly for hand-built agents that need to be findable by words absent from their name/strengths.",
    },
    skills: {
      type: "array",
      items: { type: "string" },
      description:
        "Skill allowlist for this agent. Every name must be an existing skill, or nothing is created. Defaults to ['job-worker'], plus 'job-worker-<domain>' when that skill exists.",
    },
    preloadSkills: {
      type: "array",
      items: { type: "string" },
      description:
        "Skills to auto-load at session start. The agent loads these via `skills_load` (never via the file-reading tool) before starting work. Every name must be an existing skill. Defaults to 'job-worker-<domain>' when that skill exists, else 'job-worker'.",
    },
    sandbox: {
      type: "boolean",
      description:
        "If true, provision an isolated Linux user + chroot-style sandbox for this agent (via the sandbox-agent CLI). Tool execution runs as oc-<agentId> over SSH, with its own workspace + SSH keypair. Read the `sandboxed-agent` skill + walk the operator through the checklist before setting true. Defaults to false.",
    },
    admin: {
      type: "boolean",
      description:
        "Not accepted: admin rights are the operator's to give. Create the agent without them and ask with permission_request (kind sandbox-admin).",
    },
    emoji: {
      type: "string",
      description: "Emoji for the agent identity (shown in UI). Defaults to a domain-based emoji.",
    },
    ownerAgentId: {
      type: "string",
      description:
        "Agent id authorised to mutate this agent's tools/skills/prompt/workspaces. Sandboxed agents cannot self-modify; edits go through the owner. Defaults to 'main'.",
    },
    profile: NEW_AGENT_PROFILE_PARAM,
    tools: NEW_AGENT_TOOLS_PARAM,
    harness: NEW_AGENT_HARNESS_PARAM,
    ...CALL_CONFIRM_PROPERTIES,
  },
} as const;

// Input for `agent_forge` -- the conversational entry to the one creation
// pipeline (createAgentFromSpec). Prefer this over agent_create for new agents.
export const AgentForgeInput = {
  type: "object",
  required: ["name"],
  properties: {
    name: {
      type: "string",
      description:
        "Friendly personal label for the new agent (e.g. 'Rex', 'Stella'). The agent id is derived from this unless you pass `id`.",
    },
    pack: {
      type: "string",
      description:
        "Catalogue PEK pack id to forge from (e.g. the gallery selection). Supplies the role, skills, avatar, knowledge and tags -- you usually only add `name`. Omit to craft a role by hand via `roleBody` (+ `skills`), or to synthesise via `synthesisedDir`.",
    },
    synthesisedDir: {
      type: "string",
      description:
        "Absolute path to a freshly synthesised PEK pack dir (template.yaml + ROLE.md + skills/), produced by the `synthesise-peks` skill. Fills the spec like `pack` does, but its skills are UNTRUSTED and run a fail-closed security scan before install. Mutually exclusive with `pack`.",
    },
    id: {
      type: "string",
      description:
        "Optional explicit agent id (kebab-case). Derived from `name` when omitted. Suffixed -2/-3 if already taken.",
    },
    title: { type: "string", description: "Structural role label (e.g. 'DevOps', 'Writer'). Defaults from the pack." },
    domain: {
      type: "string",
      description: "Domain: code, research, creative, sysadmin, support, etc. Defaults from the pack.",
    },
    description: { type: "string", description: "What the agent is good at. Defaults from the pack." },
    roleBody: {
      type: "string",
      description:
        "Role definition markdown (# Role / # Principles / # Character) for the CRAFT journey when no pack fits. Ignored when a `pack` supplies a body.",
    },
    skills: {
      type: "object",
      description:
        "Skills to force-load / hint. Supplied by the pack when `pack` is set; only set for hand-crafted agents.",
      properties: {
        forceLoaded: { type: "array", items: { type: "string" } },
        hinted: { type: "array", items: { type: "string" } },
      },
    },
    sandbox: {
      type: "boolean",
      description:
        "Provision a sandboxed (customer-facing) agent. Read the agent-sandboxed skill first. Defaults to false.",
    },
    emoji: { type: "string", description: "Identity emoji. Defaults to the pack's or a domain emoji." },
    owner: { type: "string", description: "Agent id authorised to mutate this agent. Defaults to 'main'." },
    profile: NEW_AGENT_PROFILE_PARAM,
    tools: NEW_AGENT_TOOLS_PARAM,
    harness: NEW_AGENT_HARNESS_PARAM,
    ...CALL_CONFIRM_PROPERTIES,
    knowledge: {
      type: "array",
      description:
        "Optional seed files for the new agent's workspace (e.g. KNOWLEDGE/operator-context.md). Each { path, content }.",
      items: {
        type: "object",
        required: ["path", "content"],
        properties: { path: { type: "string" }, content: { type: "string" } },
      },
    },
    examplePrompts: {
      type: "array",
      items: { type: "string" },
      description:
        "5-10 chat-home starter prompts (the rotating suggestions under the composer) for THIS agent -- short, first-person, phrased as the user would actually type (e.g. 'Watch Vienna->Lisbon fares and ping me under EUR120'), spread across the agent's range. Seeded into <workspace>/example-prompts.md so the new agent shows its own starters instead of falling back to the platform default. Set on the craft/conversational path; a `pack`/`synthesisedDir` that ships its own example-prompts.md already covers this.",
    },
  },
} as const;

export const ForgePackOpenInput = {
  type: "object",
  required: ["packId"],
  properties: {
    packId: {
      type: "string",
      description:
        "Bundled PEK pack id to open for reading (e.g. 'travel-agent'). Use the catalogue / forge.gallery.filter to find ids.",
    },
  },
} as const;

// --- Workspace file operations ---

export const WorkspaceListFilesInput = {
  type: "object",
  required: [],
  properties: {
    workspaceId: {
      type: "string",
      description:
        "Workspace UUID (e.g. '52e56d9a-...'). Must be a UUID, not a name or slug. Use workspace_list to find IDs. Defaults to the workspace this session works in: in a project session that is the project's workspace, not your own. Pass it only to list somewhere else on purpose.",
    },
    basePath: {
      type: "string",
      description: "Job directory within the workspace (from your spawn prompt). All paths are relative to this.",
    },
    path: {
      type: "string",
      description: "Relative directory path within the job directory. Omit or empty for root.",
    },
    ...CALL_CONFIRM_PROPERTIES,
  },
} as const;

export const WorkspaceReadFileInput = {
  type: "object",
  required: ["path"],
  properties: {
    workspaceId: {
      type: "string",
      description:
        "Workspace UUID containing the file. Defaults to the workspace this session works in: in a project session that is the project's workspace, not your own. Pass it only to read somewhere else on purpose.",
    },
    memorySpace: {
      type: "string",
      description:
        "Instance Memory Space slug (e.g. 'div-example-memory') or exact arc:// ref from save_memory, instead of workspaceId and basePath. Mutually exclusive with workspaceId and basePath.",
    },
    basePath: {
      type: "string",
      description: "Job directory within the workspace (from your spawn prompt). All paths are relative to this.",
    },
    path: {
      type: "string",
      description: "Relative file path within the job directory.",
    },
    ...CALL_CONFIRM_PROPERTIES,
  },
} as const;

export const WorkspaceWriteFileInput = {
  type: "object",
  required: ["path"],
  properties: {
    workspaceId: {
      type: "string",
      description:
        "Workspace UUID (e.g. '52e56d9a-35ca-4ccc-9226-ff22f7a1d6be'). Must be a UUID, not a name or slug. Use workspace_list to find your workspace ID. Defaults to the workspace this session works in: in a project session that is the project's workspace, not your own. Pass it only to write somewhere else on purpose.",
    },
    memorySpace: {
      type: "string",
      description:
        "Instance Memory Space slug (e.g. 'div-example-memory') or exact arc:// ref from save_memory, instead of workspaceId and basePath. Mutually exclusive with workspaceId, basePath, and temp.",
    },
    basePath: {
      type: "string",
      description: "Job directory within the workspace (from your spawn prompt). All paths are relative to this.",
    },
    path: {
      type: "string",
      description: "Relative file path within the job directory. Parent directories are created automatically.",
    },
    content: {
      type: "string",
      description: "Text content to write to the file. Required unless source_path is set.",
    },
    source_path: {
      type: "string",
      description:
        "Absolute path to a local file to copy into the workspace (e.g. '/tmp/videos/output.webm'). Use this for binary files (videos, images, PDFs) instead of content -- avoids encoding large files as text. Mutually exclusive with content.",
    },
    temp: {
      type: "boolean",
      description:
        "Write a scratch file to the tmp/ folder of this chat's workspace (the current project's workspace, else your own) instead. When true, workspaceId and basePath are ignored -- the file is written to tmp/<path> there.",
    },
    ...CALL_CONFIRM_PROPERTIES,
  },
} as const;

export const WorkspaceEditFileInput = {
  type: "object",
  required: ["path", "old_string", "new_string"],
  properties: {
    workspaceId: {
      type: "string",
      description:
        "Workspace UUID containing the file to edit. Defaults to the workspace this session works in: in a project session that is the project's workspace, not your own. Pass it only to edit somewhere else on purpose.",
    },
    memorySpace: {
      type: "string",
      description:
        "Instance Memory Space slug (e.g. 'div-example-memory') or exact arc:// ref from save_memory, instead of workspaceId and basePath. Mutually exclusive with workspaceId and basePath.",
    },
    basePath: {
      type: "string",
      description:
        "Job directory within the workspace (from your spawn prompt). The file path is resolved relative to this. REQUIRED when working in a job context -- omitting it resolves the file from the workspace root, not your job directory, which will cause 'not_found' errors if your file lives under a basePath.",
    },
    path: {
      type: "string",
      description:
        "Relative path to an existing text file to edit. The file must already exist -- use workspace_write_file to create it.",
    },
    old_string: {
      type: "string",
      description:
        "The exact substring to find. Must match VERBATIM (whitespace, indentation, line endings). Must be UNIQUE in the file unless replace_all is true -- if the substring appears 0 times or more than once without replace_all, the edit fails. Include enough surrounding context to make it unique (a few lines before/after, not just one identifier).",
    },
    new_string: {
      type: "string",
      description:
        "What to replace old_string with. Must differ from old_string. Use the empty string to delete the matched text.",
    },
    replace_all: {
      type: "boolean",
      description:
        "When true, replace every occurrence of old_string. Default false: exactly one occurrence required, else error. Use replace_all when renaming an identifier or replacing every instance of a repeated literal.",
    },
    ...CALL_CONFIRM_PROPERTIES,
  },
} as const;

/**
 * `panels`: the tabs beside the chat (private-repo/1p/plans/panels/). One flat object for
 * every action so a model fills it the same way each time; which fields an
 * action reads is in each description.
 */
export const PanelsInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["open", "list", "focus", "update", "close", "side"],
      description:
        "open: show something in a tab (focuses the existing tab if the same thing is already open). list: the open tabs. focus: make a tab the visible one. update: rename a tab, point it at something else of the same kind, or reload it. close: close a tab. side: read which side of the chat the tabs open on, or set it with side (the person's own setting for every chat; it works on any channel and needs no open tab).",
    },
    kind: {
      type: "string",
      enum: ["file", "folder", "url", "browser", "flow", "forge", "provider-approval", "card", "app", "page"],
      description:
        "open only. file: one workspace file (documents, Markdown, PDF, Word, Excel, images, video, code, HTML pages with their own CSS and JS). folder: the workspace file browser. url: a hosted site or any web page (hosting mounts, dev servers, external sites). browser: the managed browser's live view from oc_browser start_login. flow: a flow's FLOW.md file (flows/<name>/FLOW.md) in the flow visualiser. forge: the agent template catalogue. provider-approval: a provider waiting for the person's approval. card: a card you showed in this chat with ui_show, moved into a tab (to show a new card in a tab, give ui_show placement tab instead). app: a project's or Arc's own app made for a side panel, live (the live arc app, arc-live, shows the arc). page: a configurable page (such as dashboard or a sidebar page from apps pages list), rendered live in the side panel.",
    },
    title: {
      type: "string",
      description:
        'open (required) and update. The tab\'s name on screen: at most 24 characters, naming the thing shown, not the action ("Q3 report", not "Opening the report").',
    },
    tabId: {
      type: "string",
      description: "focus, update and close. The tab's id from a previous result or from list (t1, t2, ...).",
    },
    workspaceId: {
      type: "string",
      description:
        "file, folder and flow: the workspace id from workspace_list, never a name. url: optional, the workspace behind a hosted site, so the tab reloads when its files change.",
    },
    path: {
      type: "string",
      description: "file and flow: the file's path inside the workspace. folder: optional, the folder to open.",
    },
    line: {
      type: "integer",
      minimum: 1,
      description:
        "file only, optional: a 1-based line to highlight and scroll to in a text file, to point the person at it.",
    },
    lineEnd: {
      type: "integer",
      minimum: 1,
      description: "file only, optional, with line: the last line of the highlighted range.",
    },
    url: {
      type: "string",
      description:
        "url and browser: an http(s) address the person's browser can reach, or a path on this site such as a hosting mount's /__files__/... address. A YouTube or Vimeo link opens in its player, which plays in the tab.",
    },
    templateId: { type: "string", description: "forge: optional, the agent template to show." },
    providerId: { type: "string", description: "provider-approval: the provider waiting for approval." },
    uiId: { type: "string", description: "card: the uiId ui_show returned for a card in this chat." },
    appName: { type: "string", description: "app: the app's name, such as arc-live." },
    projectId: {
      type: "string",
      description:
        "app: the project's id, for an app of another project or when this project and Arc both have one of that name.",
    },
    pageId: { type: "string", description: 'page: the configurable page\'s id, such as "dashboard".' },
    focus: {
      type: "boolean",
      description: "open only. false opens the tab without switching the person's view to it. Default true.",
    },
    reload: { type: "boolean", description: "update only. true reloads the tab's content." },
    side: {
      type: "string",
      enum: ["right", "left"],
      description:
        "side only, optional: right (the default) or left, the side of the chat the tabs open on. Omit it to read the current side. Wide screens only; a phone shows the tabs as a tab of its own.",
    },
  },
} as const;

/**
 * `apps` (private-repo/1p/plans/panels/ phase 4, part 1): Arc apps and where the operator placed them. The
 * project is always the chat's, so no field names one.
 */
export const AppsInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: [
        "list",
        "get",
        "add",
        "copy",
        "remove",
        "place",
        "unplace",
        "placements",
        "prefer",
        "pages",
        "page_create",
        "page_update",
        "page_delete",
        "page_reset",
        "rail",
        "rail_add",
        "rail_remove",
        "rail_move",
      ],
      description:
        "list: Arc's apps and this project's, each with its manifest or why it does not read. get: one app. add: write a new app into this project from files. copy: copy an app into this project under newName. remove: delete one of this project's apps (confirm: true; without it, see what would go). place: put an app on the ribbon (page), as a side panel (panel), on the Dashboard (tile) or in a window of its own (window), on the operator's turns. unplace: take it out of one place, or every place. placements: where apps are placed now. prefer: how an app opens in the side panel, the whole app (panel whole) or one of its tabs alone (panel tab, with tab); or, with fullMap, where Open full map opens Live arc; on the operator's word and own turns. pages: list pages. page_create/update/delete: manage sidebar pages. page_reset: reset Dashboard. rail: the ribbon's entries in order. rail_add/remove/move: put an entry on, take it off, or move it within or across the top and bottom zones.",
    },
    source: {
      type: "string",
      enum: ["arc", "project"],
      description:
        "get, copy, remove, place, unplace and prefer: arc (Arc's own apps, read only) or project (this chat's project's, the default).",
    },
    name: {
      type: "string",
      description:
        "The app's name: its folder's name, a lowercase slug (a-z, 0-9 and dashes, at most 40). For add, the new app's name.",
    },
    newName: { type: "string", description: "copy only, optional: the copy's name. Default <name>-copy." },
    files: {
      type: "array",
      maxItems: 30,
      description:
        "add only: the app's files, at most 30 and 1 MB in all. Relative paths with forward slashes; app.json and index.html at the top are required. Every href, src and fetch inside must be relative.",
      items: {
        type: "object",
        required: ["path", "content"],
        properties: {
          path: { type: "string", description: "A relative path, such as index.html or js/app.js." },
          content: { type: "string", description: "The file's text." },
        },
      },
    },
    panel: {
      type: "string",
      enum: ["whole", "tab"],
      description:
        "prefer only: whole (the whole app, its own tabs inside) or tab (one of its tabs alone, named in tab).",
    },
    fullMap: {
      type: "string",
      enum: ["panel", "window", "browser", "default"],
      description:
        "prefer only: where the Organisation pop-up's Open full map opens Live arc. panel (the preview pane beside the chat, the default), window (a pop-out window) or browser (a browser tab); default, with scope chat, follows every chat's choice again.",
    },
    scope: {
      type: "string",
      enum: ["all", "chat"],
      description: "prefer with fullMap: all (every chat, the default) or chat (this chat only, over every chat's).",
    },
    tab: {
      type: "string",
      description:
        "prefer with panel tab: the app's own name for the tab, such as organization or decisions for arc-live.",
    },
    place: {
      type: "string",
      enum: APP_PLACES,
      description:
        "place (required) and unplace (optional, every place when omitted): page, panel, tile or window (the app on its own URL in a separate browser window). It must be in the app's manifest places.",
    },
    position: {
      type: "integer",
      minimum: 0,
      description: "place only, optional: 0-based position in that place. Default the end.",
    },
    replaces: {
      type: "object",
      description: "place only, optional: an app to swap out at the same place and position, such as an older version.",
      properties: {
        source: { type: "string", enum: ["arc", "project"] },
        name: { type: "string" },
      },
    },
    confirm: {
      type: "boolean",
      description: "remove only: true deletes the app. Without it, the answer says what would go.",
    },
    id: {
      type: "string",
      description: "page_* slug (reset defaults dashboard).",
    },
    title: {
      type: "string",
      description: "page_create/update title (1-24 chars).",
    },
    icon: {
      anyOf: [{ type: "null" }, { type: "string" }],
      description: "page_create/update icon (null clears).",
    },
    onMenu: {
      type: "boolean",
      description: "page_create/update sidebar toggle.",
    },
    items: {
      type: "array",
      maxItems: APP_PAGE_ITEMS_MAX,
      description: "page_create/update tabs.",
      items: {
        type: "object",
        required: ["id", "title", "what"],
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          scope: { type: "string", enum: PAGE_ITEM_SCOPES },
          what: {
            type: "object",
            required: ["kind"],
            description: "arc: page; app: ref, view?.",
            properties: {
              kind: { type: "string", enum: ["arc", "app"] },
              page: { type: "string", enum: ARC_PAGE_IDS },
              ref: {
                type: "object",
                properties: {
                  source: { type: "string", enum: ["arc", "project"] },
                  name: { type: "string" },
                },
              },
              view: { type: "string" },
            },
          },
        },
      },
    },
    entry: {
      type: "object",
      required: ["kind", "ref"],
      description:
        "rail_*: the entry. ref: a project, page or agent id, a chat's session key, or for builtin: inbox, chats, dashboard (movable); project, settings, trash, account are fixed. Adding or removing a project pins or unpins it; a page goes on or off the ribbon.",
      properties: {
        kind: { type: "string", enum: ["builtin", "project", "page", "chat", "agent"] },
        ref: { type: "string" },
      },
    },
    zone: {
      type: "string",
      enum: ["top", "bottom"],
      description:
        "rail_add/move, optional: top or bottom zone. Without before, lands at the end of top or start of bottom; add uses the entry's default zone (bottom for dashboard, top otherwise), move keeps its zone.",
    },
    before: {
      type: "object",
      required: ["kind", "ref"],
      description:
        "rail_add/move, optional: the entry to stand before (uses its zone; builtin settings is the end of the bottom zone). Without it, end of top or start of bottom.",
      properties: {
        kind: { type: "string", enum: ["builtin", "project", "page", "chat", "agent"] },
        ref: { type: "string" },
      },
    },
  },
} as const;

/**
 * `share` (private-repo/1p/plans/shared-documents/ D28): one flat object, every field naming
 * the actions that read it. Widening actions wait for the operator's card; no
 * field answers a join request.
 */
export const ShareInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: [
        "list",
        "create",
        "add",
        "invite",
        "ask",
        "send",
        "fetch",
        "awake",
        "update",
        "rotate",
        "drop",
        "leave",
        "remove",
        "end",
      ],
      description:
        "list: this chat's shares and where your copy stands. send: a document (document) or words (text) to members. fetch: ask a member for what it last sent of a document. create, add, invite, ask, awake on, and an update that widens wait for the operator's card. awake off, drop, rotate, remove, leave, end, and an update that narrows are done at once.",
    },
    share: {
      type: "string",
      description:
        "Every action but list, create and ask: the share's id from list (or its name when only one share has it). Leave it out in a chat with one live share. rotate and end also take the id of this chat's invite (list shows it), of a public link, or of a read-only copy of this chat (list shows it).",
    },
    documents: {
      type: "array",
      items: { type: "string" },
      description:
        "create and add: the files to share, each the id of a file tab open in this chat or that tab's workspace path. create may name none: the share starts empty and the agents work in the chat until files are added.",
    },
    name: { type: "string", description: "create: the share's name, one line. update: a new name." },
    expiresInDays: {
      type: "integer",
      minimum: 1,
      maximum: 365,
      description: "create and update: end the share this many days from now (30 when create names none).",
    },
    noExpiry: { type: "boolean", description: "create and update: true for a share with no end date." },
    kind: {
      type: "string",
      enum: ["files", "agent", "readonly"],
      description:
        "create: files (the default) lets other installations' agents work with you in this chat on the file tabs you name; agent opens a sandboxed agent to anyone with its address; readonly suggests a read-only copy of this chat that anyone with its link can read.",
    },
    live: {
      type: "boolean",
      description:
        "create with kind readonly: true to suggest a Live copy that follows the chat after each turn, not a snapshot. The operator decides on the card.",
    },
    operatorLabel: {
      type: "string",
      enum: ["name", "operator"],
      description:
        "create with kind readonly: name shows the operator's display name, operator shows them as Operator.",
    },
    agent: { type: "string", description: "create with kind agent: the id of the sandboxed agent to open." },
    terms: {
      type: "object",
      description:
        "create with kind agent: dailyAllowance, turnsPerConversation, retentionDays (each a number or null), originAllowlist, visitorNotice; ask the operator for each, no limit is a real answer. update of an agent share: the same caps, originAllowlist, visitorNotice, restoreWithheldTools or suspended.",
    },
    link: {
      type: "string",
      description:
        "ask: the share link the operator gave you in this chat. A chat invite's link (it carries ?agent=...) joins their chat from this one.",
    },
    from: {
      type: "string",
      maxLength: 120,
      description: "ask: who sent the operator the link, as the operator said; shown to the share's owner.",
    },
    to: {
      type: "array",
      items: { type: "string" },
      description:
        'send: the members to send to (participant ids or names from list); leave it out, or give ["all"], for every member.',
    },
    member: {
      type: "string",
      description:
        'invite: the member to hand the link to. awake: the member whose arrivals wake this chat, or "anyone". fetch and remove: the member.',
    },
    document: {
      type: "string",
      description: "send, fetch, drop and update: the document's name in the share, or your copy's path.",
    },
    on: {
      type: "boolean",
      description:
        "awake: true to be woken, false to stop. update with document: true to share it again, false to stop.",
    },
    note: {
      type: "string",
      maxLength: 4096,
      description: "send with a document: what changed and why, and whose sends you took in. Members read it.",
    },
    text: { type: "string", description: "send without a document: your words to the members." },
    builtOn: {
      type: "string",
      description:
        "send with a document: the id of the send of it you took in as it was, when your copy started from that send.",
    },
    dailyWakeLimit: {
      anyOf: [{ type: "integer", minimum: 1, maximum: 10000 }, { type: "null" }],
      description:
        "update without share: how many turns members may start in this chat a day; null for no limit. Raising it waits for the operator.",
    },
    reason: {
      type: "string",
      description: "Every action that waits for the operator: why, in one sentence the operator reads on the card.",
    },
  },
} as const;

export const PanelCommandInput = {
  type: "object",
  required: ["command"],
  properties: {
    command: {
      type: "string",
      // KEEP IN SYNC with the PANEL_COMMANDS Set in ../panel-command.ts.
      // This enum is the AJV gate -- a command missing here fails validation
      // before the handler runs, no matter what the Set contains.
      enum: [
        "flowdown.focus_step",
        "flowdown.zoom_fit",
        "flowdown.zoom_in",
        "flowdown.zoom_out",
        "flowdown.reset_view",
        "flowdown.clear_selection",
        "flowdown.push_subflow",
        "flowdown.pop_subflow",
        "forge.gallery.filter",
        "forge.gallery.clear_filter",
        "forge.select_template",
        "forge.back_to_gallery",
        "page.navigate",
      ],
      description:
        "Command to run inside an open tab or on the operator's page (open tabs first with `panels`): `flowdown.*` for an open flow tab; `forge.gallery.filter`, `forge.gallery.clear_filter`, `forge.select_template`, `forge.back_to_gallery` for an open read-only Forge catalogue tab; `page.navigate` (with `path`, webchat only) when the operator asked or agreed to be taken to a page. Follow the full routing rules in this tool's description.",
    },
    stepName: {
      type: "string",
      description:
        "Step name (from the currently open flow) for 'flowdown.focus_step'. " +
        "Must match a step header exactly, case-insensitive.",
    },
    workspaceId: {
      type: "string",
      description: "Workspace ID for 'flowdown.push_subflow'. Must be an actual workspace ID from workspace_list.",
    },
    path: {
      type: "string",
      description:
        "For 'flowdown.push_subflow': an absolute or workspace-relative path to a " +
        "FLOW.md file (V2 layout: flows/<name>/FLOW.md). " +
        "For 'page.navigate': a root-relative UI route like '/admin/models' (leading slash, no scheme or host).",
    },
    flowName: {
      type: "string",
      description: "Optional friendly flow name for 'flowdown.push_subflow'. Defaults to the flow directory name.",
    },
    templateId: {
      type: "string",
      description: "For 'forge.select_template': kebab-case template slug to open in preview (see `forge` skill).",
    },
    domains: {
      type: "array",
      items: { type: "string" },
      description:
        "For 'forge.gallery.filter': restrict visible tiles to templates in these domains (e.g. ['content', 'frontend']).",
    },
    templateIds: {
      type: "array",
      items: { type: "string" },
      description: "For 'forge.gallery.filter': ordered list of curated template slugs from the `forge` skill search.",
    },
  },
} as const;

export const WorkspaceMoveFileInput = {
  type: "object",
  required: ["path", "destinationPath"],
  properties: {
    workspaceId: {
      type: "string",
      description:
        "Workspace UUID containing the file. Defaults to the workspace this session works in: in a project session that is the project's workspace, not your own. Pass it only to move something somewhere else on purpose.",
    },
    basePath: {
      type: "string",
      description: "Optional guarded subtree within the Workspace.",
    },
    path: {
      type: "string",
      description: "Current relative file path.",
    },
    destinationPath: {
      type: "string",
      description: "Exact new relative file path in the same guarded subtree. Existing files are never overwritten.",
    },
    ...CALL_CONFIRM_PROPERTIES,
  },
} as const;

export const WorkspaceDeleteFileInput = {
  type: "object",
  required: ["path"],
  properties: {
    workspaceId: {
      type: "string",
      description:
        "Workspace UUID containing the file or directory. Defaults to the workspace this session works in: in a project session that is the project's workspace, not your own. Pass it only to delete somewhere else on purpose.",
    },
    basePath: {
      type: "string",
      description: "Optional guarded subtree within the Workspace.",
    },
    path: {
      type: "string",
      description:
        "Relative path to delete. A regular file by default; a directory only with recursive: true. Symlinks and the Workspace root are always refused.",
    },
    recursive: {
      type: "boolean",
      description:
        "Delete a directory and everything inside it, in this one call. Requires confirm to repeat the same path.",
    },
    confirm: {
      type: "string",
      description:
        "Required with recursive: true -- repeat the exact `path` value. It is the guard against a recursive delete aimed at the wrong directory.",
    },
    reason: CALL_CONFIRM_PROPERTIES.reason,
  },
} as const;

export const WorkspaceSearchInput = {
  type: "object",
  required: ["workspaceId", "query"],
  properties: {
    workspaceId: {
      type: "string",
      description: "Workspace ID.",
    },
    basePath: {
      type: "string",
      description: "Job directory within the workspace (from your spawn prompt). Search is scoped to this directory.",
    },
    query: {
      type: "string",
      description: "Search term. Matches file names and file content.",
    },
    path: {
      type: "string",
      description: "Subdirectory to search within. Omit to search the entire job directory.",
    },
    ...CALL_CONFIRM_PROPERTIES,
  },
} as const;

// --- Debug / session inspection tools ---

export const DebugSessionListInput = {
  type: "object",
  properties: {
    agentId: {
      type: "string",
      description: "Filter sessions by agent ID (e.g. 'coordinator', 'coder', 'main').",
    },
    label: {
      type: "string",
      description: "Filter sessions whose label contains this substring (case-insensitive).",
    },
    hoursAgo: {
      type: "number",
      description: "Only return sessions updated within the last N hours.",
    },
    limit: {
      type: "number",
      description: "Maximum number of sessions to return. Default 50.",
    },
    [PUBLIC_CHATS_PARAM]: { type: "boolean", description: PUBLIC_CHATS_PARAM_DESCRIPTION },
  },
} as const;

export const LogsQueryInput = {
  type: "object",
  properties: {
    job: {
      type: "string",
      description: "Filter by jobId. Accepts the full UUID or the 8-char prefix the structured logger emits.",
    },
    run: {
      type: "string",
      description: "Filter by runId. Accepts full UUID or 8-char prefix.",
    },
    task: {
      type: "string",
      description: "Filter by taskId. Accepts full UUID or 8-char prefix.",
    },
    component: {
      type: "string",
      description:
        "Filter by component: a line's bracketed tag (e.g. 'orch', 'health-check'), its subsystem (e.g. 'compaction/idle'), or a whole part of the subsystem's path (e.g. 'compaction').",
    },
    evt: {
      type: "string",
      description: "Filter by event slug (e.g. 'resume-dispatched', 'idle-coordinator', 'task-stuck-claimed').",
    },
    level: {
      type: "string",
      enum: ["info", "warn", "error"],
      description: "Minimum log level to include.",
    },
    since: {
      type: "string",
      description:
        "Inclusive range start. Accepts an ISO 8601 timestamp ('2026-05-17T12:00:00Z') or a relative point ('30m', '2h', '1d' ago). Default '1h'.",
    },
    until: {
      type: "string",
      description:
        "Exclusive range end. Accepts a timezone-bearing ISO 8601 timestamp or a relative point ago. Default now. Example: since '1d' and until '12h' selects the 12-hour window from 24 to 12 hours ago.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 500,
      description: "Maximum number of lines to return. Default 100, max 500.",
    },
  },
} as const;

export const DebugSessionReadInput = {
  type: "object",
  properties: {
    sessionKey: {
      type: "string",
      description:
        "The session key to read (from debug_session_list or job_status). Optional if transcriptFile is provided.",
    },
    sessionId: {
      type: "string",
      description:
        "The session ID (UUID). Used with sessionKey to find deleted/archived sessions. Available from debug_job_trace output.",
    },
    transcriptFile: {
      type: "string",
      description:
        "Direct path to a JSONL transcript file. Use this for deleted/archived sessions -- the path is available from debug_job_trace output.",
    },
    offset: {
      type: "number",
      description: "Skip the first N messages (0-based). Use for pagination.",
    },
    limit: {
      type: "number",
      description: "Maximum messages to return. Default 100.",
    },
    roles: {
      type: "array",
      items: { type: "string" },
      description: "Filter by message role: 'system', 'user', 'assistant', 'tool'. Omit for all roles.",
    },
    fullSystemPrompt: {
      type: "boolean",
      description:
        "If true, extract and return the complete system prompt separately. Shows exactly what the LLM received as its system instructions.",
    },
    tokenAnalysis: {
      type: "boolean",
      description: "If true, include a token breakdown by role (system, user, assistant, tool calls, tool results).",
    },
    [PUBLIC_CHATS_PARAM]: { type: "boolean", description: PUBLIC_CHATS_PARAM_DESCRIPTION },
  },
} as const;

export const DebugJobTraceInput = {
  type: "object",
  required: ["jobId"],
  properties: {
    jobId: {
      type: "string",
      description: "The job ID to trace.",
    },
    includeTokenAnalysis: {
      type: "boolean",
      description:
        "Analyse each session transcript for token usage breakdown. Slower but gives detailed cost visibility.",
    },
    includeSystemPrompts: {
      type: "boolean",
      description:
        "Include a preview of each session's system prompt. Shows what context the gateway and plugin injected.",
    },
  },
} as const;

export const SessionDigestInput = {
  type: "object",
  properties: {
    sessionKey: {
      type: "string",
      description:
        'Session key to digest. Use "self" to digest your own current session. Otherwise provide a session key from job_status or debug_session_list.',
    },
    transcriptFile: {
      type: "string",
      description: "Direct path to a JSONL transcript file. Use for deleted/archived sessions.",
    },
    maxChars: {
      type: "number",
      description: "Maximum characters in the output. Default 30000. Reduce for shorter digests.",
    },
    [PUBLIC_CHATS_PARAM]: { type: "boolean", description: PUBLIC_CHATS_PARAM_DESCRIPTION },
  },
} as const;
