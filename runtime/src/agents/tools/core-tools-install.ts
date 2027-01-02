import { provisionCoreAgentMemory } from "../../agents/memory/core-provision.js";
import { createSaveMemoryTool } from "../../agents/memory/save-memory.js";
import { createAgentCreateTool } from "../../agents/registry/create.js";
import { withFailureTextForChat } from "../../agents/run-failure-for-chat.js";
import { createSandboxAgentEditTool } from "../../agents/sandbox/tools/agent-edit.js";
import { createAgentSuggestionsTool } from "../../agents/sandbox/tools/agent-suggestions.js";
import { createSandboxNudgeTool } from "../../agents/sandbox/tools/nudge.js";
import {
  createSandboxWorkspaceListTool,
  createSandboxWorkspaceShareTool,
  createSandboxWorkspaceUnshareTool,
} from "../../agents/sandbox/tools/workspace-share.js";
import { createSkillsLoadTool } from "../../agents/skills/tools/load-tool.js";
import { createSkillsSearchTool } from "../../agents/skills/tools/search-tool.js";
import { bindTeammateSend } from "../../agents/team-chat/teammate-runtime-bindings.js";
import { createTeammateBroadcastTool } from "../../agents/team-chat/tools/teammate-broadcast.js";
import { createTeammateInboxTool } from "../../agents/team-chat/tools/teammate-inbox.js";
import { createTeammateMessageTool } from "../../agents/team-chat/tools/teammate-message.js";
import { createToolResultUnmaskTool } from "../../agents/tool-result-mask/unmask-tool.js";
import { createAgentDeleteTool } from "../../agents/tools/agent-delete-tool.js";
import { createAgentForgeTool } from "../../agents/tools/agent-forge-tool.js";
import { createAgentProfileUpdateTool } from "../../agents/tools/agent-profile-update-tool.js";
import { createAppsTool } from "../../agents/tools/apps-tool.js";
import { createAvatarBrowseTool } from "../../agents/tools/avatar-browse-tool.js";
import { createAvatarSetTool } from "../../agents/tools/avatar-set-tool.js";
import { createChatInfoTool } from "../../agents/tools/chat-info.js";
import { createChatPictureTool } from "../../agents/tools/chat-picture-tool.js";
import { createCliMirrorTool } from "../../agents/tools/cli-mirror.js";
import { createCompactionTool } from "../../agents/tools/compaction-tool.js";
import { createDebugJobTraceTool } from "../../agents/tools/debug-job-trace.js";
import { createDebugSessionListTool } from "../../agents/tools/debug-session-list.js";
import { createDebugSessionReadTool } from "../../agents/tools/debug-session-read.js";
import { createDivisionRenameTool } from "../../agents/tools/division-rename-tool.js";
import {
  createToolCreateTool,
  createToolListTool,
  createToolReachableTool,
  createToolRetireTool,
  createToolSandboxMigrateTool,
  createToolSecretDeleteTool,
  createToolSecretListTool,
  createToolSecretSetTool,
  createToolTestTool,
  createToolUpdateTool,
} from "../../agents/tools/dynamic/tool-create.js";
import { createEnvInfoTool } from "../../agents/tools/env-info.js";
import { createFilesSearchTool } from "../../agents/tools/files-search.js";
import { createListFlowsTool } from "../../agents/tools/flowdown/flow-admin.js";
import { createFlowCompilationNotesTool } from "../../agents/tools/flowdown/flow-compilation-notes.js";
import {
  bindFlowTriggerFire,
  createFlowTriggersListTool,
  createFlowTriggersSetStateTool,
  createFlowTriggersTestFireTool,
  createFlowTriggersUnregisterFlowTool,
} from "../../agents/tools/flowdown/flow-triggers.js";
import { createFlowdownCheckCapabilitiesTool } from "../../agents/tools/flowdown/flowdown-check-capabilities.js";
import { createFlowdownCheckReadinessTool } from "../../agents/tools/flowdown/flowdown-check-readiness.js";
import { createFlowdownLintTool } from "../../agents/tools/flowdown/flowdown-lint.js";
import { createFlowdownPrepareLocalTestsTool } from "../../agents/tools/flowdown/flowdown-prepare-local-tests.js";
import { createFlowdownScanScriptsTool } from "../../agents/tools/flowdown/flowdown-scan-scripts.js";
import { createForgePackOpenTool } from "../../agents/tools/forge-pack-open.js";
import { createHarnessAgentUpdateTool } from "../../agents/tools/harness-agent-update-tool.js";
import { createHarnessComputerConsentTool } from "../../agents/tools/harness-computer-consent.js";
import { createHarnessPoolsTool } from "../../agents/tools/harness-pools.js";
import { createHostSiteTool } from "../../agents/tools/host-site.js";
import { createInstructionsTool } from "../../agents/tools/instructions-tool.js";
import { createJobCancelTool } from "../../agents/tools/jobs/job-cancel.js";
import { createJobCloseTool } from "../../agents/tools/jobs/job-close.js";
import { createJobCreateTool, resolveJobCreatedBySession } from "../../agents/tools/jobs/job-create.js";
import { createJobDeleteTool } from "../../agents/tools/jobs/job-delete.js";
import { createJobListTool } from "../../agents/tools/jobs/job-list.js";
import { createJobProvideInputTool, createJobRequestInputTool } from "../../agents/tools/jobs/job-operator-input.js";
import { createJobResumeTool } from "../../agents/tools/jobs/job-resume.js";
import { createJobRunTool } from "../../agents/tools/jobs/job-run.js";
import { createJobStatusTool } from "../../agents/tools/jobs/job-status.js";
import { createJobWorkspaceRepairTool } from "../../agents/tools/jobs/job-workspace-repair.js";
import { createRunCompleteTool } from "../../agents/tools/jobs/run-complete.js";
import { createRunCreateTool } from "../../agents/tools/jobs/run-create.js";
import { createRunStartTool } from "../../agents/tools/jobs/run-start.js";
import { createTaskAddTool } from "../../agents/tools/jobs/task-add.js";
import { createTaskApprovePlanTool } from "../../agents/tools/jobs/task-approve-plan.js";
import { createTaskAttachTool } from "../../agents/tools/jobs/task-attach.js";
import { createTaskClaimTool } from "../../agents/tools/jobs/task-claim.js";
import { createTaskCompleteTool } from "../../agents/tools/jobs/task-complete.js";
import { createTaskDropTool } from "../../agents/tools/jobs/task-drop.js";
import { createTaskFailTool } from "../../agents/tools/jobs/task-fail.js";
import { createTaskLinkSessionTool } from "../../agents/tools/jobs/task-link-session.js";
import { createTaskLogTool } from "../../agents/tools/jobs/task-log.js";
import { createTaskRejectPlanTool } from "../../agents/tools/jobs/task-reject-plan.js";
import { createTaskRetryTool } from "../../agents/tools/jobs/task-retry.js";
import { createTaskSpawnWorkerTool } from "../../agents/tools/jobs/task-spawn-worker.js";
import { createTaskSubmitPlanTool } from "../../agents/tools/jobs/task-submit-plan.js";
import {
  createWorkerCancelTool,
  createWorkerListTool,
  createWorkerStatusTool,
} from "../../agents/tools/jobs/workers.js";
import { createJournalTool } from "../../agents/tools/journal-tool.js";
import { createLockTool } from "../../agents/tools/lock-tool.js";
import { createLogsQueryTool } from "../../agents/tools/logs-query.js";
import { createMachinesTool } from "../../agents/tools/machines-tool.js";
import { createMemoryAccountsTool } from "../../agents/tools/memory-accounts.js";
import { createModelsTool } from "../../agents/tools/models.js";
import { createOcVaultManageTool } from "../../agents/tools/oc-vault-manage-tool.js";
import { createOcVaultTool } from "../../agents/tools/oc-vault-tool.js";
import { createOnboardingCompleteTool } from "../../agents/tools/onboarding-complete.js";
import { createOperatorNotesTool } from "../../agents/tools/operator-notes.js";
import { createOperatorAnswerTool } from "../../agents/tools/operator/answer.js";
import { createOperatorAskTool } from "../../agents/tools/operator/ask.js";
import { createOperatorChannelConfigTool } from "../../agents/tools/operator/channel-config.js";
import { createNotificationModesTool } from "../../agents/tools/operator/notification-modes.js";
import { createOperatorNotifyTool } from "../../agents/tools/operator/notify.js";
import { createOperatorOpenChatTool } from "../../agents/tools/operator/open-chat.js";
import { createQuestionsTool } from "../../agents/tools/operator/questions.js";
import { createPanelCommandTool } from "../../agents/tools/panel-command.js";
import { createPanelsTool } from "../../agents/tools/panels.js";
import { createPinsTool } from "../../agents/tools/pins-tool.js";
import { createToolsLoadTool } from "../../agents/tools/policy/tools-load.js";
import { createProjectAdminTool } from "../../agents/tools/project-admin.js";
import { createProjectCurrentTool } from "../../agents/tools/project-current.js";
import { createProjectGetTool } from "../../agents/tools/project-get.js";
import { createProjectListTool } from "../../agents/tools/project-list.js";
import { createProjectMembershipTool } from "../../agents/tools/project-membership.js";
import { createProjectSessionsTool } from "../../agents/tools/project-sessions.js";
import { createProjectSkillsAdminTool } from "../../agents/tools/project-skills-admin.js";
import { createProjectSkillsTool } from "../../agents/tools/project-skills.js";
import { createProvidersTool } from "../../agents/tools/providers.js";
import { createRoutingTool } from "../../agents/tools/routing.js";
import { createRunNoticeTool } from "../../agents/tools/run-notice-tool.js";
import {
  createSearchIndexStatusTool,
  createSearchQueryTool,
  createSearchReindexTool,
} from "../../agents/tools/search-index-tools.js";
import { createServeFileTool } from "../../agents/tools/serve-file.js";
import { createSessionDigestTool } from "../../agents/tools/sessions/session-digest.js";
import { createTrashTool } from "../../agents/tools/sessions/trash-tool.js";
import { createShareTool } from "../../agents/tools/share/index.js";
import { createSiteAdminTool } from "../../agents/tools/site-admin.js";
import { createSuggestionRecordTool } from "../../agents/tools/suggestion-record.js";
import { createTeamChatDisplayTool } from "../../agents/tools/team-chat-display.js";
import { createTeamAdminTool } from "../../agents/tools/teams/team-admin.js";
import { createTeamListTool } from "../../agents/tools/teams/team-list.js";
import { createTodoTool } from "../../agents/tools/todo.js";
import { createUiShowTool, createUiUpdateTool } from "../../agents/tools/ui-show.js";
import { createWhatsAppConnectTool } from "../../agents/tools/whatsapp-connect.js";
import { createProvidersInfoTool, createWhoamiTool } from "../../agents/tools/whoami-tool.js";
import { createBackupExportDiscardTool, createBackupExportTool } from "../../backup/agent-tools/export-tools.js";
import {
  createImportApplyTool,
  createImportArchiveTool,
  createImportCancelTool,
  createImportConversationsTool,
  createImportPlanTool,
  createImportPullTool,
  createImportUnlockTool,
} from "../../backup/agent-tools/import-tools.js";
import { createBackupStatusTool } from "../../backup/status-tool.js";
import { resolvePlayerOneBundledContentDir } from "../../canon/bundled-content-dir.js";
import { createContextConnectionsTool } from "../../context-connections/tool.js";
import { createEngramStatusTool } from "../../engram/status-tool.js";
import { fireCompiledTrigger } from "../../flowdown/runtime/trigger-fire.js";
import { resumeJob } from "../../jobs/orchestrator/orchestrator.js";
import { getJob } from "../../jobs/store/jobs.js";
import { createFoldIndexingTool } from "../../knowledge/fold-runtime/indexing-tool.js";
import { createFoldStatusTool } from "../../knowledge/fold-runtime/status-tool.js";
import { createFoldSourcesTool } from "../../knowledge/fold-sources/tool.js";
import { createMemorySystemCreateTool } from "../../knowledge/memory-system-create.js";
import {
  createFoldRelocateTool,
  createMemorySystemAttachFoldTool,
  createMemorySystemDeleteTool,
  createMemorySystemGetTool,
  createMemorySystemListTool,
  createMemorySystemRegisterTool,
  createMemorySystemRescanTool,
  createMemorySystemSettingsGetTool,
  createMemorySystemSettingsSetTool,
  createMemorySystemSleepTriggerTool,
  createMemorySystemUpdateAccessTool,
} from "../../knowledge/memory-system-manage.js";
import { createMemorySystemRebuildFoldTool } from "../../knowledge/memory-system-rebuild-fold.js";
import {
  createSandboxMemorySearchTool,
  createSandboxSearchGetFileTool,
} from "../../knowledge/sandbox-memory-search.js";
import { readRecentLogLines } from "../../logging/recent-log-lines.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import { getPlayerOneBuildInfo } from "../../platform/build-info.js";
import { registerCoreToolFactory, type CoreToolFactory } from "../../plugins/core-registrations.js";
import {
  createPluginRuntime,
  getGatewaySessionInputRuntime,
  getGatewaySubagentRuntime,
} from "../../plugins/runtime/index.js";
import type { PlayerOnePluginToolContext } from "../../plugins/types.js";
import { createContextSearchTool } from "../../search/context-search.js";
import { uiCardsTools } from "../../ui-cards/index.js";
import { createUpdatesStatusTool } from "../../updates/status-tool.js";
import { createAudioSayTool } from "../../voice/audio-say-tool.js";
import { createVoiceSetupTool } from "../../voice/setup-tool.js";
import { createVoiceTool } from "../../voice/tool/voice-tool.js";
import { workspaceCallerContext } from "../../workspaces/access.js";
import {
  createWorkspaceCloudAttachTool,
  createWorkspaceCloudBrowseTool,
  createWorkspaceCloudConnectTool,
  createWorkspaceCloudDetachTool,
  createWorkspaceCloudHistoryTool,
  createWorkspaceCloudMkdirTool,
  createWorkspaceCloudStatusTool,
  createWorkspaceCloudSyncTool,
} from "../../workspaces/cloud-tools.js";
import { createWorkspaceCreateTool } from "../../workspaces/create-tool.js";
import { ensureAgentWorkspaces } from "../../workspaces/manager.js";
import {
  createWorkspaceDeleteFileTool,
  createWorkspaceDeleteTool,
  createWorkspaceEditFileTool,
  createWorkspaceGetTool,
  createWorkspaceListFilesTool,
  createWorkspaceListTool,
  createWorkspaceMoveFileTool,
  createWorkspaceReadFileTool,
  createWorkspaceSearchTool,
  createWorkspaceUpdateTool,
  createWorkspaceWriteFileTool,
} from "../../workspaces/tools.js";
import { refreshSkillIndex as refreshSkillIndexWithRoots } from "../skills/sync.js";
import { createA2aConnectionsTool } from "./a2a-connections.js";
import { recordPluginTool } from "./registry/catalog.js";
import { registryProbeContext } from "./registry/probe-context.js";
import { createSignedRequestTool } from "./signed-request.js";
import { createSkillsRefreshTool } from "./skills-refresh.js";
import { createToolsListTool } from "./tools-list.js";
import { createToolsManageTool } from "./tools-manage.js";
import { createToolsSearchTool } from "./tools-search.js";
// The canon's bundled-content root (the chunk 23 roots step): the same answer
// the plugin's skills-sync shim gives.
const bundledRoots = () => [resolvePlayerOneBundledContentDir("")];
const refreshSkillIndex = (log: { info: (msg: string) => void; warn: (msg: string) => void }) =>
  refreshSkillIndexWithRoots(log, bundledRoots());
