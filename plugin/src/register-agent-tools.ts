import type { OpenClawPluginApi } from "easy/plugin-sdk";
import { createEngramStatusTool } from "easy/plugin-sdk/engram";

import { createJobCloseTool } from "./tools/job-close.js";
import { createJobCancelTool } from "./tools/job-cancel.js";
import { createJobDeleteTool } from "./tools/job-delete.js";
import { createJobCreateTool, resolveJobCreatedBySession } from "./tools/job-create.js";
import { createJobListTool } from "./tools/job-list.js";
import { createJobResumeTool } from "./tools/job-resume.js";
import { resumeJob } from "./orchestrator.js";
import { getJob } from "easy/plugin-sdk/easy-jobs";
import { createTaggedLogger } from "easy/plugin-sdk/easy-infra";
import { createJobStatusTool } from "./tools/job-status.js";
import { createJobRunTool } from "./tools/job-run.js";
import { createRunCreateTool } from "./tools/run-create.js";
import { createRunStartTool } from "./tools/run-start.js";
import { createRunCompleteTool } from "./tools/run-complete.js";
import { createTaskAddTool } from "./tools/task-add.js";
import { createTaskAttachTool } from "./tools/task-attach.js";
import { createTaskApprovePlanTool } from "./tools/task-approve-plan.js";
import { createTaskClaimTool } from "./tools/task-claim.js";
import { createTaskCompleteTool } from "./tools/task-complete.js";
import { createTaskDropTool } from "./tools/task-drop.js";
import { createTaskFailTool } from "./tools/task-fail.js";
import { createTaskLinkSessionTool } from "./tools/task-link-session.js";
import { createTaskLogTool } from "./tools/task-log.js";
import { createTaskRejectPlanTool } from "./tools/task-reject-plan.js";
import { createTaskRetryTool } from "./tools/task-retry.js";
import { createTaskSpawnWorkerTool } from "./tools/task-spawn-worker.js";
import { createWorkerCancelTool, createWorkerListTool, createWorkerStatusTool } from "./tools/workers.js";
import { createJobRequestInputTool, createJobProvideInputTool } from "./tools/job-operator-input.js";
import { createTaskSubmitPlanTool } from "./tools/task-submit-plan.js";
import {
  bindTeammateSend,
  createTeammateBroadcastTool,
  createTeammateInboxTool,
  createTeammateMessageTool,
} from "easy/plugin-sdk/easy-teammate-tools";
import {
  createOperatorAskTool,
  createOperatorChannelConfigTool,
  createOperatorNotifyTool,
  createOperatorOpenChatTool,
} from "easy/plugin-sdk/easy-operator-channel";
import { createAgentCreateTool } from "easy/plugin-sdk/easy-agent-lifecycle";
import { createAgentDeleteTool } from "easy/plugin-sdk/easy-agent-delete-tool";
import { createAgentProfileUpdateTool } from "easy/plugin-sdk/easy-agent-profiles";
import { createAgentForgeTool } from "easy/plugin-sdk/easy-forge-creation";
import { bundledRoots, refreshSkillIndex } from "./skills-sync.js";
import { createForgePackOpenTool } from "./tools/forge-pack-open.js";
import { createWhoamiTool, createProvidersInfoTool } from "easy/plugin-sdk/easy-agent-identity-tools";
import {
  createModelsTool,
  createProvidersTool,
  createRoutingTool,
} from "easy/plugin-sdk/easy-agent-model-tools";
import {
  createSandboxWorkspaceListTool,
  createSandboxWorkspaceShareTool,
  createSandboxWorkspaceUnshareTool,
} from "easy/plugin-sdk/easy-sandbox-tools";
import {
  createSandboxMemorySearchTool,
  createSandboxSearchGetFileTool,
} from "easy/plugin-sdk/easy-knowledge";
import { createSuggestionRecordTool } from "./tools/suggestion-record.js";
import { createSandboxAgentEditTool } from "easy/plugin-sdk/easy-sandbox-tools";
import {
  createAvatarBrowseTool,
  createAvatarSetTool,
} from "easy/plugin-sdk/easy-avatar-tools";
import { createOnboardingCompleteTool } from "./tools/onboarding-complete.js";
import { createVoiceCredentialSaveTool } from "easy/plugin-sdk/easy-voice";
import { createAudioSayTool } from "easy/plugin-sdk/easy-voice";
import { createHostSiteTool, createServeFileTool } from "easy/plugin-sdk/easy-hosting";
import {
  createCliMirrorTool,
  createDebugJobTraceTool,
  createDebugSessionListTool,
  createDebugSessionReadTool,
  createLogsQueryTool,
} from "easy/plugin-sdk/easy-diagnostic-tools";
import { createWhatsAppConnectTool } from "easy/plugin-sdk/easy-whatsapp-connect";
import { createSiteAdminTool } from "easy/plugin-sdk/easy-site-admin";
import { createChatInfoTool } from "./tools/chat-info.js";
import { createEnvInfoTool } from "./tools/env-info.js";
import { createSessionDigestTool } from "easy/plugin-sdk/easy-session-index";
import { createSkillsSearchTool } from "easy/plugin-sdk/easy-skills-visibility";
import { createToolsSearchTool } from "./tools/tools-search.js";
import { createToolsLoadTool } from "easy/plugin-sdk/easy-tool-visibility";
import { createToolsListTool } from "./tools/tools-list.js";
import { createToolsManageTool } from "./tools/tools-manage.js";
import { createSaveMemoryTool } from "easy/plugin-sdk/easy-memory";
import { createMemorySystemCreateTool } from "easy/plugin-sdk/easy-knowledge";
import { createMemorySystemRebuildFoldTool } from "easy/plugin-sdk/easy-knowledge";
import { createProjectListTool } from "./tools/project-list.js";
import { createProjectMembershipTool } from "./tools/project-membership.js";
import { createContextConnectionsTool } from "easy/plugin-sdk/easy-context-connections";
import { createFoldSourcesTool } from "easy/plugin-sdk/easy-fold";
import { createFoldStatusTool } from "easy/plugin-sdk/easy-fold";
import { createFoldIndexingTool } from "easy/plugin-sdk/easy-fold";
import { createProjectSessionsTool } from "./tools/project-sessions.js";
import { createProjectGetTool } from "./tools/project-get.js";
import { createProjectCurrentTool } from "./tools/project-current.js";
import { createProjectAdminTool } from "./tools/project-admin.js";
import { createProjectSkillsTool } from "./tools/project-skills.js";
import { createProjectSkillsAdminTool } from "./tools/project-skills-admin.js";
import {
  createMemorySystemDeleteTool,
  createMemorySystemListTool,
  createMemorySystemGetTool,
  createMemorySystemSettingsGetTool,
  createMemorySystemSettingsSetTool,
  createMemorySystemSleepTriggerTool,
  createMemorySystemUpdateAccessTool,
  createMemorySystemRegisterTool,
  createMemorySystemRescanTool,
  createMemorySystemAttachFoldTool,
  createFoldRelocateTool,
} from "easy/plugin-sdk/easy-knowledge";
import { createSkillsRefreshTool } from "./tools/skills-refresh.js";
import { createSkillsLoadTool } from "easy/plugin-sdk/easy-skills-visibility";
import { createFlowdownLintTool } from "easy/plugin-sdk/easy-flowdown-tools";
import { createFlowCompilationNotesTool } from "easy/plugin-sdk/easy-flowdown-tools";
import { createFlowdownCheckCapabilitiesTool } from "easy/plugin-sdk/easy-flowdown-tools";
import { createFlowdownCheckReadinessTool } from "easy/plugin-sdk/easy-flowdown-tools";
import { createFlowdownPrepareLocalTestsTool } from "easy/plugin-sdk/easy-flowdown-tools";
import { createFlowdownScanScriptsTool } from "easy/plugin-sdk/easy-flowdown-tools";
import { fireCompiledTrigger } from "./flowTriggerRuntime.js";
import {
  createFlowTriggersListTool,
  createFlowTriggersUnregisterFlowTool,
  createFlowTriggersSetStateTool,
  createFlowTriggersTestFireTool,
  bindFlowTriggerFire,
} from "easy/plugin-sdk/easy-flowdown-tools";
import { createListFlowsTool } from "easy/plugin-sdk/easy-flowdown-tools";
import { createUserPromptTool } from "./tools/user-prompt.js";
import { createTodoTool } from "./tools/todo.js";
import { createOcVaultManageTool, createOcVaultTool } from "easy/plugin-sdk/easy-vault-tools";
import {
  createToolCreateTool,
  createToolUpdateTool,
  createToolRetireTool,
  createToolListTool,
  createToolTestTool,
  createToolSecretSetTool,
  createToolSecretListTool,
  createToolSecretDeleteTool,
  createToolReachableTool,
  createToolSandboxMigrateTool,
} from "easy/plugin-sdk/easy-dynamic-tools";
import { createJobWorkspaceRepairTool } from "./tools/job-workspace-repair.js";
import { createWorkspaceCreateTool } from "easy/plugin-sdk/easy-workspaces";
import { ensureAgentWorkspaces } from "easy/plugin-sdk/easy-workspaces";
import { provisionCoreAgentMemory } from "easy/plugin-sdk/easy-core-agent-memory";
import {
  createWorkspaceListTool,
  createWorkspaceGetTool,
  createWorkspaceDeleteTool,
  createWorkspaceListFilesTool,
  createWorkspaceReadFileTool,
  createWorkspaceWriteFileTool,
  createWorkspaceEditFileTool,
  createWorkspaceMoveFileTool,
  createWorkspaceDeleteFileTool,
  createWorkspaceSearchTool,
  createWorkspaceShowTool,
  createWorkspacePreviewTool,
  createWorkspaceUpdateTool,
} from "easy/plugin-sdk/easy-workspaces";
// The operator's right-panel tools were written inside workspaces/tools.ts and
// reached the plugin through easy-workspaces until 2026-08-29. They touch no
// workspace, so they moved to chunk 14 and carry their own seam.
import { createPanelCommandTool, createPreviewUrlTool } from "easy/plugin-sdk/easy-panel-tools";
import {
  createWorkspaceCloudStatusTool,
  createWorkspaceCloudConnectTool,
  createWorkspaceCloudConnectStatusTool,
  createWorkspaceCloudBrowseTool,
  createWorkspaceCloudMkdirTool,
  createWorkspaceCloudAttachTool,
  createWorkspaceCloudDetachTool,
  createWorkspaceCloudSyncTool,
  createWorkspaceCloudHistoryTool,
} from "easy/plugin-sdk/easy-workspaces";
import {
  createSearchQueryTool,
  createSearchIndexStatusTool,
  createSearchReindexTool,
} from "easy/plugin-sdk/easy-search";
import { createContextSearchTool } from "easy/plugin-sdk/easy-search";
import { createFilesSearchTool } from "easy/plugin-sdk/easy-search";
import { workspaceCallerContext } from "easy/plugin-sdk/easy-workspaces";

