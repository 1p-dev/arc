import { randomUUID } from "crypto";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import * as fs from "fs/promises";
import fsSync from "node:fs";
import * as nodePath from "path";
import * as os from "os";
import * as path from "path";

import { VoiceTunnelClient } from "./src/voice-tunnel.js";
import { streamRewriteTranscript } from "./src/transcript-stream.js";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk";
import { createOrchestrationService, resumeJob } from "./src/orchestrator.js";
import { createTaggedLogger } from "./src/log.js";
import { withJobLock } from "./src/job-mutex.js";
import {
  getCuratedAnthropicCatalog,
  shouldSuppressAnthropicModel,
} from "./src/anthropic-catalog.js";
import { buildSandboxConstraints, buildSandboxStatusLine } from "./src/sandbox.js";
import {
  appendActivity,
  buildActivity,
  clearJobs,
  deleteJob,
  getJob,
  listActivities,
  listJobs,
  listJobsPaged,
  listMessages,
  listRuns,
  listTasks,
  listTasksByAgent,
  saveJob,
  saveMessages,
  saveTasks,
  updateRun,
  insertRun,
  appendJobRunId,
} from "./src/registry.js";
import { buildJobResumePrompt, buildJobSystemPrompt } from "./src/job-prompt.js";
import { isCoordinatorAgent, isOrchestrationAgent } from "./src/tool-schemas.js";
import { getAgentProfile, getPreloadSkills, loadPreloadSkillsFromConfig, setPreloadSkills, registerAgent } from "./src/agent-registry.js";
import { getDb, sqlParams } from "./src/db.js";
import {
  sessionIndexOnStart,
  sessionIndexOnMessage,
  sessionIndexOnEnd,
  sessionIndexSetPinned,
  sessionIndexSetKind,
  sessionIndexSetTitle,
  sessionIndexAddTokens,
  sessionIndexDelete,
  sessionIndexList,
  sessionIndexGet,
  sessionIndexCount,
  sessionIndexSearch,
  sessionIndexStats,
  sessionIndexUsage,
  sessionIndexBulkUpsert,
  sessionIndexReconcile,
  sessionIndexSetHandoff,
  type SessionIndexBulkEntry,
} from "./src/session-index.js";
import {
  type PromptConfig,
  type AgentRoleHint,
  STANDARD_BOOTSTRAP_FILES,
  TOGGLEABLE_BOOTSTRAP_FILES,
  getPromptConfigCached,
  readPromptConfig,
  writePromptConfig,
  writePromptConfigIfMissing,
  enforceCustomModeOnDisk,
  getDefaultConfig,
  DEFAULT_CONFIGS,
  buildSmartDefault,
  getEnabledCustomFiles,
  isBootstrapFileEnabled,
  shouldSuppressBasePrompt,
  getCustomBasePrompt,
  clearPromptConfigCache,
  FORCE_DISABLED_FILES,
  inferPromptConfigRoleHint,
  inferSkillsRoleHint,
  buildForgedSkillsConfig,
  getDefaultHintedSkills,
  getDefaultForceLoadedSkills,
} from "./src/prompt-config.js";
import { resolveSkillVisibility, promoteSkill, readSkillContent } from "./src/skills-visibility.js";
import { extractGatewayChannelFromSessionKey } from "./src/session-key-channel.js";
import { buildForceLoadedSection, buildHintedSection } from "./src/skills-prompt-builder.js";
import { detectPromptSource } from "./src/prompt-source.js";
import {
  buildVoiceSessionContext,
  endVoiceSession,
  getVoiceModelOverride,
  getVoiceSession,
  startVoiceSession,
} from "./src/voice-sessions.js";
import {
  listProviderVoices,
  listVoiceCredentials,
  removeVoiceCredential,
  resolveVoiceCredentials,
  upsertVoiceCredential,
} from "./src/voice-credentials.js";

// Tool factories
import { createJobCloseTool } from "./src/tools/job-close.js";
import { createJobCreateTool } from "./src/tools/job-create.js";
import { createJobListTool } from "./src/tools/job-list.js";
import { createJobStatusTool } from "./src/tools/job-status.js";
import { createHandoffTool } from "./src/tools/handoff.js";
import { createJobRunTool } from "./src/tools/job-run.js";
import { createRunCreateTool } from "./src/tools/run-create.js";
import { createRunStartTool } from "./src/tools/run-start.js";
import { createRunCompleteTool } from "./src/tools/run-complete.js";
import { createTaskAddTool } from "./src/tools/task-add.js";
import { createTaskAttachTool } from "./src/tools/task-attach.js";
import { createTaskApprovePlanTool } from "./src/tools/task-approve-plan.js";
import { createTaskClaimTool } from "./src/tools/task-claim.js";
import { createTaskCompleteTool } from "./src/tools/task-complete.js";
import { createTaskFailTool } from "./src/tools/task-fail.js";
import { createTaskLinkSessionTool } from "./src/tools/task-link-session.js";
import { createTaskLogTool } from "./src/tools/task-log.js";
import { createTaskRejectPlanTool } from "./src/tools/task-reject-plan.js";
import { createTaskRetryTool } from "./src/tools/task-retry.js";
import { createTaskSubmitPlanTool } from "./src/tools/task-submit-plan.js";
import { createTeammateBroadcastTool } from "./src/tools/teammate-broadcast.js";
import { createTeammateInboxTool } from "./src/tools/teammate-inbox.js";
import { createTeammateMessageTool } from "./src/tools/teammate-message.js";
import { createOperatorAskTool } from "./src/tools/operator-ask.js";
import { createOperatorNotifyTool } from "./src/tools/operator-notify.js";
import { createOperatorChannelConfigTool } from "./src/tools/operator-channel-config.js";
import { setupOperatorChannel } from "./src/setup-operator-channel.js";
import { registerFlowRuntimeGateway } from "./src/flowRuntimeGateway.js";
import { registerFlowTriggerGateway } from "./src/flowTriggerRuntime.js";
import { bindEventBus as bindEventBusV4 } from "./src/runtime-v4/eventBus.js";
import {
  getRuntimeCapabilities as getRuntimeCapabilitiesV4,
  listFeatureStatuses as listFeatureStatusesV4,
} from "./src/runtime-v4/capabilities.js";
import { registerWebhookVerbs } from "./src/webhooks/webhookVerbs.js";
import { registerWebhookIngressRoute } from "./src/webhooks/webhookIngress.js";
import {
  startDispatcher as startDispatcherV4,
  autoTouchForSession as autoTouchForSessionV4,
} from "./src/runtime-v4/dispatcher.js";
import { registerCoreVerbs as registerCoreVerbsV4 } from "./src/runtime-v4/verbs.js";
import { registerAskVerbs as registerAskVerbsV4 } from "./src/runtime-v4/asks.js";
import { registerAskHumanVerbs as registerAskHumanVerbsV4 } from "./src/runtime-v4/askHuman.js";
import { registerContactsVerbs as registerContactsVerbsV4 } from "./src/runtime-v4/contactsVerbs.js";
import { registerContactsGateway as registerContactsGatewayV4 } from "./src/runtime-v4/contactsGateway.js";
import {
  createContactsManageTool as createContactsManageToolV4,
  createContactListsManageTool as createContactListsManageToolV4,
} from "./src/runtime-v4/contactsAgentTools.js";
import {
  createFlowRunsStartTool as createFlowRunsStartToolV4,
  createFlowRunsGetTool as createFlowRunsGetToolV4,
  createFlowRunsListTool as createFlowRunsListToolV4,
  createFlowRunsEventsTool as createFlowRunsEventsToolV4,
  createFlowRunsTreeTool as createFlowRunsTreeToolV4,
} from "./src/runtime-v4/flowRunsTool.js";
import { createFlowBuildTool as createFlowBuildToolV4 } from "./src/runtime-v4/flowBuildTool.js";
import {
  ensureMediatorAgent,
  shouldAutoLoadMediatorSkill,
  FLOW_ASK_MEDIATOR_SKILL,
} from "./src/runtime-v4/mediatorAgent.js";
import { renderPendingAsksSection as renderPendingAsksSectionV4 } from "./src/runtime-v4/promptHook.js";
import {
  createCompleteAskTool as createCompleteAskToolV4,
  createFailAskTool as createFailAskToolV4,
  createTouchAskTool as createTouchAskToolV4,
  createExtendAskTool as createExtendAskToolV4,
} from "./src/runtime-v4/mediatorTools.js";
import { registerFlowProviderGateway } from "./src/flowProviderRuntime.js";
import { startFlowCronScheduler } from "./src/flowCronScheduler.js";
import { buildZipFromDir } from "./src/zip-builder.js";
import {
  ensureGatewayWarmup,
  getGatewayWarmupState,
} from "./src/gateway-warmup.js";
import {
  appendAttachmentManifestToText,
  buildAppendedTranscriptMessage,
  ensureAppendableSession,
  extractAttachmentManifestFromText,
  transcribeAudioAttachmentRefs,
} from "./src/chat-attachments.js";
import {
  buildForgeSessionDirective,
  forgeActiveSessions,
  forgeSessionStates,
  isForgeSession,
  type ForgeSessionState,
} from "./src/forge-directive.js";
import {
  buildFlowEditorDirective,
  flowEditorSessions,
  isFlowEditorSession,
} from "./src/flow-editor-directive.js";
import {
  backfillRunSessionKeys,
  buildCoordinatorContext,
  buildTaskWorkerContext,
  deriveRunStatus,
  ensureJobWorkspace,
  ensureJobWorkspaceSelection,
  escapeRegex,
  isActiveJob,
  makeCoordinationSessionKey,
  normaliseLocalPath,
  readPlanFile,
  resolveWorkspaceIdForLocalPathSync,
  workspaceErrorMessage,
} from "./src/coordination-context.js";
import { createAgentCreateTool } from "./src/tools/agent-create.js";
import {
  createSandboxWorkspaceShareTool,
  createSandboxWorkspaceUnshareTool,
  createSandboxWorkspaceListTool,
} from "./src/tools/sandbox-workspace-share.js";
import { createSuggestionRecordTool } from "./src/tools/suggestion-record.js";
import { createSandboxAgentEditTool } from "./src/tools/sandbox-agent-edit.js";
import { createAvatarSetTool } from "./src/tools/avatar-set.js";
import { createOnboardingCompleteTool } from "./src/tools/onboarding-complete.js";
import { createVoiceCredentialSaveTool } from "./src/tools/voice-credential-save.js";
import { createAudioSayTool } from "./src/tools/audio-say.js";
import { createServeFileTool, serveFileHttpHandler } from "./src/tools/serve-file.js";
import { createWhatsAppConnectTool } from "./src/tools/whatsapp-connect.js";
import { getAgentVoiceConfig, setAgentVoiceConfig } from "./src/voice-config.js";
import { createSiteAdminTool } from "./src/tools/site-admin.js";
import { createDebugSessionListTool } from "./src/tools/debug-session-list.js";
import { createDebugSessionReadTool } from "./src/tools/debug-session-read.js";
import { createSessionDigestTool } from "./src/tools/session-digest.js";
import { createSkillsSearchTool } from "./src/tools/skills-search.js";
import { createToolsSearchTool } from "./src/tools/tools-search.js";
import { createToolsLoadTool } from "./src/tools/tools-load.js";
import { createToolsListTool } from "./src/tools/tools-list.js";
import { createToolsManageTool } from "./src/tools/tools-manage.js";
import { resolveToolVisibility, selfHealFromHistory } from "./src/tools-visibility.js";
import { buildHintedToolsSection, buildToolsetsSection } from "./src/tools-prompt-builder.js";
import { createSaveMemoryTool } from "./src/tools/save-memory.js";
import { recordPluginTool } from "./src/tool-registry.js";
import { recordToolFailure, detectToolFailure, TOOL_FAILURE_INLINE_HINT, TOOL_SUCCESS_AFTER_FAILURE_HINT, consumeSuccessHint } from "./src/turn-failures.js";
import { recordToolCallOutcome, consumeNotFoundWarning } from "./src/tool-not-found-tracker.js";
import { createSkillsRefreshTool } from "./src/tools/skills-refresh.js";
import { createSkillsLoadTool } from "./src/tools/skills-load.js";
import { createFlowdownLintTool, handleFlowdownLint } from "./src/tools/flowdown-lint.js";
import { createFlowCompilationNotesTool } from "./src/tools/flow-compilation-notes.js";
import { createFlowdownCheckCapabilitiesTool, handleFlowdownCheckCapabilities } from "./src/tools/flowdown-check-capabilities.js";
import { createFlowdownScanScriptsTool } from "./src/tools/flowdown-scan-scripts.js";
import {
  createFlowTriggersListTool,
  createFlowTriggersUnregisterFlowTool,
  createFlowTriggersSetStateTool,
  createFlowTriggersTestFireTool,
  createFlowTriggersReregisterFlowTool,
  bindFireApi as bindFlowTriggersFireApi,
} from "./src/tools/flow-triggers.js";
import { createListFlowsTool } from "./src/tools/flow-admin.js";
import { listFlows as flowListFlows } from "./src/flowList.js";
import {
  getRun as flowGetRun,
  getRunTree as flowGetRunTree,
  listEvents as flowListEvents,
  listRuns as flowListRuns,
  countRuns as flowCountRuns,
} from "./src/flowRegistry.js";
import { stopArtifactRun } from "./src/flowArtifactRunner.js";
import { createDebugJobTraceTool } from "./src/tools/debug-job-trace.js";
import { createLogsQueryTool } from "./src/tools/logs-query.js";
import { createUserPromptTool } from "./src/tools/user-prompt.js";
import { createVaultResolveTool } from "./src/tools/vault-resolve.js";
import { createVaultResolveNamedTool } from "./src/tools/vault-resolve-named.js";
import { loadToolConfigCache } from "./src/agent-tool-config.js";
import { loadAgentOwnershipCache } from "./src/agent-ownership.js";
import { loadSecretStoreCache } from "./src/dynamic-tools/secret-store.js";
import { registerAllOnBoot as registerDynamicToolsOnBoot } from "./src/dynamic-tools/registrar.js";
import {
  createToolCreateTool,
  createToolUpdateTool,
  createToolRetireTool,
  createToolListTool,
  createToolTestTool,
  createToolSecretSetTool,
  createToolSecretListTool,
  createToolSecretDeleteTool,
} from "./src/tools/tool-create.js";
import { registerAgentToolsRpc } from "./src/tools/agent-tools-rpc.js";
import {
  setStateDir,
  getStateDir,
  persistPreloadSkills,
  listSessionKeys,
  loadSessionStore,
  resolveSessionFile,
  readTranscript,
  readSystemPrompt,
  analyseTranscriptTokens,
  estimateTokens,
  parseAgentIdFromKey,
  findDeletedTranscriptById,
} from "./src/tools/debug-utils.js";
import { startAuthHealthCheck } from "./src/auth-health.js";
import { startPassthroughReaper } from "./src/passthrough-reaper.js";
import { ensureAuthProfileSymlinks } from "./src/auth-profiles-link.js";
import { createJobWorkspaceRepairTool } from "./src/tools/job-workspace-repair.js";
import { workspaceOAuthStart } from "./src/tools/workspace-oauth-start.js";
import { workspaceOAuthStatus } from "./src/tools/workspace-oauth-status.js";
import { workspaceRemotesList } from "./src/tools/workspace-remotes-list.js";
import { workspaceRemotesDisconnect } from "./src/tools/workspace-remotes-disconnect.js";
import { workspaceSyncStatus } from "./src/tools/workspace-sync-status.js";
import { workspaceRcloneStatus } from "./src/tools/workspace-rclone-status.js";
import { workspaceProvidersList } from "./src/tools/workspace-providers-list.js";
import {
  workspaceCreate,
  workspaceList,
  workspaceGet,
  workspaceGetDefault,
  workspaceSetDefault,
  workspaceDelete,
  workspaceMountAdd,
  workspaceMountRemove,
  workspaceMountList,
  workspaceSyncAll,
  ensureDefaultWorkspace,
  ensureNamedWorkspaceForLocalPath,
  ensureAgentWorkspaces,
  workspaceAutoPinMain,
  workspaceSetPinned,
  workspaceTouch,
  workspaceFindByLocalPath,
  migrateJobsToDefaultWorkspace,
} from "./src/tools/workspace-manager.js";
import {
  resolveFlow as flowResolverResolve,
  invalidateWorkspaceIndex as flowResolverInvalidate,
} from "../flowdown/lib/resolver.js";
import { jobsHttpHandler } from "./src/http-handler.js";
import { handleWorkspaceOAuthCallback, parseSyncError, workspaceRemoteListDir, workspaceRemoteMkdir, workspaceSync } from "./src/tools/workspace-sync.js";
import { ensureToolsDenied, registerToolDenyHook } from "./src/tool-deny.js";
import { registerCoordinatorSpawnGuard } from "./src/coordinator-spawn-guard.js";
import { registerSpawnNoopGuard } from "./src/spawn-noop-guard.js";
import { getBuildInfo } from "./src/build-info.js";
import { getGitStatus } from "./src/git-status.js";
import { createWorkspaceCreateTool } from "./src/tools/workspace-create.js";
import {
  createWorkspaceListTool,
  createWorkspaceGetTool,
  createWorkspaceDeleteTool,
  createWorkspaceListFilesTool,
  createWorkspaceReadFileTool,
  createWorkspaceWriteFileTool,
  createWorkspaceSearchTool,
  createWorkspaceShowTool,
  createWorkspacePreviewTool,
  createPreviewUrlTool,
  createPanelCommandTool,
  createWorkspaceUpdateTool,
} from "./src/tools/workspace-files.js";
import {
  createSearchQueryTool,
  createSearchIndexStatusTool,
  createSearchReindexTool,
} from "./src/tools/search-index.js";
import { createContextSearchTool } from "./src/tools/context-search.js";
import { createFilesSearchTool } from "./src/tools/files-search.js";
import {
  foldStatus,
  foldHealth,
  foldAttach,
  foldDetach,
  foldGetProject,
  foldGetStats,
  foldReindex,
  foldSearch,
  foldListMemories,
  foldListProjects,
} from "./src/tools/fold-manager.js";
import { ensureOrchestrationSkills } from "./src/skills-sync.js";
import { saveAssistantImages, detectAssistantImages, type SavedAssistantImage } from "./src/assistant-images.js";
import { ensureCoreAgents } from "./src/agent-provision.js";
import { initUpdates, consumeUpdatesForAgent, hasPendingUpdates } from "./src/updates.js";
import { checkUpdateGate, readUpdateStatus, clearUpdateGate, buildMainUpdateDirective } from "./src/update-gate.js";
import { handleOnboardAuthToken, checkOnboardStatus, handleOnboardOAuthStart, handleOnboardOAuthCallback, handleOnboardAuthRemove, handleOnboardOAuthRefresh } from "./src/onboard-auth.js";
import { createBrandingHttpHandler, registerSiteSettingsRpc } from "./src/site-settings.js";
import { initializePluginEvents, getReindexSchedulerStats } from "./src/events/init.js";
import { emitAgentsUpdated, emitJobDeleted, emitJobUpdated, emitSessionIndexUpdated, emitWorkspaceFilesUpdated } from "./src/events/publishers.js";
import { findOwningWorkspaceIdForLocalPath } from "./src/events/search-documents.js";
import { getSearchIndexerStatus, querySearchIndex, triggerSearchIndexerFullReindex } from "./src/events/search-indexer.js";
import type { SearchQueryParams } from "./src/events/search-indexer.js";
import { getLatestDomainEventSeq, listDomainEventsSince } from "./src/events/store.js";
import type { DomainEventType } from "./src/events/types.js";
import type { Job, OAuthProvider, Run, SyncDirection, Task, WorkspaceRef } from "./src/types.js";
import {
  listWorkspaceDirectory,
  initLocalWorkspace,
  mkdirWorkspace,
  deleteWorkspacePath,
  renameWorkspacePath,
  moveWorkspacePath,
  copyWorkspacePath,
  crossMoveWorkspacePath,
  readWorkspaceFileForDownload,
  searchWorkspace,
  writeWorkspaceFileFromBase64,
  getWorkspaceProtection,
  isProtectedPath,
} from "./src/workspace.js";