// The operator's right-panel tools were written inside workspaces/tools.ts and
// reached the plugin through player-one-workspaces until 2026-08-29. They touch no
// workspace, so they moved to chunk 14 and carry their own seam.

/**
 * Register every "agent-facing" tool factory with the plugin API. Each
 * `api.registerTool(factory)` call here adds a tool that becomes callable
 * from any LLM turn (subject to per-agent toolset config in 1p.json).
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
/**
 * Install every agent-facing tool factory as a CORE tool factory
 * (plugin-migration chunk 23, ruling R1; verbatim from the plugin's
 * `register-agent-tools.ts`). `api` below is a local recorder with the members
 * the 163 registrations ever used: `registerTool` pushes onto the
 * core factory list AND records the definition into the tool registry (the
 * same stub-ctx probe the plugin's boot wrap performed, so `tools_search`
 * and `context_search` keep seeing every tool); the runtime getters read the
 * runtime's own process-global slots at call time.
 *
 * `preparedAgentTask` is NOT reachable from those slots -- it is built by
 * `createPluginRuntime`, over the same late-binding subagent and session-input
 * facades. Before the flip this recorder's ancestor was the real `PluginApi`,
 * whose `runtime` carried it; when the registrations moved here, the one
 * consumer (`flowdown_lint`) kept reading `api.runtime` and got an object
 * without the member. It threw `Cannot read properties of undefined (reading
 * 'run')` at the compile gate on every call (live on mai, 2026-08-31). The
 * runtime is built LAZILY, on first use inside a tool call, because this module
 * installs at import time and `createPluginRuntime` reads build info, config
 * and the core registrar identity -- none of which belong in an import.
 */