/**
 * Register every "agent-facing" tool factory with the plugin API. Each
 * `api.registerTool(factory)` call here adds a tool that becomes callable
 * from any LLM turn (subject to per-agent toolset config in openclaw.json).
 *
 * Must be called AFTER the `api.registerTool` wrap is installed in
 * `index.ts` — that wrap captures each factory's schema into the
 * plugin-side tool registry for tools_search / context_search.
 *
 * The Flow Runtime v4 tool registrations (contacts_manage, flow_runs_*,
 * mediator tools) live alongside the v4 wiring in index.ts and are NOT
 * included here — keeping them next to the verb registrations they pair
 * with is more readable than centralising every registerTool call.
 */
export function registerAgentTools(api: OpenClawPluginApi): void {
  // The subagent.run binding is retained for job cancellation, worker
  // cancellation and operator-input flows. Task lifecycle wakes use the
  // central session-input delivery service below.
  const subagentRunForWake = (params: { sessionKey: string; message: string; deliver: boolean; idempotencyKey?: string }) =>
    api.runtime.subagent.run(params);
  const sessionInputForWake = (params: Parameters<typeof api.runtime.sessionInput.deliver>[0]) =>
    api.runtime.sessionInput.deliver(params);

  // --- Agent tools ---
  api.registerTool((ctx: any) =>
    createTodoTool({ sessionKey: ctx?.sessionKey, agentId: ctx?.agentId }),
  );
  api.registerTool((_ctx: any) => createJobCloseTool());
  api.registerTool((ctx: any) =>
    createJobCancelTool(ctx.sessionKey, subagentRunForWake, sessionInputForWake),
  );
  api.registerTool((_ctx: any) => createJobDeleteTool());
  api.registerTool((ctx: any) =>
    createJobCreateTool(
      ctx.agentId,
      ctx.sessionKey,
      ctx.config?.agents?.defaults?.subagents?.maxSpawnDepth,
      resolveJobCreatedBySession(ctx.sessionKey, ctx.teamChat?.record),
      (params) => api.runtime.subagent.spawn(params),
      ctx.workspaceDir,
      workspaceCallerContext(ctx),
    ),
  );
  api.registerTool((_ctx: any) => createJobListTool());
  api.registerTool((ctx: any) =>
    createJobResumeTool(async (jobId: string) => {
      // Same funnel as the orchestrator timer and the job.healthCheck RPC, so
      // the resume cap, load governor and provider-capacity holds all still
      // apply to an operator-initiated resume.
      const job = await getJob(jobId);
      if (!job) return false;
      return await resumeJob(job, (p) => api.runtime.subagent.run(p), createTaggedLogger(api.logger, "job-resume"));
    }, ctx.sessionKey),
  );
  api.registerTool((_ctx: any) => createJobStatusTool());
  api.registerTool((_ctx: any) => createJobWorkspaceRepairTool());
  api.registerTool((ctx: any) =>
    createJobRunTool(
      ctx.config?.agents?.defaults?.subagents?.maxSpawnDepth,
      ctx.workspaceDir,
      workspaceCallerContext(ctx),
    ),
  );
  api.registerTool((_ctx: any) => createRunCreateTool());
  api.registerTool((ctx: any) => createRunStartTool(ctx.config?.agents?.defaults?.subagents?.maxSpawnDepth));
  api.registerTool((_ctx: any) =>
    createRunCompleteTool((params) => api.runtime.sessionInput.deliver(params)),
  );
  api.registerTool((ctx: any) => createTaskAddTool(ctx.agentId, ctx.sessionKey));

  api.registerTool((ctx: any) => createTaskClaimTool(ctx.agentId, ctx.sessionKey));
  api.registerTool((ctx: any) => createTaskCompleteTool(ctx.sessionKey, sessionInputForWake));
  api.registerTool((ctx: any) => createTaskFailTool(ctx.agentId, ctx.sessionKey, sessionInputForWake));
  api.registerTool((ctx: any) => createTaskDropTool(ctx.agentId, ctx.sessionKey, sessionInputForWake));
  api.registerTool((ctx: any) =>
    createTaskSpawnWorkerTool(
      ctx.agentId,
      ctx.sessionKey,
      // Pass the subagent.spawn binding through so the tool can spawn a
      // registered child without importing api directly. Job workers then
      // participate in the normal subagent control and lifecycle surfaces.
      (params) => api.runtime.subagent.spawn(params),
    ),
  );
  api.registerTool((ctx: any) => createWorkerListTool(ctx.sessionKey));
  api.registerTool((_ctx: any) => createWorkerStatusTool());
  api.registerTool((ctx: any) => createWorkerCancelTool(ctx.sessionKey, subagentRunForWake));

  api.registerTool((ctx: any) =>
    createTeammateMessageTool(
      ctx.agentId,
      ctx.sessionKey,
      bindTeammateSend((params) => api.runtime.subagent.send(params), ctx),
    ),
  );
  api.registerTool((ctx: any) =>
    createTeammateBroadcastTool(
      ctx.agentId,
      ctx.sessionKey,
      bindTeammateSend((params) => api.runtime.subagent.send(params), ctx),
    ),
  );
  api.registerTool((ctx: any) => createTeammateInboxTool(ctx.agentId));

  // --- Operator channel: ask / notify / open-chat / configure ---
  api.registerTool((ctx: any) => createOperatorAskTool(ctx.agentId, ctx.sessionKey));
  api.registerTool((ctx: any) => createOperatorNotifyTool(ctx.agentId));
  api.registerTool((ctx: any) => createOperatorOpenChatTool(ctx.agentId));
  api.registerTool((_ctx: any) => createOperatorChannelConfigTool());

  api.registerTool((ctx: any) => createTaskSubmitPlanTool(ctx.agentId));
  api.registerTool((ctx: any) => createTaskApprovePlanTool(ctx.agentId));
  api.registerTool((ctx: any) => createTaskRejectPlanTool(ctx.agentId));

  api.registerTool((ctx: any) => createTaskLogTool(ctx.agentId, ctx.sessionKey));
  api.registerTool((ctx: any) => createTaskAttachTool(ctx.agentId));
  api.registerTool((ctx: any) => createTaskLinkSessionTool(ctx.agentId, ctx.sessionKey));
  api.registerTool((ctx: any) => createTaskRetryTool(ctx.agentId, ctx.sessionKey));

  // Operator-input escalation: a background coordinator bubbles an
  // operator-only decision back to the calling thread (job_request_input ->
  // pending-review), and the calling agent feeds the answer back
  // (job_provide_input -> resume). Both reuse the same subagent.run binding
  // to deliver across sessions.
  api.registerTool((ctx: any) =>
    createJobRequestInputTool(subagentRunForWake, {
      agentId: ctx.agentId,
      sessionKey: ctx.sessionKey,
    }),
  );
  api.registerTool((ctx: any) =>
    createJobProvideInputTool(
      subagentRunForWake,
      ctx.workspaceDir,
      workspaceCallerContext(ctx),
    ),
  );

  // --- Agent provisioning ---
  api.registerTool((ctx: any) => createAgentCreateTool({ sessionKey: ctx.sessionKey }));
  api.registerTool((_ctx: any) => createAgentDeleteTool());
  api.registerTool((_ctx: any) => createAgentProfileUpdateTool());
  api.registerTool((ctx: any) => createAgentForgeTool(ctx.sessionKey, { refreshSkillIndex }));
  api.registerTool((_ctx: any) => createForgePackOpenTool());
  // Avatar self-serve: the caller's agentId makes avatar_set default to
  // "change MY avatar" and gates cross-agent changes to main (in-tool).
  api.registerTool((ctx: any) => createAvatarSetTool(ctx?.agentId));
  api.registerTool((_ctx: any) => createAvatarBrowseTool());
  api.registerTool((ctx: any) => createOnboardingCompleteTool(ctx.agentId, ctx.sessionKey, ctx.workspaceDir));

  // --- Runtime self-identity (model + signed-in provider account) ---
  // Tiered/loadable (not in any always-on group): the models-providers router
  // skill points agents here and tells them to tools_load these when needed.
  api.registerTool((ctx: any) =>
    createWhoamiTool({
      sessionKey: ctx?.sessionKey,
      modelProvider: ctx?.modelProvider,
      modelId: ctx?.modelId,
    }),
  );
  api.registerTool(() => createProvidersInfoTool());
  api.registerTool((ctx: any) => createModelsTool({ sessionKey: ctx?.sessionKey }));
  api.registerTool((ctx: any) => createRoutingTool({ sessionKey: ctx?.sessionKey }));
  api.registerTool((_ctx: any) => createProvidersTool());

  // --- Sandbox workspace sharing (owner-only; caller agent id gates the share) ---
  api.registerTool((ctx: any) => createSandboxWorkspaceShareTool(ctx.agentId));
  api.registerTool((ctx: any) => createSandboxWorkspaceUnshareTool(ctx.agentId));
  api.registerTool((_ctx: any) => createSandboxWorkspaceListTool());

  // --- Sandbox KB proxy (jailed agents; host-side Fold search + granted-file reads) ---
  // Gated by the SANDBOX_BUILTINS floor; every check keys on the caller's agent id.
  api.registerTool((ctx: any) => createSandboxMemorySearchTool(ctx.agentId));
  api.registerTool((ctx: any) => createSandboxSearchGetFileTool(ctx.agentId));

  // --- Sandbox agent notebook (sandboxed agents only; writes to their own SUGGESTIONS.md) ---
  api.registerTool((ctx: any) =>
    createSuggestionRecordTool(ctx.agentId, ctx.workspaceDir, ctx.config),
  );

  // --- Sandbox agent editor (owner-only wrapper over group / skills / prompt / knowledge / shares) ---
  api.registerTool((ctx: any) => createSandboxAgentEditTool(ctx.agentId, ctx.config));

  // --- Dynamic tool authoring (main-only; sandboxed agents never see these) ---
  {
    const apiHandle = api as unknown as {
      registerTool: (f: (ctx: unknown) => unknown) => void;
      logger: { info: (m: string) => void; warn: (m: string) => void };
    };
    api.registerTool((ctx: any) => createToolCreateTool(ctx.agentId, apiHandle));
    api.registerTool((ctx: any) => createToolUpdateTool(ctx.agentId, apiHandle));
    api.registerTool((ctx: any) => createToolRetireTool(ctx.agentId));
    api.registerTool((_ctx: any) => createToolListTool());
    api.registerTool((ctx: any) => createToolTestTool(ctx.agentId, apiHandle));
    api.registerTool((ctx: any) => createToolSecretSetTool(ctx.agentId, ctx.projectId));
    api.registerTool((ctx: any) => createToolSecretListTool(ctx.agentId));
    api.registerTool((ctx: any) => createToolSecretDeleteTool(ctx.agentId));
    api.registerTool((ctx: any) => createToolReachableTool(ctx.agentId));
    api.registerTool((ctx: any) => createToolSandboxMigrateTool(ctx.agentId, apiHandle));
  }

  api.registerTool((_ctx: any) => createVoiceCredentialSaveTool());
  api.registerTool((ctx: any) => createAudioSayTool(workspaceCallerContext(ctx)));
  // sessionKey feeds site_admin(begin_update) — the walkthrough lock is
  // per-conversation, so the tool needs to know which conversation it is.
  api.registerTool((ctx: any) => createSiteAdminTool(typeof ctx?.sessionKey === "string" ? ctx.sessionKey : undefined));
  api.registerTool((_ctx: any) => createServeFileTool());
  api.registerTool((ctx: any) => createHostSiteTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWhatsAppConnectTool(ctx.sessionKey));

  // --- Workspace management (agent tools) ---
  api.registerTool((ctx: any) => createWorkspaceCreateTool(workspaceCallerContext(ctx)));
  api.registerTool(() => createProjectListTool());
  api.registerTool((ctx: any) => createProjectGetTool(ctx.sessionKey));
  api.registerTool((ctx: any) => createProjectCurrentTool(ctx.sessionKey));
  api.registerTool(() => createProjectAdminTool({
    repairRequiredAgentResources: async (requiredAgentIds) => {
      const required = new Set(requiredAgentIds);
      const configured = (((api as any).config?.agents?.list ?? []) as Array<{
        id?: string;
        name?: string;
        workspace?: string;
        agentDir?: string;
      }>).filter(
        (agent): agent is {
          id: string;
          name?: string;
          workspace: string;
          agentDir?: string;
        } =>
          typeof agent.id === "string" &&
          required.has(agent.id) &&
          typeof agent.workspace === "string" &&
          agent.workspace.length > 0,
      );
      const workspaces = await ensureAgentWorkspaces(
        configured.map((agent) => ({
          id: agent.id,
          name: agent.name || agent.id,
          workspace: agent.workspace,
          agentDir: agent.agentDir,
        })),
      );
      const { ensureFoldAttachedForAgentWorkspaces } = await import(
        "easy/plugin-sdk/easy-fold"
      );
      const fold = await ensureFoldAttachedForAgentWorkspaces(api.logger, {
        agentIds: requiredAgentIds,
      });
      await provisionCoreAgentMemory(api.logger);
      const configuredIds = new Set(configured.map((agent) => agent.id));
      return {
        ok: true,
        workspaces,
        workspaceFold: fold,
        primaryMemoriesChecked: true,
        missingConfiguredAgents: requiredAgentIds.filter(
          (agentId) => !configuredIds.has(agentId),
        ),
      };
    },
  }));
  api.registerTool((ctx: any) => createProjectMembershipTool(ctx.sessionKey));
  api.registerTool((ctx: any) => createContextConnectionsTool(ctx.agentId, ctx.sessionKey));
  api.registerTool(() => createProjectSessionsTool());
  api.registerTool((ctx: any) => createProjectSkillsTool(ctx.sessionKey));
  api.registerTool((ctx: any) => createProjectSkillsAdminTool(ctx.sessionKey));
  api.registerTool((ctx: any) => createWorkspaceListTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceGetTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceDeleteTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceListFilesTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceReadFileTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceWriteFileTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceEditFileTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceMoveFileTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceDeleteFileTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceSearchTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceShowTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspacePreviewTool(workspaceCallerContext(ctx)));
  api.registerTool((_ctx: any) => createPreviewUrlTool());
  api.registerTool((ctx: any) => createPanelCommandTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceUpdateTool(workspaceCallerContext(ctx)));

  // --- Workspace cloud sync (agent tools) ---
  // Thin wrappers over workspace-sync.ts / workspace-manager.ts; see
  // easyclaw/src/workspaces/cloud-tools.ts. Mutating tools are
  // operator-grade: they must NOT enter SANDBOX_BUILTINS or any
  // sandbox-reachable group (status is the only candidate for jailed agents).
  api.registerTool((ctx: any) => createWorkspaceCloudStatusTool(workspaceCallerContext(ctx)));
  api.registerTool((_ctx: any) => createWorkspaceCloudConnectTool());
  api.registerTool((_ctx: any) => createWorkspaceCloudConnectStatusTool());
  api.registerTool((ctx: any) => createWorkspaceCloudBrowseTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceCloudMkdirTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceCloudAttachTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceCloudDetachTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceCloudSyncTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceCloudHistoryTool(workspaceCallerContext(ctx)));

  // --- Unified context search (non-sandboxed agents only) ---
  api.registerTool((ctx: any) =>
    createContextSearchTool(ctx.agentId, ctx.workspaceDir, ctx.sessionKey),
  );

  // --- files_search: sandbox-safe workspace-local search ---
  // Dedicated tool for customer-facing / sandboxed agents. Only returns
  // hits from the caller's own workspace. See easyclaw/src/agents/tools/files-search.ts.
  api.registerTool((ctx: any) => createFilesSearchTool(ctx.agentId, ctx.workspaceDir));

  // --- Search index (agent tools, legacy -- use context_search instead) ---
  api.registerTool((_ctx: any) => createSearchQueryTool());
  api.registerTool((_ctx: any) => createSearchIndexStatusTool());
  api.registerTool((_ctx: any) => createSearchReindexTool());

  // --- Debug / session inspection (registration only; role policy decides reachability) ---
  api.registerTool((_ctx: any) => createDebugSessionListTool());
  api.registerTool((_ctx: any) => createDebugSessionReadTool());
  // Identity of the CURRENT chat (session key + id, channel) -- the session id
  // is not visible to the agent any other way. Passes ctx.sessionKey like whoami.
  api.registerTool((ctx: any) => createChatInfoTool({ sessionKey: ctx?.sessionKey }));
  // Safe, non-secret instance/environment facts retained as a narrowed dynamic-
  // alias target. Direct agent discovery/loading is intentionally not granted.
  api.registerTool((_ctx: any) => createEnvInfoTool());
  api.registerTool((_ctx: any) => createDebugJobTraceTool());
  api.registerTool((_ctx: any) =>
    createLogsQueryTool({ readRecentLines: api.runtime.logging.readRecentLines }),
  );

  // CLI mirror: run a command / tail a file, stream output into the session
  // live. Scoped to active agents via TOOLS_ANY_ACTIVE (not sandbox/passthrough).
  api.registerTool((ctx: any) => createCliMirrorTool(ctx));

  // --- Session digest (clean transcript for Engram) ---
  api.registerTool((ctx: any) => createSessionDigestTool(ctx.sessionKey));

  // --- Skills search & refresh ---
  api.registerTool((ctx: any) => createSkillsSearchTool(ctx.workspaceDir, ctx.agentId, ctx.sessionKey));
  api.registerTool((ctx: any) => createSkillsLoadTool(bundledRoots, ctx.workspaceDir, ctx.agentId, ctx.sessionKey));
  // Jailed variant: workspace-only skill loading for sandboxed agents. Gated by
  // the SANDBOX_BUILTINS floor (non-sandbox agents never have it in their allow).
  api.registerTool((ctx: any) =>
    createSkillsLoadTool(bundledRoots, ctx.workspaceDir, ctx.agentId, ctx.sessionKey, { sandbox: true }),
  );
  api.registerTool((_ctx: any) => createSkillsRefreshTool(api.logger));

  // --- Tools search + load + self-management (tiered tool visibility) ---
  // sessionKey/workspaceDir/agentId are captured at registration time
  // because the per-call ctx passed to execute() does not reliably carry
  // session context for plugin tools. tools_load is the gateway's factory
  // (chunk 07 stage two) and the plugin registers it, so what the agent sees
  // is unchanged; the old runtime delivery argument went with the auto-bump
  // continuation live-attach replaced.
  api.registerTool((ctx: any) => createToolsSearchTool(ctx.workspaceDir, ctx.agentId, ctx.sessionKey));
  api.registerTool((ctx: any) => {
    // ctx.senderIsOwner: EasyClaw passes the run's owner flag into the plugin
    // tool context (openclaw-tools.ts). tools_load uses it to refuse owner-only
    // loads for a non-owner sender (e.g. a spawned subagent) up-front rather than
    // "loading" a name that can never dispatch.
    return createToolsLoadTool(ctx.sessionKey, ctx.agentId, ctx.senderIsOwner, {
      channel: ctx.messageChannel,
      accountId: ctx.agentAccountId,
      to: ctx.messageTo,
      threadId: ctx.messageThreadId,
      teamChat: ctx.teamChat,
    });
  });
  api.registerTool((ctx: any) => createToolsListTool(ctx.workspaceDir, ctx.agentId, ctx.sessionKey));
  api.registerTool((ctx: any) => createToolsManageTool(ctx.workspaceDir, ctx.agentId));

  // --- Save memory (step 3 low-friction save) ---
  api.registerTool((ctx: any) =>
    createSaveMemoryTool(ctx.workspaceDir, workspaceCallerContext(ctx)),
  );
  api.registerTool((ctx: any) => createFoldSourcesTool(ctx.agentId, ctx.sessionKey));
  api.registerTool(() => createFoldStatusTool());
  api.registerTool(() => createFoldIndexingTool());
  api.registerTool((ctx: any) => createMemorySystemCreateTool(ctx.workspaceDir, ctx.sessionKey));
  api.registerTool(() => createMemorySystemListTool());
  api.registerTool(() => createMemorySystemGetTool());
  api.registerTool(() => createMemorySystemSettingsGetTool());
  api.registerTool(() => createMemorySystemSettingsSetTool());
  api.registerTool(() => createEngramStatusTool());
  api.registerTool(() => createMemorySystemSleepTriggerTool());
  api.registerTool(() => createMemorySystemDeleteTool());
  api.registerTool(() => createMemorySystemUpdateAccessTool());
  api.registerTool(() => createMemorySystemRegisterTool());
  api.registerTool(() => createMemorySystemRescanTool());
  api.registerTool(() => createMemorySystemAttachFoldTool());
  api.registerTool(() => createMemorySystemRebuildFoldTool());
  api.registerTool(() => createFoldRelocateTool());

  // --- Flowdown linting ---
  api.registerTool((ctx: any) => createFlowdownLintTool(
    ctx.workspaceDir,
    ctx.agentId,
    ctx.sessionKey,
    workspaceCallerContext(ctx),
    () => api.runtime,
  ));
  api.registerTool((ctx: any) => createFlowdownCheckCapabilitiesTool(
    ctx.workspaceDir,
    workspaceCallerContext(ctx),
  ));
  api.registerTool((ctx: any) => createFlowdownCheckReadinessTool(
    ctx.workspaceDir,
    workspaceCallerContext(ctx),
  ));
  api.registerTool((ctx: any) => createFlowdownPrepareLocalTestsTool(
    ctx.workspaceDir,
    workspaceCallerContext(ctx),
  ));
  api.registerTool((ctx: any) => createFlowdownScanScriptsTool(ctx.workspaceDir));

  // --- Flowdown trigger management (the `flow-triggers` toolset) ---
  // The tools are the gateway's; `fireCompiledTrigger` is still the plugin's,
  // so it is injected once here rather than imported across the boundary.
  // Module-level state, but the plugin instance is a singleton so it's fine.
  bindFlowTriggerFire(fireCompiledTrigger);
  api.registerTool((ctx: any) => createFlowTriggersListTool(
    ctx.workspaceDir,
    workspaceCallerContext(ctx),
  ));
  api.registerTool((ctx: any) => createFlowTriggersUnregisterFlowTool(
    ctx.workspaceDir,
    workspaceCallerContext(ctx),
  ));
  api.registerTool((ctx: any) => createFlowTriggersSetStateTool(
    ctx.workspaceDir,
    workspaceCallerContext(ctx),
  ));
  api.registerTool((ctx: any) => createFlowTriggersTestFireTool(
    ctx.workspaceDir,
    workspaceCallerContext(ctx),
  ));

  // --- Flowdown compilation notes (structured writer) ---
  api.registerTool((ctx: any) => createFlowCompilationNotesTool(
    ctx.workspaceDir,
    workspaceCallerContext(ctx),
  ));

  // --- Flowdown v2 runtime ---
  // The old interpreter is intentionally not registered. FLOW.md runs only
  // after an LLM compiler produces an executable artifact.
  api.registerTool((ctx: any) => createListFlowsTool(workspaceCallerContext(ctx)));

  // --- User prompt (interactive UI input) ---
  api.registerTool((_ctx: any) => createUserPromptTool());
  api.registerTool((ctx: any) => createOcVaultTool(ctx));
  api.registerTool((ctx: any) => createOcVaultManageTool(ctx));
}