const teamOrchestration = {
  id: "team-orchestration",
  name: "Job Orchestration",
  description: "First-class job coordination with task lists, runs, and messaging",
  version: "0.1.0",
  configSchema: emptyPluginConfigSchema(),

  register(api: OpenClawPluginApi) {
    const buildInfo = getBuildInfo();
    api.logger.info(`[plugin] build: ${buildInfo.commit} @ ${buildInfo.builtAt}`);
    const stateDir = api.runtime.state.resolveStateDir();
    setStateDir(stateDir);

    // ── Event loop lag monitor (singleton via globalThis) ─────────────
    // Plugin register() is called multiple times (hooks vs gateway methods
    // vs each agent context). Guard with globalThis so only one runs.
    if (!(globalThis as any).__elMonitor) {
      (globalThis as any).__elMonitor = true;
      const EL_CHECK_MS = 200;
      let elLastCheck = Date.now();
      const elInterval = setInterval(() => {
        const now = Date.now();
        const lag = now - elLastCheck - EL_CHECK_MS;
        elLastCheck = now;
        if (lag > 200) {
          api.logger.warn(`[event-loop] blocked for ${lag}ms (check interval: ${EL_CHECK_MS}ms)`);
        }
      }, EL_CHECK_MS);
      elInterval.unref();
    }

    initializePluginEvents(api);

    // ── Anthropic model catalogue (plugin-authoritative) ──────────────
    // Hide the bundled OpenClaw Anthropic rows we don't want in the picker
    // and inject a curated list with fresh metadata (1M context on 4.6,
    // 4.7 as soon as Anthropic ships it). See src/anthropic-catalog.ts
    // for the allowlist. Guarded so double-evaluation doesn't double-register.
    if (!(globalThis as any).__anthropicProviderRegistered) {
      (globalThis as any).__anthropicProviderRegistered = true;
      // Resolve stateDir once -- the hook context doesn't always carry it,
      // and the cache path is stable per install.
      const resolveStateDir = (): string => {
        const home = process.env.HOME || process.env.USERPROFILE || "";
        return nodePath.join(home, ".openclaw");
      };
      api.logger.info(`[anthropic-catalog] registering provider hook`);
      (api as any).registerProvider({
        id: "anthropic",
        label: "Anthropic (curated)",
        augmentModelCatalog: async () => {
          api.logger.info(`[anthropic-catalog] augmentModelCatalog called`);
          try {
            const out = await getCuratedAnthropicCatalog(resolveStateDir());
            api.logger.info(
              `[anthropic-catalog] returning ${out.length} curated entries`,
            );
            return out;
          } catch (err) {
            api.logger.warn(
              `[anthropic-catalog] augment failed: ${String(err)}`,
            );
            return [];
          }
        },
        suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
          if (ctx.provider !== "anthropic") return undefined;
          const suppress = shouldSuppressAnthropicModel(ctx.modelId);
          if (suppress) {
            api.logger.info(
              `[anthropic-catalog] suppress ${ctx.provider}/${ctx.modelId}`,
            );
          }
          return suppress ? { suppress: true } : undefined;
        },
      });
    }

    // Ensure denied tools are in the config (persisted) and register runtime guard
    ensureToolsDenied(api.logger).catch(() => {});
    registerToolDenyHook(api);
    registerCoordinatorSpawnGuard(api);
    registerSpawnNoopGuard(api);

    // Ensure orchestration skills are deployed and enabled
    ensureOrchestrationSkills(api.logger).catch(() => {});

    // ── Boot-time enforcement: every active agent's prompt-config.json must
    // have basePrompt.mode = "custom" (or "none" for passthrough). The plugin
    // hook owns the system prompt; OpenClaw's built-in base prompt is bypassed
    // wholesale via custom mode. Guarded by globalThis so it runs once per boot.
    if (!(globalThis as any).__promptModeEnforced) {
      (globalThis as any).__promptModeEnforced = true;
      const agents = (api.config?.agents?.list ?? []) as Array<{ id: string; workspace?: string }>;
      const targets = agents
        .filter((a) => typeof a.workspace === "string" && a.workspace.length > 0)
        .map((a) => ({ id: a.id, workspace: a.workspace as string }));
      enforceCustomModeOnDisk(targets)
        .then((rewritten) => {
          if (rewritten.length === 0) {
            api.logger.info(`[prompt-mode] all ${targets.length} agent configs already use custom mode`);
          } else {
            api.logger.info(`[prompt-mode] coerced ${rewritten.length} agent config(s) to custom: ${rewritten.join(", ")}`);
          }
        })
        .catch((err) => api.logger.warn(`[prompt-mode] enforcement failed: ${err instanceof Error ? err.message : String(err)}`));
    }

    // Gate: RPCs that depend on agent profiles await this promise.
    // The register function can fire multiple times in the OpenClaw harness
    // (same pattern already guarded by __elMonitor / __anthropicProviderRegistered
    // / __promptModeEnforced above). If we run the profile-hydration IIFE
    // on each register call the per-invocation logs fire N times and, worse,
    // concurrent ensureAgentWorkspaces calls race and create duplicate
    // workspace rows per agent. A module-level gate serialises all register
    // callers onto the same single-fire promise.
    type StartupGate = { ran: boolean; profilesReady: Promise<void>; resolve: () => void };
    const g = globalThis as unknown as { __aaStartupGate?: StartupGate };
    if (!g.__aaStartupGate) {
      let resolve!: () => void;
      const profilesReady = new Promise<void>((r) => { resolve = r; });
      g.__aaStartupGate = { ran: false, profilesReady, resolve };
    }
    const resolveProfilesReady = g.__aaStartupGate.resolve;
    const profilesReady = g.__aaStartupGate.profilesReady;
    const alreadyRan = g.__aaStartupGate.ran;
    g.__aaStartupGate.ran = true;
    if (alreadyRan) {
      api.logger.info("[startup] plugin re-registered; skipping profile hydration + core-agent provisioning (one-shot gate)");
    }

    // ── Agent profile hydration (independent -- no config writes) ───────
    // Disk (profile.json) is the single source of truth. Builtins and
    // config-only agents are seeded on first run, then loaded from disk.
    if (!alreadyRan) (async () => {
      try {
        const { loadPersistedProfiles, persistAgentProfile } = await import("./src/tools/debug-utils.js");
        const { getAgentProfile, BUILTIN_PROFILES } = await import("./src/agent-registry.js");

        const raw = await fs.readFile(nodePath.join(process.env.HOME || require("os").homedir(), ".openclaw", "openclaw.json"), "utf-8");
        const config = JSON.parse(raw);

        // Legacy preloadSkills from plugin-state.json (used for seeding only)
        const profileStateDir = api.runtime.state.resolveStateDir();
        const pluginStatePath = nodePath.join(profileStateDir, "plugin-state.json");
        let pluginState: Record<string, unknown> = {};
        try { pluginState = JSON.parse(await fs.readFile(pluginStatePath, "utf-8")); } catch { /* first run */ }
        const preloadMap: Record<string, string[]> = (pluginState?.preloadSkills ?? {}) as Record<string, string[]>;

        // 1. Load existing profiles from disk
        const persistedProfiles = await loadPersistedProfiles();
        const persistedIds = new Set(persistedProfiles.map((p: any) => p.agentId));

        // 2. Seed builtins that have no profile.json yet
        let seeded = 0;
        for (const builtin of BUILTIN_PROFILES) {
          if (persistedIds.has(builtin.agentId)) continue;
          const profile = { ...builtin, preloadSkills: preloadMap[builtin.agentId] ?? builtin.preloadSkills ?? [] };
          await persistAgentProfile(profile);
          persistedProfiles.push(profile);
          persistedIds.add(builtin.agentId);
          seeded++;
        }

        // 3. Seed config-only agents that have no profile.json yet
        const configAgents = config?.agents?.list ?? [];
        for (const entry of configAgents) {
          if (!entry?.id || persistedIds.has(entry.id)) continue;
          const domainSkill = (entry.skills ?? []).find((s: string) => s.startsWith("job-worker-"));
          const domain = domainSkill ? domainSkill.replace("job-worker-", "") : "general";
          const profile = {
            agentId: entry.id, name: entry.name || entry.id, domain,
            role: "worker" as const, capabilities: [`${domain}-specialist`],
            strengths: `Specialist in ${domain} tasks.`, antiPatterns: [] as string[],
            preloadSkills: preloadMap[entry.id] ?? [],
          };
          await persistAgentProfile(profile);
          persistedProfiles.push(profile);
          persistedIds.add(entry.id);
          seeded++;
        }

        if (seeded > 0) api.logger.info(`[startup] seeded ${seeded} agent profile(s) to disk`);

        // 4. Register all profiles in memory
        for (const profile of persistedProfiles) registerAgent(profile as any);
        api.logger.info(`[startup] loaded ${persistedProfiles.length} agent profile(s) from disk`);

        // Apply model overrides from openclaw.json (runtime only, not persisted)
        for (const entry of configAgents) {
          if (!entry?.id) continue;
          const modelPrimary = entry.model?.primary;
          if (modelPrimary) {
            const existing = getAgentProfile(entry.id);
            if (existing && existing.model !== modelPrimary) registerAgent({ ...existing, model: modelPrimary });
          }
        }
      } catch (err) {
        api.logger.warn(`[startup] profile hydration failed: ${err}`);
      } finally {
        resolveProfilesReady!();
      }
    })();

    // Ensure core agents are provisioned (coordinator + planners),
    // then register their workspaces as named workspaces in the DB.
    // Same single-fire gate: see __aaStartupGate above. Concurrent
    // ensureCoreAgents + ensureAgentWorkspaces calls race and produce
    // duplicate workspace rows per agent; the gate prevents that.
    if (!alreadyRan) ensureCoreAgents(api.logger)
      .then(async () => {
        try {
          const raw = await fs.readFile(nodePath.join(process.env.HOME || require("os").homedir(), ".openclaw", "openclaw.json"), "utf-8");
          const config = JSON.parse(raw);
          const agents: Array<{ id: string; name: string; workspace: string; agentDir?: string }> = [];
          for (const entry of config?.agents?.list ?? []) {
            if (entry?.id && entry?.workspace) {
              agents.push({ id: entry.id, name: entry.name || entry.id, workspace: entry.workspace, agentDir: entry.agentDir });
            }
          }

          // Migrate: clean pluginData from openclaw.json if present
          const pluginStatePath = nodePath.join(stateDir, "plugin-state.json");
          let pluginState: Record<string, unknown> = {};
          try { pluginState = JSON.parse(await fs.readFile(pluginStatePath, "utf-8")); } catch { /* */ }
          const preloadMap: Record<string, string[]> = (pluginState?.preloadSkills ?? {}) as Record<string, string[]>;
          if (config?.pluginData) {
            const legacyMap: Record<string, string[]> = config.pluginData?.preloadSkills ?? {};
            if (Object.keys(legacyMap).length > 0) {
              const merged = { ...preloadMap, ...legacyMap };
              pluginState.preloadSkills = merged;
              await fs.writeFile(pluginStatePath, JSON.stringify(pluginState, null, 2) + "\n", "utf-8");
              loadPreloadSkillsFromConfig(Object.entries(merged).map(([id, skills]) => ({ id, preloadSkills: skills })));
            }
            delete config.pluginData;
            const configPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
            await fs.writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf-8");
            api.logger.info("[startup] removed pluginData from openclaw.json");
          }
          if (agents.length > 0) {
            const result = await ensureAgentWorkspaces(agents);
            if (result.registered > 0) api.logger.info(`[workspace] registered ${result.registered} agent workspace(s)`);
            if (result.cleanedUp > 0) api.logger.info(`[workspace] cleaned up ${result.cleanedUp} duplicate agent workspace row(s)`);
            const mainEntry = (config?.agents?.list ?? []).find((a: any) => a.default);
            if (mainEntry?.id) await workspaceAutoPinMain(mainEntry.id);

            // Auto-attach Fold to every agent workspace's `fold/` subdir if it
            // isn't already attached. Best-effort; never blocks startup. Skips
            // silently when Fold is not configured (no FOLD_URL).
            try {
              const { ensureFoldAttachedForAgentWorkspaces } = await import("./src/tools/fold-manager.js");
              const fa = await ensureFoldAttachedForAgentWorkspaces(api.logger);
              if (fa.attached > 0) api.logger.info(`[workspace] auto-attached Fold to ${fa.attached} agent workspace(s)`);
              if (fa.failed > 0) api.logger.warn(`[workspace] Fold auto-attach failed for ${fa.failed} workspace(s)`);
            } catch (err) {
              api.logger.warn(`[workspace] Fold auto-attach pass failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          }

          const allAgentIds = (config?.agents?.list ?? []).filter((a: any) => a.id).map((a: any) => a.id as string);
          await initUpdates(allAgentIds, api.logger);
        } catch (err) {
          api.logger.warn(`[workspace] agent workspace registration failed: ${err}`);
        }
      })
      .catch(() => {});

    // Bootstrap: ensure default workspace exists and migrate legacy job dirs
    ensureDefaultWorkspace()
      .then(() => migrateJobsToDefaultWorkspace())
      .catch((err: unknown) => console.error("[workspace] startup migration failed:", err));

    // Ensure all agent auth-profiles.json files symlink to the canonical file.
    ensureAuthProfileSymlinks(api.logger);

    // Proactive OAuth token health monitor.
    startAuthHealthCheck(api.logger);

    // Clean up stale passthrough sessions (12h retention, hourly sweep).
    startPassthroughReaper(api.logger);

    // ── Onboarding status cache ─────────────────────────────────────────
    // Check once at startup, cache the result. The onboarding.status RPC
    // re-reads the state file when the cached value is false so completion
    // mid-pod-life is observed without a gateway restart.
    // Two signals: workspace-state.json has setupCompletedAt, OR
    // BOOTSTRAP.md doesn't exist (legacy installs that completed before
    // the marker was introduced).
    {
      const fsSync = require("fs");
      const wsDir = nodePath.join(os.homedir(), ".openclaw", "workspaces", "main");
      const statePath = nodePath.join(wsDir, ".openclaw", "workspace-state.json");
      const bootstrapPath = nodePath.join(wsDir, "BOOTSTRAP.md");
      let done = false;
      try {
        const raw = fsSync.readFileSync(statePath, "utf-8");
        done = raw.includes('"setupCompletedAt"');
      } catch { /* no state file */ }
      if (!done) {
        try { fsSync.accessSync(bootstrapPath); } catch { done = true; }
      }
      (globalThis as any).__onboardingDone = done;
    }

    // ── Update gate (boot-time, once per gateway process) ────────────────
    // Reads update-db.json next to main's workspace-state.json, compares to
    // the current plugin version, and drops UPDATE.md into main's workspace
    // if the version moved forward. Cleared permanently via site_admin
    // (clear_update) or the update.clear RPC. Escape hatch:
    // OPENCLAW_UPDATE_GATE=off|skip|disabled.
    //
    // Skipped if onboarding hasn't completed (fresh installs seed update-db
    // at the current version instead, so onboarding doesn't co-trigger).
    // Guarded by globalThis for OpenClaw's double plugin evaluation.
    if (!(globalThis as any).__updateGateChecked) {
      (globalThis as any).__updateGateChecked = true;
      const mainEntry = (((api as any).config?.agents?.list ?? []) as Array<{ default?: boolean; workspace?: string }>)
        .find((a) => a?.default);
      const mainWs = (typeof mainEntry?.workspace === "string" && mainEntry.workspace.length > 0)
        ? mainEntry.workspace
        : nodePath.join(os.homedir(), ".openclaw", "workspaces", "main");
      const currentVersion = getBuildInfo().version;
      if (!(globalThis as any).__onboardingDone) {
        api.logger.info(`[update-gate] onboarding not complete -- skipping gate check`);
      } else {
        void checkUpdateGate({ mainWorkspace: mainWs, currentVersion, logger: api.logger })
          .catch((err) => api.logger.warn(`[update-gate] check failed: ${err instanceof Error ? err.message : String(err)}`));
      }
      (globalThis as any).__updateGateMainWorkspace = mainWs;
      (globalThis as any).__updateGateCurrentVersion = currentVersion;
    }

    // ── Jiti warm-up + readiness gate ───────────────────────────────────
    // Warm-up always runs in the background and drives an explicit state file.
    // Health checks stay fast because they read the state, but readiness only
    // flips once the model-catalog compile path has completed successfully.
    void ensureGatewayWarmup(api);

    // Suppress base prompt sections handled by skills or channel injection.
    // Set at plugin init so it's available when buildAgentSystemPrompt runs
    // (which happens before the before_prompt_build hook).
    (globalThis as any).__promptSuppressSections = new Set(["replyTags", "messaging", "heartbeats"]);

    // Guard: the plugin module may be loaded multiple times (OpenClaw calls
    // loadOpenClawPlugins from 4 callsites). Only register the orchestration
    // service once to avoid duplicate polling timers and race conditions.
    const gOrch = globalThis as Record<string, unknown>;
    if (!gOrch.__teamOrchestrationServiceRegistered) {
      gOrch.__teamOrchestrationServiceRegistered = true;
      api.registerService(
        createOrchestrationService({
          subagentRun: (params) => api.runtime.subagent.run(params),
        }),
      );
    }

    // --- Wrap api.registerTool so every plugin tool definition lands in
    // the tool-registry (used by tools_search and context_search "tool"
    // source). The wrapper invokes the factory with a stub ctx to extract
    // name/description/parameters; if the factory needs real ctx and throws,
    // we silently skip registry insertion (the tool still registers normally).
    {
      const origRegisterTool = (api as any).registerTool.bind(api);
      const stubCtx: any = { agentId: "__registry_probe__", sessionKey: "", workspaceDir: "" };
      (api as any).registerTool = (factory: any, ...rest: any[]) => {
        try {
          const def = typeof factory === "function" ? factory(stubCtx) : factory;
          if (def && typeof def === "object") recordPluginTool(def);
        } catch { /* factory needs real ctx -- skip registry capture */ }
        return origRegisterTool(factory, ...rest);
      };
    }

    // --- Agent tools ---
    api.registerTool((_ctx: any) => createJobCloseTool());
    api.registerTool((ctx: any) => createJobCreateTool(ctx.agentId, ctx.sessionKey, ctx.config?.agents?.defaults?.subagents?.maxSpawnDepth));
    api.registerTool((_ctx: any) => createJobListTool());
    api.registerTool((_ctx: any) => createJobStatusTool());
    api.registerTool((_ctx: any) => createJobWorkspaceRepairTool());
    api.registerTool((ctx: any) => createJobRunTool(ctx.config?.agents?.defaults?.subagents?.maxSpawnDepth));
    api.registerTool((_ctx: any) => createRunCreateTool());
    api.registerTool((ctx: any) => createRunStartTool(ctx.config?.agents?.defaults?.subagents?.maxSpawnDepth));
    api.registerTool((_ctx: any) => createRunCompleteTool());
    api.registerTool((ctx: any) => createTaskAddTool(ctx.agentId));
    api.registerTool((ctx: any) => createTaskClaimTool(ctx.agentId, ctx.sessionKey));
    api.registerTool((_ctx: any) => createTaskCompleteTool());
    api.registerTool((ctx: any) => createTaskFailTool(ctx.agentId));

    api.registerTool((ctx: any) => createTeammateMessageTool(ctx.agentId));
    api.registerTool((ctx: any) => createTeammateBroadcastTool(ctx.agentId));
    api.registerTool((ctx: any) => createTeammateInboxTool(ctx.agentId));

    // --- Operator channel: ask / notify / configure ---
    api.registerTool((ctx: any) => createOperatorAskTool(ctx.agentId, ctx.sessionKey));
    api.registerTool((ctx: any) => createOperatorNotifyTool(ctx.agentId));
    api.registerTool((_ctx: any) => createOperatorChannelConfigTool());

    api.registerTool((ctx: any) => createTaskSubmitPlanTool(ctx.agentId));
    api.registerTool((ctx: any) => createTaskApprovePlanTool(ctx.agentId));
    api.registerTool((ctx: any) => createTaskRejectPlanTool(ctx.agentId));

    api.registerTool((ctx: any) => createTaskLogTool(ctx.agentId));
    api.registerTool((ctx: any) => createTaskAttachTool(ctx.agentId));
    api.registerTool((ctx: any) => createTaskLinkSessionTool(ctx.agentId, ctx.sessionKey));
    api.registerTool((ctx: any) => createTaskRetryTool(ctx.agentId));

    // --- Agent provisioning ---
    api.registerTool((_ctx: any) => createAgentCreateTool());
    api.registerTool((_ctx: any) => createAvatarSetTool());
    api.registerTool((ctx: any) => createOnboardingCompleteTool(ctx.agentId));

    // --- Handoff (linked session transfer between agents, web UI only) ---
    api.registerTool((ctx: any) => {
      const spawnSession = async (sessionKey: string, message: string, _agentId: string) => {
        // Channel routing: only emit channel + deliver:true when the
        // sessionKey carries a real gateway channel name (telegram,
        // email, slack, ...). Webchat (`aa`), cron (`cron`), runtime
        // mediators (`fresh`), 3-part script sessions, and synthetic
        // sessionKeys all fall through to deliver:false. See
        // session-key-channel.ts for the allowlist + rationale.
        const channel = extractGatewayChannelFromSessionKey(sessionKey);
        const { runId } = await api.runtime.subagent.run({
          sessionKey,
          message,
          deliver: !!channel,
          idempotencyKey: randomUUID(),
          ...(channel ? { channel } : {}),
        });
        return { sessionId: runId, created: true };
      };
      return createHandoffTool(
        ctx.agentId,
        ctx.sessionKey,
        spawnSession,
        sessionIndexSetHandoff,
      );
    });

    // --- Sandbox workspace sharing (owner-only; caller agent id gates the share) ---
    api.registerTool((ctx: any) => createSandboxWorkspaceShareTool(ctx.agentId));
    api.registerTool((ctx: any) => createSandboxWorkspaceUnshareTool(ctx.agentId));
    api.registerTool((_ctx: any) => createSandboxWorkspaceListTool());

    // --- Sandbox agent notebook (sandboxed agents only; writes to their own SUGGESTIONS.md) ---
    api.registerTool((ctx: any) => createSuggestionRecordTool(ctx.agentId));

    // --- Sandbox agent editor (owner-only wrapper over group / skills / prompt / knowledge / shares) ---
    api.registerTool((ctx: any) => createSandboxAgentEditTool(ctx.agentId));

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
      api.registerTool((ctx: any) => createToolTestTool(ctx.agentId));
      api.registerTool((ctx: any) => createToolSecretSetTool(ctx.agentId));
      api.registerTool((ctx: any) => createToolSecretListTool(ctx.agentId));
      api.registerTool((ctx: any) => createToolSecretDeleteTool(ctx.agentId));
    }

    api.registerTool((_ctx: any) => createVoiceCredentialSaveTool());
    api.registerTool((ctx: any) => createAudioSayTool(ctx.agentId));
    api.registerTool((_ctx: any) => createSiteAdminTool());
    api.registerTool((_ctx: any) => createServeFileTool());
    api.registerTool((ctx: any) => createWhatsAppConnectTool(ctx.sessionKey));

    // --- Workspace management (agent tools) ---
    api.registerTool((_ctx: any) => createWorkspaceCreateTool());
    api.registerTool((_ctx: any) => createWorkspaceListTool());
    api.registerTool((_ctx: any) => createWorkspaceGetTool());
    api.registerTool((_ctx: any) => createWorkspaceDeleteTool());
    api.registerTool((_ctx: any) => createWorkspaceListFilesTool());
    api.registerTool((_ctx: any) => createWorkspaceReadFileTool());
    api.registerTool((ctx: any) => createWorkspaceWriteFileTool(ctx.agentId));
    api.registerTool((_ctx: any) => createWorkspaceSearchTool());
    api.registerTool((_ctx: any) => createWorkspaceShowTool());
    api.registerTool((_ctx: any) => createWorkspacePreviewTool());
    api.registerTool((_ctx: any) => createPreviewUrlTool());
    api.registerTool((_ctx: any) => createPanelCommandTool());
    api.registerTool((_ctx: any) => createWorkspaceUpdateTool());

    // --- Unified context search (non-sandboxed agents only) ---
    api.registerTool((ctx: any) => createContextSearchTool(ctx.agentId, ctx.workspaceDir));

    // --- files_search: sandbox-safe workspace-local search ---
    // Dedicated tool for customer-facing / sandboxed agents. Only returns
    // hits from the caller's own workspace. See plugin/src/tools/files-search.ts.
    api.registerTool((ctx: any) => createFilesSearchTool(ctx.agentId, ctx.workspaceDir));

    // --- Search index (agent tools, legacy -- use context_search instead) ---
    api.registerTool((_ctx: any) => createSearchQueryTool());
    api.registerTool((_ctx: any) => createSearchIndexStatusTool());
    api.registerTool((_ctx: any) => createSearchReindexTool());

    // --- Debug / session inspection (available to all agents) ---
    api.registerTool((_ctx: any) => createDebugSessionListTool());
    api.registerTool((_ctx: any) => createDebugSessionReadTool());
    api.registerTool((_ctx: any) => createDebugJobTraceTool());
    api.registerTool((_ctx: any) => createLogsQueryTool());

    // --- Session digest (clean transcript for Engram) ---
    api.registerTool((ctx: any) => createSessionDigestTool(ctx.sessionKey));

    // --- Skills search & refresh ---
    api.registerTool((ctx: any) => createSkillsSearchTool(ctx.workspaceDir, ctx.agentId));
    api.registerTool((ctx: any) => createSkillsLoadTool(ctx.workspaceDir, ctx.agentId, ctx.sessionKey));
    api.registerTool((_ctx: any) => createSkillsRefreshTool(api.logger));

    // --- Tools search + load + self-management (tiered tool visibility) ---
    // sessionKey/workspaceDir/agentId are captured at registration time
    // because the per-call ctx passed to execute() does not reliably carry
    // session context for plugin tools. tools_load also receives the
    // runtime delivery function so it can auto-bump the next turn after a
    // successful load (max 5 bumps per session).
    api.registerTool((_ctx: any) => createToolsSearchTool());
    api.registerTool((ctx: any) => {
      const deliverToSession = async (params: { sessionKey: string; message: string; deliver: boolean; idempotencyKey?: string }) => {
        return await api.runtime.subagent.run(params);
      };
      return createToolsLoadTool(ctx.sessionKey, deliverToSession);
    });
    api.registerTool((ctx: any) => createToolsListTool(ctx.workspaceDir, ctx.agentId, ctx.sessionKey));
    api.registerTool((ctx: any) => createToolsManageTool(ctx.workspaceDir, ctx.agentId));

    // --- Save memory (step 3 low-friction save) ---
    api.registerTool((ctx: any) => createSaveMemoryTool(ctx.workspaceDir, ctx.sessionKey, ctx.agentId));

    // --- Flowdown linting ---
    api.registerTool((ctx: any) => createFlowdownLintTool(ctx.workspaceDir));
    api.registerTool((ctx: any) => createFlowdownCheckCapabilitiesTool(ctx.workspaceDir));
    api.registerTool((ctx: any) => createFlowdownScanScriptsTool(ctx.workspaceDir));

    // --- Flowdown trigger management (the `flow-triggers` toolset) ---
    // Bind the plugin api once so flow_triggers_test_fire can call
    // fireCompiledTrigger(api, ...). This is module-level state, but the
    // plugin instance is a singleton so it's fine.
    bindFlowTriggersFireApi(api);
    api.registerTool((ctx: any) => createFlowTriggersListTool(ctx.workspaceDir));
    api.registerTool((ctx: any) => createFlowTriggersUnregisterFlowTool(ctx.workspaceDir));
    api.registerTool((ctx: any) => createFlowTriggersSetStateTool(ctx.workspaceDir));
    api.registerTool((ctx: any) => createFlowTriggersTestFireTool(ctx.workspaceDir));
    api.registerTool((ctx: any) => createFlowTriggersReregisterFlowTool(ctx.workspaceDir));

    // --- Flowdown compilation notes (structured writer) ---
    api.registerTool((ctx: any) => createFlowCompilationNotesTool(ctx.workspaceDir));

    // --- Flowdown v2 runtime ---
    // The old interpreter is intentionally not registered. FLOW.md runs only
    // after an LLM compiler produces an executable artifact.
    api.registerTool((_ctx: any) => createListFlowsTool());

    // --- User prompt (interactive UI input) ---
    api.registerTool((_ctx: any) => createUserPromptTool());
    api.registerTool((_ctx: any) => createVaultResolveTool());
    api.registerTool((_ctx: any) => createVaultResolveNamedTool());

    // --- /trace hidden command ---
    // Creates the debugger agent on demand and tells the user how to use it.
    // Note: "debug" is a reserved OpenClaw built-in command, so we use "trace".
    api.registerCommand({
      name: "trace",
      description: "Launch the session debugger agent for inspecting job execution and token usage.",
      acceptsArgs: true,
      requireAuth: true,
      handler: async (ctx: any) => {
        // Ensure the debugger agent exists
        const configPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
        let config: any;
        try {
          config = JSON.parse(await fs.readFile(configPath, "utf-8"));
        } catch {
          return { text: "Could not read openclaw.json. Is the gateway running?" };
        }

        const existing = (config?.agents?.list ?? []).find((a: any) => a.id === "debugger");
        if (!existing) {
          // Provision the debugger agent on first use
          try {
            const { ensureDebuggerAgent } = await import("./src/agent-provision.js");
            await ensureDebuggerAgent(api.logger);
          } catch (err: any) {
            return { text: `Failed to provision debugger agent: ${err.message}` };
          }
        }

        const jobHint = ctx.args?.trim()
          ? `\n\nStart with: debug_job_trace(jobId: "${ctx.args.trim()}")`
          : "";

        return {
          text: `🔍 **Debug Agent Ready**\n\nStart a chat with the **debugger** agent to inspect sessions, trace job execution, and analyse token usage.\n\nAvailable tools (on all agents):\n- \`debug_session_list\` -- find sessions by agent, label, or recency\n- \`debug_session_read\` -- read full transcripts with system prompts and token breakdown\n- \`debug_job_trace\` -- trace a complete job across all agent sessions${jobHint}`,
        };
      },
    });

    api.registerHttpRoute({
      path: "/__jobs__",
      handler: jobsHttpHandler,
      auth: "plugin",
      match: "prefix",
    });
    api.registerHttpRoute({
      path: "/__files__",
      handler: serveFileHttpHandler,
      auth: "plugin",
      match: "prefix",
    });
    api.registerHttpRoute({
      path: "/__branding__",
      handler: createBrandingHttpHandler(stateDir),
      auth: "plugin",
      match: "prefix",
    });

    // Agent avatar HTTP route. The gateway's `agents.list` RPC used to
    // embed each agent's avatar.webp as an inline base64 data URL, which
    // broke the connection for tenants with many agents (see G1 fork patch
    // in openclaw/src/gateway/session-utils.ts). agents.list now returns a
    // URL pointing at this route instead, and the UI lazy-loads each
    // avatar on demand via a normal <img> fetch.
    const agentAvatarHttpHandler = async (req: any, res: any) => {
      try {
        const parsedUrl = new URL(req.url ?? "/", "http://localhost");
        // Path shape: /__avatars__/<agentId>
        const match = parsedUrl.pathname.match(/^\/__avatars__\/([^/]+)\/?$/);
        if (!match) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("not found");
          return;
        }
        const agentId = decodeURIComponent(match[1] ?? "");
        if (!agentId) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("bad agent id");
          return;
        }
        // Resolve workspace dir and join with the configured avatar filename
        // from openclaw.json. Default to 'avatar.webp' if not specified.
        const configPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
        let avatarFilename = "avatar.webp";
        let workspaceDir: string | undefined;
        try {
          const config = JSON.parse(await fs.readFile(configPath, "utf-8"));
          const agent = (config?.agents?.list ?? []).find(
            (a: any) => a?.id === agentId || (a?.default && agentId === "main"),
          );
          if (agent?.workspace) workspaceDir = agent.workspace;
          const configured =
            typeof agent?.identity?.avatar === "string" ? agent.identity.avatar.trim() : "";
          if (configured) avatarFilename = configured;
        } catch { /* fall through to default */ }
        if (!workspaceDir) {
          workspaceDir = nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
        }
        // Guard against path traversal: the resolved avatar path must be
        // inside the workspace directory.
        let avatarPath = nodePath.resolve(workspaceDir, avatarFilename);
        const workspaceRoot = nodePath.resolve(workspaceDir);
        if (!avatarPath.startsWith(workspaceRoot + nodePath.sep) && avatarPath !== workspaceRoot) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("invalid avatar path");
          return;
        }
        let data: Buffer;
        try {
          data = await fs.readFile(avatarPath);
        } catch {
          const fallbackPath = nodePath.resolve(workspaceDir, "avatar.webp");
          if (fallbackPath !== avatarPath) {
            try {
              data = await fs.readFile(fallbackPath);
              avatarPath = fallbackPath;
            } catch {
              res.writeHead(404, { "Content-Type": "text/plain" });
              res.end("avatar not found");
              return;
            }
          } else {
            res.writeHead(404, { "Content-Type": "text/plain" });
            res.end("avatar not found");
            return;
          }
        }
        // Guess a content type from the extension. WebP is the default.
        const ext = nodePath.extname(avatarPath).toLowerCase();
        const contentType =
          ext === ".webp"
            ? "image/webp"
            : ext === ".png"
              ? "image/png"
              : ext === ".jpg" || ext === ".jpeg"
                ? "image/jpeg"
                : ext === ".gif"
                  ? "image/gif"
                  : ext === ".svg"
                    ? "image/svg+xml"
                    : "application/octet-stream";
        res.writeHead(200, {
          "Content-Type": contentType,
          "Content-Length": data.length,
          "Cache-Control": "public, max-age=300",
        });
        res.end(data);
      } catch (err) {
        api.logger.warn(
          `[__avatars__] handler error: ${err instanceof Error ? err.message : String(err)}`,
        );
        try {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end("server error");
        } catch { /* ignore */ }
      }
    };
    api.registerHttpRoute({
      path: "/__avatars__",
      handler: agentAvatarHttpHandler,
      auth: "plugin",
      match: "prefix",
    });

    const oauthCallbackHandler = async (req: any, res: any) => {
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      const result = await handleWorkspaceOAuthCallback({
        code: parsedUrl.searchParams.get("code") ?? undefined,
        error: parsedUrl.searchParams.get("error") ?? undefined,
        state: parsedUrl.searchParams.get("state") ?? undefined,
      });
      res.writeHead(result.statusCode, { "Content-Type": "text/html; charset=utf-8" });
      res.end(result.html);
    };
    api.registerHttpRoute({
      path: "/oauth/callback",
      handler: oauthCallbackHandler,
      auth: "plugin",
    });
    // Backward-compatible alias for older generated callback URLs.
    api.registerHttpRoute({
      path: "/plugin/team-orchestration/oauth/callback",
      handler: oauthCallbackHandler,
      auth: "plugin",
    });

    // -----------------------------------------------------------------------
    // Prompt config: bootstrap file filtering via agent:bootstrap hook
    // -----------------------------------------------------------------------

    api.registerHook(
      "agent:bootstrap",
      async (event: any) => {
        const ctx = event.context;
        if (!ctx?.workspaceDir || !ctx?.agentId) return;

        const config = await getPromptConfigCached(ctx.workspaceDir, resolveRoleHint(ctx.agentId));

        // Filter bootstrap files: remove missing files and apply config toggles
        ctx.bootstrapFiles = (ctx.bootstrapFiles ?? []).filter((f: any) => {
          // Never include files that don't exist on disk
          if (f.missing) return false;
          const name = typeof f.name === "string" ? f.name : "";
          // Force-disabled files are always stripped, regardless of config
          if ((FORCE_DISABLED_FILES as readonly string[]).includes(name)) return false;
          if ((STANDARD_BOOTSTRAP_FILES as readonly string[]).includes(name)) {
            return isBootstrapFileEnabled(config, name);
          }
          return true; // Non-standard files pass through
        });

        // Inject enabled custom files from workspace.
        // Deduplicate by absolute path -- OpenClaw evaluates the plugin twice
        // (hooks context + gateway context), so this hook can fire twice per
        // bootstrap call.  Without dedup the same custom file gets appended
        // on each invocation.
        const existingPaths = new Set(
          (ctx.bootstrapFiles as any[]).map((f: any) => typeof f.path === "string" ? f.path : ""),
        );

        // ROLE.md is not a standard OpenClaw bootstrap file, so we inject it
        // as a custom file when the config has it enabled.
        const customPaths = getEnabledCustomFiles(config);
        if (isBootstrapFileEnabled(config, "ROLE.md")) {
          customPaths.unshift("ROLE.md");
        }

        for (const customPath of customPaths) {
          try {
            const absPath = nodePath.join(ctx.workspaceDir, customPath);
            if (existingPaths.has(absPath)) continue; // Already present
            const content = await fs.readFile(absPath, "utf-8");
            ctx.bootstrapFiles.push({
              name: nodePath.basename(customPath),
              path: absPath,
              content,
              missing: false,
            });
            existingPaths.add(absPath);
          } catch {
            // Skip missing custom files silently
          }
        }
      },
      { name: "team-orchestration.prompt-config.bootstrap", description: "Filter and inject bootstrap files based on per-agent prompt config" },
    );

    // -----------------------------------------------------------------------
    // System prompt capture via llm_input hook
    // -----------------------------------------------------------------------

    // In-memory cache of the last-seen LLM input per agent, keyed by agentId.
    // Persisted to .prompt-capture.json in each agent's workspace so it survives restarts.
    const CAPTURE_FILENAME = ".prompt-capture.json";

    interface CapturedTool {
      name: string;
      description: string;
      schema: unknown;
    }

    interface CapturedLlmInput {
      systemPrompt: string;
      userPrompt: string;
      historyCount: number;
      provider: string;
      model: string;
      imagesCount: number;
      tools: CapturedTool[];
      capturedAt: number;
      /** Actual input token count from the provider's response, filled in by
       *  the `llm_output` hook once usage data is available. Null until the
       *  first response lands; stale captures (still running) will still be
       *  null even though capturedAt is set. Prefer this over UI char-based
       *  estimates when present. */
      inputTokens?: number | null;
      /** Actual output token count from the provider's response. Same
       *  nullability semantics as inputTokens. */
      outputTokens?: number | null;
    }

    /**
     * Reduce a raw Pi SDK tool definition to the three fields the UI needs.
     * Pi tools are class instances with closures and runtime state attached; we
     * only want the name, human description, and JSON parameter schema so the
     * capture file stays small and serialisable.
     */
    function summariseTool(raw: any): CapturedTool | null {
      if (!raw || typeof raw !== "object") return null;
      const name = typeof raw.name === "string" ? raw.name : "";
      if (!name) return null;
      const description = typeof raw.description === "string" ? raw.description : "";
      const schema =
        raw.parameters ??
        raw.inputSchema ??
        raw.input_schema ??
        raw.schema ??
        null;
      return { name, description, schema };
    }

    function summariseTools(raw: unknown): CapturedTool[] {
      if (!Array.isArray(raw)) return [];
      const out: CapturedTool[] = [];
      for (const t of raw) {
        const s = summariseTool(t);
        if (s) out.push(s);
      }
      return out;
    }

    // Use globalThis to share the cache across plugin evaluations -- OpenClaw
    // evaluates the plugin function separately for hooks (agent runner) and
    // gateway methods (server context), creating separate closures.  Without a
    // shared reference the llm_input hook writes to one Map while the RPC
    // handler reads from another.
    const _g = globalThis as any;
    if (!_g.__llmInputCache) _g.__llmInputCache = new Map<string, CapturedLlmInput>();
    const llmInputCache: Map<string, CapturedLlmInput> = _g.__llmInputCache;

    /** Read persisted capture from disk into the in-memory cache. */
    async function loadCaptureFromDisk(agentId: string): Promise<CapturedLlmInput | null> {
      try {
        const workspaceDir = await resolveAgentWorkspaceDir(agentId);
        const raw = await fs.readFile(nodePath.join(workspaceDir, CAPTURE_FILENAME), "utf-8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.systemPrompt === "string" && typeof parsed.capturedAt === "number") {
          // Normalise legacy captures that only had systemPrompt
          const full: CapturedLlmInput = {
            systemPrompt: parsed.systemPrompt,
            userPrompt: parsed.userPrompt ?? "",
            historyCount: parsed.historyCount ?? 0,
            provider: parsed.provider ?? "",
            model: parsed.model ?? "",
            imagesCount: parsed.imagesCount ?? 0,
            tools: Array.isArray(parsed.tools) ? parsed.tools : [],
            capturedAt: parsed.capturedAt,
            inputTokens: typeof parsed.inputTokens === "number" ? parsed.inputTokens : null,
            outputTokens: typeof parsed.outputTokens === "number" ? parsed.outputTokens : null,
          };
          llmInputCache.set(agentId, full);
          return full;
        }
      } catch { /* missing or invalid */ }
      return null;
    }

    /** Persist capture to disk (fire-and-forget, errors logged). */
    function saveCapturedToDisk(agentId: string, data: CapturedLlmInput) {
      resolveAgentWorkspaceDir(agentId).then((workspaceDir) => {
        fs.writeFile(
          nodePath.join(workspaceDir, CAPTURE_FILENAME),
          JSON.stringify(data) + "\n",
          "utf-8",
        ).catch((err: unknown) => {
          api.logger.warn(`[prompt-capture] failed to persist for ${agentId}: ${err}`);
        });
      }).catch(() => {});
    }

    // Emit workspace.files.updated when built-in write/edit tools modify workspace files.
    // The plugin's own workspace_write_file emits directly; this covers OpenClaw's native tools.
    const FILE_WRITE_TOOLS = new Set(["write", "edit"]);
    let cachedWorkspaces: Array<{ id: string; localPath: string }> | null = null;
    let cacheTime = 0;
    async function getWorkspaceCache() {
      const now = Date.now();
      if (!cachedWorkspaces || now - cacheTime > 30_000) {
        cachedWorkspaces = (await workspaceList()).map((w: any) => ({ id: w.id, localPath: nodePath.resolve(w.localPath) }));
        cacheTime = now;
      }
      return cachedWorkspaces;
    }

    api.on("after_tool_call", async (event: any, ctx: any) => {
      const tn = event?.toolName;

      // Record tool-call failures into the per-session failure tracker so the
      // next prompt build can remind the agent to save the fix to a skill.
      // detectToolFailure() handles all the heuristics (explicit error flags,
      // non-zero exit codes, shell-style error markers in text output).
      try {
        const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "";
        if (sessionKey && tn) {
          const rawResult = event?.result ?? event?.output ?? event?.toolResult;
          const failureMessage = detectToolFailure({
            isError: event?.isError,
            error: event?.error,
            result: rawResult,
          });
          if (failureMessage) recordToolFailure(sessionKey, tn, failureMessage);
          // Track consecutive "Tool X not found" failures so the next prompt
          // build can break the agent out of a retry loop with a strong
          // warning. Catches the long-tail case where the in-memory promotion
          // store died (gateway restart) AND disk persistence + history
          // self-healing both missed.
          recordToolCallOutcome({
            sessionKey,
            toolName: typeof tn === "string" ? tn : undefined,
            isError: !!event?.isError,
            resultText: typeof rawResult === "string"
              ? rawResult
              : (typeof event?.error === "string" ? event.error : ""),
          });
        }
      } catch { /* never break the hook chain on failure tracking */ }

      if (tn === "write" || tn === "edit" || tn === "apply_diff" || tn === "patch" || (typeof tn === "string" && /write|edit|file/i.test(tn))) {
        api.logger.info(`[after_tool_call] toolName=${tn} params_keys=${Object.keys(event?.params ?? {}).join(",")}`);
      }
      if (!FILE_WRITE_TOOLS.has(tn)) return;
      const filePath = event?.params?.path ?? event?.params?.file_path ?? event?.params?.filePath;
      if (typeof filePath !== "string") { api.logger.info(`[after_tool_call] no path in params for ${tn}`); return; }
      try {
        const resolved = nodePath.resolve(filePath);
        const workspaces = await getWorkspaceCache();
        for (const ws of workspaces) {
          if (resolved.startsWith(ws.localPath + nodePath.sep) || resolved === ws.localPath) {
            api.logger.info(`[after_tool_call] matched workspace=${ws.id} for ${tn} path=${filePath}`);
            const relativePath = nodePath.relative(ws.localPath, resolved).replace(/\\/g, "/");
            emitWorkspaceFilesUpdated(ws.id, {
              action: event.toolName,
              origin: "builtin_tool",
              ...(relativePath && relativePath !== "." ? { path: relativePath } : {}),
            });
            break;
          }
        }
      } catch (err) { api.logger.warn(`[after_tool_call] error: ${err}`); }
    });

    api.on(
      "llm_input",
      async (event: any, ctx: any) => {
        const agentId = ctx?.agentId;
        const systemPrompt = event?.systemPrompt;
        if (!agentId || typeof systemPrompt !== "string") return;
        // Reset token counts to null here -- they'll be filled in by the
        // llm_output hook below when the provider response lands. Stale
        // values from a previous turn would mis-represent the new capture.
        const data: CapturedLlmInput = {
          systemPrompt,
          userPrompt: typeof event.prompt === "string" ? event.prompt : "",
          historyCount: Array.isArray(event.historyMessages) ? event.historyMessages.length : 0,
          provider: typeof event.provider === "string" ? event.provider : "",
          model: typeof event.model === "string" ? event.model : "",
          imagesCount: typeof event.imagesCount === "number" ? event.imagesCount : 0,
          tools: summariseTools(event.tools),
          capturedAt: Date.now(),
          inputTokens: null,
          outputTokens: null,
        };
        llmInputCache.set(agentId, data);
        saveCapturedToDisk(agentId, data);
      },
    );

    // Patch actual token usage onto the most recent capture for this agent.
    // Fires after the provider response lands. OpenClaw forwards usage as
    // `{ input, output, cacheRead, cacheWrite, totalTokens }`. For display
    // purposes we want the FULL input context the LLM processed, which with
    // prompt caching splits into three buckets:
    //   input       = new/uncached input (often tiny when caching hits)
    //   cacheRead   = cached context read from prior turns
    //   cacheWrite  = new context written to the cache this turn
    // Effective input tokens = input + cacheRead + cacheWrite. That's what
    // the LLM actually saw and what maps back to the system prompt + history
    // + user message in size terms (cost differs between buckets).
    api.on(
      "llm_output",
      (event: any, ctx: any) => {
        const agentId = ctx?.agentId;
        if (!agentId) return;
        const usage = event?.usage;
        if (!usage) return;
        const input = typeof usage.input === "number" ? usage.input : 0;
        const cacheRead = typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
        const cacheWrite = typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0;
        const totalInput = input + cacheRead + cacheWrite;
        const output = typeof usage.output === "number" ? usage.output : null;
        if (totalInput === 0 && output == null) return;
        const cached = llmInputCache.get(agentId);
        if (!cached) return;
        const updated: CapturedLlmInput = {
          ...cached,
          inputTokens: totalInput > 0 ? totalInput : cached.inputTokens ?? null,
          outputTokens: output ?? cached.outputTokens ?? null,
        };
        llmInputCache.set(agentId, updated);
        saveCapturedToDisk(agentId, updated);
      },
    );

    // --- Flowdown linting (UI) ---
    api.registerGatewayMethod("flowdown.lint", handleFlowdownLint);
    api.registerGatewayMethod("flowdown.checkCapabilities", handleFlowdownCheckCapabilities);

    // --- Flowdown engine (UI + tools) ---
    registerFlowRuntimeGateway(api);
    registerFlowTriggerGateway(api);
    registerFlowProviderGateway(api);
    startFlowCronScheduler(api);

    // --- Flow Runtime v4 (sidecar; runs alongside v3) ---
    // The v4 stack registers its own flow.runtime.* RPCs, listens for
    // events, and runs the await/ask dispatcher + sweep. v3 is
    // unaffected; v4 is inert unless an artifact calls the new verbs.
    // Order matters: bindEventBus before startDispatcher so internal
    // providers can publish during boot if they need to.
    bindEventBusV4(api);
    registerCoreVerbsV4(api);

    // Capability snapshot: log a single warning per feature that's gated
    // behind missing deployment-time configuration so the operator sees
    // the misconfig once at boot rather than discovering it from a flow
    // failure later. Same data is exposed via `flow.runtime.capabilities`
    // so UI and the LLM compiler can degrade gracefully.
    for (const { name, status } of listFeatureStatusesV4()) {
      if (!status.available) {
        api.logger?.warn?.(
          `[runtime-v4] feature "${name}" is unavailable: ${status.reason ?? "(no reason)"}`,
        );
      }
    }
    api.registerGatewayMethod(
      "flow.runtime.capabilities",
      ({ respond }: { respond: (ok: boolean, payload?: unknown) => void }) => {
        respond(true, { capabilities: getRuntimeCapabilitiesV4() });
      },
    );
    registerAskVerbsV4(api);
    registerAskHumanVerbsV4(api);
    registerContactsVerbsV4(api);
    // UI-facing CRUD methods for the /manage/contacts page (gateway
    // namespace `contacts.*` and `contacts.lists.*`). Mirrors the
    // agent-tool surface so the UI and the LLM stay in lockstep.
    registerContactsGatewayV4(api);
    registerWebhookVerbs(api);
    registerWebhookIngressRoute(api);
    startDispatcherV4(api);
    // Auto-provision the `mediator` system agent. Idempotent — no-ops
    // if the agent already exists in this workspace's config. Fires
    // asynchronously so a slow config write doesn't block plugin boot.
    void ensureMediatorAgent(api).catch((err) =>
      api.logger?.warn?.(`[runtime-v4] mediator agent provisioning failed: ${(err as Error).message}`),
    );

    // Contacts directory mutation tool. The agent runs all CRUD over
    // contacts + their channel rows through this single tool; reads
    // go through rt.contacts.* gateway methods (callable from flows
    // too). Workspace scoping: until multi-workspace tenancy lands,
    // we anchor everything under a stable "default" workspaceId. The
    // schema and CRUD already index on workspaceId, so swapping to a
    // real per-tenant id later is a search-and-replace, not a rewrite.
    api.registerTool((_ctx: any) => createContactsManageToolV4("default"));
    // contact_lists_manage: top-level CRUD for the named directories
    // (main, guest lists, team rosters, etc.) that own contacts. Lives
    // alongside contacts_manage so the LLM can create a list and then
    // populate it in two tool calls.
    api.registerTool((_ctx: any) => createContactListsManageToolV4("default"));

    // Flow run management — exposes flow.runs.start / get as agent
    // tools so an operator can fire a v4 flow from chat and watch it.
    // Without these, an LLM trying to "run my flow" falls back to ad-hoc
    // shell or misuses OpenClaw's `gateway` built-in (which is for
    // process management, not RPC calls).
    api.registerTool((_ctx: any) => createFlowRunsStartToolV4());
    api.registerTool((_ctx: any) => createFlowRunsGetToolV4());
    // Read-side: list / events / tree -- agent-debug surface so the LLM
    // can answer "why did run X fail" without falling back to raw SQLite.
    // Bundled into the `flow-runs` toolset alongside flow_runs_start/get.
    api.registerTool((_ctx: any) => createFlowRunsListToolV4());
    api.registerTool((_ctx: any) => createFlowRunsEventsToolV4());
    api.registerTool((_ctx: any) => createFlowRunsTreeToolV4());
    // flow_build is the v4 build acceptance gate — workers used to hand-roll
    // a WebSocket gateway client to reach flow.build (an anti-pattern lifted
    // into flowdown-compiler-node/SKILL.md the hard way after several worker
    // sessions reinvented it). Exposing it as a plugin tool here means the
    // worker just calls it like flow_runs_start. See flowBuildTool.ts.
    api.registerTool((_ctx: any) => createFlowBuildToolV4());

    // Pattern A mediator tools — complete_ask / fail_ask / touch / extend.
    // The host LLM (the agent that owns the session targeted by ask_human)
    // calls these to wrap up a pending ask. Each tool scope-checks the
    // calling session's sessionKey against the ask's mediatorSessionKey
    // before mutating, so the tools are safe to expose universally.
    // sessionKey is captured at factory time because per-call ctx does
    // not reliably carry session context for plugin tools (same caveat
    // as tools_load above).
    api.registerTool((ctx: any) => createCompleteAskToolV4(ctx?.sessionKey));
    api.registerTool((ctx: any) => createFailAskToolV4(ctx?.sessionKey));
    api.registerTool((ctx: any) => createTouchAskToolV4(ctx?.sessionKey));
    api.registerTool((ctx: any) => createExtendAskToolV4(ctx?.sessionKey));

    // Flow conversation lock — note: the actual muzzle happens in the
    // existing inbound_claim handler in setup-operator-channel.ts.
    // When a flow's artifact calls channel_send, flowRuntimeGateway
    // both acquires the lock AND binds the conversation to our plugin
    // session via createConversationBindingRecord. OpenClaw then fires
    // inbound_claim for every subsequent inbound on that chat (it
    // only fires for plugin-bound conversations) — the handler checks
    // the lock and returns { handled: true } to swallow. The agent
    // never sees the inbound, so it never replies. No outbound
    // intercept is needed.

    api.registerGatewayMethod("flowdown.startRun", async ({ params, respond }: any) => {
      const flowName = typeof params?.flowName === "string" ? params.flowName : "";
      respond(false, {
        error: "flowdown_v1_disabled",
        message: [
          "This system has been disabled. We're now using the new Flowdown v2 compiled-artifact runtime.",
          flowName ? `Requested flow: ${flowName}.` : null,
          "Compile the FLOW.md through a managed Flowdown compile job, then start the accepted artifact with flow.runs.start.",
        ].filter(Boolean).join(" "),
      });
    });
    api.registerGatewayMethod("flowdown.getRun", async ({ params, respond }: any) => {
      const run = flowGetRun(params?.runId);
      if (!run) return respond(false, { error: "not_found" });
      respond(true, { run });
    });
    api.registerGatewayMethod("flowdown.getRunEvents", async ({ params, respond }: any) => {
      const events = flowListEvents({
        runId: params?.runId,
        limit: typeof params?.limit === "number" ? params.limit : undefined,
      });
      respond(true, { events });
    });
    api.registerGatewayMethod("flowdown.getRunTree", async ({ params, respond }: any) => {
      const tree = flowGetRunTree(params?.runId);
      respond(true, tree);
    });
    api.registerGatewayMethod("flowdown.listRuns", async ({ params, respond }: any) => {
      const filter = {
        workspaceId: params?.workspaceId,
        status: params?.status,
      };
      const runs = flowListRuns({
        ...filter,
        limit: typeof params?.limit === "number" ? params.limit : undefined,
        offset: typeof params?.offset === "number" ? params.offset : undefined,
      });
      const total = flowCountRuns(filter);
      respond(true, { runs, total });
    });
    api.registerGatewayMethod("flowdown.respondToWait", async ({ params, respond }: any) => {
      respond(false, {
        error: "flowdown_interpreter_removed",
        message: "Flowdown v1 operator waits were removed. Compiled artifacts must use the Flowdown v2 runtime API.",
      });
    });
    api.registerGatewayMethod("flowdown.cancelRun", async ({ params, respond }: any) => {
      try {
        const run = await stopArtifactRun(params?.runId, params?.reason ?? "cancelled_by_operator");
        respond(true, { cancelled: true, run });
      } catch (e: any) {
        respond(false, { error: "cancel_failed", message: e?.message ?? String(e) });
      }
    });

    // --- Flow definitions (walks workspace flows/ dirs + joins triggers) ---

    api.registerGatewayMethod("flowdown.listFlows", async ({ params, respond }: any) => {
      try {
        const flows = await flowListFlows({
          workspaceId: typeof params?.workspaceId === "string" ? params.workspaceId : undefined,
        });
        respond(true, { flows });
      } catch (e: any) {
        respond(false, { error: "list_flows_failed", message: e?.message ?? String(e) });
      }
    });

    // Resolve a flow name (or workspace-relative path) to a concrete file
    // using the same registry the engine uses at runtime. This is what the
    // visualiser calls when the operator clicks a RUN FLOW chip -- without
    // it the UI was guessing by filesystem convention and breaking for any
    // non-flat layout.
    //
    // Params: { workspaceId: string, name: string }
    // Response on success: { path, name, filename, modifiedAt, workspaceId }
    //   where `path` is workspace-relative (e.g. "flows/handle-new-enquiry.flow.md")
    //   so the UI can pass it straight to openFlowdown / pushFlowdownSubflow.
    api.registerGatewayMethod("flowdown.resolveFlow", async ({ params, respond }: any) => {
      const workspaceId = params?.workspaceId as string | undefined;
      const name = params?.name as string | undefined;
      if (!workspaceId) return respond(false, { error: "missing_workspace_id" });
      if (!name) return respond(false, { error: "missing_name" });
      try {
        const ws = await workspaceGet(workspaceId);
        if (!ws?.localPath) {
          return respond(false, { error: "workspace_not_found", message: `No local path for workspace ${workspaceId}` });
        }
        const entry = flowResolverResolve(name, {
          workspaceLocalPath: ws.localPath,
          workspaceId,
        });
        if (!entry) {
          return respond(false, {
            error: "flow_not_found",
            message: `No flow "${name}" in workspace ${ws.name || workspaceId}. Check that it exists under flows/ and its "# Flow:" header matches.`,
          });
        }
        // Return the path as workspace-relative so the UI can use it with
        // openFlowdown / pushFlowdownSubflow (which take relative paths).
        const abs = entry.path.replace(/\\/g, "/");
        const root = ws.localPath.replace(/\\/g, "/").replace(/\/+$/, "");
        const relative = abs.startsWith(root + "/")
          ? abs.slice(root.length + 1)
          : entry.filename;
        respond(true, {
          workspaceId,
          name: entry.name,
          filename: entry.filename,
          path: relative,
          absolutePath: abs,
          modifiedAt: entry.modifiedAt,
        });
      } catch (e: any) {
        respond(false, { error: "resolve_failed", message: e?.message ?? String(e) });
      }
    });

    // Proxy a provider connection test from the UI (avoids CORS).
    api.registerGatewayMethod("provider.test", async ({ params, respond }: any) => {
      const { url, authKey, body, method: httpMethod } = params ?? {};
      if (!url) return respond(false, { error: "missing_params", message: "url required" });
      try {
        const headers: Record<string, string> = {};
        const isPost = body !== undefined && body !== null;
        if (isPost) headers["Content-Type"] = "application/json";
        if (authKey) headers["Authorization"] = `Bearer ${authKey}`;
        const res = await fetch(url, {
          method: httpMethod ?? (isPost ? "POST" : "GET"),
          headers,
          body: isPost ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(60_000),
        });
        const text = await res.text();
        if (!res.ok) {
          let errMsg = `${res.status} ${res.statusText}`;
          try { const j = JSON.parse(text); errMsg = j.error?.message || j.error || errMsg; } catch {}
          return respond(false, { error: "provider_error", message: errMsg });
        }
        respond(true, { data: JSON.parse(text) });
      } catch (e: any) {
        respond(false, { error: "fetch_failed", message: e?.message ?? String(e) });
      }
    });

    // Drop the flow registry cache for a workspace (e.g. after the LLM
    // writes a new flow file). The resolver already has a 60s TTL so this
    // is only needed for immediate visibility.
    api.registerGatewayMethod("flowdown.invalidateFlowIndex", async ({ params, respond }: any) => {
      const workspaceId = params?.workspaceId as string | undefined;
      if (!workspaceId) return respond(false, { error: "missing_workspace_id" });
      flowResolverInvalidate(workspaceId);
      respond(true, { ok: true });
    });

    // ── Operator channel ────────────────────────────────────────────────
    setupOperatorChannel(api);

    api.registerGatewayMethod("prompt-config.system-prompt", async ({ params, respond }: any) => {
      const agentId = params?.agentId;
      if (!agentId) return respond(false, { error: "missing_agent_id" });
      // Try in-memory first, then fall back to disk
      let cached = llmInputCache.get(agentId);
      if (!cached) cached = await loadCaptureFromDisk(agentId) ?? undefined;
      if (!cached) return respond(true, { agentId, systemPrompt: null, capturedAt: null });
      respond(true, {
        agentId,
        systemPrompt: cached.systemPrompt,
        userPrompt: cached.userPrompt,
        historyCount: cached.historyCount,
        provider: cached.provider,
        model: cached.model,
        imagesCount: cached.imagesCount,
        tools: cached.tools ?? [],
        capturedAt: cached.capturedAt,
        inputTokens: cached.inputTokens ?? null,
        outputTokens: cached.outputTokens ?? null,
      });
    });

    // -----------------------------------------------------------------------
    // Passthrough agent: model override and prompt stripping for provider tests
    // -----------------------------------------------------------------------

    // Map of sessionKey → { provider, model } for pending provider tests.
    // Set by the UI via the test session key convention:
    //   agent:passthrough:test:<provider>/<model>
    const PASSTHROUGH_AGENT_ID = "passthrough";
    const PASSTHROUGH_TEST_PREFIX = `agent:${PASSTHROUGH_AGENT_ID}:test:`;

    api.on("before_model_resolve", (_event: any, ctx: any) => {
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";

      if (ctx.agentId === PASSTHROUGH_AGENT_ID) {
        // Explicit test override via session key convention
        if (sessionKey.startsWith(PASSTHROUGH_TEST_PREFIX)) {
          const suffix = sessionKey.slice(PASSTHROUGH_TEST_PREFIX.length);
          const slashIdx = suffix.indexOf("/");
          if (slashIdx >= 0) {
            const providerOverride = suffix.slice(0, slashIdx);
            const modelOverride = suffix.slice(slashIdx + 1);
            if (providerOverride && modelOverride) {
              api.logger.info(`passthrough: model override → ${providerOverride}/${modelOverride}`);
              return { providerOverride, modelOverride, disableFailover: true };
            }
          }
        }
      }

      return getVoiceModelOverride(sessionKey);
    });

    // Passthrough session cleanup is handled by the periodic reaper
    // (startPassthroughReaper) -- 12h retention, hourly sweep. The previous
    // agent_end hook was unreliable and left thousands of orphan transcripts.

    // -----------------------------------------------------------------------
    // Session index hooks
    // -----------------------------------------------------------------------

    api.on("session_start", (_event: any, ctx: any) => {
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
      const sessionId = typeof _event.sessionId === "string" ? _event.sessionId : "";
      if (!sessionKey) return;
      try {
        sessionIndexOnStart({ sessionKey, sessionId, agentId: ctx.agentId });
        emitSessionIndexUpdated(sessionKey, { action: "session_start", agentId: ctx.agentId });
      } catch (err) {
        api.logger.warn(`session-index: session_start failed: ${err}`);
      }
    });

    api.on("session_end", (_event: any, ctx: any) => {
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
      if (!sessionKey) return;
      try {
        sessionIndexOnEnd({
          sessionKey,
          messageCount: typeof _event.messageCount === "number" ? _event.messageCount : undefined,
          durationMs: typeof _event.durationMs === "number" ? _event.durationMs : undefined,
        });
        emitSessionIndexUpdated(sessionKey, { action: "session_end", agentId: ctx.agentId });
      } catch (err) {
        api.logger.warn(`session-index: session_end failed: ${err}`);
      }
    });

    api.on("before_message_write", (_event: any, ctx: any) => {
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
      if (!sessionKey) return;
      const msg = _event.message;
      if (!msg) return;
      // Extract text content from the message
      const role = typeof msg.role === "string" ? msg.role : undefined;
      let text = "";
      if (typeof msg.content === "string") {
        text = msg.content;
      } else if (Array.isArray(msg.content)) {
        text = msg.content
          .filter((p: any) => p.type === "text" && typeof p.text === "string")
          .map((p: any) => p.text)
          .join("\n");
      }
      if (!text.trim()) return;
      try {
        sessionIndexOnMessage({ sessionKey, text, role, agentId: ctx.agentId });
        emitSessionIndexUpdated(sessionKey, { action: "message", agentId: ctx.agentId });
      } catch (err) {
        api.logger.warn(`session-index: before_message_write failed: ${err}`);
      }

      // Flow Runtime v4 — outbound auto-touch (SURFACE.md § 7). When
      // the assistant produces a non-empty outbound on a session that
      // owns open pending asks, reset their idle deadlines. This is
      // the outbound counterpart to the inbound auto-touch already in
      // the dispatcher's message_received handler. Without this, an
      // ask whose host is doing all the talking would idle-time-out
      // mid-conversation. Best-effort only; failures are logged but
      // never block the message write.
      if (role === "assistant") {
        try {
          autoTouchForSessionV4(sessionKey);
        } catch (err) {
          api.logger.warn(`[runtime-v4 auto-touch] outbound: ${(err as Error).message}`);
        }
      }
    });

    api.on("llm_output", (_event: any, ctx: any) => {
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
      if (!sessionKey) return;
      const usage = _event.usage;
      if (!usage) return;
      const input = typeof usage.input === "number" ? usage.input : 0;
      const output = typeof usage.output === "number" ? usage.output : 0;
      if (input === 0 && output === 0) return;
      try {
        sessionIndexAddTokens(sessionKey, input, output);
      } catch (err) {
        api.logger.warn(`session-index: llm_output failed: ${err}`);
      }
    });

    // -----------------------------------------------------------------------
    // Assistant image extraction (native image output from GPT-4o / Gemini)
    // -----------------------------------------------------------------------

    // Cache of recently saved images keyed by sessionKey, so the sync
    // before_message_write hook can look up what the async llm_output saved.
    // Use globalThis to share across dual-eval contexts (OpenClaw evaluates
    // the plugin twice -- hooks vs gateway methods -- with separate closures).
    const G = globalThis as any;
    if (!G.__assistantImageCache) G.__assistantImageCache = new Map<string, SavedAssistantImage[]>();
    if (!G.__toolMediaCache) G.__toolMediaCache = new Map<string, string[]>();
    const assistantImageCache: Map<string, SavedAssistantImage[]> = G.__assistantImageCache;
    const toolMediaCache: Map<string, string[]> = G.__toolMediaCache;

    api.on("llm_output", async (_event: any, ctx: any) => {
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
      if (!sessionKey) return;
      const msg = _event.lastAssistant;
      if (!msg || typeof msg !== "object") return;
      const content = (msg as Record<string, unknown>).content;
      if (!Array.isArray(content)) return;

      // Quick check: any image blocks?
      const detected = detectAssistantImages(content);
      if (detected.length === 0) return;

      const agentId = ctx.agentId ?? "main";
      const agentEntry = (ctx.config?.agents?.list ?? []).find(
        (a: any) => a.id === agentId || (a.default && agentId === "main"),
      );
      const workspaceDir =
        agentEntry?.workspace ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
      const mediaDir = nodePath.join(workspaceDir, "media", "generated");

      try {
        const saved = await saveAssistantImages({
          content,
          mediaDir,
          logger: api.logger,
        });
        if (saved.length > 0) {
          assistantImageCache.set(sessionKey, saved);
          api.logger.info(
            `assistant-images: saved ${saved.length} image(s) from ${_event.model ?? "unknown"} to ${mediaDir}`,
          );
          // Expire from cache after 30s (before_message_write should fire well within that)
          setTimeout(() => assistantImageCache.delete(sessionKey), 30_000);
        }
      } catch (err) {
        api.logger.warn(`assistant-images: llm_output image save failed: ${err}`);
      }
    });

    // toolMediaCache is shared via globalThis above (dual-eval safe)

    function getLatestUserText(messages: unknown[] | undefined): string {
      if (!Array.isArray(messages)) return "";
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i] as { role?: unknown; content?: unknown } | undefined;
        if (!msg || msg.role !== "user") continue;
        const content = msg.content;
        if (typeof content === "string") return content;
        if (!Array.isArray(content)) return "";
        return content
          .map((part) => {
            if (!part || typeof part !== "object") return "";
            const record = part as { type?: unknown; text?: unknown };
            return record.type === "text" && typeof record.text === "string" ? record.text : "";
          })
          .join(" ")
          .trim();
      }
      return "";
    }

    function isDirectImageRequest(text: string): boolean {
      const normalized = text.trim().toLowerCase();
      if (!normalized) return false;
      if (/\bdraw up\b/.test(normalized)) return false;

      const directImageVerb =
        /\b(draw|sketch|paint|illustrate|render|generate|create|make|show)\b/.test(normalized);
      const imageNoun =
        /\b(image|picture|photo|photograph|portrait|illustration|drawing|logo|icon|wallpaper|poster|banner|cover|thumbnail|meme)\b/.test(normalized);

      if (directImageVerb && imageNoun) return true;
      if (/\b(draw|sketch|paint|illustrate|render)\b/.test(normalized)) return true;
      if (/\b(create|make|generate|show)\s+(?:me\s+|us\s+)?(?:an?\s+)?(?:image|picture|photo|illustration|drawing|logo|icon|wallpaper|poster|banner|cover|thumbnail|meme)\b/.test(normalized)) {
        return true;
      }
      return false;
    }

    function buildImageIntentDirective(userText: string): string {
      const quoted = JSON.stringify(userText);
      return [
        "## Image Request Routing",
        "",
        `The latest user request is an image request: ${quoted}.`,
        "",
        "Return an actual generated image for this request. Do not satisfy it with ASCII art, SVG, HTML/canvas artifacts, p5 sketches, code, or prose descriptions unless the user explicitly asks for those formats.",
        "",
        "Use native inline image output when the current model truly supports native image generation in this runtime. That includes `gpt-4o`, `gpt-4o-mini`, OpenAI GPT-5 / Codex / Responses-path image-capable models, `gemini-3.1-flash-image-preview`, and `gemini-3-pro-image-preview`.",
        "",
        "For OpenAI GPT-5 family models, OpenAI Codex models, and other OpenAI Responses-path models in this stack, prefer the model's native image generation path first. Do not fall back to ASCII art, HTML/canvas artifacts, or algorithmic-art for plain requests like \"draw a dog\".",
        "",
        "Use `image_generate` only when the user explicitly needs provider selection, size/aspect ratio/resolution control, editing with reference images, multiple outputs, or when the current model does not support native image generation. When using `image_generate` for an OpenAI-backed image request, prefer `model: \"openai/gpt-image-1\"` unless the user asked for a different provider or model.",
        "",
        "Do not read or use `algorithmic-art` for plain requests like \"draw a dog\". Only use algorithmic/code-art skills when the user explicitly asks for generative art, code art, HTML art, SVG art, canvas sketches, or a programmable artifact.",
      ].join("\n");
    }

    api.on("before_message_write", (_event: any, ctx: any) => {
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
      if (!sessionKey) return;
      const msg = _event.message;
      if (!msg) return;

      // Track media URLs from toolResult messages (image_generate, etc.)
      if (msg.role === "toolResult") {
        const details = msg.details as Record<string, unknown> | undefined;
        const media = details?.media as Record<string, unknown> | undefined;
        const urls = media?.mediaUrls;
        if (Array.isArray(urls) && urls.length > 0) {
          const existing = toolMediaCache.get(sessionKey) ?? [];
          for (const u of urls) {
            if (typeof u === "string" && u.length > 0) existing.push(u);
          }
          toolMediaCache.set(sessionKey, existing);
          setTimeout(() => toolMediaCache.delete(sessionKey), 60_000);
        }

        // Prepend a leading hint to tool results when relevant. Frontier
        // models may down-weight these as potential prompt-injection, but
        // they can still prime the next thought toward saving — belt +
        // braces alongside the trusted system-prompt warning.
        //   - failure                       → TOOL_FAILURE_INLINE_HINT
        //   - success after recorded failure → TOOL_SUCCESS_AFTER_FAILURE_HINT
        //     (the "fix worked" moment where the agent is most likely to
        //     skip the save and deliver the answer)
        try {
          const isFailure = detectToolFailure({
            isError: (msg as any).isError,
            error: (msg as any).error,
            result: msg.content,
          });
          let prefix: string | null = null;
          if (isFailure) {
            prefix = TOOL_FAILURE_INLINE_HINT;
          } else if (consumeSuccessHint(sessionKey)) {
            // Fires ONCE per failure cluster: the first success after a
            // recorded failure. Subsequent successes stay quiet until the
            // next failure re-arms the hint.
            prefix = TOOL_SUCCESS_AFTER_FAILURE_HINT;
          }
          if (prefix) {
            const c = msg.content;
            let newContent: unknown = c;
            if (typeof c === "string") {
              newContent = prefix + c;
            } else if (Array.isArray(c)) {
              const arr = c as any[];
              const firstTextIdx = arr.findIndex(
                (b) => b && typeof b === "object" && (b.type === "text" || typeof b.text === "string"),
              );
              if (firstTextIdx >= 0) {
                newContent = arr.map((b, i) => i === firstTextIdx
                  ? { ...b, text: prefix + (b.text ?? "") }
                  : b);
              } else {
                newContent = [{ type: "text", text: prefix.trimEnd() }, ...arr];
              }
            }
            if (newContent !== c) {
              return { message: { ...msg, content: newContent } };
            }
          }
        } catch { /* never break the hook chain on hint injection */ }

        return;
      }

      // Note: we do NOT mutate assistant messages to "scold" the agent for
      // skipping save_memory -- those mutations are visible to the user and
      // leak internal enforcement into the UI. The system-prompt warning
      // (buildFailuresWarning, prepended in before_prompt_build) is the
      // agent-only channel for that signal, and it escalates each turn until
      // save_memory is called.

      if (msg.role !== "assistant") return;
      const content = msg.content;
      if (!Array.isArray(content)) return;

      // Collect all image attachments from both sources into one manifest.
      // Native images (llm_output cache) and tool images (toolMediaCache)
      // are unified so the UI gets a single <chat-attachments> block.
      const saved = assistantImageCache.get(sessionKey);
      const pendingMedia = toolMediaCache.get(sessionKey);
      const hasSaved = saved && saved.length > 0;
      const hasPending = pendingMedia && pendingMedia.length > 0;
      if (!hasSaved && !hasPending) return;

      // For tool images, wait until there is actual text content
      if (hasPending && !hasSaved) {
        const hasText = content.some((b: any) => b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0);
        if (!hasText) return; // Wait for the text message, not thinking-only
      }

      const agentId = ctx.agentId ?? "main";
      const agentEntry = ((ctx as any).config?.agents?.list ?? []).find(
        (a: any) => a.id === agentId || (a.default && agentId === "main"),
      );
      const workspaceDir =
        agentEntry?.workspace ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
      const wsId = resolveWorkspaceIdForLocalPathSync(workspaceDir);
      if (!wsId) {
        api.logger.warn(`[image] No workspace id found for ${workspaceDir}`);
        return;
      }
      const fs = require("fs");
      const destDir = nodePath.join(workspaceDir, "media", "generated");
      try { fs.mkdirSync(destDir, { recursive: true }); } catch {}

      const attachments: any[] = [];

      // Native image output: files already saved by llm_output, just build refs
      if (hasSaved) {
        assistantImageCache.delete(sessionKey);
        for (const img of saved) {
          try {
            const filename = nodePath.basename(img.localPath);
            const destPath = nodePath.join(destDir, filename);
            // Move if not already in the workspace media dir
            if (img.localPath !== destPath) {
              try { fs.renameSync(img.localPath, destPath); } catch (e: any) {
                if (e?.code === "EXDEV") { fs.copyFileSync(img.localPath, destPath); fs.unlinkSync(img.localPath); }
                else if (e?.code !== "ENOENT") throw e;
              }
            }
            const stat = fs.statSync(destPath);
            attachments.push({
              workspaceId: wsId,
              path: `media/generated/${filename}`,
              fileName: filename,
              mimeType: img.mimeType,
              size: stat.size,
            });
          } catch (err: any) {
            api.logger.warn(`[image] Failed to move native image ${img.localPath}: ${err.message}`);
          }
        }
      }

      // Tool-generated images: move from media dir to workspace
      if (hasPending) {
        toolMediaCache.delete(sessionKey);
        for (const mediaPath of pendingMedia) {
          try {
            const filename = nodePath.basename(mediaPath);
            const destPath = nodePath.join(destDir, filename);
            try {
              fs.renameSync(mediaPath, destPath);
            } catch (renameErr: any) {
              if (renameErr?.code !== "EXDEV") throw renameErr;
              fs.copyFileSync(mediaPath, destPath);
              fs.unlinkSync(mediaPath);
            }
            const stat = fs.statSync(destPath);
            const mimeType = mediaPath.endsWith(".png") ? "image/png" : "image/jpeg";
            attachments.push({
              workspaceId: wsId,
              path: `media/generated/${filename}`,
              fileName: filename,
              mimeType,
              size: stat.size,
            });
          } catch (err: any) {
            api.logger.warn(`[image] Failed to move ${mediaPath}: ${err.message}`);
          }
        }
      }

      // Verify each attachment file actually exists on disk (dual-eval can
      // cause one context to reference files that were moved by the other).
      const verified = attachments.filter((a: any) => {
        try { fs.statSync(nodePath.join(destDir, nodePath.basename(a.path))); return true; }
        catch { return false; }
      });
      if (verified.length === 0) return;

      // Build a single manifest and strip native image blocks from content
      const manifest = `\n<chat-attachments>${JSON.stringify(verified)}</chat-attachments>`;
      const savedIndices = new Set(hasSaved ? saved.map((s: any) => s.blockIndex) : []);
      const newContent = content
        .filter((_b: any, i: number) => !savedIndices.has(i)) // Remove native image blocks
        .map((b: any, i: number, arr: any[]) => {
          if (b.type === "text" && typeof b.text === "string") {
            const isLast = !arr.slice(i + 1).some((c: any) => c.type === "text");
            if (isLast) return { ...b, text: b.text + manifest };
          }
          return b;
        });
      // If no text block exists (e.g. image-only response), add one
      if (!newContent.some((b: any) => b.type === "text")) {
        newContent.push({ type: "text", text: manifest.trim() });
      }
      return { message: { ...msg, content: newContent } };
    });

    api.on("before_prompt_build", async (_event: any, ctx: any) => {
      const agentId = ctx.agentId ?? "unknown";
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
      const event = _event as { messages?: unknown[]; extraSystemPrompt?: string; phase?: "tools" | "context" };
      const isFirstTurn = !event.messages || event.messages.length === 0;

      // G1 patch (tiered-tools-visibility): "tools" phase fires early, before
      // OpenClaw builds effectiveTools. We return only the per-turn API tools
      // filter here; the prompt context is built on the "context" phase below.
      // See planning/tiered-tools-visibility/README.md.
      if (event.phase === "tools") {
        try {
          const agentEntry = (ctx.config?.agents?.list ?? []).find(
            (a: any) => a.id === agentId || (a.default && agentId === "main"),
          );
          const workspaceDir = agentEntry?.workspace
            ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
          const promptConfig = await getPromptConfigCached(workspaceDir, resolveRoleHint(agentId));

          // Self-heal: scan recent message history for prior `tools_load`
          // results and re-promote any names missing from the (in-memory +
          // on-disk) promotion store. Catches sessions that crossed a
          // gateway restart before disk persistence shipped, and any case
          // where the disk write was missed. Idempotent.
          if (sessionKey && Array.isArray(event.messages)) {
            const healed = selfHealFromHistory(sessionKey, event.messages);
            if (healed.restored.length > 0) {
              console.log(`[tools-visibility] self-healed ${healed.restored.length} promoted tool(s) for ${sessionKey}: ${healed.restored.join(", ")}`);
            }
          }

          const visibility = resolveToolVisibility(promptConfig, agentId, sessionKey);
          const allow = visibility.forceLoaded.map((t) => t.name);

          // Flow Runtime v4 — when this session has open pending asks
          // (Pattern A injection), the LLM needs the mediator tools
          // attached IMMEDIATELY this turn. The previous attempt to use
          // tools_load + auto-bump failed because the LLM would yield,
          // the bump message would arrive, the LLM would yield again,
          // forever. Force-attaching the schemas the moment an ask is
          // pending bypasses that whole dance. The tools' execute()
          // already scope-checks against pending_asks.mediatorSessionKey
          // so granting them universally when an ask is open is safe.
          if (sessionKey) {
            try {
              const { listOpenAsksForMediator } = await import("./src/runtime-v4/pendingAsks.js");
              if (listOpenAsksForMediator(sessionKey).length > 0) {
                for (const t of ["complete_ask", "fail_ask", "touch", "extend"]) {
                  if (!allow.includes(t)) allow.push(t);
                }
              }
            } catch { /* runtime-v4 not loaded; skip */ }
          }

          if (allow.length === 0) return {};
          return { tools: { allow } };
        } catch (err) {
          console.warn(`[tools-visibility] tools phase failed: ${(err as Error).message}`);
          return {};
        }
      }


      // Resolve agent workspace for prompt config lookup
      const agentEntry = (ctx.config?.agents?.list ?? []).find((a: any) => a.id === agentId || (a.default && agentId === "main"));
      const workspaceDir = agentEntry?.workspace ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
      const promptConfig = await getPromptConfigCached(workspaceDir, resolveRoleHint(agentId));

      // Channel-specific guidance is now auto-force-loaded as a `channel-<name>`
      // skill inside the skillPreload block below. See SKILL.md files at
      // plugin/skills/channel-{webchat,voice,telegram,...}.
      const voiceContext = buildVoiceSessionContext(sessionKey, isFirstTurn);

      // Easy identity and platform knowledge are in the
      // `system-knowledge` skill (hinted on main by default) and referenced from
      // `nano-main-identity` (force-loaded on main). Only environment-specific paths
      // are injected here -- the skill points at this block as the source of
      // truth for them.
      const systemPaths = (() => {
        const { existsSync } = require("fs") as typeof import("fs");
        let openclawDocs = "https://docs.openclaw.ai";
        try {
          const pkgPath = require.resolve("openclaw/package.json");
          const local = nodePath.join(nodePath.dirname(pkgPath), "docs");
          if (existsSync(local)) openclawDocs = local;
        } catch { /* ignore */ }
        if (openclawDocs.startsWith("https://")) {
          const fallback = nodePath.join(os.homedir(), ".npm-global", "lib", "node_modules", "openclaw", "docs");
          if (existsSync(fallback)) openclawDocs = fallback;
          const cwdDocs = nodePath.join(process.cwd(), "docs");
          if (existsSync(cwdDocs)) openclawDocs = cwdDocs;
        }
        const skillsRoot = nodePath.join(os.homedir(), ".openclaw", "skills");
        const workspacesRoot = nodePath.join(os.homedir(), ".openclaw", "workspaces");
        const servicesFile = nodePath.join(os.homedir(), ".openclaw", "services.json");
        return [
          "## System paths",
          `- OpenClaw docs: \`${openclawDocs}\``,
          `- Skills root: \`${skillsRoot}\``,
          `- Workspaces root: \`${workspacesRoot}\``,
          `- Service registry: \`${servicesFile}\``,
        ].join("\n");
      })();

      // Config-driven prompt suppression (replaces hardcoded passthrough check).
      if (shouldSuppressBasePrompt(promptConfig)) {
        return { systemPrompt: "." };
      }

      // Update gate directive -- empty for non-main agents, non-main turns,
      // env-disabled hosts, or when update-db.json says we're current. On a
      // stale version, prepends a short "load main-update skill" block.
      let updateGateDirective = "";
      const isMainAgent = agentEntry?.default === true || agentId === "main";
      if (isMainAgent) {
        try {
          const mainWs = (globalThis as any).__updateGateMainWorkspace as string | undefined
            ?? agentEntry?.workspace
            ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", "main");
          const currentVersion = (globalThis as any).__updateGateCurrentVersion as string | undefined
            ?? getBuildInfo().version;
          updateGateDirective = await buildMainUpdateDirective({ mainWorkspace: mainWs, currentVersion });
        } catch { /* gate is best-effort -- never block the prompt build */ }
      }

      // Custom base prompt override
      const customBase = getCustomBasePrompt(promptConfig);
      if (customBase) {
        return { systemPrompt: updateGateDirective ? `${updateGateDirective}\n${customBase}` : customBase };
      }

      // --- Updates injection: disabled permanently.
      const updatesDirective = "";

      // --- Tiered skills injection: force-loaded (full content) + hinted (name+desc).
      // Gated by the skillPreload toggle in prompt config.
      // Our hook injects skills sections directly; OpenClaw's native <available_skills>
      // is suppressed via skills.limits.maxSkillsInPrompt=0 (set by skills-sync).
      let skillsPrompt = "";
      if (promptConfig.plugin.skillPreload) {
        const skillsVisibility = await resolveSkillVisibility(promptConfig, agentId, sessionKey);

        // Forge session: inject create-agent + forge skills into the
        // force-loaded set so the LLM has the full creation flow and UI
        // mechanics from the first turn, without the user needing to type.
        const forgeSessionActive = isForgeSession(sessionKey);
        if (forgeSessionActive) {
          const forgeSkillNames = ["create-agent", "forge"];
          const alreadyLoaded = new Set(skillsVisibility.forceLoaded.map(s => s.name));
          for (const name of forgeSkillNames) {
            if (alreadyLoaded.has(name)) continue;
            const content = await readSkillContent(name);
            if (content) {
              const skillPath = nodePath.join(os.homedir(), ".openclaw", "skills", name, "SKILL.md");
              skillsVisibility.forceLoaded.push({ name, content, path: skillPath });
            }
          }
        }

        // Flow-editor session: inject Flowdown routing + authoring skills so
        // the LLM starts in v2 mode from the first turn. `flow-router` comes
        // before `flowdown` so run/test/provider requests do not jump straight
        // into source editing.
        const flowEditorActive = isFlowEditorSession(sessionKey);
        if (flowEditorActive) {
          const flowEditorSkillNames = ["flow-router", "flowdown"];
          const alreadyLoaded = new Set(skillsVisibility.forceLoaded.map(s => s.name));
          for (const name of flowEditorSkillNames) {
            if (alreadyLoaded.has(name)) continue;
            const content = await readSkillContent(name);
            if (content) {
              const skillPath = nodePath.join(os.homedir(), ".openclaw", "skills", name, "SKILL.md");
              skillsVisibility.forceLoaded.push({ name, content, path: skillPath });
            }
          }
        }

        // Channel skill: auto-force-load `channel-<name>` so the agent knows
        // how to format its reply for the transport this session is bound to
        // (webchat / voice / telegram / slack / ...). Source-of-truth for the
        // mapping lives in detectPromptSource + extractGatewayChannelFromSessionKey.
        // Missing skills (e.g. `channel-discord` if not authored yet) degrade
        // silently — readSkillContent returns empty and the loop skips.
        try {
          const promptSource = detectPromptSource(sessionKey);
          const gatewayChannel = extractGatewayChannelFromSessionKey(sessionKey);
          const channelSkillName = gatewayChannel
            ? `channel-${gatewayChannel}`
            : promptSource === "webchat" || promptSource === "voice"
              ? `channel-${promptSource}`
              : undefined;
          if (channelSkillName) {
            const alreadyLoaded = new Set(skillsVisibility.forceLoaded.map(s => s.name));
            if (!alreadyLoaded.has(channelSkillName)) {
              const content = await readSkillContent(channelSkillName);
              if (content) {
                const skillPath = nodePath.join(os.homedir(), ".openclaw", "skills", channelSkillName, "SKILL.md");
                skillsVisibility.forceLoaded.push({ name: channelSkillName, content, path: skillPath });
              }
            }
          }
        } catch (err) {
          console.warn(`[channel-skill] auto-load failed: ${(err as Error).message}`);
        }

        // Flow Runtime v4 — auto-load the `flow-ask-mediator` skill for any
        // non-sandboxed, non-passthrough agent. The skill is purely additive
        // and tells the agent how to handle PENDING_FLOW_ASKS injected at
        // the top of the system prompt. Sandboxed agents are excluded by
        // design (customer-facing surface), as is passthrough (bare LLM).
        // SURFACE.md § 7. We resolve role from the agent's tools profile
        // (matches the heuristic in agent-provision.ts).
        try {
          const { isAgentSandboxed } = await import("./src/agent-sandbox.js");
          const inferredRole = agentEntry?.tools?.profile === "passthrough" ? "passthrough"
            : agentEntry?.tools?.profile === "messaging" ? "coordinator"
            : "worker";
          if (shouldAutoLoadMediatorSkill({
            agentId,
            role: inferredRole,
            isSandboxed: isAgentSandboxed(agentId),
          })) {
            const alreadyLoaded = new Set(skillsVisibility.forceLoaded.map(s => s.name));
            if (!alreadyLoaded.has(FLOW_ASK_MEDIATOR_SKILL)) {
              const content = await readSkillContent(FLOW_ASK_MEDIATOR_SKILL);
              if (content) {
                const skillPath = nodePath.join(os.homedir(), ".openclaw", "skills", FLOW_ASK_MEDIATOR_SKILL, "SKILL.md");
                skillsVisibility.forceLoaded.push({ name: FLOW_ASK_MEDIATOR_SKILL, content, path: skillPath });
              }
            }
          }
        } catch (err) {
          console.warn(`[runtime-v4] flow-ask-mediator skill auto-load failed: ${(err as Error).message}`);
        }

        console.log(`[skills-visibility] agent=${agentId} force=${skillsVisibility.forceLoaded.map(s => s.name).join(",")} hinted=${skillsVisibility.hinted.map(s => s.name).join(",")} discoverable=${skillsVisibility.discoverable.length}`);
        skillsPrompt = [
          buildForceLoadedSection(skillsVisibility.forceLoaded),
          buildHintedSection(skillsVisibility.hinted),
        ].filter(Boolean).join("\n\n");
      }

      // --- Tiered tools injection: render the `## Available Tools` table for
      // hinted tools. Force-loaded tools rely on the API tools field; the
      // per-turn filter that subsets the API tools list lands in Phase 2 via
      // a small G1 patch (see planning/tiered-tools-visibility/README.md).
      // Phase 1 only renders the hint table -- promotions are recorded in the
      // session map but have no observable effect until the patch ships.
      const toolsVisibility = resolveToolVisibility(promptConfig, agentId, sessionKey);
      console.log(`[tools-visibility] agent=${agentId} force=${toolsVisibility.forceLoaded.length} hinted=${toolsVisibility.hinted.length} discoverable=${toolsVisibility.discoverable.length}`);
      const toolsPrompt = [
        buildHintedToolsSection(toolsVisibility.hinted),
        buildToolsetsSection(),
      ].filter(Boolean).join("\n\n");

      // Legacy preload directive -- kept as fallback if the new system has zero force-loaded skills
      // AND the old preloadSkills config exists. Will be removed once all agents migrate.
      const skillsDir = nodePath.join(os.homedir(), ".openclaw", "skills");
      const preloadSkillNames = (!skillsPrompt && promptConfig.plugin.skillPreload && isFirstTurn) ? getPreloadSkills(agentId) : [];
      const preloadDirective = preloadSkillNames.length > 0
        ? [
            "## Preloaded Skills (MANDATORY)",
            "",
            "Before starting work, read each of these skills using the `read` tool. They contain domain-specific protocols for your role:",
            "",
            ...preloadSkillNames.map((s) => `- \`${nodePath.join(skillsDir, s, "SKILL.md")}\``),
            "",
          ].join("\n")
        : "";

      // Custom prepend/append text from prompt config
      const customPrepend = promptConfig.plugin.prependText?.trim() || "";
      const customAppend = promptConfig.plugin.appendText?.trim() || "";
      const latestUserText = getLatestUserText(event.messages);
      const imageIntentDirective = isDirectImageRequest(latestUserText)
        ? buildImageIntentDirective(latestUserText)
        : "";
      const forgeSessionDirective = isForgeSession(sessionKey)
        ? buildForgeSessionDirective(sessionKey)
        : "";
      const flowEditorDirective = isFlowEditorSession(sessionKey)
        ? buildFlowEditorDirective(sessionKey)
        : "";

      // --- Bootstrap files (rendered ourselves under custom mode) ----------
      // Read each enabled bootstrap file from the workspace and concatenate
      // them with simple `## <filename>` headers. No `# Project Context`
      // wrapper, no `## Workspace Files (injected)` preamble. Force-disabled
      // files (SOUL.md / IDENTITY.md / TOOLS.md) are skipped regardless of
      // config, matching the legacy bootstrap-strip patches.
      // Strip HTML comments + the leading H1-that-matches-filename so we can
      // detect "content-empty" files (templates that are only dev comments).
      const hasMeaningfulContent = (filename: string, raw: string): boolean => {
        const noComments = raw.replace(/<!--[\s\S]*?-->/g, "");
        const baseName = filename.replace(/\.md$/i, "");
        const noTitleH1 = noComments.replace(new RegExp(`^#\\s+${baseName}\\b.*$`, "mi"), "");
        return noTitleH1.trim().length > 0;
      };
      const bootstrapBlock = await (async () => {
        const parts: string[] = [];
        // STANDARD = ALWAYS_LOADED (BOOTSTRAP.md, for onboarding) + TOGGLEABLE
        // (AGENTS.md, ROLE.md, USER.md, etc.). isBootstrapFileEnabled returns
        // true unconditionally for ALWAYS_LOADED so the user can't disable them.
        for (const filename of STANDARD_BOOTSTRAP_FILES) {
          if ((FORCE_DISABLED_FILES as readonly string[]).includes(filename)) continue;
          if (!isBootstrapFileEnabled(promptConfig, filename)) continue;
          try {
            const content = await fs.readFile(nodePath.join(workspaceDir, filename), "utf-8");
            const trimmed = content.trim();
            if (trimmed && hasMeaningfulContent(filename, trimmed)) {
              parts.push(`## ${filename}\n\n${trimmed}`);
            }
          } catch { /* missing -- skip */ }
        }
        for (const custom of getEnabledCustomFiles(promptConfig)) {
          try {
            const content = await fs.readFile(nodePath.join(workspaceDir, custom), "utf-8");
            const trimmed = content.trim();
            if (trimmed && hasMeaningfulContent(nodePath.basename(custom), trimmed)) {
              parts.push(`## ${custom}\n\n${trimmed}`);
            }
          } catch { /* missing -- skip */ }
        }
        return parts.join("\n\n");
      })();

      // --- Compact runtime footer (replaces OpenClaw's verbose ## Runtime).
      // One line. Full status is available via oc_session_status / /status.
      // Includes the agent's friendly name so the LLM knows what to call
      // itself even when ROLE.md is empty or doesn't carry an identity anchor.
      const agentFriendlyName = agentEntry?.identity?.name ?? agentEntry?.name ?? agentId;
      const runtimeFooter = (() => {
        const source = detectPromptSource(sessionKey);
        const gatewayChannel = extractGatewayChannelFromSessionKey(sessionKey);
        // `source` is the coarse bucket (webchat / voice / subagent / channel / unknown).
        // `channel` is the specific transport when we can derive it (telegram, slack,
        // email, ...) or falls back to the source bucket so the field is never empty.
        const channel = gatewayChannel
          ?? (source === "webchat" || source === "voice" ? source : source);
        const tz = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
        const now = new Date().toISOString();
        return `## Runtime\nname=\`${agentFriendlyName}\` | agent=\`${agentId}\` | ws=\`${workspaceDir}\` | source=\`${source}\` | channel=\`${channel}\` | tz=\`${tz}\` | now=\`${now}\``;
      })();

      // Whether to build a complete custom systemPrompt (the new default) or
      // fall back to legacy appendSystemContext (kept as a safety net while
      // the cutover is verified -- only triggers if mode somehow isn't custom).
      const useCustomBuilder = promptConfig.basePrompt.mode === "custom";

      // NOTE: buildFailuresWarning is NOT included in the systemPrompt. A
      // per-session warning that flips with failure state would invalidate
      // the Anthropic prompt cache every turn it changed, which is both
      // expensive and slow. Step-3 enforcement lives in the tool-result
      // inline hints (TOOL_FAILURE_INLINE_HINT + TOOL_SUCCESS_AFTER_FAILURE_HINT)
      // -- those are part of message history, not the cached system prefix,
      // so they cost nothing in cache churn.

      // Loop-guard warning: if the agent has hit "Tool X not found" twice in
      // a row on the same tool, inject a strong note telling it to stop and
      // re-load via tools_load. Cleared once any other call succeeds (or
      // changes target). See plugin/src/tool-not-found-tracker.ts.
      const notFoundWarning = sessionKey ? consumeNotFoundWarning(sessionKey) : null;

      // Flow Runtime v4 — Pattern A pending asks injection. If any flow has
      // fired ask_human() against this session, render the open-asks block
      // here so the LLM sees it alongside its normal context. Empty string
      // when no asks are open (the common case), so this is zero-cost.
      // See planning/runtime-v4/SURFACE.md § 7.
      const pendingFlowAsksSection = sessionKey ? renderPendingAsksSectionV4(sessionKey) : "";

      const buildSystemPrompt = (jobContextText?: string): string => {
        // Stable ordering. The nano-* skills (force-loaded) define the
        // operating model before personality, user profile, or memory --
        // `nano-main-identity` (main only) + `nano-loop` (all active agents)
        // anchor the block.
        const sections = [
          notFoundWarning,     // urgent loop-break, top so the agent sees it first
          pendingFlowAsksSection, // PENDING_FLOW_ASKS — high-priority interrupt-style block
          updateGateDirective, // main-only; empty unless platform is stale
          customPrepend,
          forgeSessionDirective,
          flowEditorDirective,
          skillsPrompt,        // nano-* are anchored first inside; load before anything else
          toolsPrompt,         // ## Available Tools (hinted tier)
          systemPaths,
          bootstrapBlock,      // ROLE.md, USER.md, AGENTS.md, memory dumps
          voiceContext,
          updatesDirective,
          preloadDirective,
          imageIntentDirective,
          jobContextText,
          runtimeFooter,
          customAppend,
        ];
        return sections.filter(Boolean).join("\n\n");
      };

      // Non-orchestration agents only get skills + custom text (no job context).
      if (!isOrchestrationAgent(agentId)) {
        if (useCustomBuilder) {
          return { systemPrompt: buildSystemPrompt() };
        }
        const combined = [
          pendingFlowAsksSection, // v4 PENDING_FLOW_ASKS for non-orchestration agents under legacy mode too
          updateGateDirective,
          customPrepend,
          voiceContext,
          updatesDirective,
          skillsPrompt,
          toolsPrompt,
          systemPaths,
          preloadDirective,
          imageIntentDirective,
          customAppend,
        ].filter(Boolean).join("\n\n");
        return combined ? { appendSystemContext: combined } : {};
      }

      // Inner function collects the job-context result (preserves all early returns).
      const buildJobContext = async (): Promise<{ appendSystemContext: string } | undefined> => {
        const jobs = (await listJobs()).filter(isActiveJob);
        if (jobs.length === 0) return undefined;

        // --- Coordinator agent: always gets full job context for any session ---
        if (isCoordinatorAgent(agentId)) {
          const coordinatorJobs = jobs.filter((job) => job.team.coordinator.agentId === agentId);
          if (coordinatorJobs.length === 0) return undefined;

          // Match coordinator session → job by session key.
          // The key always contains the job ID: agent:coordinator:subagent:job-<jobId>-<runId>.
          // This is guaranteed by the sessionKey parameter on sessions_spawn (G1 patch)
          // and the direct agent RPC from the UI. Once matched on first turn, the key
          // is persisted on the job so subsequent turns match by exact equality.
          const matchedJob = coordinatorJobs.find((job) => {
            if (job.team.coordinator.sessionKey && job.team.coordinator.sessionKey === sessionKey) return true;
            const pattern = new RegExp(`^agent:${escapeRegex(agentId)}:subagent:job-${escapeRegex(job.id)}-`);
            return pattern.test(sessionKey);
          });

          // No match → don't inject job context. Avoids cross-job pollution when
          // the coordinator chats in a session for a different job.
          if (!matchedJob) return undefined;

          const job = matchedJob;
          await ensureJobWorkspace(job);

          if (sessionKey && job.team.coordinator.sessionKey !== sessionKey) {
            job.team.coordinator.sessionKey = sessionKey;
            job.updatedAt = new Date().toISOString();
            await saveJob(job);
          }

          const runs = await listRuns(job.id);
          const runPrefix = `agent:${agentId}:subagent:job-${job.id}-`;
          const runIdFromSession =
            sessionKey?.startsWith(runPrefix) ? sessionKey.slice(runPrefix.length) : undefined;
          const runFromSession = runIdFromSession ? runs.find((r) => r.id === runIdFromSession) : undefined;
          const newestRun = job.runs
            .map((runId) => runs.find((r) => r.id === runId))
            .filter((r): r is Run => Boolean(r))
            .at(-1);

          const runToSync =
            runFromSession ??
            (
              !runIdFromSession
                ? (() => {
                  const activeRuns = runs.filter((run) => run.status === "active");
                  return activeRuns.length === 1 ? activeRuns[0] : undefined;
                })()
                : undefined
            );
          if (sessionKey && runToSync && runToSync.coordinatorSessionKey !== sessionKey) {
            runToSync.coordinatorSessionKey = sessionKey;
            await updateRun(runToSync.id, { coordinatorSessionKey: sessionKey });
          }

          if (runFromSession || newestRun) {
            if (isFirstTurn) {
              const run = runFromSession ?? newestRun!;
              const { workspace } = await ensureJobWorkspaceSelection(job);
              const planText = await readPlanFile(workspace.uri);
              // Look up the pre-created Setup & Plan task so the coordinator knows its ID
              const tasks = await listTasks(job.id);
              const setupTask = tasks.find((t) => t.runId === run.id && t.title === "Setup & Plan" && ["pending", "claimed"].includes(t.status));
              return { appendSystemContext: await buildJobSystemPrompt(job, run, "captain", planText, setupTask?.id) };
            }
            const tasks = await listTasks(job.id);
            const pendingCount = tasks.filter((t) => t.status === "pending").length;
            const inProgressCount = tasks.filter((t) => ["planning", "approved", "claimed"].includes(t.status)).length;
            const doneCount = tasks.filter((t) => t.status === "done").length;
            const failedCount = tasks.filter((t) => t.status === "failed").length;
            const plannedRunCount = runs.filter((run) => run.status === "planned").length;
            const pendingRunCount = runs.filter((run) => run.status === "pending").length;
            const activeRunCount = runs.filter((run) => run.status === "active").length;
            const doneRunCount = runs.filter((run) => run.status === "done").length;

            let statusLine = `[Job "${job.title}" status: ${pendingCount} pending, ${inProgressCount} in progress, ${doneCount} done, ${failedCount} failed | Job ID: ${job.id}]`;
            if (job.team.config.sandbox?.enabled) {
              statusLine += " " + buildSandboxStatusLine(job.team.config.sandbox);
            }
            if (job.planUpdatedAt || runs.length > 1) {
              statusLine += `\n[Runs: ${plannedRunCount} planned, ${pendingRunCount} pending, ${activeRunCount} active, ${doneRunCount} done]`;
              if (job.planUpdatedAt) {
                statusLine += `\n[Plan last updated: ${job.planUpdatedAt}. Check plan.md in workspace.]`;
              }
            }
            return { appendSystemContext: statusLine };
          }

          const tasks = await listTasks(job.id);
          if (isFirstTurn) {
            return { appendSystemContext: buildCoordinatorContext(job, tasks, agentId) };
          }
          // Subsequent turns: lightweight status only
          const pendingCount = tasks.filter((t) => t.status === "pending").length;
          const inProgressCount = tasks.filter((t) => ["planning", "approved", "claimed"].includes(t.status)).length;
          const doneCount = tasks.filter((t) => t.status === "done").length;
          return { appendSystemContext: `[Job "${job.title}" | Tasks: ${pendingCount} pending, ${inProgressCount} in progress, ${doneCount} done | Job ID: ${job.id}]` };
        }

        // --- Task worker: agent with an active task in this session ---
        if (sessionKey) {
          const memberJobs = jobs.filter((job) =>
            job.team.members.some((m) => m.agentId === agentId),
          );
          for (const job of memberJobs) {
            const tasks = await listTasks(job.id);
            const match = tasks.find(
              (task) =>
                task.assignedTo === agentId &&
                task.sessionKey === sessionKey &&
                ["planning", "approved", "claimed"].includes(task.status),
            );
            if (!match) continue;
            const workerFirstTurn = !event.messages || event.messages.length === 0;
            if (workerFirstTurn) {
              const { workspaces } = await ensureJobWorkspaceSelection(job);
              return { appendSystemContext: await buildTaskWorkerContext(job, match, workspaces) };
            }
            const sandboxLine = job.team.config.sandbox?.enabled ? " " + buildSandboxStatusLine(job.team.config.sandbox) : "";
            return { appendSystemContext: `[Task: "${match.title}" (${match.status}) | Job: "${job.title}" | Job ID: ${job.id}]${sandboxLine}` };
          }
        }

        // ⚠️  All job context uses appendSystemContext (native since v2026.3.7,
        // appended to the system prompt). Never use prependContext -- it
        // concatenates into the user's message text and pollutes chat history.
        //
        // The triage nudge for main chat lives in the UI's
        // ChatArtifactWorkspace.tsx transformUserMessage callback.
        return undefined;
      };

      // Job context is gated by promptConfig.plugin.jobContext
      const jobContext = promptConfig.plugin.jobContext ? await buildJobContext() : undefined;

      // Sandboxed agents: inject KNOWLEDGE/*.md as authoritative facts.
      // Only read the folder when this agent is sandboxed -- avoids a
      // disk round-trip per turn for non-sandbox agents.
      let sandboxKnowledge: string | null = null;
      if (agentEntry?.sandbox) {
        try {
          const { loadSandboxKnowledge } = await import("./src/sandbox-knowledge.js");
          const result = await loadSandboxKnowledge(workspaceDir);
          sandboxKnowledge = result?.content ?? null;
        } catch {
          // Non-fatal: absence just means no knowledge injected this turn.
        }
      }

      if (useCustomBuilder) {
        const combined = [sandboxKnowledge, jobContext?.appendSystemContext].filter(Boolean).join("\n\n");
        return { systemPrompt: buildSystemPrompt(combined || undefined) };
      }

      // Legacy fallback: merge skills + job context + custom text. Channel guidance
      // ships via auto-force-loaded `channel-*` skills in skillsPrompt.
      const parts = [customPrepend, voiceContext, updatesDirective, skillsPrompt, systemPaths, preloadDirective, sandboxKnowledge, jobContext?.appendSystemContext, customAppend].filter(Boolean);
      if (parts.length > 0) {
        return { appendSystemContext: parts.join("\n\n") };
      }
      return {};
    });

    // Prime the per-agent tool-config cache so the provisioning sweep
    // (ensureCoreAgents) sees operator overrides on startup.
    try {
      loadToolConfigCache();
    } catch (err) {
      api.logger.warn(`[agent-tool-config] failed to prime cache: ${String(err)}`);
    }

    // Prime ownership cache (ownerAgentId per agent). Used by owner-only
    // RPCs (sandbox_agent_edit, sandbox_workspace_share, tool_create, ...).
    try {
      loadAgentOwnershipCache();
    } catch (err) {
      api.logger.warn(`[agent-ownership] failed to prime cache: ${String(err)}`);
    }

    // Prime the dynamic-tool secret store (names + values in memory for fast
    // resolution on every invocation).
    try {
      loadSecretStoreCache();
    } catch (err) {
      api.logger.warn(`[dynamic-tools] failed to prime secret store: ${String(err)}`);
    }

    // Scan dynamic-tools/ and register each non-retired definition. Must
    // happen before the provisioning sweep so the group resolver sees them.
    try {
      registerDynamicToolsOnBoot(api as unknown as {
        registerTool: (f: (ctx: unknown) => unknown) => void;
        logger: { info: (m: string) => void; warn: (m: string) => void };
      });
    } catch (err) {
      api.logger.warn(`[dynamic-tools] registrar boot failed: ${String(err)}`);
    }

    // Reconcile sandbox workspace bind-mounts against the DB. Best-effort --
    // failures here don't block startup; agents just won't see their shared
    // workspaces until the operator re-shares or restarts.
    // IIFE because register() is sync; we fire and forget.
    (async () => {
      try {
        const { reconcileMountsOnStartup } = await import("./src/sandbox-workspaces.js");
        await reconcileMountsOnStartup({
          info: (m) => api.logger.info(m),
          warn: (m) => api.logger.warn(m),
        });
      } catch (err) {
        api.logger.warn(`[sandbox-workspaces] reconcile failed: ${String(err)}`);
      }
    })();

    // -- Voice tunnel: connect to shared voice-bot if VOICE_BOT_URL is set --
    // Guard: only create one tunnel client across all plugin init calls.
    const _gv = globalThis as Record<string, unknown>;
    let voiceTunnelClient = (_gv.__voiceTunnelClient as VoiceTunnelClient | null) ?? null;
    const voiceBotUrl = process.env.VOICE_BOT_URL?.trim();
    const gatewayTokenForTunnel = process.env.OPENCLAW_GATEWAY_TOKEN?.trim() || process.env.CLAWDBOT_GATEWAY_TOKEN?.trim();
    if (voiceBotUrl && gatewayTokenForTunnel && !voiceTunnelClient) {
      voiceTunnelClient = new VoiceTunnelClient({
        voiceBotUrl,
        gatewayToken: gatewayTokenForTunnel,
        stateDir,
        logger: api.logger,
      });
      _gv.__voiceTunnelClient = voiceTunnelClient;
      voiceTunnelClient.connect();
      api.logger.info(`[voice-tunnel] client created, connecting to ${voiceBotUrl}`);
    } else if (voiceTunnelClient) {
      api.logger.info(`[voice-tunnel] reusing existing tunnel connection`);
    }

    const readVoiceParam = (params: any, ...keys: string[]): unknown => {
      for (const key of keys) {
        const value = params?.[key];
        if (value !== undefined && value !== null && value !== "") {
          return value;
        }
      }
      return undefined;
    };

    api.registerGatewayMethod("voice.session.start", async ({ params, respond }: any) => {
      try {
        // Load per-agent voice defaults (from voice_setup tool's set_voice action).
        const requestAgentId = (readVoiceParam(params, "agentId", "agent_id") as string | undefined) || "main";
        const agentVoice = getAgentVoiceConfig(requestAgentId, stateDir);
        // Helper: use request value, fall back to agent config, then undefined.
        const withDefault = (requestVal: string | undefined, configVal: string | undefined) =>
          requestVal || configVal || undefined;

        const session = startVoiceSession({
          agentId: requestAgentId,
          callId: readVoiceParam(params, "callId", "call_id") as string | undefined,
          sessionKey: readVoiceParam(params, "sessionKey", "session_key") as string | undefined,
          transport: readVoiceParam(params, "transport") as string | undefined,
          llmProvider: readVoiceParam(
            params,
            "llmProvider",
            "llm_provider",
            "voiceModelProvider",
            "voice_model_provider",
          ) as string | undefined,
          llmModel: readVoiceParam(
            params,
            "llmModel",
            "llm_model",
            "voiceModel",
            "voice_model",
          ) as string | undefined,
          sttProvider: withDefault(
            readVoiceParam(params, "sttProvider", "stt_provider") as string | undefined,
            agentVoice?.sttProvider,
          ),
          sttModel: withDefault(
            readVoiceParam(params, "sttModel", "stt_model") as string | undefined,
            agentVoice?.sttModel,
          ),
          sttLanguage: withDefault(
            readVoiceParam(params, "sttLanguage", "stt_language") as string | undefined,
            agentVoice?.sttLanguage,
          ),
          sttCredentialId: readVoiceParam(
            params,
            "sttCredentialId",
            "stt_credential_id",
          ) as string | undefined,
          ttsProvider: withDefault(
            readVoiceParam(params, "ttsProvider", "tts_provider") as string | undefined,
            agentVoice?.ttsProvider,
          ),
          ttsModel: withDefault(
            readVoiceParam(params, "ttsModel", "tts_model") as string | undefined,
            agentVoice?.ttsModel,
          ),
          ttsVoiceId: withDefault(
            readVoiceParam(params, "ttsVoiceId", "tts_voice_id", "voiceId", "voice_id") as string | undefined,
            agentVoice?.ttsVoiceId,
          ),
          ttsInstructions: withDefault(
            readVoiceParam(params, "ttsInstructions", "tts_instructions") as string | undefined,
            agentVoice?.ttsInstructions,
          ),
          ttsSpeed: (() => {
            const v = readVoiceParam(params, "ttsSpeed", "tts_speed");
            return v != null ? Number(v) : agentVoice?.ttsSpeed ?? undefined;
          })(),
          ttsCredentialId: readVoiceParam(
            params,
            "ttsCredentialId",
            "tts_credential_id",
          ) as string | undefined,
          metadata:
            params?.metadata && typeof params.metadata === "object" && !Array.isArray(params.metadata)
              ? params.metadata
              : undefined,
        });
        const runtime = resolveVoiceCredentials({
          stateDir,
          sttProvider: session.sttProvider,
          ttsProvider: session.ttsProvider,
          sttCredentialId: session.sttCredentialId,
          ttsCredentialId: session.ttsCredentialId,
        });
        api.logger.info(`voice.session.start ${session.sessionKey} agent=${session.agentId}`);
        // Mint a short-lived HMAC voice token for voice-bot auth.
        const voiceAuthSecret = process.env.VOICE_AUTH_SECRET?.trim();
        let voiceToken: string | undefined;
        let voiceExpires: number | undefined;
        if (voiceAuthSecret && session.sessionKey) {
          const { createHmac: _createHmac } = await import("crypto");
          voiceExpires = Math.floor(Date.now() / 1000) + 300; // 5 minutes
          voiceToken = _createHmac("sha256", voiceAuthSecret)
            .update(`${session.sessionKey}:${voiceExpires}`)
            .digest("hex");
        }

        respond(true, {
          session,
          sessionKey: session.sessionKey,
          callId: session.callId,
          runtime,
          gatewayId: voiceTunnelClient?.getGatewayId(),
          voiceBotUrl: process.env.VOICE_BOT_PUBLIC_URL?.trim() || undefined,
          voiceToken,
          voiceExpires,
        });
      } catch (error) {
        respond(false, undefined, {
          code: "voice_session_start_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });

    api.registerGatewayMethod("voice.session.get", async ({ params, respond }: any) => {
      const lookup = {
        sessionKey: readVoiceParam(params, "sessionKey", "session_key") as string | undefined,
        callId: readVoiceParam(params, "callId", "call_id") as string | undefined,
      };
      if (!lookup.sessionKey && !lookup.callId) {
        return respond(false, undefined, {
          code: "voice_session_missing_locator",
          message: "Provide sessionKey or callId.",
        });
      }

      const session = getVoiceSession(lookup);
      if (!session) {
        return respond(false, undefined, {
          code: "voice_session_not_found",
          message: "Voice session not found.",
        });
      }

      respond(true, {
        session,
        sessionKey: session.sessionKey,
        callId: session.callId,
      });
    });

    api.registerGatewayMethod("voice.session.end", async ({ params, respond }: any) => {
      const lookup = {
        sessionKey: readVoiceParam(params, "sessionKey", "session_key") as string | undefined,
        callId: readVoiceParam(params, "callId", "call_id") as string | undefined,
      };
      if (!lookup.sessionKey && !lookup.callId) {
        return respond(false, undefined, {
          code: "voice_session_missing_locator",
          message: "Provide sessionKey or callId.",
        });
      }

      const session = endVoiceSession(lookup);
      if (!session) {
        return respond(false, undefined, {
          code: "voice_session_not_found",
          message: "Voice session not found.",
        });
      }

      api.logger.info(`voice.session.end ${session.sessionKey} agent=${session.agentId}`);
      respond(true, {
        session,
        sessionKey: session.sessionKey,
        callId: session.callId,
      });
    });

    api.registerGatewayMethod("voice.credential.upsert", async ({ params, respond }: any) => {
      try {
        const result = upsertVoiceCredential({
          stateDir,
          provider: params?.provider,
          apiKey: params?.apiKey ?? params?.api_key ?? params?.token,
          profileName: params?.profileName ?? params?.profile_name,
          credentialId: params?.credentialId ?? params?.credential_id,
          kind: params?.kind,
          baseUrl: params?.baseUrl ?? params?.base_url,
          log: api.logger,
        });
        respond(true, result);
      } catch (error) {
        respond(false, undefined, {
          code: "voice_credential_upsert_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });

    api.registerGatewayMethod("voice.credential.list", async ({ respond }: any) => {
      try {
        respond(true, {
          credentials: listVoiceCredentials(stateDir),
        });
      } catch (error) {
        respond(false, undefined, {
          code: "voice_credential_list_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });

    api.registerGatewayMethod("voice.credential.remove", async ({ params, respond }: any) => {
      try {
        const removed = removeVoiceCredential(
          stateDir,
          params?.credentialId ?? params?.credential_id,
          api.logger,
        );
        if (!removed) {
          respond(false, undefined, {
            code: "voice_credential_not_found",
            message: "Voice credential not found.",
          });
          return;
        }
        respond(true, { removed: true });
      } catch (error) {
        respond(false, undefined, {
          code: "voice_credential_remove_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });

    api.registerGatewayMethod("voice.provider.listVoices", async ({ params, respond }: any) => {
      try {
        const voices = await listProviderVoices({
          stateDir,
          provider: params?.provider,
          credentialId: params?.credentialId ?? params?.credential_id,
        });
        respond(true, { voices });
      } catch (error) {
        respond(false, undefined, {
          code: "voice_provider_list_voices_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });

    api.registerGatewayMethod("voice.config.get", async ({ params, respond }: any) => {
      const agentId = (params?.agentId ?? params?.agent_id ?? "main") as string;
      respond(true, {
        agentId,
        config: getAgentVoiceConfig(agentId, stateDir) || {},
        voiceEnabled: Boolean(process.env.VOICE_BOT_URL?.trim()),
      });
    });

    api.registerGatewayMethod("voice.tunnel.status", async ({ params, respond }: any) => {
      if (!voiceTunnelClient) {
        respond(true, { configured: false, connected: false, reason: "VOICE_BOT_URL not set" });
        return;
      }
      respond(true, voiceTunnelClient.status());
    });

    api.registerGatewayMethod("voice.tunnel.ping", async ({ params, respond }: any) => {
      if (!voiceTunnelClient) {
        respond(false, undefined, { code: "tunnel_not_configured", message: "VOICE_BOT_URL not set" });
        return;
      }
      if (!voiceTunnelClient.isConnected()) {
        respond(false, undefined, { code: "tunnel_disconnected", message: "Tunnel is not connected to voice-bot" });
        return;
      }
      try {
        const ms = await voiceTunnelClient.ping();
        respond(true, { ok: true, latencyMs: ms });
      } catch (err) {
        respond(false, undefined, { code: "tunnel_ping_failed", message: err instanceof Error ? err.message : String(err) });
      }
    });

    api.registerGatewayMethod("voice.config.set", async ({ params, respond }: any) => {
      try {
        const agentId = (params?.agentId ?? params?.agent_id ?? "main") as string;
        const patch = params?.config ?? params?.patch ?? {};
        const updated = setAgentVoiceConfig(agentId, patch, stateDir);
        respond(true, { agentId, config: updated });
      } catch (error) {
        respond(false, undefined, {
          code: "VOICE_CONFIG_SET_FAILED",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });

    registerSiteSettingsRpc(api, stateDir);

    // --- Onboard auth ---
    api.registerGatewayMethod("onboard.auth.token", async ({ params, respond }: any) => {
      try {
        const result = await handleOnboardAuthToken({
          provider: params?.provider,
          token: params?.token,
          profileName: params?.profileName,
          stateDir,
          log: api.logger,
        });
        if (result.ok) {
          respond(true, { profileId: result.profileId });
        } else {
          respond(false, undefined, { code: "onboard_auth_failed", message: result.error });
        }
      } catch (error) {
        respond(false, undefined, {
          code: "onboard_auth_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });

    api.registerGatewayMethod("onboard.status", async ({ respond }: any) => {
      const t0 = Date.now();
      try {
        const result = checkOnboardStatus(stateDir);
        const elapsed = Date.now() - t0;
        if (elapsed > 500) {
          api.logger.warn(
            `[onboard.status] slow: ${elapsed}ms hasCredentials=${result?.hasCredentials} sources=${result?.sources?.length ?? 0}`,
          );
        }
        respond(true, result);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        api.logger.error(`[onboard.status] failed after ${Date.now() - t0}ms: ${msg}`);
        respond(false, undefined, {
          code: "onboard_status_error",
          message: msg,
        });
      }
    });

    api.registerGatewayMethod("onboard.oauth.start", async ({ params, respond }: any) => {
      try {
        const result = handleOnboardOAuthStart({ provider: params?.provider });
        if (result.ok) {
          respond(true, { authUrl: result.authUrl, sessionId: result.sessionId, flowType: result.flowType });
        } else {
          respond(false, undefined, { code: "onboard_oauth_failed", message: result.error });
        }
      } catch (error) {
        respond(false, undefined, {
          code: "onboard_oauth_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });

    api.registerGatewayMethod("onboard.oauth.callback", async ({ params, respond }: any) => {
      try {
        const result = await handleOnboardOAuthCallback({
          sessionId: params?.sessionId,
          callbackUrl: params?.callbackUrl,
          stateDir,
          log: api.logger,
        });
        if (result.ok) {
          respond(true, { profileId: result.profileId });
        } else {
          respond(false, undefined, { code: "onboard_oauth_failed", message: result.error });
        }
      } catch (error) {
        respond(false, undefined, {
          code: "onboard_oauth_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });

    api.registerGatewayMethod("onboard.auth.remove", async ({ params, respond }: any) => {
      try {
        const result = await handleOnboardAuthRemove({
          profileId: params?.profileId,
          stateDir,
          log: api.logger,
        });
        if (result.ok) {
          respond(true, { ok: true });
        } else {
          respond(false, undefined, { code: "onboard_auth_remove_failed", message: result.error });
        }
      } catch (error) {
        respond(false, undefined, {
          code: "onboard_auth_remove_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });

    api.registerGatewayMethod("onboard.oauth.refresh", async ({ params, respond }: any) => {
      try {
        const result = await handleOnboardOAuthRefresh({
          provider: params?.provider,
          profileName: params?.profileName,
          stateDir,
          log: api.logger,
        });
        if (result.ok) {
          respond(true, { ok: true, profileId: result.profileId, expiresAt: result.expiresAt });
        } else {
          respond(false, undefined, { code: "oauth_refresh_failed", message: result.error });
        }
      } catch (error) {
        respond(false, undefined, {
          code: "oauth_refresh_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });

    api.registerGatewayMethod("onboard.auth.clearCooldown", async ({ params, respond }: any) => {
      try {
        const provider = params?.provider as string | undefined;
        if (!provider) {
          respond(false, undefined, { code: "missing_provider", message: "provider is required" });
          return;
        }
        const canonicalPath = nodePath.join(os.homedir(), ".openclaw", "agents", "default", "agent", "auth-profiles.json");
        const raw = await fs.readFile(canonicalPath, "utf-8");
        const store = JSON.parse(raw);
        const usageStats = store.usageStats ?? {};
        let cleared = 0;
        for (const [profileId, stats] of Object.entries(usageStats)) {
          if (!profileId.startsWith(provider + ":") || !stats) continue;
          const s = stats as Record<string, unknown>;
          s.cooldownUntil = undefined;
          s.disabledUntil = undefined;
          s.disabledReason = undefined;
          s.errorCount = 0;
          s.failureCounts = undefined;
          cleared++;
        }
        if (cleared > 0) {
          await fs.writeFile(canonicalPath, JSON.stringify(store, null, 2) + "\n", "utf-8");
        }
        api.logger.info(`[auth] cleared cooldown for ${cleared} ${provider} profile(s)`);
        respond(true, { ok: true, cleared });
      } catch (error) {
        respond(false, undefined, {
          code: "clear_cooldown_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });

    // --- Backup / Restore ---
    (async () => {
      try {
        const { configureSkillRoots } = await import("./src/backup/pack.js");
        const { configureSkillApplyRoot } = await import("./src/backup/apply.js");
        const { registerBackupGatewayMethods } = await import("./src/backup/gateway.js");
        const { startBackupTtlCleaner } = await import("./src/backup/ttl-cleaner.js");
        const { resolveSkillsDirCandidates } = await import("./src/skills-sync.js");
        const syncedSkillsDir = nodePath.join(os.homedir(), ".openclaw", "skills");
        const bundledSkillDirs = resolveSkillsDirCandidates();
        configureSkillRoots([syncedSkillsDir, ...bundledSkillDirs]);
        configureSkillApplyRoot(syncedSkillsDir);
        registerBackupGatewayMethods(api, { platformVersion: getBuildInfo().commit });
        startBackupTtlCleaner();
        api.logger?.info?.("[backup] gateway methods registered, TTL cleaner started");
      } catch (err) {
        api.logger?.warn?.(
          `backup module wiring failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    })();

    // --- Gateway methods ---
    api.registerGatewayMethod("job.ping", async ({ respond }: any) => {
      const jobs = await listJobs();
      const build = getBuildInfo();
      respond(true, { ok: true, jobCount: jobs.length, build });
    });

    api.registerGatewayMethod("skills.content", async ({ params, respond }: any) => {
      const { names } = (params ?? {}) as { names?: string[] };
      if (!Array.isArray(names) || names.length === 0) {
        respond(false, { error: "names must be a non-empty array of skill names" });
        return;
      }
      // Cap at 50 to avoid abuse
      const requested = names.slice(0, 50);

      // Search paths: synced skills dir first, then bundled plugin skills as fallback
      const syncedDir = nodePath.join(os.homedir(), ".openclaw", "skills");
      const { resolveSkillsDirCandidates } = await import("./src/skills-sync.js");
      const bundledDirs = resolveSkillsDirCandidates();
      const searchDirs = [syncedDir, ...bundledDirs];

      const results: Array<{ name: string; content: string; charCount: number }> = [];
      for (const name of requested) {
        // Sanitise: only allow alphanumeric, dashes, underscores
        if (!/^[a-zA-Z0-9_-]+$/.test(name)) continue;

        let content: string | null = null;
        for (const dir of searchDirs) {
          try {
            content = await fs.readFile(nodePath.join(dir, name, "SKILL.md"), "utf-8");
            break; // found it
          } catch {
            // try next directory
          }
        }
        if (!content) continue;

        // Strip YAML frontmatter
        const stripped = content.replace(/^---\n[\s\S]*?\n---\n*/, "");
        results.push({ name, content: stripped, charCount: stripped.length });
      }
      respond(true, { skills: results });
    });

    api.registerGatewayMethod("skills.search", async ({ params, respond }: any) => {
      const { query, limit } = (params ?? {}) as { query?: string; limit?: number };
      if (!query || typeof query !== "string") {
        respond(false, { error: "query must be a non-empty string" });
        return;
      }
      const { searchSkills: search } = await import("./src/skills-sync.js");
      const results = await search(query, typeof limit === "number" ? Math.min(limit, 50) : 10);
      respond(true, {
        results: results.map((s) => ({
          name: s.name,
          description: s.description,
          path: s.path,
          emoji: s.emoji,
          tags: s.tags,
          tier: s.tier,
        })),
      });
    });

    api.registerGatewayMethod("skills.refresh", async ({ respond }: any) => {
      const { refreshSkillIndex } = await import("./src/skills-sync.js");
      const result = await refreshSkillIndex(api.logger);
      respond(true, { message: `Skills index refreshed`, count: result.count });
    });

    api.registerGatewayMethod("agents.profiles", async ({ respond }: any) => {
      // Wait for startup profile hydration to complete before responding
      await profilesReady;
      const { getAllAgentProfiles } = await import("./src/agent-registry.js");
      const profiles = getAllAgentProfiles();

      // Read provision skills and tools config from openclaw.json
      let provisionMap = new Map<string, string[]>();
      let toolsConfigMap = new Map<string, { profile?: string; allow?: string[]; alsoAllow?: string[]; deny?: string[] }>();
      let globalToolsConfig: { profile?: string; allow?: string[]; alsoAllow?: string[]; deny?: string[] } = {};
      try {
        const configPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
        const raw = await fs.readFile(configPath, "utf-8");
        const config = JSON.parse(raw);

        // Global tools config
        if (config?.tools) {
          const gt = config.tools;
          globalToolsConfig = {
            profile: gt.profile,
            allow: gt.allow,
            alsoAllow: gt.alsoAllow,
            deny: gt.deny,
          };
        }

        const agents = config?.agents?.list;
        if (Array.isArray(agents)) {
          for (const a of agents) {
            if (!a.id) continue;
            if (Array.isArray(a.skills)) {
              provisionMap.set(a.id, a.skills);
            }
            if (a.tools) {
              toolsConfigMap.set(a.id, {
                profile: a.tools.profile,
                allow: a.tools.allow,
                alsoAllow: a.tools.alsoAllow,
                deny: a.tools.deny,
              });
            }
          }
        }
      } catch {
        // Config unavailable -- continue without enrichment
      }

      // Merge provision skills and tools config into profiles
      const enriched = profiles.map((p) => ({
        ...p,
        provisionSkills: provisionMap.get(p.agentId) ?? [],
        toolsConfig: toolsConfigMap.get(p.agentId) ?? null,
      }));

      respond(true, { profiles: enriched, globalToolsConfig });
    });

    api.registerGatewayMethod("agent.profile.update", async ({ params, respond }: any) => {
      const { agentId, preloadSkills, domain, role, capabilities, strengths, antiPatterns } = (params ?? {}) as {
        agentId?: string;
        preloadSkills?: string[];
        domain?: string;
        role?: string;
        capabilities?: string[];
        strengths?: string;
        antiPatterns?: string[];
      };
      if (!agentId) { respond(false, { error: "missing agentId" }); return; }

      const { getAgentProfile, registerAgent: regAgent } = await import("./src/agent-registry.js");
      const { persistAgentProfile } = await import("./src/tools/debug-utils.js");
      const existing = getAgentProfile(agentId);

      // Build merged profile
      const merged = {
        agentId,
        name: existing?.name ?? agentId,
        domain: domain ?? existing?.domain ?? "general",
        role: (role ?? existing?.role ?? "worker") as "worker" | "coordinator" | "orchestrator",
        capabilities: capabilities ?? existing?.capabilities ?? [],
        strengths: strengths ?? existing?.strengths ?? "",
        antiPatterns: antiPatterns ?? existing?.antiPatterns ?? [],
        preloadSkills: preloadSkills ?? existing?.preloadSkills ?? [],
      };

      // Update in-memory registry
      regAgent(merged);

      // Persist profile.json
      try {
        await persistAgentProfile(merged);
      } catch (err) {
        api.logger.warn(`agent.profile.update: failed to persist profile: ${err}`);
      }

      // Also persist preloadSkills to plugin-state.json for backwards compat
      if (preloadSkills) {
        try {
          await persistPreloadSkills(agentId, preloadSkills);
        } catch (err) {
          api.logger.warn(`agent.profile.update: failed to persist preloadSkills: ${err}`);
        }
      }

      respond(true, merged);
    });

    api.registerGatewayMethod("agent.avatar.upload", async ({ params, respond }: any) => {
      const { agentId, dataUrl } = (params ?? {}) as { agentId?: string; dataUrl?: string };
      if (!agentId || !dataUrl) { respond(false, { error: "missing agentId or dataUrl" }); return; }

      // Validate data URL format
      const match = /^data:image\/\w+;base64,(.+)$/.exec(dataUrl);
      if (!match) { respond(false, { error: "invalid dataUrl format" }); return; }

      const buffer = Buffer.from(match[1], "base64");
      if (buffer.length > 2 * 1024 * 1024) { respond(false, { error: "avatar too large (max 2 MB)" }); return; }

      // Resolve the agent's workspace directory from openclaw.json
      const configPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
      let config: any;
      try {
        config = JSON.parse(await fs.readFile(configPath, "utf-8"));
      } catch {
        respond(false, { error: "config_not_found" }); return;
      }

      const agentEntry = (config?.agents?.list ?? []).find((a: any) => a.id === agentId);
      if (!agentEntry) { respond(false, { error: "agent_not_found" }); return; }

      const workspace = agentEntry.workspace ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
      const avatarPath = nodePath.join(workspace, "avatar.webp");

      try {
        await fs.mkdir(workspace, { recursive: true });
        await fs.writeFile(avatarPath, buffer);
      } catch (err: any) {
        respond(false, { error: "write_failed", message: err.message }); return;
      }

      // Update identity.avatar in config if not already set
      if (!agentEntry.identity) agentEntry.identity = {};
      agentEntry.identity.avatar = "avatar.webp";
      try {
        await fs.writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf-8");
      } catch {
        // Non-fatal -- file was written
      }

      respond(true, { ok: true, agentId });
    });

    // Per-agent tool configuration: group + overrides + catalogue.
    registerAgentToolsRpc(api as any);

    // Lightweight RPC: list sandbox agent ids so the UI can mark them with
    // a lock overlay. Cheap (mtime-cached read of openclaw.json).
    api.registerGatewayMethod("agent.sandbox.list", ({ respond }: any) => {
      try {
        const { listSandboxedAgents } = require("./src/agent-sandbox.js");
        respond(true, { sandboxed: listSandboxedAgents() });
      } catch (err) {
        respond(false, { error: "sandbox_list_failed", message: String(err) });
      }
    });

    api.registerGatewayMethod("agent.templates.list", async ({ respond }: any) => {
      // Uses the pre-built gallery index for bundled templates (single JSON
      // read) + a live scan for user templates. Avoids walking 74 pack dirs
      // and reading hundreds of SKILL.md files on every panel open.
      const { listSummaries } = await import("./src/template-registry.js");
      const summaries = await listSummaries();
      respond(true, { templates: summaries });
    });

    api.registerGatewayMethod("agent.templates.get", async ({ params, respond }: any) => {
      const { id } = (params ?? {}) as { id?: string };
      if (!id) { respond(false, { error: "missing id" }); return; }
      const { getTemplate } = await import("./src/template-registry.js");
      const template = await getTemplate(id);
      if (!template) { respond(false, { error: "not_found" }); return; }
      respond(true, template);
    });

    api.registerGatewayMethod("agent.createFromTemplate", async ({ params, respond }: any) => {
      const { templateId, agentId, name, description, domain: domainOverride, body: bodyOverride } = (params ?? {}) as {
        templateId?: string;
        agentId?: string;
        name?: string;
        description?: string;
        domain?: string;
        body?: string;
      };
      if (!agentId) { respond(false, { error: "missing agentId" }); return; }
      if (!name) { respond(false, { error: "missing name" }); return; }

      // If a templateId is provided, load it; otherwise create a blank agent
      let domain = domainOverride ?? "general";
      let capabilities: string[] | undefined;
      let strengths: string | undefined;
      let antiPatterns: string[] | undefined;
      let skills: string[] | undefined;
      let templateBody: string | undefined = bodyOverride;

      if (templateId) {
        const { getTemplate } = await import("./src/template-registry.js");
        const template = await getTemplate(templateId);
        if (!template) { respond(false, { error: "template_not_found" }); return; }
        if (!domainOverride) domain = template.domain;
        capabilities = template.capabilities;
        strengths = template.strengths;
        antiPatterns = template.antiPatterns;
        if (!bodyOverride) templateBody = template.body;
      }

      // Use the agent_create tool logic
      try {
        const tool = createAgentCreateTool();
        const result = await tool.execute("create-from-template", {
          agentId,
          name,
          domain,
          description: description ?? strengths,
          capabilities,
          strengths,
          antiPatterns,
          skills,
        });

        // If creation succeeded and we have a body, overwrite ROLE.md
        const resultText = (result as any).content?.[0]?.text;
        let parsed: any;
        try { parsed = JSON.parse(resultText ?? "{}"); } catch { parsed = {}; }

        if (parsed.created && templateBody) {
          const roleMdPath = nodePath.join(parsed.workspace, "ROLE.md");
          try {
            await fs.writeFile(roleMdPath, templateBody + "\n", "utf-8");
          } catch {
            // Non-fatal
          }
        }

        respond(parsed.error ? false : true, parsed);
      } catch (err: any) {
        respond(false, { error: "create_failed", message: err.message ?? String(err) });
      }
    });

    // --- Forge: session activation (skill pre-load) --------------------
    // Called by the UI when the Forge gallery opens. Marks the sessionKey
    // so `before_prompt_build` injects `create-agent` + `forge` skills.
    //
    // Guard: only persist kind=forge on a PRISTINE session (zero messages
    // in session_index). Without this guard, navigating to an existing
    // onboarding chat with `?forge=gallery` in the URL -- or any other path
    // that calls activate against a session with conversation history --
    // permanently rebadges the session as forge, so every later sidebar
    // click opens the forge pane instead of the chat. The in-memory
    // `forgeActiveSessions` flag still engages for this turn so current
    // prompt-build gets the forge skills, but we don't scribble over the
    // durable kind.
    api.registerGatewayMethod("forge.session.activate", ({ params, respond }: any) => {
      const sessionKey = params?.sessionKey as string | undefined;
      if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
      forgeActiveSessions.set(sessionKey, Date.now());

      const existing = sessionIndexGet(sessionKey);
      const pristine = !existing || existing.messageCount === 0;
      if (pristine) {
        sessionIndexSetKind(sessionKey, "forge");
        if (!existing?.title) {
          sessionIndexSetTitle(sessionKey, "New Agent");
        }
        emitSessionIndexUpdated(sessionKey, {
          action: "kind",
          kind: "forge",
          agentId: parseAgentIdFromKey(sessionKey) ?? "main",
        });
      } else {
        api.logger.info(`[forge] activate skipped durable kind-mark for ${sessionKey} (${existing.messageCount} msgs, kind=${existing.kind ?? "null"})`);
      }

      // Failsafe: clean entries older than 1 hour
      const cutoff = Date.now() - 3600_000;
      for (const [k, ts] of forgeActiveSessions) {
        if (ts < cutoff) forgeActiveSessions.delete(k);
      }
      respond(true, { ok: true, kindApplied: pristine });
    });
    // UI publishes live Forge pane state here whenever anything the LLM
    // needs to see changes. The `before_prompt_build` hook reads this
    // into the system-prompt forge directive, because custom-prompt mode
    // discards the client's extraSystemPrompt.
    api.registerGatewayMethod("forge.session.state", ({ params, respond }: any) => {
      const sessionKey = params?.sessionKey as string | undefined;
      if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
      const state: ForgeSessionState = {
        mode: (params?.mode as ForgeSessionState["mode"]) ?? null,
        selectedTemplate: params?.selectedTemplate ?? null,
        filter: params?.filter ?? null,
        draft: params?.draft ?? null,
        ts: Date.now(),
      };
      forgeSessionStates.set(sessionKey, state);
      // Prune old entries (> 1 hour).
      const cutoff = Date.now() - 3600_000;
      for (const [k, v] of forgeSessionStates) {
        if (v.ts < cutoff) forgeSessionStates.delete(k);
      }
      respond(true, { ok: true });
    });

    api.registerGatewayMethod("forge.session.deactivate", ({ params, respond }: any) => {
      const sessionKey = params?.sessionKey as string | undefined;
      if (sessionKey) {
        forgeActiveSessions.delete(sessionKey);
        sessionIndexSetKind(sessionKey, null);
        emitSessionIndexUpdated(sessionKey, {
          action: "kind",
          kind: null,
          agentId: parseAgentIdFromKey(sessionKey) ?? "main",
        });
      }
      respond(true, { ok: true });
    });

    // --- Flow editor: session activation ---------------------------------
    // Called by the UI when the operator clicks "Edit flow" on the Flows page.
    // Marks the session so `before_prompt_build` injects the flowdown skill
    // and a directive with the flow file path.
    api.registerGatewayMethod("flowEditor.session.activate", ({ params, respond }: any) => {
      const sessionKey = params?.sessionKey as string | undefined;
      if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
      const workspaceId = params?.workspaceId as string | undefined;
      const flowPath = params?.flowPath as string | undefined;
      const flowName = params?.flowName as string | undefined;
      if (!workspaceId || !flowPath) { respond(false, { error: "missing workspaceId or flowPath" }); return; }

      flowEditorSessions.set(sessionKey, {
        workspaceId,
        flowPath,
        flowName: flowName || flowPath.split("/").slice(-2, -1)[0] || "flow",
        ts: Date.now(),
      });

      const existing = sessionIndexGet(sessionKey);
      const pristine = !existing || existing.messageCount === 0;
      if (pristine) {
        sessionIndexSetKind(sessionKey, "flow-editor");
        if (!existing?.title) {
          sessionIndexSetTitle(sessionKey, `Edit: ${flowName || "flow"}`);
        }
        emitSessionIndexUpdated(sessionKey, {
          action: "kind",
          kind: "flow-editor",
          agentId: parseAgentIdFromKey(sessionKey) ?? "main",
        });
      }

      const cutoff = Date.now() - 3600_000;
      for (const [k, v] of flowEditorSessions) {
        if (v.ts < cutoff) flowEditorSessions.delete(k);
      }
      respond(true, { ok: true, kindApplied: pristine });
    });

    // --- Forge: commit an AgentDraft (Phase G of the Forge redesign) ---
    // Wraps `agent_create` with the full draft shape coming from the
    // chat+card UI: id, title, name, domain, description, roleBody,
    // sandbox flag, owner, channel, skills.forceLoaded, knowledge files,
    // pending tool definitions, avatar data URL. The RPC replays the
    // tool's execute() path and then layers on per-draft follow-ups:
    //   - Overwrite ROLE.md with the draft body
    //   - Write KNOWLEDGE/ files to the new agent's workspace
    //   - Persist skills.forceLoaded via prompt-config.json (bypasses
    //     the role-based default lookup so packs actually stick)
    //   - Upload the avatar data URL via agent.avatar.upload if set
    // Pending tool definitions from packs are NOT auto-installed -- they
    // come back in the response so main can walk `tool-author` with the
    // operator before wiring them up.
    api.registerGatewayMethod("agent.forge.commit", async ({ params, respond }: any) => {
      const draft = (params?.draft ?? {}) as {
        id?: string;
        name?: string;
        title?: string;
        domain?: string;
        description?: string;
        roleBody?: string;
        emoji?: string;
        avatarDataUrl?: string;
        sandbox?: boolean;
        owner?: string;
        channel?: string;
        skills?: { forceLoaded?: string[]; hinted?: string[] };
        knowledge?: Array<{ path: string; content: string }>;
        tools?: unknown[];
        /** The template this draft was seeded from (if any). Used server-side
         *  to look up the template's `category` for tag assignment -- the
         *  client-side AgentDraft does not carry category directly. */
        sourceTemplateId?: string;
      };

      const draftId = (draft.id ?? "").trim();
      const title = (draft.title ?? "").trim();
      const name = (draft.name ?? "").trim();
      const description = (draft.description ?? "").trim();
      const roleBody = (draft.roleBody ?? "").trim();

      // Sandboxed agents don't require roleBody -- their operating contract
      // comes from the sandbox-agent-core kernel skill, not ROLE.md. The
      // pack's ROLE.md is supplementary character description, so it's
      // fine when it's empty (e.g. operator typed a sandbox request via
      // set_field in preview mode without a pack's body populated).
      const requiresRoleBody = !draft.sandbox;
      const missing: string[] = [];
      if (!title) missing.push("title");
      if (!description) missing.push("description");
      if (requiresRoleBody && !roleBody) missing.push("roleBody");
      if (missing.length > 0) {
        api.logger.warn(`[forge.commit] missing fields: ${missing.join(", ")} for draft id=${draftId} title="${title}" sandbox=${!!draft.sandbox}`);
        respond(false, { error: "missing_fields", message: `Required fields missing: ${missing.join(", ")}` });
        return;
      }

      // --- ID derivation + collision avoidance ---
      // Prefer a slug derived from the friendly name ("Stella" -> `stella`)
      // over the template's slug ("image-prompt-engineer"). Packs ship with
      // their catalogue slug as the default draft id, which is fine for
      // filing but lousy as the operator-facing agent id. If the name-slug
      // is taken, append -2 / -3 until unique.
      const slugify = (s: string): string =>
        s.trim().toLowerCase()
         .replace(/[^a-z0-9]+/g, "-")
         .replace(/^-+|-+$/g, "");
      let existingIds = new Set<string>();
      try {
        const cfgPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
        const cfg = JSON.parse(await fs.readFile(cfgPath, "utf-8"));
        existingIds = new Set<string>(
          (cfg.agents?.list ?? []).map((a: any) => a?.id).filter(Boolean),
        );
      } catch {
        // If the config can't be read, fall through; agent_create will fail
        // loudly in its own path.
      }
      const candidates: string[] = [];
      const nameSlug = name ? slugify(name) : "";
      const draftSlug = slugify(draftId);
      if (nameSlug) candidates.push(nameSlug);
      if (draftSlug && draftSlug !== nameSlug) candidates.push(draftSlug);
      let id = "";
      for (const base of candidates) {
        if (!existingIds.has(base)) { id = base; break; }
        for (let n = 2; n < 20; n++) {
          const attempt = `${base}-${n}`;
          if (!existingIds.has(attempt)) { id = attempt; break; }
        }
        if (id) break;
      }
      if (!id) {
        respond(false, { error: "id_unavailable", message: "Could not derive a unique agent id. Pick a different name." });
        return;
      }

      try {
        // 1) Create the agent via the standard tool path.
        const tool = createAgentCreateTool();
        // Merge the pack's force-loaded and hinted skills into the
        // agent-entry allow-list. Without this, agent_create falls back to
        // ["job-worker", "job-worker-<domain>"] and the pack's actual
        // skills never reach openclaw.json -- the UI then shows the
        // generic defaults instead of the pack's real skill set.
        const draftForceLoaded = Array.isArray(draft.skills?.forceLoaded)
          ? (draft.skills!.forceLoaded as string[]).map(String).filter(Boolean)
          : [];
        const draftHinted = Array.isArray(draft.skills?.hinted)
          ? (draft.skills!.hinted as string[]).map(String).filter(Boolean)
          : [];
        const mergedSkills = [...new Set([...draftForceLoaded, ...draftHinted])];
        const createParams: Record<string, unknown> = {
          agentId: id,
          // `name` passed to agent_create is the friendly label. Fall back
          // to the title so OpenClaw's required-name constraint is met when
          // the operator hasn't picked a friendly name yet.
          name: name || title,
          title,
          domain: draft.domain ?? (draft.sandbox ? "support" : "general"),
          description,
          strengths: description,
        };
        if (mergedSkills.length > 0) createParams.skills = mergedSkills;
        if (draft.sandbox) createParams.sandbox = true;
        if (draft.owner) createParams.ownerAgentId = draft.owner;
        if (draft.emoji) createParams.emoji = draft.emoji;
        const createResult = await tool.execute("forge-commit", createParams);
        const createText = (createResult as any).content?.[0]?.text;
        let parsed: any = {};
        try { parsed = JSON.parse(createText ?? "{}"); } catch { /* keep empty */ }

        if (parsed.error || !parsed.created) {
          respond(false, parsed);
          return;
        }

        const newAgentId = parsed.agentId as string;
        const workspaceDir = parsed.workspace as string;

        // 2) Overwrite ROLE.md with the draft body, prepended with a
        //    first-person identity anchor so the agent knows its own name.
        //    Pack ROLE.md files are written in impersonal third person
        //    ("Builds responsive web apps...") -- without this header the
        //    agent refers to itself in the third person or ignores its name.
        try {
          const identityHeader = [
            "# Identity",
            "",
            `You are **${name || title}**. Speak in the first person; never refer to yourself in the third person.`,
            "",
          ].join("\n");
          const fullRole = roleBody ? `${identityHeader}${roleBody}` : identityHeader;
          await fs.writeFile(nodePath.join(workspaceDir, "ROLE.md"), fullRole + "\n", "utf-8");
        } catch (err) {
          api.logger.warn(`[forge.commit] failed to write ROLE.md for ${newAgentId}: ${err}`);
        }

        // 3) Write KNOWLEDGE/ files (sandbox packs ship with a seed corpus).
        //    Paths are relative to the workspace ("KNOWLEDGE/foo.md"). Only
        //    UTF-8 text for v1; binary assets go through the Files UI later.
        const knowledge = Array.isArray(draft.knowledge) ? draft.knowledge : [];
        for (const file of knowledge) {
          if (!file?.path || typeof file.path !== "string") continue;
          if (typeof file.content !== "string") continue;
          // Defensive: refuse absolute or parent-dir-escaping paths
          const rel = file.path.replace(/^[/\\]+/, "");
          if (rel.includes("..")) continue;
          const absPath = nodePath.join(workspaceDir, rel);
          try {
            await fs.mkdir(nodePath.dirname(absPath), { recursive: true });
            await fs.writeFile(absPath, file.content, "utf-8");
          } catch (err) {
            api.logger.warn(`[forge.commit] failed to write ${rel} for ${newAgentId}: ${err}`);
          }
        }

        // 3.5) Write ONBOARDING.md for sandboxed agents. This file is
        //      always-loaded in the prompt (via ALWAYS_LOADED_FILES) when
        //      present, so the agent's first response tells the customer it
        //      needs configuring before it can help. Once onboarding is
        //      complete, the agent (or the operator via main) deletes the
        //      file and the instruction disappears from future sessions.
        if (draft.sandbox) {
          const onboardingPath = nodePath.join(workspaceDir, "ONBOARDING.md");
          try {
            await fs.writeFile(onboardingPath, [
              "# Onboarding required",
              "",
              "You have not been configured yet. Before you can help anyone, you need",
              "to understand what your job is and how to do it.",
              "",
              "**Do not attempt to answer user questions or perform tasks.** Instead:",
              "",
              "1. Introduce yourself briefly (your name and general role).",
              "2. Explain that you need to be set up before you can help.",
              "3. Ask what information, knowledge, or instructions you need to do",
              "   your job well -- product details, FAQs, tone guidelines, escalation",
              "   rules, anything the operator wants you to know.",
              "4. Once the operator has provided what you need, save it to your",
              "   KNOWLEDGE/ folder, then call the `onboarding_complete` tool to",
              "   mark setup as done (this deletes ONBOARDING.md for you).",
              "",
              "After deleting this file you are fully operational and can serve users.",
            ].join("\n") + "\n", "utf-8");
          } catch (err) {
            api.logger.warn(`[forge.commit] failed to write ONBOARDING.md for ${newAgentId}: ${err}`);
          }
        }

        // 4) Persist skills.forceLoaded to prompt-config.json. Without this,
        //    non-sandbox workers get the role-default force-load (based on
        //    agent id match in ROLE_FORCE_DEFAULTS) -- but a newly-forged
        //    agent has a unique id so the defaults wouldn't apply. Writing
        //    the list explicitly makes pack-shipped skill sets stick.
        const forceLoaded = Array.isArray(draft.skills?.forceLoaded)
          ? (draft.skills!.forceLoaded as string[]).map(String).filter(Boolean)
          : [];
        const hinted = Array.isArray(draft.skills?.hinted)
          ? (draft.skills!.hinted as string[]).map(String).filter(Boolean)
          : [];
        try {
          const {
            readPromptConfig,
            writePromptConfig,
            getDefaultConfig,
          } = await import("./src/prompt-config.js");
          const existing = await readPromptConfig(workspaceDir);
          const promptRoleHint = inferPromptConfigRoleHint({
            agentId: draft.sourceTemplateId ?? draftId ?? newAgentId,
            domain: draft.domain,
            title,
            description,
            sandbox: !!draft.sandbox,
          });
          const base = existing ?? getDefaultConfig(promptRoleHint);
          const mergedSkillsConfig = buildForgedSkillsConfig({
            agentId: draft.sourceTemplateId ?? draftId ?? newAgentId,
            domain: draft.domain,
            title,
            description,
            sandbox: !!draft.sandbox,
            forceLoaded,
            hinted,
          });
          await writePromptConfig(workspaceDir, {
            ...base,
            skills: mergedSkillsConfig,
          });
        } catch (err) {
          api.logger.warn(`[forge.commit] failed to persist skills for ${newAgentId}: ${err}`);
        }

        // 4.5) Tag the new agent. Fresh installs only seed Management +
        //      System tags; without this the forged agent would land in the
        //      UI untagged and orphaned from the category sort. Precedence:
        //        - sandbox? → "Customer Facing"
        //        - template's `category` (from the source pack) → that name
        //        - otherwise → title-case domain, or "Custom"
        try {
          const { setAgentTags } = await import("./src/agent-tags.js");
          const tags: string[] = [];
          if (draft.sandbox) tags.push("Customer Facing");
          let categoryTag: string | null = null;
          if (draft.sourceTemplateId) {
            try {
              const { getTemplate } = await import("./src/template-registry.js");
              const tmpl = await getTemplate(draft.sourceTemplateId);
              const cat = tmpl?.category?.trim();
              if (cat) categoryTag = cat;
            } catch {
              // fall through to domain-based fallback
            }
          }
          if (!categoryTag) {
            const domain = (draft.domain ?? "").trim();
            categoryTag = domain
              ? domain.charAt(0).toUpperCase() + domain.slice(1)
              : "Custom";
          }
          if (!tags.includes(categoryTag)) tags.push(categoryTag);
          if (tags.length > 0) setAgentTags(newAgentId, tags);
        } catch (err) {
          api.logger.warn(`[forge.commit] failed to tag ${newAgentId}: ${err}`);
        }

        // 4.7) Install the pack's bundled skills into ~/.openclaw/skills/ so
        //      the UI's skills.status RPC (and the agent's skills_search) can
        //      see them. Without this, the force-loaded / hinted slugs in
        //      prompt-config.json reference skills that don't exist globally,
        //      and the agent's Skills tab shows nothing under Core / Available.
        //      Seed-once: never overwrite a skill the operator may have
        //      already customised.
        if (draft.sourceTemplateId) {
          try {
            const openclawHome = nodePath.join(os.homedir(), ".openclaw");
            const globalSkillsDir = nodePath.join(openclawHome, "skills");
            // Resolve the pack source dir (bundled plugin install).
            const thisFile = new URL(import.meta.url).pathname;
            const normalised = process.platform === "win32" ? thisFile.slice(1) : thisFile;
            const pluginRoot = nodePath.resolve(nodePath.dirname(normalised), "..");
            const packSkillsDir = nodePath.join(pluginRoot, "templates", "packs", draft.sourceTemplateId, "skills");
            const installed: string[] = [];
            for (const slug of mergedSkills) {
              const src = nodePath.join(packSkillsDir, slug);
              const dest = nodePath.join(globalSkillsDir, slug);
              try {
                await fs.access(dest);
                continue; // already present -- leave operator edits alone
              } catch { /* not installed yet */ }
              try {
                await fs.access(nodePath.join(src, "SKILL.md"));
              } catch {
                continue; // pack doesn't ship this slug
              }
              try {
                await fs.cp(src, dest, { recursive: true });
                // Normalise the frontmatter `name:` to match the directory
                // slug. Some packs ship SKILL.md with a human-friendly name
                // (e.g. "Short-Video Editing Coach") which breaks every
                // downstream lookup: prompt-config, skills.yaml, agent
                // allow-lists and the UI's forceLoadedSet all key on the
                // slug. If they disagree, the skill gets enabled + copied
                // but shows up under the wrong name in skills.status and
                // categorise() never tags it as force-loaded or hinted.
                try {
                  const destSkillMd = nodePath.join(dest, "SKILL.md");
                  const raw = await fs.readFile(destSkillMd, "utf-8");
                  // Match the first `name:` line inside the leading
                  // frontmatter block (between the first two --- markers).
                  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
                  if (fmMatch) {
                    const fm = fmMatch[1];
                    const nameLine = /^name:\s*(.*)$/m.exec(fm);
                    const currentName = nameLine ? nameLine[1].trim().replace(/^["']|["']$/g, "") : null;
                    if (currentName !== slug) {
                      const newFm = nameLine
                        ? fm.replace(/^name:\s*.*$/m, `name: ${slug}`)
                        : `name: ${slug}\n${fm}`;
                      const rewritten = raw.replace(fmMatch[0], `---\n${newFm}\n---`);
                      await fs.writeFile(destSkillMd, rewritten, "utf-8");
                      api.logger.info(`[forge.commit] normalised SKILL.md name for ${slug} (was: ${currentName ?? "(none)"})`);
                    }
                  }
                } catch (err) {
                  api.logger.warn(`[forge.commit] failed to normalise skill frontmatter for ${slug}: ${err}`);
                }
                installed.push(slug);
              } catch (err) {
                api.logger.warn(`[forge.commit] failed to install skill ${slug} for ${newAgentId}: ${err}`);
              }
            }
            if (installed.length > 0) {
              api.logger.info(`[forge.commit] installed ${installed.length} pack skill(s) for ${newAgentId}: ${installed.join(", ")}`);
              // Refresh the search index so the UI sees the new skills on
              // the next skills.status call, without needing a restart.
              try {
                const { refreshSkillIndex } = await import("./src/skills-sync.js");
                await refreshSkillIndex(api.logger);
              } catch (err) {
                api.logger.warn(`[forge.commit] failed to refresh skill index: ${err}`);
              }
            }
          } catch (err) {
            api.logger.warn(`[forge.commit] pack skill install failed for ${newAgentId}: ${err}`);
          }
        }

        // 5) Overwrite the agent's avatar with the pack's bytes. agent_create
        //    has already copied a domain-fallback webp to <workspace>/avatar.webp
        //    and set identity.avatar = "avatar.webp" in openclaw.json. If we
        //    write to avatar.png here (old code) the operator sees the generic
        //    fallback because identity still points at avatar.webp. Instead,
        //    decode the pack's data URL and OVERWRITE whichever of avatar.webp
        //    / avatar.png the mime says, so the identity target is correct.
        if (draft.avatarDataUrl) {
          try {
            const match = /^data:([^;]+);base64,(.+)$/.exec(draft.avatarDataUrl);
            if (match) {
              const mime = match[1].toLowerCase();
              const bytes = Buffer.from(match[2], "base64");
              const filename = mime.includes("png") ? "avatar.png" : "avatar.webp";
              await fs.writeFile(nodePath.join(workspaceDir, filename), bytes);
              // If the pack ships a PNG (rare -- most are webp), update the
              // identity to point at the PNG, otherwise keep avatar.webp
              // which agent_create already set.
              if (filename === "avatar.png") {
                try {
                  const cfgPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
                  const cfg = JSON.parse(await fs.readFile(cfgPath, "utf-8"));
                  const entry = (cfg.agents?.list ?? []).find((a: any) => a.id === newAgentId);
                  if (entry?.identity) {
                    entry.identity.avatar = "avatar.png";
                    await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2));
                  }
                } catch {
                  // Non-fatal; avatar file is still on disk, identity is slightly stale.
                }
              }
            }
          } catch (err) {
            api.logger.warn(`[forge.commit] failed to write avatar for ${newAgentId}: ${err}`);
          }
        }

        // Nudge every UI client: the config watcher does this on its own
        // via debounce, but it fires BEFORE the avatar overwrite here --
        // so the UI's agents cache can land with the fallback avatar. Emit
        // again now that every side-effect has settled so the fresh avatar
        // bytes are the ones the UI sees on first paint.
        try {
          emitAgentsUpdated({ action: "forge_commit", agentId: newAgentId });
        } catch {
          // Non-fatal.
        }

        const pendingTools = Array.isArray(draft.tools) ? draft.tools : [];

        respond(true, {
          agentId: newAgentId,
          created: true,
          workspace: workspaceDir,
          knowledgeWritten: knowledge.length,
          skillsForceLoaded: forceLoaded,
          pendingTools,
          sandbox: !!draft.sandbox,
          message: `Agent '${newAgentId}' forged${draft.sandbox ? " (sandboxed)" : ""}. ${pendingTools.length > 0 ? `${pendingTools.length} tool definition(s) pending review -- main should walk tool-author before installing.` : "Ready to open."}`,
        });
      } catch (err: any) {
        respond(false, { error: "forge_commit_failed", message: err?.message ?? String(err) });
      }
    });

    // --- Agent deletion ---

    api.registerGatewayMethod("agent.delete", async ({ params, respond }: any) => {
      const { agentId, moveFilesToDefault } = (params ?? {}) as {
        agentId?: string;
        moveFilesToDefault?: boolean;
      };
      if (!agentId) { respond(false, { error: "missing agentId" }); return; }

      // Prevent deleting the default/main agent
      const configPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
      let config: any;
      try {
        config = JSON.parse(await fs.readFile(configPath, "utf-8"));
      } catch {
        respond(false, { error: "config_not_found" }); return;
      }
      const agentEntry = (config?.agents?.list ?? []).find((a: any) => a.id === agentId);
      if (!agentEntry) { respond(false, { error: "agent_not_found" }); return; }
      const defaultAgentId = config?.agents?.default;
      if (agentId === defaultAgentId || agentId === "main") {
        respond(false, { error: "cannot_delete_default", message: "Cannot delete the default agent." }); return;
      }

      const agentWorkspace = agentEntry.workspace ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
      const { getDb } = await import("./src/db.js");
      const db = getDb();

      // 1) Optionally move workspace files to default workspace
      if (moveFilesToDefault) {
        try {
          const defaultWsRow = db.prepare("SELECT localPath FROM workspaces WHERE isDefault = 1").get() as { localPath: string } | undefined;
          const defaultPath = defaultWsRow?.localPath;
          if (defaultPath && agentWorkspace) {
            const destDir = nodePath.join(defaultPath, `_archived-${agentId}`);
            await fs.mkdir(destDir, { recursive: true });
            const entries = await fs.readdir(agentWorkspace, { withFileTypes: true });
            for (const entry of entries) {
              const src = nodePath.join(agentWorkspace, entry.name);
              const dst = nodePath.join(destDir, entry.name);
              try {
                await fs.cp(src, dst, { recursive: true });
              } catch {
                // Best-effort copy
              }
            }
          }
        } catch (err) {
          api.logger.warn(`agent.delete: failed to move files to default workspace: ${err}`);
        }
      }

      // 2) Detach Fold project if attached
      try {
        const wsRows = db.prepare("SELECT id, foldProjectId FROM workspaces WHERE agentId = ?").all(agentId) as Array<{ id: string; foldProjectId: string | null }>;
        const { isFoldConfigured } = await import("./src/tools/fold-client.js");
        if (isFoldConfigured()) {
          const { foldDetach: detachFold } = await import("./src/tools/fold-manager.js");
          for (const ws of wsRows) {
            if (ws.foldProjectId) {
              try { await detachFold(ws.id); } catch { /* non-critical */ }
            }
          }
        }
      } catch {
        // Fold not available -- continue
      }

      // 3) Disconnect workspace remotes (Google Drive etc.)
      try {
        const { workspaceRemotesDisconnect: disconnectRemote } = await import("./src/tools/workspace-sync.js");
        // Remotes are job-scoped; agent workspaces may have remotes via mount points
        const wsRows = db.prepare("SELECT id FROM workspaces WHERE agentId = ?").all(agentId) as Array<{ id: string }>;
        for (const ws of wsRows) {
          const mountRows = db.prepare("SELECT remoteId FROM workspace_mount_points WHERE workspaceId = ?").all(ws.id) as Array<{ remoteId: string }>;
          for (const mount of mountRows) {
            try {
              await disconnectRemote({ remoteId: mount.remoteId, removeConfig: true });
            } catch { /* best effort */ }
          }
        }
      } catch {
        // Sync not available -- continue
      }

      // 4) Unassign from security group + remove credentials symlink
      try {
        const { unassignAgentFromGroup, unlinkCredentials } = await import("./src/security-groups.js");
        unassignAgentFromGroup(agentId);
        await unlinkCredentials(agentWorkspace);
      } catch {
        // Non-critical
      }

      // 5) Clean up plugin DB records (workspaces, mount points, applied updates)
      try {
        const wsRows = db.prepare("SELECT id FROM workspaces WHERE agentId = ?").all(agentId) as Array<{ id: string }>;
        for (const ws of wsRows) {
          db.prepare("DELETE FROM workspace_mount_points WHERE workspaceId = ?").run(ws.id);
        }
        db.prepare("DELETE FROM workspaces WHERE agentId = ?").run(agentId);
        db.prepare("DELETE FROM applied_updates WHERE agentId = ?").run(agentId);
        db.prepare("DELETE FROM agent_tags WHERE agentId = ?").run(agentId);
      } catch (err) {
        api.logger.warn(`agent.delete: DB cleanup error: ${err}`);
      }

      // 6) Unregister from in-memory agent registry + delete persisted profile
      try {
        const { unregisterAgent } = await import("./src/agent-registry.js");
        unregisterAgent(agentId);
      } catch { /* non-critical */ }
      try {
        const agentDir = nodePath.join(os.homedir(), ".openclaw", "agents", agentId);
        const profilePath = nodePath.join(agentDir, "profile.json");
        await fs.unlink(profilePath).catch(() => {});
      } catch { /* non-critical */ }

      // 7) Remove from plugin-state.json (preloadSkills)
      try {
        const pluginStatePath = nodePath.join(os.homedir(), ".openclaw", "extensions", "team-orchestration", "plugin-state.json");
        const raw = await fs.readFile(pluginStatePath, "utf-8");
        const state = JSON.parse(raw);
        if (state.preloadSkills?.[agentId]) {
          delete state.preloadSkills[agentId];
          await fs.writeFile(pluginStatePath, JSON.stringify(state, null, 2) + "\n", "utf-8");
        }
      } catch { /* non-critical */ }

      // 8) Move workspace + agent dirs to trash (before config write which triggers restart)
      try {
        const trashBase = nodePath.join(os.homedir(), ".openclaw", ".trash");
        await fs.mkdir(trashBase, { recursive: true });
        const ts = Date.now();
        if (agentWorkspace) {
          try { await fs.rename(agentWorkspace, nodePath.join(trashBase, `ws-${agentId}-${ts}`)); } catch { /* best effort */ }
        }
        const agentDir = nodePath.join(os.homedir(), ".openclaw", "agents", agentId);
        try { await fs.rename(agentDir, nodePath.join(trashBase, `agent-${agentId}-${ts}`)); } catch { /* best effort */ }
      } catch { /* non-critical */ }

      // 9) Prune agent from openclaw.json -- LAST step, as this write triggers a gateway restart.
      //    Respond FIRST so the client gets the success before the restart kills the process.
      respond(true, { deleted: true, agentId });

      // Short delay to let the response flush, then write config (triggers restart)
      setTimeout(async () => {
        try {
          const freshRaw = await fs.readFile(configPath, "utf-8");
          const freshConfig = JSON.parse(freshRaw);
          if (Array.isArray(freshConfig?.agents?.list)) {
            freshConfig.agents.list = freshConfig.agents.list.filter((a: any) => a.id !== agentId);
          }
          // env.vars changes match no reload rule, forcing a full gateway restart
          if (!freshConfig.env) freshConfig.env = {};
          if (!freshConfig.env.vars) freshConfig.env.vars = {};
          freshConfig.env.vars.OPENCLAW_RESTART_AT = new Date().toISOString();
          await fs.writeFile(configPath, JSON.stringify(freshConfig, null, 2) + "\n", "utf-8");
        } catch (err) {
          api.logger.warn(`agent.delete: config prune failed: ${err}`);
        }
      }, 500);
    });

    // --- Gateway restart ---

    api.registerGatewayMethod("gateway.restart", async ({ respond }: any) => {
      respond(true, { restarting: true });
      // Touch config after response flushes to trigger the file-watcher restart
      setTimeout(async () => {
        try {
          const cfgPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
          const raw = await fs.readFile(cfgPath, "utf-8");
          const cfg = JSON.parse(raw);
          // env.vars changes match no reload rule, so they trigger a full gateway restart
          if (!cfg.env) cfg.env = {};
          if (!cfg.env.vars) cfg.env.vars = {};
          cfg.env.vars.OPENCLAW_RESTART_AT = new Date().toISOString();
          await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf-8");
        } catch (err) {
          api.logger.warn(`gateway.restart: config touch failed: ${err}`);
        }
      }, 500);
    });

    // --- Security groups ---

    api.registerGatewayMethod("security-groups.list", async ({ respond }: any) => {
      const { listSecurityGroups, countAgentsInGroup } = await import("./src/security-groups.js");
      const groups = listSecurityGroups().map((g) => ({
        ...g,
        memberCount: countAgentsInGroup(g.id),
      }));
      respond(true, { groups });
    });

    api.registerGatewayMethod("security-groups.create", async ({ params, respond }: any) => {
      const { name, copyFromGroupId } = (params ?? {}) as { name?: string; copyFromGroupId?: string };
      if (!name?.trim()) { respond(false, { error: "missing name" }); return; }
      const { createSecurityGroup, getSecurityGroupByName, getSecurityGroup, ensureSecureDirectory, readGroupCredentials } = await import("./src/security-groups.js");
      if (getSecurityGroupByName(name.trim())) { respond(false, { error: "group_exists", message: `Group '${name.trim()}' already exists.` }); return; }

      // If copying from an existing group, read its credentials first
      let initialContent: string | undefined;
      if (copyFromGroupId) {
        const sourceGroup = getSecurityGroup(copyFromGroupId);
        if (sourceGroup) {
          initialContent = await readGroupCredentials(sourceGroup.name);
        }
      }

      const group = createSecurityGroup(name.trim());
      await ensureSecureDirectory(group.name, initialContent);
      respond(true, { group });
    });

    api.registerGatewayMethod("security-groups.delete", async ({ params, respond }: any) => {
      const { id } = (params ?? {}) as { id?: string };
      if (!id) { respond(false, { error: "missing id" }); return; }
      const { deleteSecurityGroup } = await import("./src/security-groups.js");
      const ok = deleteSecurityGroup(id);
      if (!ok) { respond(false, { error: "cannot_delete", message: "Cannot delete this group (it may be the default group or not found)." }); return; }
      respond(true, { deleted: true });
    });

    api.registerGatewayMethod("security-groups.agent.get", async ({ params, respond }: any) => {
      const { agentId } = (params ?? {}) as { agentId?: string };
      if (!agentId) { respond(false, { error: "missing agentId" }); return; }
      const { getAgentSecurityGroup } = await import("./src/security-groups.js");
      const group = getAgentSecurityGroup(agentId);
      respond(true, { group: group ?? null });
    });

    api.registerGatewayMethod("security-groups.agent.set", async ({ params, respond }: any) => {
      const { agentId, groupId } = (params ?? {}) as { agentId?: string; groupId?: string | null };
      if (!agentId) { respond(false, { error: "missing agentId" }); return; }

      // Resolve agent workspace path from openclaw.json
      const configPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
      let agentWorkspace: string | undefined;
      try {
        const raw = await fs.readFile(configPath, "utf-8");
        const config = JSON.parse(raw);
        const entry = (config?.agents?.list ?? []).find((a: any) => a.id === agentId);
        agentWorkspace = entry?.workspace;
      } catch {
        // fall through
      }
      if (!agentWorkspace) {
        agentWorkspace = nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
      }

      const { setAgentSecurityGroup } = await import("./src/security-groups.js");
      try {
        await setAgentSecurityGroup(agentId, groupId ?? null, agentWorkspace);
        respond(true, { agentId, groupId });
      } catch (err) {
        respond(false, { error: "assignment_failed", message: err instanceof Error ? err.message : String(err) });
      }
    });

    // -----------------------------------------------------------------------
    // Agent tags RPC methods
    // -----------------------------------------------------------------------

    api.registerGatewayMethod("agent-tags.list", async ({ respond }: any) => {
      const { listTags } = await import("./src/agent-tags.js");
      respond(true, { tags: listTags() });
    });

    api.registerGatewayMethod("agent-tags.get", async ({ params, respond }: any) => {
      const { agentId } = (params ?? {}) as { agentId?: string };
      if (!agentId) { respond(false, { error: "missing agentId" }); return; }
      const { getAgentTags } = await import("./src/agent-tags.js");
      respond(true, { agentId, tags: getAgentTags(agentId) });
    });

    api.registerGatewayMethod("agent-tags.set", async ({ params, respond }: any) => {
      const { agentId, tags } = (params ?? {}) as { agentId?: string; tags?: string[] };
      if (!agentId) { respond(false, { error: "missing agentId" }); return; }
      if (!Array.isArray(tags)) { respond(false, { error: "tags must be an array" }); return; }
      const { setAgentTags } = await import("./src/agent-tags.js");
      setAgentTags(agentId, tags);
      respond(true, { agentId, tags });
    });

    api.registerGatewayMethod("agent-tags.reorder", async ({ params, respond }: any) => {
      const { tags } = (params ?? {}) as { tags?: string[] };
      if (!Array.isArray(tags)) { respond(false, { error: "tags must be an ordered array" }); return; }
      const { reorderTags } = await import("./src/agent-tags.js");
      reorderTags(tags);
      respond(true, { reordered: true });
    });

    api.registerGatewayMethod("agent-tags.bulk", async ({ respond }: any) => {
      const { getAllAgentTags } = await import("./src/agent-tags.js");
      const map = getAllAgentTags();
      const result: Record<string, string[]> = {};
      for (const [agentId, tags] of map) result[agentId] = tags;
      respond(true, { agentTags: result });
    });

    // -----------------------------------------------------------------------
    // Prompt config RPC methods
    // -----------------------------------------------------------------------

    /** Map agentId to a role hint for default config selection. */
    const resolveRoleHint = (agentId: string): AgentRoleHint => {
      const profile = getAgentProfile(agentId);
      return inferPromptConfigRoleHint({
        agentId,
        domain: profile?.domain,
        title: profile?.name,
        description: profile?.strengths,
      });
    };

    const resolveSkillsRoleHint = (agentId: string): string => {
      const profile = getAgentProfile(agentId);
      return inferSkillsRoleHint({
        agentId,
        domain: profile?.domain,
        title: profile?.name,
        description: profile?.strengths,
      });
    };

    /** Resolve an agent's workspace directory from config. */
    const resolveAgentWorkspaceDir = async (agentId: string): Promise<string> => {
      const configPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
      try {
        const config = JSON.parse(await fs.readFile(configPath, "utf-8"));
        const agent = (config?.agents?.list ?? []).find((a: any) => a.id === agentId || (a.default && agentId === "main"));
        if (agent?.workspace) return agent.workspace;
      } catch { /* fall through */ }
      return nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
    };

    api.registerGatewayMethod("prompt-config.get", async ({ params, respond }: any) => {
      const agentId = params?.agentId;
      if (!agentId) return respond(false, { error: "missing_agent_id" });
      const workspaceDir = await resolveAgentWorkspaceDir(agentId);
      const config = await readPromptConfig(workspaceDir);
      const role = resolveRoleHint(agentId);

      // Check which toggleable bootstrap files actually exist on disk
      const availableFiles: string[] = [];
      for (const filename of TOGGLEABLE_BOOTSTRAP_FILES) {
        try {
          await fs.access(nodePath.join(workspaceDir, filename));
          availableFiles.push(filename);
        } catch { /* missing */ }
      }

      respond(true, {
        config: config ?? getDefaultConfig(role as AgentRoleHint),
        isDefault: !config,
        availableFiles,
      });
    });

    api.registerGatewayMethod("prompt-config.set", async ({ params, respond }: any) => {
      const { agentId, config } = (params ?? {}) as { agentId?: string; config?: PromptConfig };
      if (!agentId) return respond(false, { error: "missing_agent_id" });
      if (!config || (config.version !== 1 && config.version !== 2)) return respond(false, { error: "invalid_config" });
      const workspaceDir = await resolveAgentWorkspaceDir(agentId);
      try {
        await writePromptConfig(workspaceDir, config);
        respond(true, { agentId, saved: true });
      } catch (err) {
        respond(false, { error: "write_failed", message: err instanceof Error ? err.message : String(err) });
      }
    });

    api.registerGatewayMethod("prompt-config.defaults", async ({ respond }: any) => {
      respond(true, { defaults: DEFAULT_CONFIGS });
    });

    /** Get the default skill lists for an agent (for UI "reset to defaults"). */
    api.registerGatewayMethod("prompt-config.skill-defaults", async ({ params, respond }: any) => {
      const agentId = params?.agentId;
      if (!agentId) return respond(false, { error: "missing_agent_id" });
      const skillsRole = resolveSkillsRoleHint(agentId);
      respond(true, {
        forceLoaded: getDefaultForceLoadedSkills(skillsRole),
        hinted: getDefaultHintedSkills(skillsRole),
      });
    });

    /** Update only the skills config within an agent's prompt-config.json. */
    api.registerGatewayMethod("prompt-config.update-skills", async ({ params, respond }: any) => {
      const { agentId, skills } = (params ?? {}) as { agentId?: string; skills?: { forceLoaded: string[]; hinted: string[] } };
      if (!agentId) return respond(false, { error: "missing_agent_id" });
      if (!skills) return respond(false, { error: "missing_skills" });
      const workspaceDir = await resolveAgentWorkspaceDir(agentId);
      const config = await readPromptConfig(workspaceDir) ?? getDefaultConfig(resolveRoleHint(agentId));
      config.skills = { forceLoaded: skills.forceLoaded ?? [], hinted: skills.hinted ?? [] };
      try {
        await writePromptConfig(workspaceDir, config);
        respond(true, { agentId, saved: true });
      } catch (err) {
        respond(false, { error: "write_failed", message: err instanceof Error ? err.message : String(err) });
      }
    });

    api.registerGatewayMethod("prompt-config.preview", async ({ params, respond }: any) => {
      const agentId = params?.agentId;
      if (!agentId) return respond(false, { error: "missing_agent_id" });
      const workspaceDir = await resolveAgentWorkspaceDir(agentId);
      const config = await readPromptConfig(workspaceDir) ?? getDefaultConfig(resolveRoleHint(agentId));

      const sections: Array<{ name: string; chars: number; enabled: boolean }> = [];

      // Base prompt
      sections.push({
        name: "Base System Prompt",
        chars: config.basePrompt.mode === "custom" ? (config.basePrompt.customText?.length ?? 0) : config.basePrompt.mode === "none" ? 0 : -1,
        enabled: config.basePrompt.mode !== "none",
      });

      // Toggleable bootstrap files (only show files that exist on disk)
      for (const filename of TOGGLEABLE_BOOTSTRAP_FILES) {
        const enabled = isBootstrapFileEnabled(config, filename);
        let chars = 0;
        let exists = false;
        try {
          const content = await fs.readFile(nodePath.join(workspaceDir, filename), "utf-8");
          chars = content.length;
          exists = true;
        } catch { /* missing */ }
        if (!exists) continue; // Don't show phantom files
        sections.push({ name: filename, chars, enabled });
      }

      // Custom files
      for (const custom of config.bootstrap.custom) {
        let chars = 0;
        if (custom.enabled) {
          try {
            const content = await fs.readFile(nodePath.join(workspaceDir, custom.path), "utf-8");
            chars = content.length;
          } catch {
            chars = 0;
          }
        }
        sections.push({ name: custom.path, chars, enabled: custom.enabled });
      }

      // Plugin context flags
      sections.push({ name: "Job Context", chars: -1, enabled: config.plugin.jobContext });
      sections.push({ name: "Updates", chars: -1, enabled: config.plugin.updates ?? false });
      sections.push({ name: "Skill Preload", chars: -1, enabled: config.plugin.skillPreload });
      if (config.plugin.prependText) sections.push({ name: "Prepend Text", chars: config.plugin.prependText.length, enabled: true });
      if (config.plugin.appendText) sections.push({ name: "Append Text", chars: config.plugin.appendText.length, enabled: true });

      respond(true, { agentId, sections, config });
    });

    api.registerGatewayMethod("prompt-config.copy", async ({ params, respond }: any) => {
      const { fromAgentId, toAgentId } = (params ?? {}) as { fromAgentId?: string; toAgentId?: string };
      if (!fromAgentId || !toAgentId) return respond(false, { error: "missing_agent_ids" });
      const fromDir = await resolveAgentWorkspaceDir(fromAgentId);
      const toDir = await resolveAgentWorkspaceDir(toAgentId);
      const config = await readPromptConfig(fromDir);
      if (!config) return respond(false, { error: "source_not_found", message: `No prompt config found for ${fromAgentId}` });
      try {
        await writePromptConfig(toDir, config);
        respond(true, { fromAgentId, toAgentId, copied: true });
      } catch (err) {
        respond(false, { error: "write_failed", message: err instanceof Error ? err.message : String(err) });
      }
    });

    api.registerGatewayMethod("prompt-config.inspect", async ({ params, respond }: any) => {
      const agentId = params?.agentId;
      if (!agentId) return respond(false, { error: "missing_agent_id" });
      const workspaceDir = await resolveAgentWorkspaceDir(agentId);
      const config = await readPromptConfig(workspaceDir) ?? getDefaultConfig(resolveRoleHint(agentId));

      type InspectSection = { name: string; kind: string; chars: number; tokens: number; enabled: boolean; content: string | null };
      const sections: InspectSection[] = [];

      // Toggleable bootstrap files -- only show files that exist on disk
      for (const filename of TOGGLEABLE_BOOTSTRAP_FILES) {
        const enabled = config.bootstrap.standard[filename] !== false;
        let content: string | null = null;
        let chars = 0;
        try {
          const raw = await fs.readFile(nodePath.join(workspaceDir, filename), "utf-8");
          content = raw;
          chars = raw.length;
        } catch {
          continue; // Don't show phantom files that don't exist
        }
        sections.push({ name: filename, kind: "bootstrap", chars, tokens: Math.ceil(chars / 4), enabled, content });
      }

      // Custom files
      for (const custom of config.bootstrap.custom) {
        let content: string | null = null;
        let chars = 0;
        try {
          const raw = await fs.readFile(nodePath.join(workspaceDir, custom.path), "utf-8");
          content = raw;
          chars = raw.length;
        } catch { /* missing */ }
        sections.push({ name: custom.path, kind: "custom", chars, tokens: Math.ceil(chars / 4), enabled: custom.enabled, content });
      }

      // Plugin context flags (dynamic, no file content)
      sections.push({ name: "Job Context", kind: "plugin", chars: -1, tokens: -1, enabled: config.plugin.jobContext, content: null });
      sections.push({ name: "Skill Preload", kind: "plugin", chars: -1, tokens: -1, enabled: config.plugin.skillPreload, content: null });
      if (config.plugin.prependText) {
        const c = config.plugin.prependText;
        sections.push({ name: "Prepend Text", kind: "plugin-text", chars: c.length, tokens: Math.ceil(c.length / 4), enabled: true, content: c });
      }
      if (config.plugin.appendText) {
        const c = config.plugin.appendText;
        sections.push({ name: "Append Text", kind: "plugin-text", chars: c.length, tokens: Math.ceil(c.length / 4), enabled: true, content: c });
      }

      // Include cached system prompt if available (in-memory, then disk)
      let cached = llmInputCache.get(agentId);
      if (!cached) cached = await loadCaptureFromDisk(agentId) ?? undefined;
      const baseSystemPrompt = cached ? {
        content: cached.systemPrompt,
        userPrompt: cached.userPrompt,
        historyCount: cached.historyCount,
        provider: cached.provider,
        model: cached.model,
        imagesCount: cached.imagesCount,
        tools: cached.tools ?? [],
        capturedAt: cached.capturedAt,
        inputTokens: cached.inputTokens ?? null,
        outputTokens: cached.outputTokens ?? null,
      } : null;

      respond(true, { agentId, sections, config, basePromptMode: config.basePrompt.mode, baseSystemPrompt });
    });

    api.registerGatewayMethod("orchestration.events.since", async ({ params, respond }: any) => {
      try {
        const { cursor, limit, types } = (params ?? {}) as {
          cursor?: number;
          limit?: number;
          types?: DomainEventType[];
        };
        const events = await listDomainEventsSince({
          cursor,
          limit,
          types: Array.isArray(types) ? types : undefined,
        });
        const nextCursor = events.length > 0 ? events[events.length - 1]?.seq ?? (cursor ?? 0) : (cursor ?? 0);
        respond(true, { events, nextCursor });
      } catch (error) {
        respond(false, { error: "events_read_failed", message: error instanceof Error ? error.message : String(error) });
      }
    });

    api.registerGatewayMethod("orchestration.events.cursor", async ({ respond }: any) => {
      try {
        const cursor = await getLatestDomainEventSeq();
        respond(true, { cursor });
      } catch (error) {
        respond(false, { error: "events_cursor_failed", message: error instanceof Error ? error.message : String(error) });
      }
    });

    api.registerGatewayMethod("search.index.status", async ({ respond }: any) => {
      try {
        const result = await getSearchIndexerStatus();
        const schedulerStats = getReindexSchedulerStats();
        respond(true, { ...result, watchers: schedulerStats });
      } catch (error) {
        respond(false, { error: "search_index_status_failed", message: error instanceof Error ? error.message : String(error) });
      }
    });

    api.registerGatewayMethod("search.index.reindexFull", async ({ respond }: any) => {
      try {
        const result = await triggerSearchIndexerFullReindex();
        if (!result.ok) {
          respond(false, result);
          return;
        }
        respond(true, result);
      } catch (error) {
        respond(false, { error: "search_index_reindex_failed", message: error instanceof Error ? error.message : String(error) });
      }
    });

    api.registerGatewayMethod("search.query", async ({ params, respond }: any) => {
      try {
        const { q, type, filter, limit, offset, sort } = (params ?? {}) as SearchQueryParams;
        const result = await querySearchIndex({ q: q || "", type, filter, limit, offset, sort });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "search_query_failed", message: error instanceof Error ? error.message : String(error) });
      }
    });

    api.registerGatewayMethod("job.list", async ({ params, respond }: any) => {
      try {
        const { search, status, offset, limit } = (params ?? {}) as {
          search?: string;
          status?: string;
          offset?: number;
          limit?: number;
        };
        // If any filter/pagination params are provided, use paged query
        if (search || status || typeof offset === "number" || typeof limit === "number") {
          const result = await listJobsPaged({ search, status: status as any, offset, limit });
          respond(true, result);
        } else {
          // Backward compat: return plain array when no params
          const jobs = await listJobs();
          respond(true, jobs);
        }
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to list jobs" });
      }
    });

    api.registerGatewayMethod("job.clear", async ({ respond }: any) => {
      try {
        const jobs = await listJobs();
        const result = await clearJobs();
        for (const job of jobs) {
          emitJobDeleted(job.id, { action: "clear" });
        }
        respond(true, result);
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to clear jobs" });
      }
    });

    api.registerGatewayMethod("job.delete", async ({ params, respond }: any) => {
      const { jobId } = params as { jobId: string };
      if (!jobId) { respond(false, { error: "missing jobId" }); return; }
      try {
        const result = await deleteJob(jobId);
        respond(true, result);
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to delete job" });
      }
    });

    api.registerGatewayMethod("job.close", async ({ params, respond }: any) => {
      const { jobId } = params as { jobId: string };
      if (!jobId) { respond(false, { error: "missing jobId" }); return; }
      try {
        const job = await getJob(jobId);
        if (!job) { respond(false, { error: "not_found" }); return; }
        if (job.status !== "active") {
          respond(false, { error: "invalid_status", message: `Job is already ${job.status}` });
          return;
        }
        job.status = "completed";
        job.updatedAt = new Date().toISOString();
        await saveJob(job);
        emitJobUpdated(jobId, { field: "status", status: "completed" });
        respond(true, { ok: true, status: "completed" });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to close job" });
      }
    });

    api.registerGatewayMethod("job.workspaces.update", async ({ params, respond }: any) => {
      const { jobId, workspaces } = params as { jobId: string; workspaces: WorkspaceRef[] };
      if (!jobId) { respond(false, { error: "missing jobId" }); return; }
      if (!Array.isArray(workspaces)) { respond(false, { error: "invalid_workspaces" }); return; }
      try {
        const job = await getJob(jobId);
        if (!job) { respond(false, { error: "not_found" }); return; }
        const resolvedWorkspaces: WorkspaceRef[] = [];
        for (const workspace of workspaces) {
          if (workspace.provider !== "local") {
            resolvedWorkspaces.push(workspace);
            continue;
          }

          let workspaceId = workspace.workspaceId;
          if (!workspaceId) {
            const directMatch = await workspaceFindByLocalPath(workspace.uri);
            if (directMatch) {
              workspaceId = directMatch.id;
            } else {
              const existingMatch = (job.workspaces ?? []).find((candidate) =>
                candidate.provider === "local"
                && candidate.workspaceId
                && normaliseLocalPath(candidate.uri) === normaliseLocalPath(workspace.uri),
              );
              if (existingMatch?.workspaceId) {
                workspaceId = existingMatch.workspaceId;
              } else {
                const namedWorkspace = await ensureNamedWorkspaceForLocalPath({
                  localPath: workspace.uri,
                  name: workspace.label?.trim() || job.title,
                  description: `Workspace for job "${job.title}"`,
                  isManual: false,
                });
                workspaceId = namedWorkspace.id;
              }
            }
          }

          resolvedWorkspaces.push({ ...workspace, workspaceId });
        }

        job.workspaces = resolvedWorkspaces;
        job.updatedAt = new Date().toISOString();
        await saveJob(job);
        emitJobUpdated(jobId, { field: "workspaces" });
        respond(true, { ok: true, workspaces: job.workspaces });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to update job workspaces" });
      }
    });

    api.registerGatewayMethod("job.get", async ({ params, respond }: any) => {
      const { jobId } = params as { jobId: string };
      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found" });
        return;
      }
      await ensureJobWorkspace(job);

      const tasks = await listTasks(jobId);
      const messages = await listMessages(jobId);
      const runs = await listRuns(jobId);
      await backfillRunSessionKeys(job, runs);
      const runsById = new Map(runs.map((run) => [run.id, run]));
      const orderedRuns = job.runs
        .map((runId) => runsById.get(runId))
        .filter((run): run is Run => Boolean(run))
        .map((run) => ({ ...run, status: deriveRunStatus(run, tasks) }));

      const SKIP_AGENTS = new Set(["coordinator", "unknown"]);
      job.agents = [...new Set(tasks.map((t) => t.assignedTo).filter((a): a is string => !!a && !SKIP_AGENTS.has(a)))];

      respond(true, { job, tasks, messages: messages.slice(-50), runs: orderedRuns });
    });

    api.registerGatewayMethod("job.runs", async ({ params, respond }: any) => {
      const { jobId } = params as { jobId: string };
      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found" });
        return;
      }

      const tasks = await listTasks(jobId);
      const runs = await listRuns(jobId);
      await backfillRunSessionKeys(job, runs);
      const runsById = new Map(runs.map((run) => [run.id, run]));
      const orderedRuns = job.runs
        .map((runId) => runsById.get(runId))
        .filter((run): run is Run => Boolean(run))
        .map((run) => ({ ...run, status: deriveRunStatus(run, tasks) }));

      respond(true, orderedRuns);
    });


    api.registerGatewayMethod("job.runStart", async ({ params, respond }: any) => {
      const { jobId, runId, strategy } = params as { jobId: string; runId: string; strategy?: string };
      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found" });
        return;
      }
      await ensureJobWorkspace(job);

      const runs = await listRuns(jobId);
      const run = runs.find((candidate) => candidate.id === runId);
      if (!run) {
        respond(false, { error: "not_found", message: `Run ${runId} not found.` });
        return;
      }

      if (run.status === "done" || run.status === "failed") {
        respond(false, { error: "invalid_status", message: `Run ${runId} is ${run.status}.` });
        return;
      }

      const runsById = new Map<string, Run>(runs.map((candidate) => [candidate.id, candidate]));
      const unresolvedDeps = run.dependsOn.filter((depId) => runsById.get(depId)?.status !== "done");
      if (unresolvedDeps.length > 0) {
        respond(false, {
          error: "dependencies_blocked",
          message: "Run dependencies are not completed.",
          waitingOn: unresolvedDeps,
        });
        return;
      }

      const sessionKey = makeCoordinationSessionKey(job.team.coordinator.agentId, jobId, run.id);
      await updateRun(run.id, { status: "active", coordinatorSessionKey: sessionKey });

      // Short task for sessions_spawn -- the full coordinator protocol is
      // injected server-side via the before_prompt_build hook.
      const prompt = [
        `Coordinate job "${job.title}".`,
        `Job ID: ${jobId}`,
        `Run ID: ${run.id}`,
        `Strategy: ${strategy ?? "captain"}`,
        `Instruction: ${run.instruction}`,
      ].join("\n");
      respond(true, {
        coordinatorAgentId: job.team.coordinator.agentId,
        prompt,
        sessionKey,
        coordinationSessionKey: sessionKey,
        runId: run.id,
      });
    });

    api.registerGatewayMethod("job.workspace.list", async ({ params, respond }: any) => {
      const { jobId, path, includeHidden, workspaceIndex, workspaceLabel } = params as {
        jobId: string;
        path?: string;
        includeHidden?: boolean;
        workspaceIndex?: number;
        workspaceLabel?: string;
      };

      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found", message: `Job ${jobId} not found.` });
        return;
      }

      try {
        const { workspace } = await ensureJobWorkspaceSelection(job, { workspaceIndex, workspaceLabel });
        const result = await listWorkspaceDirectory(workspace, path, includeHidden === true);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("job.workspace.search", async ({ params, respond }: any) => {
      const { jobId, query, path, limit, workspaceIndex, workspaceLabel } = params as {
        jobId: string;
        query: string;
        path?: string;
        limit?: number;
        workspaceIndex?: number;
        workspaceLabel?: string;
      };

      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found", message: `Job ${jobId} not found.` });
        return;
      }

      try {
        const { workspace } = await ensureJobWorkspaceSelection(job, { workspaceIndex, workspaceLabel });
        const result = await searchWorkspace(workspace, query, path, limit ?? 100);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("job.workspace.download", async ({ params, respond }: any) => {
      const { jobId, path, workspaceIndex, workspaceLabel } = params as {
        jobId: string;
        path: string;
        workspaceIndex?: number;
        workspaceLabel?: string;
      };

      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found", message: `Job ${jobId} not found.` });
        return;
      }

      try {
        const { workspace } = await ensureJobWorkspaceSelection(job, { workspaceIndex, workspaceLabel });
        const result = await readWorkspaceFileForDownload(workspace, path);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("job.workspace.upload", async ({ params, respond }: any) => {
      const { jobId, path, contentBase64, overwrite, workspaceIndex, workspaceLabel } = params as {
        jobId: string;
        path: string;
        contentBase64: string;
        overwrite?: boolean;
        workspaceIndex?: number;
        workspaceLabel?: string;
      };

      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found", message: `Job ${jobId} not found.` });
        return;
      }

      try {
        const { workspace } = await ensureJobWorkspaceSelection(job, { workspaceIndex, workspaceLabel });
        const result = await writeWorkspaceFileFromBase64(
          workspace,
          path,
          contentBase64,
          overwrite !== false,
        );
        if (workspace.provider === "local") {
          const workspaceId = await findOwningWorkspaceIdForLocalPath(workspace.uri);
          if (workspaceId) emitWorkspaceFilesUpdated(workspaceId, { action: "upload", origin: "user", path });
        }
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("workspace.oauth.start", async ({ params, respond }: any) => {
      const { provider, jobId } = params as { provider: OAuthProvider; jobId?: string };
      try {
        if (provider !== "gdrive" && provider !== "dropbox") {
          respond(false, { error: "invalid_provider", message: `Unsupported provider: ${provider}` });
          return;
        }
        const result = await workspaceOAuthStart({ provider, jobId });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_oauth_start_failed", message: parseSyncError(error) });
      }
    });

    api.registerGatewayMethod("workspace.oauth.status", async ({ params, respond }: any) => {
      const { stateToken } = params as { stateToken: string };
      try {
        const result = await workspaceOAuthStatus({ stateToken });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_oauth_status_failed", message: parseSyncError(error) });
      }
    });

    api.registerGatewayMethod("workspace.remotes.list", async ({ params, respond }: any) => {
      const { jobId } = (params ?? {}) as { jobId?: string };
      try {
        const result = await workspaceRemotesList({ jobId });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_remotes_list_failed", message: parseSyncError(error) });
      }
    });

    api.registerGatewayMethod("workspace.remotes.disconnect", async ({ params, respond }: any) => {
      const { jobId, remoteId, removeConfig } = params as {
        jobId?: string;
        remoteId: string;
        removeConfig?: boolean;
      };
      try {
        const result = await workspaceRemotesDisconnect({ jobId, remoteId, removeConfig });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_remotes_disconnect_failed", message: parseSyncError(error) });
      }
    });

    api.registerGatewayMethod("workspace.sync", async ({ params, respond }: any) => {
      const { jobId, remoteId, direction, subPath } = params as {
        jobId: string;
        remoteId: string;
        direction: SyncDirection;
        subPath?: string;
      };
      try {
        const result = await workspaceSync({ jobId, remoteId, direction, subPath });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_sync_failed", message: parseSyncError(error) });
      }
    });

    api.registerGatewayMethod("workspace.sync.status", async ({ params, respond }: any) => {
      const { operationId } = params as { operationId: string };
      try {
        const result = await workspaceSyncStatus({ operationId });
        if (!result) {
          respond(false, { error: "not_found", message: `Sync operation ${operationId} not found.` });
          return;
        }
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_sync_status_failed", message: parseSyncError(error) });
      }
    });

    api.registerGatewayMethod("workspace.rclone.status", async ({ respond }: any) => {
      try {
        const result = await workspaceRcloneStatus();
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_rclone_status_failed", message: parseSyncError(error) });
      }
    });

    api.registerGatewayMethod("workspace.providers.list", async ({ respond }: any) => {
      try {
        const result = await workspaceProvidersList();
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_providers_list_failed", message: parseSyncError(error) });
      }
    });

    // --- Named workspace management ---

    api.registerGatewayMethod("workspace.create", async ({ params, respond }: any) => {
      const { name, description, isManual } = params as { name: string; description?: string; isManual?: boolean };
      try {
        const result = await workspaceCreate({ name, description, isManual: isManual ?? true });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_create_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("workspace.list", async ({ respond }: any) => {
      try {
        const result = await workspaceList();
        const enriched = await Promise.all(
          result.map(async (ws) => ({ ...ws, git: await getGitStatus(ws.localPath) })),
        );
        respond(true, enriched);
      } catch (error) {
        respond(false, { error: "workspace_list_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("workspace.get", async ({ params, respond }: any) => {
      const { id } = params as { id: string };
      try {
        const result = await workspaceGet(id);
        if (!result) {
          respond(false, { error: "not_found", message: `Workspace ${id} not found.` });
          return;
        }
        const mounts = await workspaceMountList(id);
        const protection = getWorkspaceProtection(result);
        const git = await getGitStatus(result.localPath);
        respond(true, { workspace: result, mounts, protectedPaths: protection.protectedPaths, protectedExact: protection.protectedExact, git });
      } catch (error) {
        respond(false, { error: "workspace_get_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("workspace.getDefault", async ({ respond }: any) => {
      try {
        const result = await workspaceGetDefault();
        if (!result) {
          respond(false, { error: "not_found", message: "No default workspace configured." });
          return;
        }
        const mounts = await workspaceMountList(result.id);
        respond(true, { workspace: result, mounts });
      } catch (error) {
        respond(false, { error: "workspace_get_default_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("workspace.setDefault", async ({ params, respond }: any) => {
      const { id } = params as { id: string };
      try {
        const result = await workspaceSetDefault(id);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_set_default_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("workspace.pin", async ({ params, respond }: any) => {
      const { id, pinned } = params as { id: string; pinned: boolean };
      try {
        const result = await workspaceSetPinned(id, pinned);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_pin_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("workspace.touch", async ({ params, respond }: any) => {
      const { id } = params as { id: string };
      try {
        await workspaceTouch(id);
        respond(true, { ok: true });
      } catch (error) {
        respond(false, { error: "workspace_touch_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("workspace.delete", async ({ params, respond }: any) => {
      const { id } = params as { id: string };
      try {
        const result = await workspaceDelete(id);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_delete_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("workspace.mount.add", async ({ params, respond }: any) => {
      const { workspaceId, remoteId, remotePath, localSubPath, direction, label } = params as {
        workspaceId: string;
        remoteId: string;
        remotePath: string;
        localSubPath?: string;
        direction?: SyncDirection;
        label?: string;
      };
      try {
        const result = await workspaceMountAdd({ workspaceId, remoteId, remotePath, localSubPath, direction, label });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_mount_add_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("workspace.mount.remove", async ({ params, respond }: any) => {
      const { workspaceId, mountId } = params as { workspaceId: string; mountId: string };
      try {
        const result = await workspaceMountRemove({ workspaceId, mountId });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_mount_remove_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("workspace.mount.list", async ({ params, respond }: any) => {
      const { workspaceId } = params as { workspaceId: string };
      try {
        const result = await workspaceMountList(workspaceId);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_mount_list_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("workspace.syncAll", async ({ params, respond }: any) => {
      const { workspaceId, jobId, mountId } = params as {
        workspaceId: string;
        jobId?: string;
        mountId?: string;
      };
      try {
        // jobId is used by the rclone sync engine to resolve the local path.
        // If not provided, fall back to workspaceId as a synthetic reference
        // (workspace-level sync doesn't need a specific job dir).
        const effectiveJobId = jobId || workspaceId;
        const result = await workspaceSyncAll({ workspaceId, jobId: effectiveJobId, mountId });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_sync_all_failed", message: parseSyncError(error) });
      }
    });

    // Named workspace file browser (not job-scoped)
    api.registerGatewayMethod("workspace.files.list", async ({ params, respond }: any) => {
      const { workspaceId, path, includeHidden } = params as {
        workspaceId: string;
        path?: string;
        includeHidden?: boolean;
      };
      const ws = await workspaceGet(workspaceId);
      if (!ws) { respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` }); return; }
      try {
        const ref = { provider: "local" as const, uri: ws.localPath };
        const result = await listWorkspaceDirectory(ref, path, includeHidden === true);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("workspace.files.search", async ({ params, respond }: any) => {
      const { workspaceId, query, path, limit } = params as {
        workspaceId: string;
        query: string;
        path?: string;
        limit?: number;
      };
      const ws = await workspaceGet(workspaceId);
      if (!ws) { respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` }); return; }
      try {
        const ref = { provider: "local" as const, uri: ws.localPath };
        const result = await searchWorkspace(ref, query, path, limit ?? 100);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("workspace.files.download", async ({ params, respond }: any) => {
      const { workspaceId, path } = params as { workspaceId: string; path: string };
      const ws = await workspaceGet(workspaceId);
      if (!ws) { respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` }); return; }
      try {
        const ref = { provider: "local" as const, uri: ws.localPath };
        const result = await readWorkspaceFileForDownload(ref, path);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("workspace.files.downloadDir", async ({ params, respond }: any) => {
      const { workspaceId, path: dirPath } = params as { workspaceId: string; path?: string };
      const ws = await workspaceGet(workspaceId);
      if (!ws) { respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` }); return; }
      try {
        const root = nodePath.resolve(ws.localPath);
        const target = dirPath ? nodePath.resolve(root, dirPath) : root;
        const rootPrefix = `${root}${nodePath.sep}`;
        if (target !== root && !target.startsWith(rootPrefix)) {
          respond(false, { error: "invalid_path", message: "Path is outside workspace root." }); return;
        }
        const stat = await fs.stat(target);
        if (!stat.isDirectory()) {
          respond(false, { error: "not_a_directory", message: "Path is not a directory." }); return;
        }
        const zipBuffer = await buildZipFromDir(target, root);
        const folderName = dirPath ? nodePath.basename(target) : nodePath.basename(root);
        respond(true, { fileName: `${folderName}.zip`, mimeType: "application/zip", contentBase64: zipBuffer.toString("base64") });
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("workspace.files.upload", async ({ params, respond }: any) => {
      const { workspaceId, path, contentBase64, overwrite } = params as {
        workspaceId: string;
        path: string;
        contentBase64: string;
        overwrite?: boolean;
      };
      const ws = await workspaceGet(workspaceId);
      if (!ws) { respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` }); return; }
      try {
        const ref = { provider: "local" as const, uri: ws.localPath };
        const result = await writeWorkspaceFileFromBase64(ref, path, contentBase64, overwrite !== false);
        emitWorkspaceFilesUpdated(workspaceId, { action: "upload", origin: "user", path });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("workspace.files.mkdir", async ({ params, respond }: any) => {
      const { workspaceId, path } = params as { workspaceId: string; path: string };
      const ws = await workspaceGet(workspaceId);
      if (!ws) { respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` }); return; }
      try {
        const ref = { provider: "local" as const, uri: ws.localPath };
        const result = await mkdirWorkspace(ref, path);
        emitWorkspaceFilesUpdated(workspaceId, { action: "mkdir", origin: "user", path });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("workspace.files.delete", async ({ params, respond }: any) => {
      const { workspaceId, path } = params as { workspaceId: string; path: string };
      const ws = await workspaceGet(workspaceId);
      if (!ws) { respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` }); return; }
      const protection = getWorkspaceProtection(ws);
      if (isProtectedPath(protection, path)) {
        respond(false, undefined, { code: "protected_path", message: `"${path}" is protected and cannot be deleted.` }); return;
      }
      try {
        const ref = { provider: "local" as const, uri: ws.localPath };
        await deleteWorkspacePath(ref, path);
        emitWorkspaceFilesUpdated(workspaceId, { action: "delete", origin: "user", path });
        respond(true, { deleted: true });
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("workspace.files.rename", async ({ params, respond }: any) => {
      const { workspaceId, path, newName } = params as { workspaceId: string; path: string; newName: string };
      const ws = await workspaceGet(workspaceId);
      if (!ws) { respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` }); return; }
      const protection = getWorkspaceProtection(ws);
      if (isProtectedPath(protection, path)) {
        respond(false, undefined, { code: "protected_path", message: `"${path}" is protected and cannot be renamed.` }); return;
      }
      try {
        const ref = { provider: "local" as const, uri: ws.localPath };
        const result = await renameWorkspacePath(ref, path, newName);
        emitWorkspaceFilesUpdated(workspaceId, { action: "rename", origin: "user", path, newName });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    api.registerGatewayMethod("workspace.files.move", async ({ params, respond }: any) => {
      const { workspaceId, path, destPath } = params as { workspaceId: string; path: string; destPath: string };
      const ws = await workspaceGet(workspaceId);
      if (!ws) { respond(false, { error: "not_found", message: `Workspace ${workspaceId} not found.` }); return; }
      const protection = getWorkspaceProtection(ws);
      if (isProtectedPath(protection, path)) {
        respond(false, undefined, { code: "protected_path", message: `"${path}" is protected and cannot be moved.` }); return;
      }
      try {
        const ref = { provider: "local" as const, uri: ws.localPath };
        const result = await moveWorkspacePath(ref, path, destPath);
        emitWorkspaceFilesUpdated(workspaceId, { action: "move", origin: "user", path, destPath });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    // Cross-workspace copy (works within the same workspace or across workspaces)
    api.registerGatewayMethod("workspace.files.copy", async ({ params, respond }: any) => {
      const { sourceWorkspaceId, sourcePath, destWorkspaceId, destPath } = params as {
        sourceWorkspaceId: string; sourcePath: string; destWorkspaceId: string; destPath: string;
      };
      const srcWs = await workspaceGet(sourceWorkspaceId);
      if (!srcWs) { respond(false, { error: "not_found", message: `Source workspace ${sourceWorkspaceId} not found.` }); return; }
      const destWs = await workspaceGet(destWorkspaceId);
      if (!destWs) { respond(false, { error: "not_found", message: `Destination workspace ${destWorkspaceId} not found.` }); return; }
      try {
        const srcRef = { provider: "local" as const, uri: srcWs.localPath };
        const destRef = { provider: "local" as const, uri: destWs.localPath };
        const result = await copyWorkspacePath(srcRef, sourcePath, destRef, destPath);
        emitWorkspaceFilesUpdated(destWorkspaceId, { action: "copy", origin: "user", path: result.path });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    // Cross-workspace move (cut + paste across workspaces)
    api.registerGatewayMethod("workspace.files.crossMove", async ({ params, respond }: any) => {
      const { sourceWorkspaceId, sourcePath, destWorkspaceId, destPath } = params as {
        sourceWorkspaceId: string; sourcePath: string; destWorkspaceId: string; destPath: string;
      };
      const srcWs = await workspaceGet(sourceWorkspaceId);
      if (!srcWs) { respond(false, { error: "not_found", message: `Source workspace ${sourceWorkspaceId} not found.` }); return; }
      const destWs = await workspaceGet(destWorkspaceId);
      if (!destWs) { respond(false, { error: "not_found", message: `Destination workspace ${destWorkspaceId} not found.` }); return; }
      const protection = getWorkspaceProtection(srcWs);
      if (isProtectedPath(protection, sourcePath)) {
        respond(false, undefined, { code: "protected_path", message: `"${sourcePath}" is protected and cannot be moved.` }); return;
      }
      try {
        const srcRef = { provider: "local" as const, uri: srcWs.localPath };
        const destRef = { provider: "local" as const, uri: destWs.localPath };
        const result = await crossMoveWorkspacePath(srcRef, sourcePath, destRef, destPath);
        emitWorkspaceFilesUpdated(sourceWorkspaceId, { action: "move", origin: "user", path: sourcePath });
        emitWorkspaceFilesUpdated(destWorkspaceId, { action: "move", origin: "user", path: result.path });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
      }
    });

    // List directories inside a cloud remote (uses rclone RC operations/list)
    api.registerGatewayMethod("workspace.remote.listDir", async ({ params, respond }: any) => {
      const { remoteId, path } = params as { remoteId: string; path?: string };
      try {
        const remotes = await workspaceRemotesList({ jobId: undefined });
        const remote = remotes.find((r: any) => r.id === remoteId);
        if (!remote) { respond(false, { error: "not_found", message: `Remote ${remoteId} not found.` }); return; }
        const entries = await workspaceRemoteListDir({ remoteName: remote.remoteName, path });
        respond(true, { entries });
      } catch (error) {
        respond(false, { error: "remote_list_failed", message: error instanceof Error ? error.message : "Failed to list remote directory." });
      }
    });

    api.registerGatewayMethod("workspace.remote.mkdir", async ({ params, respond }: any) => {
      const { remoteId, path } = params as { remoteId: string; path: string };
      try {
        const remotes = await workspaceRemotesList({ jobId: undefined });
        const remote = remotes.find((r: any) => r.id === remoteId);
        if (!remote) { respond(false, { error: "not_found", message: `Remote ${remoteId} not found.` }); return; }
        await workspaceRemoteMkdir({ remoteName: remote.remoteName, path });
        respond(true, { created: true });
      } catch (error) {
        respond(false, { error: "remote_mkdir_failed", message: error instanceof Error ? error.message : "Failed to create remote folder." });
      }
    });

    // --- Fold semantic indexing ---

    api.registerGatewayMethod("fold.status", async ({ respond }: any) => {
      try {
        const status = foldStatus();
        if (status.configured) {
          const health = await foldHealth().catch(() => null);
          respond(true, { ...status, healthy: !!health, version: health?.version });
        } else {
          respond(true, status);
        }
      } catch (error) {
        respond(false, { error: "fold_status_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.projects", async ({ respond }: any) => {
      try {
        const result = await foldListProjects();
        respond(true, result);
      } catch (error) {
        respond(false, { error: "fold_projects_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.attach", async ({ params, respond }: any) => {
      const { workspaceId, slug, name, description, include, exclude } = params as {
        workspaceId: string;
        slug?: string;
        name?: string;
        description?: string;
        include?: string[];
        exclude?: string[];
      };
      try {
        const project = await foldAttach({ workspaceId, slug, name, description, include, exclude });
        respond(true, project);
      } catch (error) {
        respond(false, { error: "fold_attach_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.detach", async ({ params, respond }: any) => {
      const { workspaceId } = params as { workspaceId: string };
      try {
        const result = await foldDetach(workspaceId);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "fold_detach_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.project", async ({ params, respond }: any) => {
      const { workspaceId } = params as { workspaceId: string };
      try {
        const project = await foldGetProject(workspaceId);
        respond(true, project);
      } catch (error) {
        respond(false, { error: "fold_project_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.stats", async ({ params, respond }: any) => {
      const { workspaceId } = params as { workspaceId: string };
      try {
        const stats = await foldGetStats(workspaceId);
        respond(true, stats);
      } catch (error) {
        respond(false, { error: "fold_stats_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.reindex", async ({ params, respond }: any) => {
      const { workspaceId } = params as { workspaceId: string };
      try {
        const result = await foldReindex(workspaceId);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "fold_reindex_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.search", async ({ params, respond }: any) => {
      const { workspaceId, query, limit, min_score, source } = params as {
        workspaceId: string;
        query: string;
        limit?: number;
        min_score?: number;
        source?: "agent" | "file" | "git";
      };
      try {
        const result = await foldSearch(workspaceId, { query, limit, min_score, source });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "fold_search_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.memories", async ({ params, respond }: any) => {
      const { workspaceId, limit, offset } = params as { workspaceId: string; limit?: number; offset?: number };
      try {
        const result = await foldListMemories(workspaceId, { limit, offset });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "fold_memories_failed", message: (error as Error).message });
      }
    });

    // --- Job tasks & activities ---

    api.registerGatewayMethod("job.tasks", async ({ params, respond }: any) => {
      const { jobId } = params as { jobId: string };
      const tasks = await listTasks(jobId);
      respond(true, tasks);
    });

    api.registerGatewayMethod("agent.tasks", async ({ params, respond }: any) => {
      const { agentId, offset, limit } = params as { agentId: string; offset?: number; limit?: number };
      const result = await listTasksByAgent({ agentId, offset, limit });
      respond(true, result);
    });

    api.registerGatewayMethod("job.messages", async ({ params, respond }: any) => {
      const { jobId, limit } = params as { jobId: string; limit?: number };
      const msgs = await listMessages(jobId);
      respond(true, msgs.slice(-(limit ?? 50)));
    });

    api.registerGatewayMethod("job.activities", async ({ params, respond }: any) => {
      const { jobId, taskId, limit } = params as { jobId: string; taskId?: string; limit?: number };
      let activities = await listActivities(jobId);
      if (taskId) activities = activities.filter((activity) => activity.taskId === taskId);
      respond(true, activities.slice(-(limit ?? 100)));
    });

    api.registerGatewayMethod("job.taskDetail", async ({ params, respond }: any) => {
      const { jobId, taskId } = params as { jobId: string; taskId: string };
      const tasks = await listTasks(jobId);
      const task = tasks.find((candidate) => candidate.id === taskId);
      if (!task) {
        respond(false, { error: "not_found" });
        return;
      }

      const activities = (await listActivities(jobId)).filter((activity) => activity.taskId === taskId);
      respond(true, { task, activities });
    });

    api.registerGatewayMethod("job.approvePlan", async ({ params, respond }: any) => {
      const { taskId, jobId, notes } = params as { taskId: string; jobId: string; notes?: string };
      const tasks = await listTasks(jobId);
      const task = tasks.find((candidate) => candidate.id === taskId);
      if (!task || task.status !== "planning") {
        respond(false, { error: "invalid", message: "Task not found or not in planning status." });
        return;
      }

      task.status = "approved";
      task.planApprovedBy = "operator";
      await saveTasks(jobId, tasks);
      await appendActivity(jobId, buildActivity(jobId, taskId, "plan_approved", "operator", task.title));

      if (notes && task.assignedTo) {
        const msg = {
          id: randomUUID(),
          jobId,
          fromAgentId: "operator",
          toAgentId: task.assignedTo,
          subject: `Plan approved: ${task.title}`,
          body: `Your plan has been approved by the operator.\n\nNotes: ${notes}`,
          sentAt: new Date().toISOString(),
          readBy: [] as string[],
        };

        const msgs = await listMessages(jobId);
        msgs.push(msg);
        await saveMessages(jobId, msgs);
      }

      respond(true, { approved: true, taskId });
    });

    api.registerGatewayMethod("job.rejectPlan", async ({ params, respond }: any) => {
      const { taskId, jobId, reason } = params as { taskId: string; jobId: string; reason: string };
      const tasks = await listTasks(jobId);
      const task = tasks.find((candidate) => candidate.id === taskId);
      if (!task || task.status !== "planning") {
        respond(false, { error: "invalid", message: "Task not found or not in planning status." });
        return;
      }

      const submitter = task.assignedTo;
      task.status = "pending";
      task.plan = undefined;
      task.assignedTo = undefined;
      await saveTasks(jobId, tasks);
      await appendActivity(jobId, buildActivity(jobId, taskId, "plan_rejected", "operator", reason.slice(0, 120)));

      if (submitter) {
        const msg = {
          id: randomUUID(),
          jobId,
          fromAgentId: "operator",
          toAgentId: submitter,
          subject: `Plan rejected: ${task.title}`,
          body: `Your plan was rejected by the operator.\n\nReason: ${reason}`,
          sentAt: new Date().toISOString(),
          readBy: [] as string[],
        };

        const msgs = await listMessages(jobId);
        msgs.push(msg);
        await saveMessages(jobId, msgs);
      }

      respond(true, { rejected: true, taskId });
    });

    api.registerGatewayMethod("job.retryTask", async ({ params, respond }: any) => {
      const { taskId, jobId, reason } = params as { taskId: string; jobId: string; reason?: string };
      const tasks = await listTasks(jobId);
      const task = tasks.find((candidate) => candidate.id === taskId);
      if (!task) {
        respond(false, { error: "not_found", message: `Task ${taskId} not found.` });
        return;
      }

      if (task.status === "done") {
        respond(false, { error: "invalid", message: "Cannot retry a completed task." });
        return;
      }

      const failureResult = task.result;
      const previousAssignee = task.assignedTo;

      const hadApprovedPlan = task.plan && task.planApprovedBy;
      task.status = hadApprovedPlan ? "approved" : "pending";
      task.assignedTo = undefined;
      task.claimedAt = undefined;
      task.completedAt = undefined;
      task.sessionKey = undefined;
      task.result = undefined;

      await saveTasks(jobId, tasks);
      await appendActivity(jobId, buildActivity(jobId, taskId, "escalated", "operator", reason ?? "Escalated from UI"));

      const job = await getJob(jobId);
      if (job) {
        const msg = {
          id: randomUUID(),
          jobId,
          fromAgentId: "operator",
          toAgentId: job.team.coordinator.agentId,
          subject: `Escalated: ${task.title}`,
          body: [
            `Task "${task.title}" (${taskId}) has been escalated for re-evaluation.`,
            reason ? `Reason: ${reason}` : "",
            failureResult ? `Previous result: ${failureResult}` : "",
            previousAssignee ? `Previously assigned to: ${previousAssignee}` : "",
            `The task is now ${task.status} and ready to be re-assigned.`,
          ].filter(Boolean).join("\n\n"),
          sentAt: new Date().toISOString(),
          readBy: [] as string[],
        };

        const msgs = await listMessages(jobId);
        msgs.push(msg);
        await saveMessages(jobId, msgs);
      }

      const pendingTasks = tasks.filter((candidate) => ["pending", "approved"].includes(candidate.status));
      if (job) await ensureJobWorkspace(job);
      const resumePrompt = job ? await buildJobResumePrompt(job, pendingTasks) : undefined;

      let sessionKey: string | undefined;
      if (job) {
        sessionKey = makeCoordinationSessionKey(job.team.coordinator.agentId, jobId, task.runId);
      }

      respond(true, {
        retried: true,
        taskId,
        newStatus: task.status,
        coordinatorAgentId: job?.team.coordinator.agentId,
        resumePrompt,
        sessionKey,
      });
    });

    api.registerGatewayMethod("job.operatorInbox", async ({ params, respond }: any) => {
      const {
        limit = 50,
        offset = 0,
        includeRead = false,
        onlyInputNeeded = true,
        toOperatorOnly = true,
        onlyTaskFailureAlerts = false,
      } = (params ?? {}) as {
        limit?: number;
        offset?: number;
        includeRead?: boolean;
        onlyInputNeeded?: boolean;
        toOperatorOnly?: boolean;
        onlyTaskFailureAlerts?: boolean;
      };
      const jobs = await listJobs();
      const allOperatorMessages: Array<{
        id: string;
        jobId: string;
        fromAgentId: string;
        toAgentId?: string;
        inputNeeded?: boolean;
        alertKind?: "task_failure";
        subject?: string;
        body: string;
        sentAt: string;
        readBy: string[];
      }> = [];

      for (const job of jobs) {
        const msgs = await listMessages(job.id);
        const operatorMsgs = msgs.filter((msg) => {
          if (toOperatorOnly && msg.toAgentId !== "operator") return false;
          if (!includeRead) {
            if (msg.toAgentId !== "operator") return false;
            if (msg.readBy.includes("operator")) return false;
          }
          if (onlyInputNeeded && msg.toAgentId === "operator" && msg.inputNeeded !== true) return false;
          if (onlyTaskFailureAlerts && msg.alertKind !== "task_failure") return false;
          return true;
        });
        allOperatorMessages.push(...operatorMsgs);
      }

      allOperatorMessages.sort((a, b) => b.sentAt.localeCompare(a.sentAt));
      const safeOffset = Math.max(0, offset);
      const safeLimit = Math.max(1, limit);
      respond(true, {
        messages: allOperatorMessages.slice(safeOffset, safeOffset + safeLimit),
        total: allOperatorMessages.length,
        offset: safeOffset,
        limit: safeLimit,
      });
    });

    api.registerGatewayMethod("job.operatorMarkRead", async ({ params, respond }: any) => {
      const { messageIds } = params as { messageIds: string[] };
      const jobs = await listJobs();

      let marked = 0;
      for (const job of jobs) {
        const msgs = await listMessages(job.id);
        let changed = false;
        for (const msg of msgs) {
          if (messageIds.includes(msg.id) && !msg.readBy.includes("operator")) {
            msg.readBy.push("operator");
            changed = true;
            marked += 1;
          }
        }

        if (changed) {
          await saveMessages(job.id, msgs);
        }
      }

      respond(true, { marked });
    });

    api.registerGatewayMethod("job.run", async ({ params, respond }: any) => {
      const { jobId, task, strategy } = params as { jobId: string; task: string; strategy?: string };
      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found" });
        return;
      }
      await ensureJobWorkspace(job);

      // Lock: dedup check + create/reuse is a read-modify-write cycle
      const { run, sessionKey } = await withJobLock(jobId, async () => {
        const runs = await listRuns(jobId);

        // Dedup: if a run with the same instruction was created in the last 60s, reuse it
        const recent = runs.find(
          (r) =>
            r.instruction === task &&
            Date.now() - new Date(r.createdAt).getTime() < 60_000,
        );

        let run: Run;
        if (recent) {
          run = recent;
          const sk = makeCoordinationSessionKey(job.team.coordinator.agentId, jobId, run.id);
          const needsUpdate =
            run.status === "planned" || run.status === "pending" || run.coordinatorSessionKey !== sk;
          if (needsUpdate) {
            await updateRun(run.id, { status: "active", coordinatorSessionKey: sk });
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
          const sk = makeCoordinationSessionKey(job.team.coordinator.agentId, jobId, run.id);
          run.coordinatorSessionKey = sk;
          await insertRun(run);
          await appendJobRunId(jobId, run.id);
        }

        return { run, sessionKey: run.coordinatorSessionKey! };
      });

      // Short task for sessions_spawn -- the full coordinator protocol is
      // injected server-side via the before_prompt_build hook.
      const prompt = [
        `Coordinate job "${job.title}".`,
        `Job ID: ${jobId}`,
        `Run ID: ${run.id}`,
        `Strategy: ${strategy ?? "captain"}`,
        `Instruction: ${task}`,
      ].join("\n");
      respond(true, {
        coordinatorAgentId: job.team.coordinator.agentId,
        prompt,
        sessionKey,
        coordinationSessionKey: sessionKey,
        runId: run.id,
      });
    });

    api.registerGatewayMethod("job.usage", async ({ params, respond }: any) => {
      try {
        const { since, until } = (params ?? {}) as { since?: string; until?: string };

        const db = getDb();

        // Build WHERE clause for date filtering
        const conditions: string[] = [];
        const bindings: unknown[] = [];
        if (since) { conditions.push("createdAt >= ?"); bindings.push(since); }
        if (until) { conditions.push("createdAt <= ?"); bindings.push(until); }
        const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

        // Jobs in range
        const jobRows = db.prepare(`SELECT id, title, status, createdAt, createdByAgent FROM jobs ${where} ORDER BY createdAt ASC`).all(...sqlParams(...bindings)) as Array<Record<string, unknown>>;

        // Tasks -- filter by date window using createdAt
        const taskConditions: string[] = [];
        const taskBindings: unknown[] = [];
        if (since) { taskConditions.push("createdAt >= ?"); taskBindings.push(since); }
        if (until) { taskConditions.push("createdAt <= ?"); taskBindings.push(until); }
        const taskWhere = taskConditions.length > 0 ? `WHERE ${taskConditions.join(" AND ")}` : "";
        const taskRows = db.prepare(`SELECT id, jobId, status, assignedTo, createdAt, completedAt FROM tasks ${taskWhere} ORDER BY createdAt ASC`).all(...sqlParams(...taskBindings)) as Array<Record<string, unknown>>;

        // Activities in range -- for timeline
        const activityBindings: unknown[] = [];
        const activityConditions: string[] = [];
        if (since) { activityConditions.push("timestamp >= ?"); activityBindings.push(since); }
        if (until) { activityConditions.push("timestamp <= ?"); activityBindings.push(until); }
        const activityWhere = activityConditions.length > 0 ? `WHERE ${activityConditions.join(" AND ")}` : "";
        const activityRows = db.prepare(`SELECT kind, agent, timestamp FROM activities ${activityWhere} ORDER BY timestamp ASC`).all(...sqlParams(...activityBindings)) as Array<Record<string, unknown>>;

        // --- Daily buckets (for chart) ---
        const dayMap = new Map<string, { jobs: number; tasks: number; activity: number }>();

        const dayKey = (ts: string): string | null => {
          const d = new Date(ts);
          if (Number.isNaN(d.getTime())) return null;
          return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        };

        const ensureDay = (key: string) => {
          if (!dayMap.has(key)) dayMap.set(key, { jobs: 0, tasks: 0, activity: 0 });
          return dayMap.get(key)!;
        };

        for (const row of jobRows) {
          const key = dayKey(row.createdAt as string);
          if (key) ensureDay(key).jobs++;
        }
        for (const row of taskRows) {
          const ts = (row.completedAt as string) || (row.createdAt as string);
          const key = dayKey(ts);
          if (key) ensureDay(key).tasks++;
        }
        for (const row of activityRows) {
          const key = dayKey(row.timestamp as string);
          if (key) ensureDay(key).activity++;
        }

        const chartData = Array.from(dayMap.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([date, counts]) => ({ date, ...counts }));

        // --- By-agent breakdown ---
        const agentTaskMap = new Map<string, number>();
        const agentJobMap = new Map<string, number>();

        for (const row of taskRows) {
          if (row.assignedTo) {
            agentTaskMap.set(row.assignedTo as string, (agentTaskMap.get(row.assignedTo as string) ?? 0) + 1);
          }
        }
        for (const row of jobRows) {
          const agent = (row.createdByAgent as string) || "unknown";
          agentJobMap.set(agent, (agentJobMap.get(agent) ?? 0) + 1);
        }

        const allAgents = new Set([...agentTaskMap.keys(), ...agentJobMap.keys()]);
        const totalTasks = Math.max(taskRows.length, 1);
        const byAgent = Array.from(allAgents)
          .map((agent) => ({
            agent,
            tasks: agentTaskMap.get(agent) ?? 0,
            jobs: agentJobMap.get(agent) ?? 0,
            pct: Math.round(((agentTaskMap.get(agent) ?? 0) / totalTasks) * 1000) / 10,
          }))
          .sort((a, b) => b.tasks - a.tasks);

        // --- Totals ---
        const totals = {
          jobs: jobRows.length,
          tasks: taskRows.length,
          completedTasks: taskRows.filter((r) => r.status === "done").length,
          failedTasks: taskRows.filter((r) => r.status === "failed").length,
          activities: activityRows.length,
        };

        respond(true, { chartData, byAgent, totals });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to compute usage" });
      }
    });

    // Server-side resume cooldown gate. The orchestrator timer uses the
    // same window inside canSetNeedsResume; the RPC re-checks to avoid a
    // double-fire when the UI poll lands within ms of the timer tick.
    const RESUME_COOLDOWN_MS = 90_000;
    const MAX_RESUME_ATTEMPTS = 3;
    const canResumeNow = (job: any): boolean => {
      const o = job.orchestrator;
      if (!o) return true;
      if ((o.resumeAttempts ?? 0) >= MAX_RESUME_ATTEMPTS) return false;
      if (!o.lastResumedAt) return true;
      return Date.now() - new Date(o.lastResumedAt).getTime() > RESUME_COOLDOWN_MS;
    };

    api.registerGatewayMethod("job.healthCheck", async ({ respond }: any) => {
      const healthLog = createTaggedLogger(api.logger, "health-check");
      const jobs = await listJobs();

      // Completion notifications for jobs that finished but haven't notified
      // the originating session. UI still does the chat.inject -- this needs
      // a live webchat session, so server-side dispatch isn't a fit.
      const completions: Array<{
        jobId: string;
        jobTitle: string;
        createdBySession: string;
        summary: string;
      }> = [];

      // Task-level resume nudges: tell an existing worker session to continue
      // (preserves working context, avoids spawning a fresh worker). Drained
      // here and handed to the UI -- the worker resume goes through the
      // existing gateway agent API which the UI already wraps.
      const taskResumeAlerts: Array<{
        jobId: string;
        jobTitle: string;
        taskId: string;
        taskTitle: string;
        sessionKey: string;
        reason: string;
      }> = [];

      for (const job of jobs) {
        if (
          job.status === "completed" &&
          job.createdBySession &&
          !job.orchestrator?.completionNotifiedAt
        ) {
          const runs = await listRuns(job.id);
          const lastDoneRun = [...runs].reverse().find((r) => r.status === "done");
          const summary = lastDoneRun?.summary ?? "Job completed.";

          // UI side: render the JobCompletionCard via chat.inject. This writes
          // an assistant-role transcript entry; it shows the card but does
          // NOT trigger an LLM turn.
          //
          // We deliberately do NOT enqueue a server-side completion nudge
          // here. The natural sessions_spawn / job-tool return path already
          // delivers a tool result to the calling LLM, which IS a user-role
          // event that wakes the model. Firing an additional nudge caused
          // the assistant to duplicate its completion announcement.
          //
          // The pendingCompletionDeliveries queue + drainCompletionDeliveries
          // infrastructure stays in place (see orchestrator.ts) for future
          // fire-and-forget scenarios where the originating session moved on
          // before the job finished. Call `enqueueCompletionDelivery(job, ...)`
          // from that code path to opt in.
          completions.push({
            jobId: job.id,
            jobTitle: job.title,
            createdBySession: job.createdBySession,
            summary,
          });

          job.orchestrator = {
            ...job.orchestrator,
            completionNotifiedAt: new Date().toISOString(),
          };
          job.updatedAt = new Date().toISOString();
          await saveJob(job);
        }

        const pendingNudges = (job.orchestrator?.taskResumeNudges ?? []).filter((n) => !n.deliveredAt);
        if (pendingNudges.length > 0) {
          for (const n of pendingNudges) {
            taskResumeAlerts.push({
              jobId: job.id,
              jobTitle: job.title,
              taskId: n.taskId,
              taskTitle: n.taskTitle,
              sessionKey: n.sessionKey,
              reason: n.reason,
            });
          }
          job.orchestrator = {
            ...job.orchestrator,
            taskResumeNudges: (job.orchestrator?.taskResumeNudges ?? []).filter(
              (n) => !pendingNudges.some((p) => p.taskId === n.taskId && p.queuedAt === n.queuedAt),
            ),
          };
          job.updatedAt = new Date().toISOString();
          await saveJob(job);
        }

        // Coordinator resume: now dispatched server-side. The orchestrator
        // timer (30s) already does this autonomously; firing here too means
        // the UI poll (15s) gives a snappier reaction when a user opens the
        // tab right after a stall is detected.
        if (job.orchestrator?.needsResume && canResumeNow(job)) {
          await resumeJob(job, (p) => api.runtime.subagent.run(p), healthLog);
        }
      }

      // `alerts` retained as empty for one release so older UI bundles that
      // still expect the field do not crash; remove once UI is past v?.?.?.
      respond(true, { alerts: [], completions, taskResumeAlerts });
    });

    // --- Onboarding status (cached -- instant response) ---

    api.registerGatewayMethod("onboarding.status", async ({ respond }: any) => {
      // While not yet onboarded, re-read workspace-state.json on every call
      // so a completion mid-pod-life is observed without a gateway restart.
      // Once true, the flag is sticky -- no further disk I/O.
      const g = globalThis as any;
      if (!g.__onboardingDone) {
        try {
          const fsSync = require("fs");
          const wsDir = nodePath.join(os.homedir(), ".openclaw", "workspaces", "main");
          const statePath = nodePath.join(wsDir, ".openclaw", "workspace-state.json");
          const raw = fsSync.readFileSync(statePath, "utf-8");
          if (raw.includes('"setupCompletedAt"')) g.__onboardingDone = true;
        } catch { /* leave false */ }
      }
      respond(true, { onboarded: !!g.__onboardingDone });
    });

    // --- Update gate status (read-only; never re-runs the gate check) ---
    // The boot-time drop happens exactly once per gateway process. This RPC
    // just reads UPDATE.md + update-db.json off disk so the UI can render a
    // blocking modal without triggering any mutation.
    api.registerGatewayMethod("update.status", async ({ respond }: any) => {
      try {
        const mainWs = (globalThis as any).__updateGateMainWorkspace as string | undefined
          ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", "main");
        const currentVersion = (globalThis as any).__updateGateCurrentVersion as string | undefined
          ?? getBuildInfo().version;
        const status = await readUpdateStatus({ mainWorkspace: mainWs, currentVersion });
        respond(true, status);
      } catch (err: any) {
        respond(false, { message: err?.message ?? "update.status failed" });
      }
    });

    // --- Update gate clear (user-skipped via UI) ---
    // Mirror of site_admin(action: "clear_update") -- usable without an
    // agent turn. Writes current version to update-db.json and deletes
    // UPDATE.md. The UI must show a warning confirmation before calling.
    api.registerGatewayMethod("update.clear", async ({ params, respond }: any) => {
      try {
        const mainWs = (globalThis as any).__updateGateMainWorkspace as string | undefined
          ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", "main");
        const currentVersion = (globalThis as any).__updateGateCurrentVersion as string | undefined
          ?? getBuildInfo().version;
        const reason = (params?.reason && typeof params.reason === "string") ? params.reason : "user-skipped-via-ui";
        const result = await clearUpdateGate({
          mainWorkspace: mainWs,
          currentVersion,
          clearedReason: reason,
        });
        api.logger.info(`[update-gate] cleared via update.clear RPC (reason=${reason}, lastVersion=${result.lastVersion})`);
        respond(true, result);
      } catch (err: any) {
        respond(false, { message: err?.message ?? "update.clear failed" });
      }
    });

    // --- Readiness probe ---

    api.registerGatewayMethod("health.ready", async ({ respond }: any) => {
      const state = getGatewayWarmupState();
      if (state.status === "idle") {
        void ensureGatewayWarmup(api);
      }
      const current = getGatewayWarmupState();
      respond(true, {
        ready: current.status === "ready",
        status: current.status,
        error: current.error ?? null,
        elapsedMs: current.elapsedMs ?? null,
        startedAt: current.startedAt ?? null,
        finishedAt: current.finishedAt ?? null,
        uptime: process.uptime(),
        memoryMB: Math.round(process.memoryUsage.rss() / 1024 / 1024),
      });
    });

    // --- Event loop health probe ---

    api.registerGatewayMethod("debug.eventloop", async ({ respond }: any) => {
      const start = Date.now();
      // Measure actual event loop delay: schedule a 0ms timer and see how long it takes
      const lag = await new Promise<number>((resolve) => {
        const t0 = Date.now();
        setTimeout(() => resolve(Date.now() - t0), 0);
      });
      respond(true, {
        lagMs: lag,
        respondMs: Date.now() - start,
        uptime: process.uptime(),
        memoryMB: Math.round(process.memoryUsage.rss() / 1024 / 1024),
      });
    });

    // --- Forge template search debug (trigger from ws-rpc) ---

    api.registerGatewayMethod("debug.forge_search", async ({ params, respond }: any) => {
      try {
        const query = typeof params?.query === "string" ? params.query : "website builder";
        const limit = typeof params?.limit === "number" ? params.limit : 8;
        const { searchForgeTemplates } = await import("./src/forge-templates.js");
        const results = await searchForgeTemplates(query, limit);
        respond(true, {
          query,
          count: results.length,
          results: results.map((r: any) => ({
            id: r.template.id,
            title: r.template.title,
            name: r.template.name,
            score: r.score,
          })),
        });
      } catch (err: any) {
        respond(false, { message: err?.message ?? String(err), stack: err?.stack });
      }
    });

    // --- CPU profiler (on-demand via inspector protocol) ---

    api.registerGatewayMethod("debug.profile.start", async ({ respond }: any) => {
      try {
        const inspector = await import("node:inspector/promises");
        const session = new inspector.Session();
        session.connect();
        await session.post("Profiler.enable");
        await session.post("Profiler.start");
        (globalThis as any).__cpuProfileSession = session;
        (globalThis as any).__cpuProfileStartedAt = Date.now();
        respond(true, { status: "profiling started" });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to start profiler" });
      }
    });

    api.registerGatewayMethod("debug.profile.stop", async ({ respond }: any) => {
      try {
        const session = (globalThis as any).__cpuProfileSession;
        if (!session) {
          respond(false, { message: "No active profiling session" });
          return;
        }
        const { profile } = await session.post("Profiler.stop") as { profile: unknown };
        await session.post("Profiler.disable");
        session.disconnect();
        delete (globalThis as any).__cpuProfileSession;
        const elapsed = Date.now() - ((globalThis as any).__cpuProfileStartedAt ?? 0);
        delete (globalThis as any).__cpuProfileStartedAt;

        // Write to /tmp so we can kubectl cp it out
        const outPath = `/tmp/cpu-profile-${Date.now()}.cpuprofile`;
        const fsSync = await import("node:fs");
        fsSync.writeFileSync(outPath, JSON.stringify(profile));
        api.logger.info(`[debug] CPU profile saved: ${outPath} (${elapsed}ms)`);
        respond(true, { path: outPath, elapsed });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to stop profiler" });
      }
    });

    // --- Debug session inspection (UI) ---

    api.registerGatewayMethod("debug.session.list", async ({ params, respond }: any) => {
      try {
        const { agentId, label, hoursAgo, limit, offset } = (params ?? {}) as {
          agentId?: string; label?: string; hoursAgo?: number; limit?: number; offset?: number;
        };
        const minUpdatedAt = hoursAgo ? Date.now() - hoursAgo * 60 * 60 * 1000 : undefined;
        const sessions = await listSessionKeys({ agentId, labelContains: label, minUpdatedAt });
        const start = offset ?? 0;
        const sliced = sessions.slice(start, start + (limit ?? 50));
        respond(true, {
          total: sessions.length,
          showing: sliced.length,
          offset: start,
          sessions: sliced.map((s: any) => ({
            sessionKey: s.sessionKey,
            sessionId: s.sessionId,
            agentId: s.agentId,
            label: s.label ?? s.displayName,
            model: s.model,
            provider: s.modelProvider,
            inputTokens: s.inputTokens,
            outputTokens: s.outputTokens,
            totalTokens: s.totalTokens,
            contextTokens: s.contextTokens,
            spawnedBy: s.spawnedBy,
            spawnDepth: s.spawnDepth,
            updatedAt: s.updatedAt ? new Date(s.updatedAt).toISOString() : undefined,
          })),
        });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to list sessions" });
      }
    });

    api.registerGatewayMethod("debug.session.read", async ({ params, respond }: any) => {
      try {
        const {
          sessionKey, sessionId: paramSessionId, transcriptFile: paramTranscriptFile,
          offset, limit, roles, fullSystemPrompt, tokenAnalysis,
        } = (params ?? {}) as {
          sessionKey?: string; sessionId?: string; transcriptFile?: string;
          offset?: number; limit?: number; roles?: string[];
          fullSystemPrompt?: boolean; tokenAnalysis?: boolean;
        };

        let filePath: string | null = null;
        let meta: Record<string, unknown> | null = null;
        let resolvedSessionId = paramSessionId;

        if (paramTranscriptFile) {
          try { await fs.access(paramTranscriptFile); filePath = paramTranscriptFile; } catch { /* not found */ }
        }

        if (!filePath && sessionKey) {
          const store = await loadSessionStore();
          const storeMeta = store[sessionKey];
          if (storeMeta) {
            meta = storeMeta as any;
            resolvedSessionId = (storeMeta as any).sessionId;
            filePath = await resolveSessionFile(storeMeta as any, sessionKey);
          } else {
            const agentDir = parseAgentIdFromKey(sessionKey);
            if (agentDir && paramSessionId) {
              filePath = await findDeletedTranscriptById(agentDir, paramSessionId);
            }
          }
        }

        if (!filePath && resolvedSessionId && sessionKey) {
          const agentDir = parseAgentIdFromKey(sessionKey);
          if (agentDir) filePath = await findDeletedTranscriptById(agentDir, resolvedSessionId);
        }

        if (!filePath) {
          respond(false, { error: "session_not_found", message: "Could not locate transcript." });
          return;
        }

        const { entries, total, fileBytes } = await readTranscript(filePath, {
          offset, limit: limit ?? 100, roles,
        });

        const result: Record<string, unknown> = {
          sessionKey: sessionKey ?? "(direct file)",
          sessionId: resolvedSessionId,
          transcriptFile: filePath,
          transcriptBytes: fileBytes,
          totalMessages: total,
          showing: entries.length,
          offset: offset ?? 0,
        };

        if (meta) {
          result.model = (meta as any).model;
          result.provider = (meta as any).modelProvider;
        }

        result.messages = entries.map((entry: any, idx: number) => {
          const msg = entry.message;
          if (!msg) return { index: (offset ?? 0) + idx, raw: entry };
          const out: Record<string, unknown> = { index: (offset ?? 0) + idx, role: msg.role };
          if (typeof msg.content === "string") {
            out.content = msg.content;
            out.contentLength = msg.content.length;
            out.estimatedTokens = estimateTokens(msg.content);
          } else if (msg.content != null) {
            out.content = msg.content;
            out.estimatedTokens = estimateTokens(msg.content);
          }
          if (msg.toolCalls?.length > 0) {
            out.toolCalls = msg.toolCalls.map((tc: any) => ({
              id: tc.id, name: tc.function?.name ?? tc.name,
              arguments: tc.function?.arguments ?? tc.arguments,
            }));
            out.toolCallCount = msg.toolCalls.length;
          }
          if (msg.role === "tool") { out.toolCallId = msg.toolCallId; out.toolName = msg.name; }
          if (msg.timestamp) out.timestamp = msg.timestamp;
          return out;
        });

        if (fullSystemPrompt) {
          const sysPrompt = await readSystemPrompt(filePath);
          result.systemPrompt = sysPrompt;
          if (sysPrompt) {
            result.systemPromptLength = sysPrompt.length;
            result.systemPromptEstimatedTokens = estimateTokens(sysPrompt);
          }
        }

        if (tokenAnalysis) {
          result.tokenBreakdown = await analyseTranscriptTokens(filePath);
        }

        if (meta) {
          result.meta = {
            label: (meta as any).label,
            displayName: (meta as any).displayName,
            inputTokens: (meta as any).inputTokens,
            outputTokens: (meta as any).outputTokens,
            totalTokens: (meta as any).totalTokens,
            contextTokens: (meta as any).contextTokens,
            spawnedBy: (meta as any).spawnedBy,
            spawnDepth: (meta as any).spawnDepth,
            updatedAt: (meta as any).updatedAt ? new Date((meta as any).updatedAt).toISOString() : undefined,
          };
        }

        respond(true, result);
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to read session" });
      }
    });

    // --- Pinned sessions (via session index) ---

    api.registerGatewayMethod("session_index.pin", async ({ params, respond }: any) => {
      const { sessionKey, label } = (params ?? {}) as { sessionKey?: string; label?: string };
      if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
      try {
        sessionIndexSetPinned(sessionKey, true, label);
        emitSessionIndexUpdated(sessionKey, { action: "pin" });
        respond(true, { ok: true });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to pin session" });
      }
    });

    api.registerGatewayMethod("session_index.unpin", async ({ params, respond }: any) => {
      const { sessionKey } = (params ?? {}) as { sessionKey?: string };
      if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
      try {
        sessionIndexSetPinned(sessionKey, false);
        emitSessionIndexUpdated(sessionKey, { action: "unpin" });
        respond(true, { ok: true });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to unpin session" });
      }
    });

    // --- Session index: delete (soft-delete) ---

    api.registerGatewayMethod("session_index.delete", async ({ params, respond }: any) => {
      const { sessionKey } = (params ?? {}) as { sessionKey?: string };
      if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
      try {
        sessionIndexDelete(sessionKey);
        emitSessionIndexUpdated(sessionKey, { action: "delete" });
        respond(true, { ok: true });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to delete session from index" });
      }
    });

    // --- Session index: set title ---

    api.registerGatewayMethod("session_index.setTitle", async ({ params, respond }: any) => {
      const { sessionKey, title } = (params ?? {}) as { sessionKey?: string; title?: string | null };
      if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
      try {
        sessionIndexSetTitle(sessionKey, title ?? null);
        emitSessionIndexUpdated(sessionKey, { action: "title" });
        respond(true, { ok: true });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to set session title" });
      }
    });

    // --- Session index: query methods ---

    api.registerGatewayMethod("session_index.list", async ({ params, respond }: any) => {
      const p = (params ?? {}) as Record<string, unknown>;
      try {
        const rows = sessionIndexList({
          agentId: typeof p.agentId === "string" ? p.agentId : undefined,
          isPinned: typeof p.isPinned === "boolean" ? p.isPinned : undefined,
          includeDeleted: p.includeDeleted === true,
          limit: typeof p.limit === "number" ? p.limit : undefined,
          offset: typeof p.offset === "number" ? p.offset : undefined,
          orderBy: p.orderBy === "createdAt" ? "createdAt" : p.orderBy === "lastTextAt" ? "lastTextAt" : "updatedAt",
          order: p.order === "asc" ? "asc" : "desc",
          minMessages: typeof p.minMessages === "number" ? p.minMessages : undefined,
          slim: p.slim === true,
        });
        // Only run the COUNT query when the caller actually needs it
        const result: Record<string, unknown> = { sessions: rows };
        if (p.includeTotal !== false) {
          result.total = sessionIndexCount({
            agentId: typeof p.agentId === "string" ? p.agentId : undefined,
            isPinned: typeof p.isPinned === "boolean" ? p.isPinned : undefined,
            includeDeleted: p.includeDeleted === true,
          });
        }
        respond(true, result);
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to list session index" });
      }
    });

    api.registerGatewayMethod("session_index.get", async ({ params, respond }: any) => {
      const { sessionKey } = (params ?? {}) as { sessionKey?: string };
      if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
      try {
        const row = sessionIndexGet(sessionKey);
        respond(true, { session: row });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to get session from index" });
      }
    });

    api.registerGatewayMethod("session_index.search", async ({ params, respond }: any) => {
      const p = (params ?? {}) as Record<string, unknown>;
      const query = typeof p.query === "string" ? p.query.trim() : "";
      if (!query) { respond(false, { error: "missing query" }); return; }
      try {
        const rows = sessionIndexSearch(query, {
          agentId: typeof p.agentId === "string" ? p.agentId : undefined,
          includeDeleted: p.includeDeleted === true,
          limit: typeof p.limit === "number" ? p.limit : undefined,
          offset: typeof p.offset === "number" ? p.offset : undefined,
          orderBy: p.orderBy === "createdAt" ? "createdAt" : p.orderBy === "lastTextAt" ? "lastTextAt" : "updatedAt",
          order: p.order === "asc" ? "asc" : "desc",
        });
        respond(true, { sessions: rows });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to search session index" });
      }
    });

    api.registerGatewayMethod("session_index.stats", async ({ respond }: any) => {
      try {
        const stats = sessionIndexStats();
        respond(true, stats);
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to get session index stats" });
      }
    });

    api.registerGatewayMethod("session_index.usage", async ({ params, respond }: any) => {
      try {
        const p = (params ?? {}) as Record<string, unknown>;
        const windowHours = typeof p.windowHours === "number" ? p.windowHours : 5;
        const usage = sessionIndexUsage(windowHours);
        respond(true, usage);
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to get session usage" });
      }
    });

    api.registerGatewayMethod("session_index.reindex", async ({ params, respond }: any) => {
      try {
        const sessions: any[] = Array.isArray((params as any)?.sessions) ? (params as any).sessions : [];
        if (sessions.length === 0) {
          respond(false, { error: "No sessions provided. The UI should pass sessions from sessions.list." });
          return;
        }

        const entries: SessionIndexBulkEntry[] = sessions.map((s: any) => {
          const key = String(s.key ?? "");
          const sessionId = s.sessionId ? String(s.sessionId) : "";
          // Derive title from label, displayName, or derivedTitle (priority order)
          const title = s.label || s.displayName || s.derivedTitle || undefined;
          return {
            sessionKey: key,
            sessionId,
            title: title ? String(title) : undefined,
            kind: s.kind ? String(s.kind) : undefined,
            model: s.model ? String(s.model) : undefined,
            updatedAt: s.updatedAt ? new Date(typeof s.updatedAt === "number" ? s.updatedAt : s.updatedAt).toISOString() : undefined,
            firstText: s.firstText ? String(s.firstText) : undefined,
            lastText: s.lastMessagePreview ? String(s.lastMessagePreview) : undefined,
            messageCount: typeof s.messageCount === "number" ? s.messageCount : undefined,
          };
        }).filter((e) => e.sessionKey && e.sessionId);

        const result = sessionIndexBulkUpsert(entries);
        const stats = sessionIndexStats();
        emitSessionIndexUpdated("*", { action: "reindex", ...result });
        respond(true, { ok: true, ...result, stats });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to reindex sessions" });
      }
    });

    api.registerGatewayMethod("session_index.reconcile", async ({ params, respond }: any) => {
      const p = (params ?? {}) as Record<string, unknown>;
      const agentId = typeof p.agentId === "string" ? p.agentId : undefined;
      const liveKeys = Array.isArray(p.liveKeys) ? new Set(p.liveKeys.map(String)) : undefined;
      if (!agentId || !liveKeys) {
        respond(false, { error: "agentId and liveKeys[] are required" });
        return;
      }
      try {
        const deleted = sessionIndexReconcile(agentId, liveKeys);
        if (deleted > 0) emitSessionIndexUpdated("*", { action: "reconcile", agentId, deleted });
        respond(true, { ok: true, deleted });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to reconcile session index" });
      }
    });

    // --- Chat fork: copy transcript up to a seq cutoff into a new session ---

    api.registerGatewayMethod("chat.appendMessage", async ({ params, respond }: any) => {
      const p = (params ?? {}) as {
        sessionKey?: string;
        message?: string;
        role?: string;
        displayText?: string;
        idempotencyKey?: string;
      };
      const sessionKey = typeof p.sessionKey === "string" ? p.sessionKey.trim() : "";
      const message = typeof p.message === "string" ? p.message : "";
      const displayText =
        typeof p.displayText === "string" && p.displayText.trim().length > 0
          ? p.displayText.trim()
          : message;
      const role =
        p.role === "assistant"
          ? "assistant"
          : p.role === undefined || p.role === "user"
            ? "user"
            : null;
      const idempotencyKey =
        typeof p.idempotencyKey === "string" && p.idempotencyKey.trim().length > 0
          ? p.idempotencyKey.trim()
          : undefined;

      if (!sessionKey || !message.trim() || !role) {
        respond(false, {
          error: "invalid_params",
          message: "sessionKey, message, and role ('user' or 'assistant') are required",
        });
        return;
      }

      try {
        let finalMessage = message;
        let effectiveDisplayText = displayText;
        if (role === "user") {
          const extracted = extractAttachmentManifestFromText(message);
          if (extracted.attachments.length > 0) {
            const transcripts = await transcribeAudioAttachmentRefs(extracted.attachments, api.logger);
            if (transcripts.length > 0) {
              const cleanedText = extracted.text
                .replace(/^\[Audio message\]\s*/i, "")
                .replace(/^voice note\s*/i, "")
                .trim();
              const transcriptText = transcripts.join("\n\n");
              const resolvedText = cleanedText
                ? `${transcriptText}\n\n${cleanedText}`
                : transcriptText;
              finalMessage = appendAttachmentManifestToText(resolvedText, extracted.attachments);
              effectiveDisplayText = resolvedText;
            }
          }
        }

        const { agentId, sessionId, filePath, created } = await ensureAppendableSession(sessionKey);
        const timestamp = Date.now();
        const messageId = SessionManager.open(filePath).appendMessage(
          buildAppendedTranscriptMessage({
            role,
            message: finalMessage,
            timestamp,
            idempotencyKey,
          }) as Parameters<ReturnType<typeof SessionManager.open>["appendMessage"]>[0],
        );

        sessionIndexOnStart({ sessionKey, sessionId, agentId });
        sessionIndexOnMessage({
          sessionKey,
          text: effectiveDisplayText,
          role,
          agentId,
        });
        emitSessionIndexUpdated(sessionKey, { action: "append_message", agentId, role });

        respond(true, {
          ok: true,
          messageId,
          sessionId,
          createdSession: created,
        });
      } catch (err: any) {
        respond(false, {
          error: "append_failed",
          message: err?.message ?? "Failed to append message to session transcript",
        });
      }
    });

    api.registerGatewayMethod("chat.fork", async ({ params, respond }: any) => {
      const p = (params ?? {}) as {
        sourceSessionKey?: string;
        /** Keep entries with seq <= transcriptSeq (default: all). */
        transcriptSeq?: number;
        /** @deprecated Legacy positional count. Use transcriptSeq instead. */
        messageCount?: number;
      };
      const { sourceSessionKey } = p;
      if (!sourceSessionKey) {
        respond(false, { error: "missing sourceSessionKey" });
        return;
      }

      // Accept new seq-based param, fall back to legacy messageCount
      const useSeq = typeof p.transcriptSeq === "number" && p.transcriptSeq > 0;
      const cutoffSeq = useSeq ? p.transcriptSeq! : Infinity;
      const legacyCutoff = !useSeq && typeof p.messageCount === "number" && p.messageCount > 0
        ? p.messageCount : Infinity;

      try {
        // 1. Resolve source transcript
        const store = await loadSessionStore();
        const storeMeta = store[sourceSessionKey];
        let sourceFile: string | null = null;
        if (storeMeta) {
          sourceFile = await resolveSessionFile(storeMeta, sourceSessionKey);
        }
        if (!sourceFile) {
          // Fallback: try to find by agent directory + session key
          const agentId = parseAgentIdFromKey(sourceSessionKey);
          if (agentId) {
            const candidates = await fs.readdir(
              nodePath.join(getStateDir(), "agents", agentId, "sessions"),
            ).catch(() => [] as string[]);
            for (const f of candidates) {
              if (f.endsWith(".jsonl") && f !== "sessions.json") {
                // Check if this file's session key matches
                const candidate = nodePath.join(
                  getStateDir(), "agents", agentId, "sessions", f,
                );
                sourceFile = candidate;
                break;
              }
            }
          }
        }
        if (!sourceFile) {
          respond(false, { error: "source_not_found", message: "Could not locate source transcript." });
          return;
        }

        // 2. Generate new session identity (do this before streaming so we can
        //    write directly to the destination file instead of buffering kept
        //    lines in memory -- the source file may be many MB).
        const sourceAgentId = parseAgentIdFromKey(sourceSessionKey) || "main";
        const newSessionId = randomUUID();
        const newSessionKey = `agent:${sourceAgentId}:aa:${randomUUID()}`;
        // Use the gateway's resolved state directory (e.g. /data/state on the
        // k8s deployment, ~/.openclaw on dev) -- NOT os.homedir(), which is
        // wrong on any install that overrides the state dir. The destination
        // sessions.json that chat.history reads lives under getStateDir().
        const sessionsDir = nodePath.join(
          getStateDir(), "agents", sourceAgentId, "sessions",
        );
        await fs.mkdir(sessionsDir, { recursive: true });
        const newFile = nodePath.join(sessionsDir, `${newSessionId}.jsonl`);

        // 3. Stream-copy source -> destination, applying the cutoff. Peak
        //    memory stays bounded regardless of source file size.
        let msgCount = 0;
        const result = await streamRewriteTranscript({
          source: sourceFile,
          destination: newFile,
          decide: (parsed, _raw, seq) => {
            if (!parsed) return "skip"; // Legacy fork drops unparseable lines
            const hasMessage = !!parsed.message;
            const isCompaction = parsed.type === "compaction";
            const isMessageEntry = hasMessage || isCompaction;

            if (isMessageEntry) {
              if (useSeq && seq > cutoffSeq) return "stop";
              const role = hasMessage ? parsed.message?.role : null;
              const isConversationMsg = role === "user" || role === "assistant";
              if (!useSeq && isConversationMsg && msgCount >= legacyCutoff) return "stop";
              if (isConversationMsg) msgCount++;
            }
            return "keep";
          },
        });

        if (result.linesKept === 0) {
          // Clean up the empty file we just created.
          try { await fs.unlink(newFile); } catch { /* ignore */ }
          respond(false, { error: "empty_transcript", message: "Source transcript has no messages to fork." });
          return;
        }

        // 5. Register in the per-agent sessions.json
        const sessionsJsonPath = nodePath.join(sessionsDir, "sessions.json");
        let sessionsJson: Record<string, any> = {};
        try {
          sessionsJson = JSON.parse(await fs.readFile(sessionsJsonPath, "utf-8"));
        } catch { /* new file */ }
        sessionsJson[newSessionKey] = {
          sessionId: newSessionId,
          sessionFile: newFile,
          updatedAt: Date.now(),
          label: storeMeta?.label ? `Fork of ${storeMeta.label}` : undefined,
        };
        await fs.writeFile(sessionsJsonPath, JSON.stringify(sessionsJson, null, 2), "utf-8");

        // 6. Register in the session index (SQLite)
        sessionIndexOnStart({ sessionKey: newSessionKey, sessionId: newSessionId, agentId: sourceAgentId });

        // Derive a title for the fork
        const sourceRow = sessionIndexGet(sourceSessionKey);
        const forkTitle = sourceRow?.title
          ? `Fork of ${sourceRow.title}`
          : "Forked chat";
        sessionIndexSetTitle(newSessionKey, forkTitle);

        emitSessionIndexUpdated(newSessionKey, { action: "fork" });

        respond(true, {
          sessionKey: newSessionKey,
          sessionId: newSessionId,
          title: forkTitle,
          messagesCopied: msgCount,
        });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to fork chat" });
      }
    });

    // --- Chat delete message: remove specific message(s) from the transcript by seq ---

    api.registerGatewayMethod("chat.deleteMessage", async ({ params, respond }: any) => {
      const p = (params ?? {}) as {
        sessionKey?: string;
        /** Transcript seq number(s) of the message(s) to delete (from __openclaw.seq). */
        transcriptSeqs?: number[];
        /** @deprecated Legacy 1-based positional index. Use transcriptSeqs instead. */
        messageIndex?: number;
      };
      const { sessionKey } = p;
      // Accept both new seq-based and legacy index-based params
      const seqsToRemove = new Set(
        Array.isArray(p.transcriptSeqs) && p.transcriptSeqs.length > 0
          ? p.transcriptSeqs
          : typeof p.messageIndex === "number" && p.messageIndex >= 1
            ? [p.messageIndex] // Legacy fallback: treat as seq
            : [],
      );
      if (!sessionKey || seqsToRemove.size === 0) {
        respond(false, { error: "sessionKey and transcriptSeqs (non-empty) are required" });
        return;
      }

      try {
        // 1. Resolve transcript file
        const store = await loadSessionStore();
        const storeMeta = store[sessionKey];
        let filePath: string | null = null;
        if (storeMeta) {
          filePath = await resolveSessionFile(storeMeta, sessionKey);
        }
        if (!filePath) {
          respond(false, { error: "session_not_found", message: "Could not locate transcript." });
          return;
        }

        // 2. Stream-rewrite the transcript, dropping entries whose seq matches.
        //    The helper writes to a sibling temp file and atomically renames on
        //    success, so peak memory stays bounded and a crash mid-rewrite
        //    leaves the original intact.
        let removedCount = 0;
        let totalMsgCount = 0;

        await streamRewriteTranscript({
          source: filePath,
          destination: filePath,
          decide: (parsed, _raw, seq) => {
            // Legacy behaviour: unparseable lines pass through.
            if (!parsed) return "keep";

            const hasMessage = !!parsed.message;
            const isCompaction = parsed.type === "compaction";

            if (hasMessage || isCompaction) {
              if (hasMessage) totalMsgCount++;
              if (seqsToRemove.has(seq)) {
                if (hasMessage) removedCount++;
                return "skip";
              }
            }
            return "keep";
          },
        });

        if (removedCount === 0) {
          respond(false, { error: "message_not_found", message: "No matching transcript entries found." });
          return;
        }

        // 4. Update session index so search/sidebar reflect the change
        const remaining = totalMsgCount - removedCount;
        sessionIndexOnEnd({ sessionKey, messageCount: remaining });
        emitSessionIndexUpdated(sessionKey, { action: "message_delete" });

        respond(true, { ok: true, messagesRemaining: remaining });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to delete message" });
      }
    });

    // --- Chat rewind: truncate transcript keeping entries up to the given seq ---

    api.registerGatewayMethod("chat.rewind", async ({ params, respond }: any) => {
      const p = (params ?? {}) as {
        sessionKey?: string;
        /** Keep entries with seq <= transcriptSeq, remove everything after. 0 = remove all. */
        transcriptSeq?: number;
        /** @deprecated Legacy 1-based positional index. Use transcriptSeq instead. */
        messageIndex?: number;
      };
      const { sessionKey } = p;
      // Accept new seq-based param, fall back to legacy messageIndex
      const cutoffSeq = typeof p.transcriptSeq === "number" ? p.transcriptSeq
        : typeof p.messageIndex === "number" ? p.messageIndex
        : -1;
      if (!sessionKey || cutoffSeq < 0) {
        respond(false, { error: "sessionKey and transcriptSeq (>= 0) are required" });
        return;
      }

      try {
        const store = await loadSessionStore();
        const storeMeta = store[sessionKey];
        let filePath: string | null = null;
        if (storeMeta) {
          filePath = await resolveSessionFile(storeMeta, sessionKey);
        }
        if (!filePath) {
          respond(false, { error: "session_not_found", message: "Could not locate transcript." });
          return;
        }

        // Stream-rewrite, dropping everything after cutoffSeq. In-place
        //    rewrite uses the helper's temp-file + atomic rename so a crash
        //    mid-rewrite leaves the original intact.
        let totalMsgCount = 0;
        let removedCount = 0;

        await streamRewriteTranscript({
          source: filePath,
          destination: filePath,
          decide: (parsed, _raw, seq) => {
            // Legacy behaviour: unparseable lines pass through.
            if (!parsed) return "keep";

            const hasMessage = !!parsed.message;
            const isCompaction = parsed.type === "compaction";

            if (hasMessage || isCompaction) {
              if (hasMessage) totalMsgCount++;
              if (seq > cutoffSeq) {
                if (hasMessage) removedCount++;
                return "skip";
              }
            }
            return "keep";
          },
        });

        if (removedCount === 0) {
          respond(true, { ok: true, messagesRemoved: 0, messagesRemaining: totalMsgCount });
          return;
        }

        // Update session index so search/sidebar reflect the change
        const remaining = totalMsgCount - removedCount;
        sessionIndexOnEnd({ sessionKey, messageCount: remaining });
        emitSessionIndexUpdated(sessionKey, { action: "rewind" });

        respond(true, { ok: true, messagesRemoved: removedCount, messagesRemaining: remaining });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to rewind chat" });
      }
    });
  },
};

export default teamOrchestration;