export function installCoreAgentTools(): void {
  const log = createSubsystemLogger("core-tools");
  const stubCtx: any = registryProbeContext();
  let pluginRuntime: ReturnType<typeof createPluginRuntime> | null = null;
  const api = {
    logger: log,
    // Typed, so every tool's `execute` is held to `(toolCallId, params)`; the
    // probed name is the registration key, so a repeat is one registration.
    registerTool: (factory: CoreToolFactory) => {
      let key: string | undefined;
      try {
        const def = factory(stubCtx);
        if (def && typeof def === "object" && !Array.isArray(def)) {
          recordPluginTool(def as never);
          key = def.name;
        }
      } catch {
        /* factory needs real ctx -- skip registry capture */
      }
      registerCoreToolFactory(factory, key);
    },
    runtime: {
      get subagent() {
        return getGatewaySubagentRuntime();
      },
      get sessionInput() {
        return getGatewaySessionInputRuntime();
      },
      get preparedAgentTask() {
        pluginRuntime ??= createPluginRuntime();
        return pluginRuntime.preparedAgentTask;
      },
      logging: { readRecentLines: readRecentLogLines },
    },
  };
  // The subagent.run binding is retained for job cancellation and
  // operator-input flows. Task lifecycle wakes use the
  // central session-input delivery service below.
  const subagentRunForWake = (params: {
    sessionKey: string;
    message: string;
    deliver: boolean;
    idempotencyKey?: string;
  }) => api.runtime.subagent.run(params);
  const sessionInputForWake = (params: Parameters<typeof api.runtime.sessionInput.deliver>[0]) =>
    api.runtime.sessionInput.deliver(params);

  // --- Agent tools ---
  api.registerTool((ctx: any) => createA2aConnectionsTool({ sessionKey: ctx?.sessionKey, agentId: ctx?.agentId }));
  api.registerTool(() => createSignedRequestTool());
  api.registerTool((ctx: any) => createTodoTool({ sessionKey: ctx?.sessionKey, agentId: ctx?.agentId }));
  // Arc's journal (private-repo/1p/plans/arc/PLAN.md, "The journal"): loadable by every
  // active agent through the `arc` toolset, never force-loaded; the writer is this run's session.
  api.registerTool((ctx) => createJournalTool({ sessionKey: ctx.sessionKey, runId: ctx.runId }));
  // The installation's locks (private-repo/1p/plans/arc/sections/06-approvals-secrets-and-locks.md):
  // loadable by every active agent through the `arc` toolset, never force-loaded; the holder is
  // this run's session, and only a turn with the operator's authority may break a lock.
  api.registerTool((ctx) =>
    createLockTool({
      sessionKey: ctx.sessionKey,
      sandboxed: ctx.sandboxed,
      runId: ctx.runId,
      senderIsOwner: ctx.senderIsOwner,
    }),
  );
  // Stored display names for arc divisions (T-1210): loadable by every active
  // agent through the `arc` toolset, never force-loaded; authority and inside-turn
  // checks run in-tool.
  api.registerTool((ctx) =>
    createDivisionRenameTool({
      sessionKey: ctx.sessionKey,
      sandboxed: ctx.sandboxed,
      runId: ctx.runId,
      senderIsOwner: ctx.senderIsOwner,
    }),
  );
  // A one-use URL a run on another machine posts its result to, which reaches this run's session as a notice
  // (`run-notice/`): loadable by every active agent by name or search, never force-loaded, and refused
  // in-tool to a sandboxed session, as `lock` is.
  api.registerTool((ctx) =>
    createRunNoticeTool({ sessionKey: ctx.sessionKey, sandboxed: ctx.sandboxed, runId: ctx.runId }),
  );
  // The machines work can run on (private-repo/1p/plans/machines/PLAN.md): loadable by every
  // active agent through the `machines` toolset, never force-loaded. Open to every turn but a
  // sandboxed session, the passthrough agent, an agent-to-agent chat and a remote peer's turn,
  // which it refuses in-tool, as `lock` refuses a sandboxed session: no owner gate.
  api.registerTool((ctx) =>
    createMachinesTool({
      sessionKey: ctx.sessionKey,
      sandboxed: ctx.sandboxed,
      runId: ctx.runId,
      senderIsOwner: ctx.senderIsOwner,
    }),
  );
  // What stays with a session (operator, 2026-11-10): files, texts, skills and tools any
  // active agent pins to itself. The run's facts decide whether this turn may (pins-tool.ts).
  api.registerTool((ctx) =>
    createPinsTool({
      sessionKey: ctx.sessionKey,
      sandboxed: ctx.sandboxed,
      runId: ctx.runId,
      senderIsOwner: ctx.senderIsOwner,
      ownerAuthoritySource: ctx.ownerAuthoritySource,
      config: ctx.config,
    }),
  );
  // A session's compaction settings (private-repo/1p/plans/session-compaction-strategies/
  // sections/07-agents.md): any active agent reads and changes its own, or a session's below it.
  // The run's facts decide whether this turn may, as for pins (compaction-tool.ts).
  api.registerTool((ctx) =>
    createCompactionTool({
      sessionKey: ctx.sessionKey,
      sandboxed: ctx.sandboxed,
      runId: ctx.runId,
      senderIsOwner: ctx.senderIsOwner,
      ownerAuthoritySource: ctx.ownerAuthoritySource,
      config: ctx.config,
    }),
  );
  // The operator's notes and time zone, on their card: every non-sandboxed
  // agent's (TOOLS_ANY_ACTIVE), refused in-tool to a jailed agent and in a
  // chat another instance started.
  api.registerTool((ctx: any) =>
    createOperatorNotesTool({
      agentId: ctx?.agentId,
      sessionKey: ctx?.sessionKey,
      ...(typeof ctx?.runId === "string" ? { runId: ctx.runId } : {}),
    }),
  );
  // How the operator's chats draw messages between agents, on their card:
  // every agent's, sandboxed ones included, and owner-only, so only a turn the
  // operator is driving sees it.
  api.registerTool((_ctx: any) => createTeamChatDisplayTool());
  api.registerTool((_ctx: any) => createJobCloseTool());
  api.registerTool((ctx: any) => createJobCancelTool(ctx.sessionKey, subagentRunForWake, sessionInputForWake));
  api.registerTool((_ctx: any) => createJobDeleteTool());
  api.registerTool((ctx: any) =>
    createJobCreateTool(
      ctx.agentId,
      ctx.sessionKey,
      ctx.config?.agents?.defaults?.subagents?.maxSpawnDepth,
      () => resolveJobCreatedBySession(ctx.sessionKey, ctx.teamChat?.record, ctx.runId),
      (params) => api.runtime.subagent.spawn(params as never),
      ctx.workspaceDir,
      workspaceCallerContext(ctx),
      ctx.operatorDeviceTurn,
    ),
  );
  api.registerTool((_ctx: any) => createJobListTool());
  api.registerTool((ctx: any) =>
    createJobResumeTool(async (jobId: string) => {
      // Same funnel as the orchestrator timer and the job.healthCheck RPC, so
      // the resume cap, load governor and provider-capacity holds all still
      // apply to an operator-initiated resume.
      const job = await getJob(jobId);
      if (!job) {
        return false;
      }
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
  api.registerTool((ctx: any) =>
    createRunStartTool(ctx.config?.agents?.defaults?.subagents?.maxSpawnDepth, workspaceCallerContext(ctx)),
  );
  api.registerTool((_ctx: any) => createRunCompleteTool((params) => api.runtime.sessionInput.deliver(params)));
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
      (params) => api.runtime.subagent.spawn(params as never),
      ctx.operatorDeviceTurn,
    ),
  );
  api.registerTool((ctx: any) => createWorkerListTool(ctx.sessionKey));
  api.registerTool((_ctx: any) => createWorkerStatusTool());
  api.registerTool((ctx: any) => createWorkerCancelTool(ctx.sessionKey));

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
  api.registerTool((ctx: any) =>
    createOperatorAskTool(ctx.agentId, ctx.sessionKey, workspaceCallerContext(ctx), undefined, ctx.runId),
  );
  api.registerTool((ctx: any) =>
    createOperatorAnswerTool(ctx.sessionKey, {
      cfg: ctx.config,
      messageChannel: ctx.messageChannel,
      accountId: ctx.agentAccountId,
      senderId: ctx.requesterSenderId,
      senderIsOwner: ctx.senderIsOwner,
      runId: ctx.runId,
      groupId: ctx.groupId,
      sessionId: ctx.sessionId,
    }),
  );
  api.registerTool((ctx: any) =>
    createQuestionsTool(
      ctx.agentId,
      ctx.sessionKey,
      workspaceCallerContext(ctx),
      undefined,
      {
        messageChannel: ctx.messageChannel,
        senderIsOwner: ctx.senderIsOwner,
        ownerAuthoritySource: ctx.ownerAuthoritySource,
        primaryOperatorTurn: ctx.primaryOperatorTurn,
        inputProvenanceKind: ctx.inputProvenanceKind,
        telephonyTurn: ctx.telephonyTurn,
      },
      { runId: ctx.runId, sessionId: ctx.sessionId },
    ),
  );
  api.registerTool((ctx: any) => createOperatorNotifyTool(ctx.agentId, ctx.sessionKey, workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createOperatorOpenChatTool(ctx.agentId, ctx.sessionKey));
  api.registerTool((ctx: any) => createOperatorChannelConfigTool(ctx.agentId, ctx.sessionKey, { runId: ctx.runId }));
  api.registerTool((ctx: any) =>
    createNotificationModesTool({
      agentId: ctx.agentId,
      sessionKey: ctx.sessionKey,
      runId: ctx.runId,
    }),
  );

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
    createJobProvideInputTool(subagentRunForWake, ctx.workspaceDir, workspaceCallerContext(ctx)),
  );

  // --- Agent provisioning ---
  api.registerTool((ctx: any) => createAgentCreateTool({ sessionKey: ctx.sessionKey, runId: ctx.runId }));
  api.registerTool((_ctx: any) => createAgentDeleteTool());
  api.registerTool((_ctx: any) => createAgentProfileUpdateTool());
  api.registerTool((ctx) => createHarnessAgentUpdateTool({ sessionKey: ctx.sessionKey, runId: ctx.runId }));
  api.registerTool((ctx) =>
    createHarnessComputerConsentTool({
      agentId: ctx.agentId,
      sessionKey: ctx.sessionKey,
      sessionId: ctx.sessionId,
      runId: ctx.runId,
      senderIsOwner: ctx.senderIsOwner,
      sandboxed: ctx.sandboxed,
      operatorDeviceTurn: ctx.operatorDeviceTurn,
      messageChannel: ctx.messageChannel,
      ownerAuthoritySource: ctx.ownerAuthoritySource,
      primaryOperatorTurn: ctx.primaryOperatorTurn,
      inputProvenanceKind: ctx.inputProvenanceKind,
      telephonyTurn: ctx.telephonyTurn,
    }),
  );
  api.registerTool((ctx: any) => createAgentForgeTool(ctx.sessionKey, { refreshSkillIndex, runId: ctx.runId }));
  api.registerTool((_ctx: any) => createForgePackOpenTool());
  // Avatar self-serve: the caller's agentId makes avatar_set default to
  // "change MY avatar" and gates cross-agent changes to main (in-tool).
  api.registerTool((ctx: any) => createAvatarSetTool(ctx?.agentId));
  api.registerTool((_ctx: any) => createAvatarBrowseTool());
  api.registerTool((ctx: any) => createOnboardingCompleteTool(ctx.agentId, ctx.sessionKey, ctx.workspaceDir));

  // --- Runtime self-identity (model + signed-in provider account) ---
  // Tiered/loadable (not in any always-on group): the models-providers router
  // skill points agents here and tells them to tools_load these when needed.
  // The whole tool context: whoami reads the session, model and account of the attempt that built it.
  api.registerTool((ctx: any) => createWhoamiTool(ctx));
  api.registerTool((ctx: any) => createProvidersInfoTool({ sandboxed: ctx?.sandboxed === true }));
  api.registerTool((ctx: any) =>
    createModelsTool({
      sessionKey: ctx?.sessionKey,
      operatorDeviceTurn: ctx?.operatorDeviceTurn,
      sandboxed: ctx?.sandboxed === true,
    }),
  );
  api.registerTool((ctx: any) =>
    createRoutingTool({
      sessionKey: ctx?.sessionKey,
      runId: ctx?.runId,
      senderIsOwner: ctx?.senderIsOwner,
      operatorDeviceTurn: ctx?.operatorDeviceTurn,
      sandboxed: ctx?.sandboxed === true,
    }),
  );
  api.registerTool((ctx: any) => createProvidersTool(ctx));
  // A coding harness's own list of accounts, through Admin, Harnesses' own runtime methods.
  api.registerTool((ctx: any) => createHarnessPoolsTool(ctx));
  // Memory accounts from an agent, through the pages' own runtime methods (memory-space-providers, section 08).
  api.registerTool((ctx: any) => createMemoryAccountsTool(ctx));
  // The Trash page for an agent: list, restore, and empty it on the operator's yes on a card.
  api.registerTool((ctx: any) => createTrashTool(ctx));
  // The shared instruction files for an agent: read them, and change one only on the operator's yes on a card.
  api.registerTool((ctx: any) => createInstructionsTool(ctx));

  // --- Sandbox workspace sharing (owner-only; caller agent id gates the share) ---
  api.registerTool((ctx: any) =>
    createSandboxWorkspaceShareTool(ctx.agentId, {
      sessionKey: ctx.sessionKey,
      operatorDeviceTurn: ctx.operatorDeviceTurn,
    }),
  );
  api.registerTool((ctx: any) => createSandboxWorkspaceUnshareTool(ctx.agentId));
  api.registerTool((ctx) => createSandboxWorkspaceListTool(ctx.agentId ?? ""));

  // --- Sandbox KB proxy (jailed agents; host-side Fold search + granted-file reads) ---
  // Gated by the SANDBOX_BUILTINS floor; every check keys on the caller's agent id.
  api.registerTool((ctx: any) => createSandboxMemorySearchTool(ctx.agentId));
  api.registerTool((ctx: any) => createSandboxSearchGetFileTool(ctx.agentId));

  // --- Sandbox agent notebook (one row per note, keyed to the run's own agent and chat) ---
  api.registerTool((ctx) => createSuggestionRecordTool(ctx.agentId ?? "", ctx.sessionKey));
  // --- What sandboxed agents recorded, for their owner (owner-only; fenced as visitors' words) ---
  api.registerTool((ctx) => createAgentSuggestionsTool(ctx.agentId ?? ""));

  // --- Sandbox agent editor (owner-only wrapper over group / skills / prompt / knowledge / shares) ---
  api.registerTool((ctx: any) =>
    createSandboxAgentEditTool(ctx.agentId, ctx.config, {
      sessionKey: ctx.sessionKey,
      operatorDeviceTurn: ctx.operatorDeviceTurn,
    }),
  );

  // --- Sandbox owner nudge (owner-flagged turns; one delivered turn in an existing peer channel chat) ---
  api.registerTool((ctx: any) =>
    createSandboxNudgeTool(ctx.agentId, ctx.config, {
      sessionKey: ctx.sessionKey,
      runId: typeof ctx?.runId === "string" ? ctx.runId : undefined,
      operatorDeviceTurn: ctx.operatorDeviceTurn,
    }),
  );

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

  // `voice` is the one voice tool (voice-routing plan, phase 2); `voice_setup` keeps its old name and runs the same code.
  api.registerTool((ctx: any) =>
    createVoiceTool({
      sessionKey: ctx?.sessionKey,
      agentId: ctx?.agentId,
      operatorDeviceTurn: ctx?.operatorDeviceTurn,
    }),
  );
  api.registerTool((ctx: any) => createVoiceSetupTool({ sessionKey: ctx?.sessionKey, agentId: ctx?.agentId }));
  api.registerTool((ctx: any) =>
    createAudioSayTool(workspaceCallerContext(ctx), {
      runId: typeof ctx?.runId === "string" ? ctx.runId : undefined,
    }),
  );
  // sessionKey feeds site_admin(begin_update) — the walkthrough lock is
  // per-conversation, so the tool needs to know which conversation it is.
  api.registerTool((ctx: any) =>
    createSiteAdminTool(
      typeof ctx?.sessionKey === "string" ? ctx.sessionKey : undefined,
      typeof ctx?.runId === "string" ? ctx.runId : undefined,
      undefined,
      {
        agentId: typeof ctx?.agentId === "string" ? ctx.agentId : undefined,
        operatorDeviceTurn: ctx?.operatorDeviceTurn,
      },
    ),
  );
  api.registerTool((ctx: any) => createServeFileTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createHostSiteTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWhatsAppConnectTool(ctx.sessionKey));

  // --- Workspace management (agent tools) ---
  api.registerTool((ctx: any) => createWorkspaceCreateTool(workspaceCallerContext(ctx)));
  api.registerTool(() => createProjectListTool());
  api.registerTool((ctx: any) => createProjectGetTool(ctx.sessionKey));
  api.registerTool((ctx: any) => createProjectCurrentTool(ctx.sessionKey));
  api.registerTool(() =>
    createProjectAdminTool({
      repairRequiredAgentResources: async (requiredAgentIds) => {
        const required = new Set(requiredAgentIds);
        const configured = (
          ((api as any).config?.agents?.list ?? []) as Array<{
            id?: string;
            name?: string;
            workspace?: string;
            agentDir?: string;
          }>
        ).filter(
          (
            agent,
          ): agent is {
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
        const { ensureFoldAttachedForAgentWorkspaces } = await import("../../knowledge/fold-manager.js");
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
          missingConfiguredAgents: requiredAgentIds.filter((agentId) => !configuredIds.has(agentId)),
        };
      },
    }),
  );
  api.registerTool((ctx: any) => createProjectMembershipTool(ctx.sessionKey));
  // Teams (private-repo/1p/plans/teams/PLAN.md, "Tools"): read and change teams, loaded on
  // demand. Who may change a team is decided in the tool, from the run's agent (teams/access.ts).
  api.registerTool((ctx) =>
    createTeamListTool({
      agentId: ctx.agentId,
      sessionKey: ctx.sessionKey,
      sandboxed: ctx.sandboxed,
      ...(typeof ctx.messageChannel === "string" ? { messageChannel: ctx.messageChannel } : {}),
    }),
  );
  api.registerTool((ctx) =>
    createTeamAdminTool({
      agentId: ctx.agentId,
      sessionKey: ctx.sessionKey,
      sandboxed: ctx.sandboxed,
    }),
  );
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
  // The tabs beside the chat (private-repo/1p/plans/panels/); replaced workspace_show, workspace_preview and preview_url.
  api.registerTool((ctx: any) =>
    createPanelsTool({
      ...workspaceCallerContext(ctx),
      ...(typeof ctx?.messageChannel === "string" ? { messageChannel: ctx.messageChannel } : {}),
      // The run's facts decide whether this turn may change the person's tab side, as for pins and compaction.
      runId: ctx?.runId,
      senderIsOwner: ctx?.senderIsOwner,
      ownerAuthoritySource: ctx?.ownerAuthoritySource,
    }),
  );
  api.registerTool((ctx: any) => createPanelCommandTool(workspaceCallerContext(ctx)));
  // Arc apps (private-repo/1p/plans/panels/ phase 4): the run's facts decide whether this turn may place one.
  api.registerTool((ctx) =>
    createAppsTool({
      ...workspaceCallerContext(ctx),
      runId: ctx.runId,
      senderIsOwner: ctx.senderIsOwner,
      ownerAuthoritySource: ctx.ownerAuthoritySource,
      operatorDeviceTurn: ctx.operatorDeviceTurn,
    }),
  );
  // Shares of this chat's files with other instances (private-repo/1p/plans/shared-documents/ D28).
  api.registerTool((ctx: any) =>
    createShareTool({
      agentId: ctx?.agentId,
      sessionKey: ctx?.sessionKey,
      runId: ctx?.runId,
      ...(typeof ctx?.messageChannel === "string" ? { messageChannel: ctx.messageChannel } : {}),
      operatorDeviceTurn: ctx?.operatorDeviceTurn,
    }),
  );
  api.registerTool((ctx: any) => createWorkspaceUpdateTool(workspaceCallerContext(ctx)));

  // --- Workspace cloud sync (agent tools) ---
  // Thin wrappers over workspace-sync.ts / workspace-manager.ts; see
  // runtime/src/workspaces/cloud-tools.ts. Mutating tools are
  // operator-grade: they must NOT enter SANDBOX_BUILTINS or any
  // sandbox-reachable group (status is the only candidate for jailed agents).
  api.registerTool((ctx: any) => createWorkspaceCloudStatusTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceCloudConnectTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceCloudBrowseTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceCloudMkdirTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceCloudAttachTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceCloudDetachTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceCloudSyncTool(workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createWorkspaceCloudHistoryTool(workspaceCallerContext(ctx)));

  // --- Unified context search (non-sandboxed agents only) ---
  // The config, agent dir and the turn's model reach the ranker, whose last
  // resort is the model the turn runs on.
  api.registerTool((ctx: any) =>
    createContextSearchTool(ctx.agentId, ctx.workspaceDir, ctx.sessionKey, {
      config: ctx.config,
      agentDir: ctx.agentDir,
      modelProvider: ctx.modelProvider,
      modelId: ctx.modelId,
      // The hydrated search attaches tools through tools_load's gates, so it
      // reads the same owner flag tools_load is registered with below.
      senderIsOwner: ctx.senderIsOwner,
      runId: ctx.runId,
    }),
  );

  // --- files_search: sandbox-safe workspace-local search ---
  // Dedicated tool for customer-facing / sandboxed agents. Only returns
  // hits from the caller's own workspace. See runtime/src/agents/tools/files-search.ts.
  api.registerTool((ctx: any) => createFilesSearchTool(ctx.agentId, ctx.workspaceDir));

  // --- Search index (agent tools, legacy -- use context_search instead) ---
  api.registerTool((ctx: any) =>
    createSearchQueryTool(ctx.agentId, {
      sessionKey: ctx.sessionKey,
      senderIsOwner: ctx.senderIsOwner,
      runId: ctx.runId,
    }),
  );
  api.registerTool((_ctx: any) => createSearchIndexStatusTool());
  api.registerTool((_ctx: any) => createSearchReindexTool());

  // --- Debug / session inspection (registration only; role policy decides reachability) ---
  api.registerTool((ctx: any) => createDebugSessionListTool(ctx.agentId));
  api.registerTool((ctx: any) =>
    createDebugSessionReadTool(ctx.agentId, { senderIsOwner: ctx?.senderIsOwner, runId: ctx?.runId }),
  );
  // Identity of the CURRENT chat (session key + id, channel) -- the session id
  // is not visible to the agent any other way. Passes ctx.sessionKey like whoami.
  api.registerTool((ctx: any) => createChatInfoTool({ sessionKey: ctx?.sessionKey }));
  api.registerTool((ctx: any) =>
    createChatPictureTool({
      agentSessionKey: ctx?.sessionKey,
      agentId: ctx?.agentId,
      sessionId: ctx?.sessionId,
      sandboxed: ctx?.sandboxed,
      runId: ctx?.runId,
      config: ctx?.config,
      modelProvider: ctx?.modelProvider,
      modelId: ctx?.modelId,
    }),
  );
  // The back-off from the tool-result mask: a masked result in full, for this
  // chat only, logged and noted in the chat (agents/tool-result-mask/).
  api.registerTool((ctx: { sessionKey?: unknown }) =>
    createToolResultUnmaskTool({
      sessionKey: typeof ctx?.sessionKey === "string" ? ctx.sessionKey : undefined,
    }),
  );
  // Safe, non-secret instance/environment facts retained as a narrowed dynamic-
  // alias target. Direct agent discovery/loading is intentionally not granted.
  api.registerTool((_ctx: any) => createEnvInfoTool());
  api.registerTool((_ctx: any) => createDebugJobTraceTool());
  api.registerTool((_ctx: any) => createLogsQueryTool({ readRecentLines: api.runtime.logging.readRecentLines }));

  // CLI mirror: run a command / tail a file, stream output into the session
  // live. Scoped to active agents via TOOLS_ANY_ACTIVE (not sandbox/passthrough).
  api.registerTool((ctx: any) => createCliMirrorTool(ctx));

  // --- Session digest (clean transcript for Engram) ---
  api.registerTool((ctx: any) =>
    createSessionDigestTool(ctx.sessionKey, ctx.agentId, { senderIsOwner: ctx?.senderIsOwner, runId: ctx?.runId }),
  );

  // --- Skills search & refresh ---
  api.registerTool((ctx: any) => createSkillsSearchTool(ctx.workspaceDir, ctx.agentId, ctx.sessionKey));
  // The owner flag gates the owner-only tools a loaded skill declares, as it
  // gates them for tools_load and context_search.
  api.registerTool((ctx: any) =>
    createSkillsLoadTool(bundledRoots, ctx.workspaceDir, ctx.agentId, ctx.sessionKey, {
      senderIsOwner: ctx.senderIsOwner,
    }),
  );
  // Jailed variant: workspace-only skill loading for sandboxed agents. Gated by
  // the SANDBOX_BUILTINS floor (non-sandbox agents never have it in their allow).
  api.registerTool((ctx: any) =>
    createSkillsLoadTool(bundledRoots, ctx.workspaceDir, ctx.agentId, ctx.sessionKey, {
      sandbox: true,
    }),
  );
  api.registerTool((_ctx: any) => createSkillsRefreshTool(api.logger));

  // --- Tools search + load + self-management (tiered tool visibility) ---
  // sessionKey/workspaceDir/agentId are captured at registration time
  // because the per-call ctx passed to execute() does not reliably carry
  // session context for plugin tools. tools_load is the runtime's factory
  // (chunk 07 stage two) and the plugin registers it, so what the agent sees
  // is unchanged; the old runtime delivery argument went with the auto-bump
  // continuation live-attach replaced.
  api.registerTool((ctx: any) =>
    createToolsSearchTool(ctx.workspaceDir, ctx.agentId, ctx.sessionKey, {
      senderIsOwner: ctx.senderIsOwner,
      runId: ctx.runId,
    }),
  );
  api.registerTool((ctx: any) => {
    // ctx.senderIsOwner: Player One passes the run's owner flag into the plugin
    // tool context (player-one-tools.ts). tools_load uses it to refuse owner-only
    // loads for a non-owner sender (e.g. a spawned subagent) up-front rather than
    // "loading" a name that can never dispatch.
    return createToolsLoadTool(
      ctx.sessionKey,
      ctx.agentId,
      ctx.senderIsOwner,
      {
        ownerAuthoritySource: ctx.ownerAuthoritySource,
        channel: ctx.messageChannel,
        accountId: ctx.agentAccountId,
        to: ctx.messageTo,
        threadId: ctx.messageThreadId,
        teamChat: ctx.teamChat,
        config: ctx.config,
        runId: ctx.runId,
      },
      {
        // A tool's guide skill arrives with it (agents/skills/pairings/).
        workspaceDir: ctx.workspaceDir,
        deliverGuides: async (guideCtx, tools) =>
          (await import("../skills/pairings/deliver.runtime.js")).deliverGuides(guideCtx, tools),
      },
    );
  });
  api.registerTool((ctx: any) => createToolsListTool(ctx.workspaceDir, ctx.agentId, ctx.sessionKey));
  api.registerTool((ctx: any) => createToolsManageTool(ctx.workspaceDir, ctx.agentId));

  // --- Save memory (step 3 low-friction save) ---
  api.registerTool((ctx: any) => createSaveMemoryTool(ctx.workspaceDir, workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createFoldSourcesTool(ctx.agentId, ctx.sessionKey));
  api.registerTool(() => createFoldStatusTool());
  api.registerTool(() => createFoldIndexingTool());
  api.registerTool((ctx: any) => createMemorySystemCreateTool(ctx.workspaceDir, ctx.sessionKey));
  api.registerTool((ctx) => withFailureTextForChat(createMemorySystemListTool(), ctx));
  api.registerTool((ctx) => withFailureTextForChat(createMemorySystemGetTool(), ctx));
  api.registerTool(() => createMemorySystemSettingsGetTool());
  api.registerTool(() => createMemorySystemSettingsSetTool());
  api.registerTool((ctx) => withFailureTextForChat(createEngramStatusTool(), ctx));
  api.registerTool((ctx) => withFailureTextForChat(createUpdatesStatusTool(), ctx));
  // Read-only backup, restore and move status with deep links (private-repo/1p/plans/backup-restore/,
  // decision 9; D-1208-backup-status-for-every-importing-agent). Owner-only, any active agent
  // (TOOLS_IMPORT_EXPORT); nothing that moves data or secrets.
  api.registerTool((ctx) => createBackupStatusTool({ sessionKey: ctx.sessionKey }));
  // The import half of the import-export toolset (private-repo/1p/plans/backup-restore/sections/04-agent-import-export.md):
  // any active agent (TOOLS_IMPORT_EXPORT), owner-only, every apply behind the operator's confirm card.
  const importContext = (ctx: PlayerOnePluginToolContext) => ({
    sessionKey: ctx.sessionKey,
    agentId: ctx.agentId,
    senderIsOwner: ctx.senderIsOwner,
    operatorDeviceTurn: ctx.operatorDeviceTurn,
    runId: ctx.runId,
    platformVersion: getPlayerOneBuildInfo().commit,
    // Codes given as Vault items are resolved as this agent, from the same
    // tool context `oc_vault` is built from, never from the call. No operator
    // or harness field: an agent's own `use` grant decides.
    vault: {
      agentId: ctx.agentId,
      sessionKey: ctx.sessionKey,
      workspaceDir: ctx.workspaceDir,
      senderIsOwner: ctx.senderIsOwner,
      config: ctx.config,
    },
    workspaceCaller: workspaceCallerContext(ctx),
  });
  api.registerTool((ctx) => createImportConversationsTool(importContext(ctx)));
  api.registerTool((ctx) => createImportArchiveTool(importContext(ctx)));
  api.registerTool((ctx) => createImportPullTool(importContext(ctx)));
  api.registerTool((ctx) => createImportPlanTool(importContext(ctx)));
  api.registerTool((ctx) => createImportApplyTool(importContext(ctx)));
  api.registerTool((ctx) => createImportCancelTool(importContext(ctx)));
  api.registerTool((ctx) => createImportUnlockTool(importContext(ctx)));
  const exportContext = (ctx: PlayerOnePluginToolContext) => ({
    ...importContext(ctx),
    senderIsOwner: ctx.senderIsOwner,
    operatorDeviceTurn: ctx.operatorDeviceTurn,
    workspaceCaller: workspaceCallerContext(ctx),
  });
  api.registerTool((ctx) => createBackupExportTool(exportContext(ctx)));
  api.registerTool((ctx) => createBackupExportDiscardTool(exportContext(ctx)));
  api.registerTool(() => createMemorySystemSleepTriggerTool());
  api.registerTool(() => createMemorySystemDeleteTool());
  api.registerTool(() => createMemorySystemUpdateAccessTool());
  api.registerTool(() => createMemorySystemRegisterTool());
  api.registerTool(() => createMemorySystemRescanTool());
  api.registerTool(() => createMemorySystemAttachFoldTool());
  api.registerTool(() => createMemorySystemRebuildFoldTool());
  api.registerTool(() => createFoldRelocateTool());

  // --- Flowdown linting ---
  // No cast: the lint needs `runtime.preparedAgentTask`, and an `as never` here
  // is what let the recorder ship without it. The type-check is the guard that
  // notices next time.
  api.registerTool((ctx: any) =>
    createFlowdownLintTool(
      ctx.workspaceDir,
      ctx.agentId,
      ctx.sessionKey,
      workspaceCallerContext(ctx),
      () => api.runtime,
    ),
  );
  api.registerTool((ctx: any) => createFlowdownCheckCapabilitiesTool(ctx.workspaceDir, workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createFlowdownCheckReadinessTool(ctx.workspaceDir, workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createFlowdownPrepareLocalTestsTool(ctx.workspaceDir, workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createFlowdownScanScriptsTool(ctx.workspaceDir));

  // --- Flowdown trigger management (the `flow-triggers` toolset) ---
  // The tools are the runtime's; `fireCompiledTrigger` is still the plugin's,
  // so it is injected once here rather than imported across the boundary.
  // Module-level state, but the plugin instance is a singleton so it's fine.
  bindFlowTriggerFire(fireCompiledTrigger);
  api.registerTool((ctx: any) => createFlowTriggersListTool(ctx.workspaceDir, workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createFlowTriggersUnregisterFlowTool(ctx.workspaceDir, workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createFlowTriggersSetStateTool(ctx.workspaceDir, workspaceCallerContext(ctx)));
  api.registerTool((ctx: any) => createFlowTriggersTestFireTool(ctx.workspaceDir, workspaceCallerContext(ctx)));

  // --- Flowdown compilation notes (structured writer) ---
  api.registerTool((ctx: any) => createFlowCompilationNotesTool(ctx.workspaceDir, workspaceCallerContext(ctx)));

  // --- Flowdown v2 runtime ---
  // The old interpreter is intentionally not registered. FLOW.md runs only
  // after an LLM compiler produces an executable artifact.
  api.registerTool((ctx: any) => createListFlowsTool(workspaceCallerContext(ctx)));

  // --- UI cards (private-repo/1p/plans/ui-cards/): a question, a confirmation or a form is a
  // card, started from an a2ui recipe (DECISIONS 60). The tools exist before
  // the boot install and run the installed runtime's tools, refusing by name
  // before it ---
  api.registerTool((ctx: any) => createUiShowTool(ctx, uiCardsTools));
  api.registerTool((ctx: any) => createUiUpdateTool(ctx, uiCardsTools));
  api.registerTool((ctx: any) => createOcVaultTool(ctx));
  api.registerTool((ctx: any) => createOcVaultManageTool(ctx));
}

installCoreAgentTools();
