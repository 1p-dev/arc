import { randomUUID } from "crypto";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import * as fs from "fs/promises";
import fsSync from "node:fs";
import * as nodePath from "path";
import * as os from "os";
import * as zlib from "zlib";
import * as path from "path";

/**
 * Hot cache for sessions currently marked as Forge in this process.
 * The durable source of truth is `session_index.kind = "forge"` so the
 * state survives reloads, reconnects, and deep links. This map only keeps
 * prompt-time lookups cheap within a single gateway lifetime.
 */
const forgeActiveSessions = new Map<string, number>();

function isForgeSession(sessionKey: string): boolean {
  if (!sessionKey) return false;
  if (forgeActiveSessions.has(sessionKey)) return true;
  return sessionIndexGet(sessionKey)?.kind === "forge";
}

// ---------------------------------------------------------------------------
// Forge session live state. Published by the UI via the `forge.session.state`
// RPC whenever the pane changes mode / selected template / draft. Read here
// to compose a rich live rider into the system prompt (because custom-prompt
// mode discards the client's extraSystemPrompt).
// ---------------------------------------------------------------------------

interface ForgeSessionState {
  mode: "gallery" | "preview" | "blank" | "building" | null;
  selectedTemplate: {
    id: string;
    name: string;
    title: string;
    description?: string;
    domain?: string;
    sandbox?: boolean;
  } | null;
  filter: { query?: string; domains?: string[]; templateIds?: string[] } | null;
  draft: {
    id?: string;
    name?: string;
    title?: string;
    description?: string;
    domain?: string;
    sandbox?: boolean;
    owner?: string;
    channel?: string;
    roleBody?: string;
  } | null;
  ts: number;
}

const forgeSessionStates = new Map<string, ForgeSessionState>();

function buildForgeSessionDirective(sessionKey?: string): string {
  // Emit the absolute paths so main doesn't guess prefix and land on ENOENT.
  // cwd at runtime is the agent workspace, not the openclaw root, so relative
  // paths would need a ../../ prefix that is fragile.
  const openclawHome = nodePath.join(os.homedir(), ".openclaw");
  const forgeSkillPath = nodePath.join(openclawHome, "skills-main", "forge", "SKILL.md");
  const forgeCataloguePath = nodePath.join(openclawHome, "skills-main", "forge", "CATALOGUE.md");
  const base = [
    "## Forge session",
    "This session is the Agent Forge. The operator is choosing, shaping, or creating an agent. Stay in forge-flow mode; don't drift into generic assistant chat.",
    "",
    "**Modes**: `gallery` (browse templates) → `preview` (one tile selected) → operator clicks **Forge this** and the commit fires. `blank` is a separate form for building from scratch. There is no editable building-card step between preview and commit -- any overrides main wants (sandbox toggle, channel, owner) go through `forge.set_field` while the pane is in preview, and are applied at commit time.",
    "",
    "**Required first step (before replying)**:",
    `1. \`read_file\` \`${forgeSkillPath}\` -- the governing behaviour spec (modes, panel_command verbs, operator patterns).`,
    `2. \`read_file\` \`${forgeCataloguePath}\` -- the full catalogue of bundled agent templates, one section per template. This is the ONLY matching surface when the operator describes what they need (\"a blog writer\", \"something for app store\") -- pick 3-6 best-fit ids from it and call \`forge.gallery.filter(templateIds: [<ids>])\`. Never pass \`query\` with a raw phrase -- the server will reject it.`,
    "3. Follow the create-agent skill for the conversation flow and decision tree.",
    "",
    "Paths above are absolute -- do not add prefixes or guess variants. Both files must be read fresh each Forge session; do not guess template ids from memory.",
  ];
  const state = sessionKey ? forgeSessionStates.get(sessionKey) : null;
  if (!state || !state.mode) {
    base.push("");
    base.push("No pane state published yet -- operator has just opened the Forge. Read the two files above, then wait for them to describe what they want or pick a tile.");
    return base.join("\n");
  }

  base.push("");
  base.push(`**Current Forge pane state** (published by the UI):`);
  base.push("");
  base.push(`- Mode: \`${state.mode}\``);

  if (state.mode === "gallery") {
    if (state.filter && (state.filter.query || state.filter.domains?.length || state.filter.templateIds?.length)) {
      base.push("- Active gallery filter:");
      if (state.filter.query) base.push(`  - query: "${state.filter.query}"`);
      if (state.filter.domains?.length) base.push(`  - domains: ${state.filter.domains.join(", ")}`);
      if (state.filter.templateIds?.length) base.push(`  - templateIds: ${state.filter.templateIds.join(", ")}`);
    } else {
      base.push("- No filter active; all tiles are visible.");
    }
    base.push("- If the operator describes a need this turn, read CATALOGUE.md if you haven't already, pick ids, and call `forge.gallery.filter(templateIds: [...])`. If they name a template directly, call `forge.select_template(templateId: \"<id>\")` to jump to preview.");
  } else if (state.mode === "preview" && state.selectedTemplate) {
    const t = state.selectedTemplate;
    base.push(`- The operator is previewing: **${t.name}** -- ${t.title}`);
    base.push(`- Template id: \`${t.id}\``);
    if (t.description) base.push(`- Description: ${t.description}`);
    if (t.sandbox) base.push(`- Customer-facing (sandboxed) by default`);
    base.push("");
    base.push(`Refer to them by name ("${t.name}") in replies. If the operator wants overrides (sandboxed variant, channel, owner), apply them via \`forge.set_field\` BEFORE they press Forge this -- set_field in preview mode stashes values for the commit payload, so sandbox/channel/etc. get applied when the button fires. Do NOT call \`forge.start_building\` (legacy, no-op). The operator presses "Forge this"; do not commit on their behalf.`);
  } else if (state.mode === "blank" && state.draft) {
    const d = state.draft;
    base.push(`- Blank form state:`);
    base.push(`  - Name: ${d.name || "(empty)"}`);
    base.push(`  - Role: ${d.title || "(empty)"}`);
    base.push(`  - Purpose: ${d.description || "(empty)"}`);
    base.push(`  - Audience: ${d.sandbox ? "Customer-facing (sandboxed)" : "Internal"}`);
    if (d.roleBody?.trim()) {
      base.push(`  - Personality / Approach / Role body:`);
      base.push("```markdown");
      base.push(d.roleBody);
      base.push("```");
    } else {
      base.push(`  - Personality / Approach / Role: empty`);
    }
  } else if (state.mode === "building" && state.draft) {
    const d = state.draft;
    base.push(`- Draft being built:`);
    if (d.name) base.push(`  - Name: ${d.name}`);
    if (d.title) base.push(`  - Role: ${d.title}`);
    if (d.description) base.push(`  - Purpose: ${d.description}`);
    if (d.sandbox) base.push(`  - Customer-facing (sandboxed)`);
    if (d.channel) base.push(`  - Channel: ${d.channel}`);
    if (state.selectedTemplate) base.push(`  - Seeded from: ${state.selectedTemplate.name}`);
    if (d.roleBody?.trim()) {
      base.push("");
      base.push("Current ROLE.md body:");
      base.push("```markdown");
      base.push(d.roleBody);
      base.push("```");
    }
  }
  return base.join("\n");
}
import { VoiceTunnelClient } from "./src/voice-tunnel.js";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk";
import { createOrchestrationService } from "./src/orchestrator.js";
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
import { getPreloadSkills, loadPreloadSkillsFromConfig, setPreloadSkills, registerAgent } from "./src/agent-registry.js";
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
  getDefaultHintedSkills,
  getDefaultForceLoadedSkills,
} from "./src/prompt-config.js";
import { resolveSkillVisibility, promoteSkill, readSkillContent } from "./src/skills-visibility.js";
import { buildForceLoadedSection, buildHintedSection } from "./src/skills-prompt-builder.js";
import { loadSourceInstructions } from "./src/prompt-source.js";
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
import { inAppAdapter } from "./src/operatorChannels/inApp.js";
import { createTelegramAdapter } from "./src/operatorChannels/telegram.js";
import {
  askOperator as opAskOperator,
  cancelOperatorRequest as opCancelRequest,
  cancelPromptsForFlowRun as opCancelPromptsForFlowRun,
  registerOperatorChannelAdapter as opRegisterAdapter,
  getOperatorChannelAdapter as opGetAdapter,
  normaliseChannelTargets as opNormaliseChannelTargets,
  getOperatorRequest as opGetRequest,
  listOperatorRequests as opListRequests,
  registerOperatorSourceCallback,
  respondToOperatorRequest as opRespondToRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  timeoutPastDeadline as opTimeoutPastDeadline,
  type OperatorConfig,
  type OperatorRequestSource,
  type Urgency,
} from "./src/operatorChannel.js";
import { createAgentCreateTool } from "./src/tools/agent-create.js";
import {
  createSandboxWorkspaceShareTool,
  createSandboxWorkspaceUnshareTool,
  createSandboxWorkspaceListTool,
} from "./src/tools/sandbox-workspace-share.js";
import { createSuggestionRecordTool } from "./src/tools/suggestion-record.js";
import { createSandboxAgentEditTool } from "./src/tools/sandbox-agent-edit.js";
import { createAvatarSetTool } from "./src/tools/avatar-set.js";
import { createVoiceCredentialSaveTool } from "./src/tools/voice-credential-save.js";
import { createServeFileTool, serveFileHttpHandler } from "./src/tools/serve-file.js";
import { createWhatsAppConnectTool } from "./src/tools/whatsapp-connect.js";
import { getAgentVoiceConfig, setAgentVoiceConfig } from "./src/voice-config.js";
import { createSiteAdminTool } from "./src/tools/site-admin.js";
import { createDebugSessionListTool } from "./src/tools/debug-session-list.js";
import { createDebugSessionReadTool } from "./src/tools/debug-session-read.js";
import { createSessionDigestTool } from "./src/tools/session-digest.js";
import { createSkillsSearchTool } from "./src/tools/skills-search.js";
import { createToolsSearchTool } from "./src/tools/tools-search.js";
import { createSaveMemoryTool } from "./src/tools/save-memory.js";
import { recordPluginTool } from "./src/tool-registry.js";
import { recordToolFailure, detectToolFailure, TOOL_FAILURE_INLINE_HINT, TOOL_SUCCESS_AFTER_FAILURE_HINT, consumeSuccessHint } from "./src/turn-failures.js";
import { createSkillsRefreshTool } from "./src/tools/skills-refresh.js";
import { createSkillsPromoteTool } from "./src/tools/skills-promote.js";
import { createSkillsLoadTool } from "./src/tools/skills-load.js";
import { createFlowdownLintTool, handleFlowdownLint } from "./src/tools/flowdown-lint.js";
import { createFlowdownCheckCapabilitiesTool, handleFlowdownCheckCapabilities } from "./src/tools/flowdown-check-capabilities.js";
import { createFlowStateTool } from "./src/tools/flow-state.js";
import { createFlowdownRunTool } from "./src/tools/flowdown-run.js";
import { createFlowdownRunScriptTool } from "./src/tools/flowdown-run-script.js";
import { createFlowStepTool } from "./src/tools/flow-step.js";
import { FlowEngine, type DispatchAdapter, type TimerAdapter, type FlowRegistryAdapter, type WorkspaceAdapter } from "../flowdown/lib/engine.js";
import { recoverRuns } from "../flowdown/lib/recovery.js";
import {
  bootstrapTriggers,
  getTriggerRegistry,
  getCronScheduler,
  getPollScheduler,
  getEventDispatcher,
  reregisterFlow,
  unregisterFlowTriggers,
} from "./src/triggerBoot.js";
import { formatDispatchContext } from "../flowdown/lib/dispatch.js";
import {
  applyTransition as flowApplyTransition,
  createRun as flowCreateRun,
  getActiveRuns as flowGetActiveRuns,
  getChildRunIds as flowGetChildRunIds,
  getRun as flowGetRun,
  getRunTree as flowGetRunTree,
  listEvents as flowListEvents,
  listRuns as flowListRuns,
  countRuns as flowCountRuns,
  appendEvent as flowAppendEvent,
  newId as flowNewId,
} from "./src/flowRegistry.js";
import { setFlowEngine } from "./src/flowEngineSingleton.js";

/**
 * Load the flowdown-executor skill text once per process. This is the
 * system-prompt body the engine injects into every flow-run subagent
 * session so the agent knows the runId/dispatchId contract and the
 * flow_state tool surface.
 */
let __flowdownExecutorPrompt: string | null = null;
function getFlowdownExecutorSystemPrompt(): string {
  if (__flowdownExecutorPrompt != null) return __flowdownExecutorPrompt;
  const skillPath = nodePath.join(
    os.homedir(),
    ".openclaw",
    "skills",
    "flowdown-executor",
    "SKILL.md",
  );
  try {
    const raw = fsSync.readFileSync(skillPath, "utf-8");
    __flowdownExecutorPrompt = raw.replace(/^---[\s\S]*?---\s*/m, "");
  } catch {
    __flowdownExecutorPrompt = "";
  }
  return __flowdownExecutorPrompt;
}
import { createDebugJobTraceTool } from "./src/tools/debug-job-trace.js";
import { createUserPromptTool } from "./src/tools/user-prompt.js";
import { createVaultResolveTool } from "./src/tools/vault-resolve.js";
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

type GatewayWarmupStatus = "idle" | "starting" | "ready" | "failed";

type GatewayWarmupState = {
  status: GatewayWarmupStatus;
  startedAt?: string;
  finishedAt?: string;
  elapsedMs?: number;
  error?: string;
};

const GATEWAY_READY_MARKER_PATH = "/tmp/gateway-ready";
const GATEWAY_READY_STATUS_PATH = "/tmp/gateway-ready.json";

function getGatewayWarmupState(): GatewayWarmupState {
  const g = globalThis as Record<string, unknown>;
  const existing = g.__gatewayWarmupState as GatewayWarmupState | undefined;
  if (existing) {
    return existing;
  }
  const initial: GatewayWarmupState = { status: "idle" };
  g.__gatewayWarmupState = initial;
  return initial;
}

function persistGatewayWarmupState(state: GatewayWarmupState): void {
  const g = globalThis as Record<string, unknown>;
  g.__gatewayWarmupState = state;
  try {
    fsSync.writeFileSync(GATEWAY_READY_STATUS_PATH, JSON.stringify(state, null, 2));
  } catch {
    // best effort
  }
  try {
    if (state.status === "ready") {
      fsSync.writeFileSync(GATEWAY_READY_MARKER_PATH, state.finishedAt ?? new Date().toISOString());
    } else if (fsSync.existsSync(GATEWAY_READY_MARKER_PATH)) {
      fsSync.unlinkSync(GATEWAY_READY_MARKER_PATH);
    }
  } catch {
    // best effort
  }
}

type ChatAppendRole = "user" | "assistant";
type ChatAttachmentManifestRef = {
  workspaceId: string;
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
};

const CHAT_ATTACHMENT_MANIFEST_START = "<chat-attachments>";
const CHAT_ATTACHMENT_MANIFEST_END = "</chat-attachments>";

function buildAppendedTranscriptMessage(params: {
  role: ChatAppendRole;
  message: string;
  timestamp: number;
  idempotencyKey?: string;
}) {
  return {
    role: params.role,
    content: params.message,
    timestamp: params.timestamp,
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
  };
}

async function ensureAppendableSession(sessionKey: string): Promise<{
  agentId: string;
  sessionId: string;
  filePath: string;
  created: boolean;
}> {
  const store = await loadSessionStore();
  const meta = store[sessionKey];
  const agentId =
    (meta as { __agentDir?: string } | undefined)?.__agentDir
    ?? parseAgentIdFromKey(sessionKey)
    ?? "main";
  const created = !meta;
  const sessionId =
    typeof meta?.sessionId === "string" && meta.sessionId.trim().length > 0
      ? meta.sessionId
      : randomUUID();

  let filePath = meta ? await resolveSessionFile(meta, sessionKey) : null;
  const sessionsDir = nodePath.join(getStateDir(), "agents", agentId, "sessions");
  await fs.mkdir(sessionsDir, { recursive: true });

  if (!filePath) {
    filePath = nodePath.join(sessionsDir, `${sessionId}.jsonl`);
  }

  try {
    await fs.access(filePath);
  } catch {
    await fs.writeFile(filePath, "", "utf-8");
  }

  const sessionsJsonPath = nodePath.join(sessionsDir, "sessions.json");
  let sessionsJson: Record<string, Record<string, unknown>> = {};
  try {
    const raw = await fs.readFile(sessionsJsonPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      sessionsJson = parsed as Record<string, Record<string, unknown>>;
    }
  } catch {
    // First session for this agent or unreadable store; recreate below.
  }

  const baseEntry = {
    ...((meta && typeof meta === "object") ? meta as Record<string, unknown> : {}),
    ...((sessionsJson[sessionKey] && typeof sessionsJson[sessionKey] === "object")
      ? sessionsJson[sessionKey]
      : {}),
  };
  delete baseEntry.__agentDir;
  sessionsJson[sessionKey] = {
    ...baseEntry,
    sessionId,
    sessionFile: filePath,
    updatedAt: Date.now(),
  };
  await fs.writeFile(sessionsJsonPath, `${JSON.stringify(sessionsJson, null, 2)}\n`, "utf-8");

  return { agentId, sessionId, filePath, created };
}

function appendAttachmentManifestToText(text: string, refs: readonly ChatAttachmentManifestRef[]): string {
  if (refs.length === 0) return text;
  const manifest = `${CHAT_ATTACHMENT_MANIFEST_START}${JSON.stringify(refs)}${CHAT_ATTACHMENT_MANIFEST_END}`;
  return text.trim().length > 0 ? `${text}\n\n${manifest}` : manifest;
}

function extractAttachmentManifestFromText(text: string): {
  text: string;
  attachments: ChatAttachmentManifestRef[];
} {
  const attachments: ChatAttachmentManifestRef[] = [];
  let remaining = text;

  while (true) {
    const start = remaining.indexOf(CHAT_ATTACHMENT_MANIFEST_START);
    const end = remaining.indexOf(CHAT_ATTACHMENT_MANIFEST_END);
    if (start === -1 || end === -1 || end < start) break;

    const before = remaining.slice(0, start).replace(/\s+$/, "");
    const after = remaining.slice(end + CHAT_ATTACHMENT_MANIFEST_END.length).replace(/^\s+/, "");
    const body = remaining
      .slice(start + CHAT_ATTACHMENT_MANIFEST_START.length, end)
      .trim();
    try {
      const parsed = JSON.parse(body);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const ref = item as Partial<ChatAttachmentManifestRef>;
          if (
            typeof ref.workspaceId === "string"
            && typeof ref.path === "string"
            && typeof ref.fileName === "string"
            && typeof ref.mimeType === "string"
            && typeof ref.size === "number"
          ) {
            attachments.push({
              workspaceId: ref.workspaceId,
              path: ref.path,
              fileName: ref.fileName,
              mimeType: ref.mimeType,
              size: ref.size,
            });
          }
        }
      }
    } catch {
      // Ignore malformed manifests and keep parsing remaining text.
    }
    remaining = [before, after].filter(Boolean).join("\n\n");
  }

  if (attachments.length === 0) return { text, attachments: [] };
  return { text: remaining, attachments };
}

async function transcribeAudioAttachmentRefs(
  refs: readonly ChatAttachmentManifestRef[],
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void },
): Promise<string[]> {
  const groqKey = process.env.GROQ_API_KEY;
  if (!groqKey) return [];

  const transcripts: string[] = [];
  for (const ref of refs) {
    if (!ref.mimeType.startsWith("audio/")) continue;
    try {
      const workspace = await workspaceGet(ref.workspaceId);
      if (!workspace?.localPath) continue;

      const workspaceRoot = nodePath.resolve(workspace.localPath);
      const absolute = nodePath.resolve(workspaceRoot, ref.path);
      const inWorkspace =
        absolute === workspaceRoot
        || absolute.startsWith(`${workspaceRoot}${nodePath.sep}`);
      if (!inWorkspace) {
        logger?.warn?.(`chat.appendMessage: rejected out-of-workspace audio path (${ref.path})`);
        continue;
      }

      const audioBuffer = await fs.readFile(absolute);
      const audioBlob = new Blob([audioBuffer], { type: ref.mimeType || "audio/webm" });
      const form = new FormData();
      form.append("file", audioBlob, ref.fileName || "recording.webm");
      form.append("model", "whisper-large-v3-turbo");

      const response = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${groqKey}` },
        body: form,
      });
      if (!response.ok) {
        const errorText = await response.text().catch(() => "unknown");
        logger?.warn?.(
          `chat.appendMessage: audio transcription failed (${response.status}): ${errorText.slice(0, 200)}`,
        );
        continue;
      }

      const payload = (await response.json()) as { text?: string };
      const transcript = typeof payload.text === "string" ? payload.text.trim() : "";
      if (!transcript) continue;
      transcripts.push(transcript);
      logger?.info?.(
        `chat.appendMessage: transcribed audio attachment ${ref.fileName} -> ${transcript.length} chars`,
      );
    } catch (error) {
      logger?.warn?.(`chat.appendMessage: audio transcription error: ${String(error)}`);
    }
  }
  return transcripts;
}

function ensureGatewayWarmup(api: OpenClawPluginApi): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const current = getGatewayWarmupState();
  if (current.status === "ready") {
    g.__gatewayReady = true;
    if (!fsSync.existsSync(GATEWAY_READY_MARKER_PATH)) {
      persistGatewayWarmupState(current);
    }
    return Promise.resolve();
  }
  const existingPromise = g.__gatewayWarmupPromise as Promise<void> | undefined;
  if (existingPromise) {
    return existingPromise;
  }

  const startedAt = new Date().toISOString();
  persistGatewayWarmupState({ status: "starting", startedAt });
  g.__gatewayReady = false;

  const warmupPromise = (async () => {
    const t0 = Date.now();
    api.logger.info("[warm-up] loading model catalog (expect <2s with build-time cache)...");
    try {
      const distDir = nodePath.join(nodePath.dirname(require.main?.filename || "/app/openclaw.mjs"), "dist");
      const chunk = fsSync.readdirSync(distDir).find((f: string) => f.startsWith("model-catalog.runtime"));
      if (!chunk) {
        throw new Error("model-catalog.runtime chunk not found in dist/");
      }

      const { loadModelCatalog } = require(nodePath.join(distDir, chunk));
      await loadModelCatalog();

      const elapsed = Date.now() - t0;
      const hitOrMiss = elapsed < 5000 ? "cache hit" : "cache miss (cold compile)";
      api.logger.info(`[warm-up] model catalog loaded in ${elapsed}ms (${hitOrMiss})`);
      g.__gatewayReady = true;
      persistGatewayWarmupState({
        status: "ready",
        startedAt,
        finishedAt: new Date().toISOString(),
        elapsedMs: elapsed,
      });
      api.logger.info("[warm-up] readiness marker written to /tmp/gateway-ready");
    } catch (err: any) {
      const elapsed = Date.now() - t0;
      const error = err?.message ?? String(err);
      api.logger.warn(`[warm-up] failed (${elapsed}ms): ${error}`);
      g.__gatewayReady = false;
      persistGatewayWarmupState({
        status: "failed",
        startedAt,
        finishedAt: new Date().toISOString(),
        elapsedMs: elapsed,
        error,
      });
    } finally {
      delete g.__gatewayWarmupPromise;
    }
  })();

  g.__gatewayWarmupPromise = warmupPromise;
  return warmupPromise;
}

function deriveRunStatus(run: Run, tasks: Task[]): Run["status"] {
  if (run.status === "planned") return "planned";

  const runTasks = tasks.filter((task) => task.runId === run.id);
  if (runTasks.length === 0) {
    if (run.status === "active") return "active";
    if (run.status === "done") return "done";
    if (run.status === "failed") return "failed";
    return "pending";
  }
  if (runTasks.every((task) => task.status === "done")) return "done";
  if (runTasks.some((task) => ["planning", "approved", "claimed"].includes(task.status))) return "active";
  if (runTasks.some((task) => task.status === "failed")) return "failed";
  return "pending";
}

function workspaceErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "workspace_operation_failed";
  switch (error.message) {
    case "invalid_workspace_path":
      return "Invalid workspace path.";
    case "workspace_path_not_directory":
      return "Requested path is not a directory.";
    case "workspace_path_not_file":
      return "Requested path is not a file.";
    case "workspace_file_too_large":
      return "File is too large to download via API.";
    case "workspace_upload_too_large":
      return "File is too large to upload via API.";
    case "workspace_file_exists":
      return "Target file already exists.";
    case "invalid_workspace_config":
      return "Workspace configuration is invalid for this job.";
    case "invalid_workspace_selector":
      return "Invalid workspace selector. Provide a valid workspaceIndex or workspaceLabel.";
    default:
      if (error.message.startsWith("unsupported_workspace_provider:")) {
        return `Unsupported workspace provider: ${error.message.split(":")[1] ?? "unknown"}`;
      }
      return error.message || "workspace_operation_failed";
  }
}

async function ensureJobWorkspace(job: any): Promise<{ provider: string; uri: string; mountPath?: string }> {
  return ensureJobWorkspaceSelection(job).then((result) => result.workspace);
}

// ---------------------------------------------------------------------------
// ZIP builder (pure Node.js, no external deps)
// ---------------------------------------------------------------------------

function writeUint32LE(buf: Buffer, offset: number, value: number): void {
  buf.writeUInt32LE(value >>> 0, offset);
}

function writeUint16LE(buf: Buffer, offset: number, value: number): void {
  buf.writeUInt16LE(value & 0xffff, offset);
}

/** Compute a simple CRC-32 */
function crc32(data: Buffer): number {
  const table = crc32.table;
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = (crc >>> 8) ^ table[(crc ^ data[i]) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}
crc32.table = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c;
  }
  return t;
})();

/** DOS date encoding used by ZIP */
function dosDateTime(date: Date): { date: number; time: number } {
  const d = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const t = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  return { date: d, time: t };
}

interface ZipEntry {
  name: string;          // relative posix path inside zip
  data: Buffer;          // compressed data (deflate raw)
  uncompressed: number;  // original size
  crc: number;
  localOffset: number;
  mtime: Date;
}

async function collectFiles(dir: string, base: string, entries: Array<{ absPath: string; relPath: string; mtime: Date }>): Promise<void> {
  const items = await fs.readdir(dir, { withFileTypes: true });
  for (const item of items) {
    const absPath = nodePath.join(dir, item.name);
    const relPath = base ? `${base}/${item.name}` : item.name;
    if (item.isDirectory()) {
      await collectFiles(absPath, relPath, entries);
    } else if (item.isFile()) {
      const stat = await fs.stat(absPath);
      entries.push({ absPath, relPath, mtime: stat.mtime });
    }
  }
}

async function buildZipFromDir(dirPath: string, _root: string): Promise<Buffer> {
  const fileList: Array<{ absPath: string; relPath: string; mtime: Date }> = [];
  await collectFiles(dirPath, "", fileList);

  const MAX_ZIP_SIZE = 500 * 1024 * 1024; // 500 MB guard
  const parts: Buffer[] = [];
  const central: ZipEntry[] = [];
  let offset = 0;

  for (const { absPath, relPath, mtime } of fileList) {
    const raw = await fs.readFile(absPath);
    if (offset + raw.length > MAX_ZIP_SIZE) throw new Error("workspace_zip_too_large");

    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    // Use stored if compression doesn't help
    const useDeflate = compressed.length < raw.length;
    const data = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;

    const crc = crc32(raw);
    const nameBytes = Buffer.from(relPath, "utf-8");
    const { date: dosDate, time: dosTime } = dosDateTime(mtime);

    // Local file header (30 bytes + name)
    const localHeader = Buffer.allocUnsafe(30 + nameBytes.length);
    writeUint32LE(localHeader, 0, 0x04034b50);  // signature
    writeUint16LE(localHeader, 4, 20);           // version needed
    writeUint16LE(localHeader, 6, 0x0800);       // flags: UTF-8
    writeUint16LE(localHeader, 8, method);
    writeUint16LE(localHeader, 10, dosTime);
    writeUint16LE(localHeader, 12, dosDate);
    writeUint32LE(localHeader, 14, crc);
    writeUint32LE(localHeader, 18, data.length);
    writeUint32LE(localHeader, 22, raw.length);
    writeUint16LE(localHeader, 26, nameBytes.length);
    writeUint16LE(localHeader, 28, 0);           // extra field length
    nameBytes.copy(localHeader, 30);

    central.push({ name: relPath, data, uncompressed: raw.length, crc, localOffset: offset, mtime });
    parts.push(localHeader, data);
    offset += localHeader.length + data.length;
  }

  // Central directory
  const centralStart = offset;
  for (const entry of central) {
    const nameBytes = Buffer.from(entry.name, "utf-8");
    const { date: dosDate, time: dosTime } = dosDateTime(entry.mtime);
    const method = entry.data.length < entry.uncompressed ? 8 : 0;
    const cdHeader = Buffer.allocUnsafe(46 + nameBytes.length);
    writeUint32LE(cdHeader, 0, 0x02014b50);  // CD signature
    writeUint16LE(cdHeader, 4, 20);          // version made by
    writeUint16LE(cdHeader, 6, 20);          // version needed
    writeUint16LE(cdHeader, 8, 0x0800);      // flags: UTF-8
    writeUint16LE(cdHeader, 10, method);
    writeUint16LE(cdHeader, 12, dosTime);
    writeUint16LE(cdHeader, 14, dosDate);
    writeUint32LE(cdHeader, 16, entry.crc);
    writeUint32LE(cdHeader, 20, entry.data.length);
    writeUint32LE(cdHeader, 24, entry.uncompressed);
    writeUint16LE(cdHeader, 28, nameBytes.length);
    writeUint16LE(cdHeader, 30, 0);          // extra
    writeUint16LE(cdHeader, 32, 0);          // comment
    writeUint16LE(cdHeader, 34, 0);          // disk start
    writeUint16LE(cdHeader, 36, 0);          // internal attr
    writeUint32LE(cdHeader, 38, 0);          // external attr
    writeUint32LE(cdHeader, 42, entry.localOffset);
    nameBytes.copy(cdHeader, 46);
    parts.push(cdHeader);
    offset += cdHeader.length;
  }

  // End of central directory record
  const eocd = Buffer.allocUnsafe(22);
  writeUint32LE(eocd, 0, 0x06054b50);
  writeUint16LE(eocd, 4, 0);
  writeUint16LE(eocd, 6, 0);
  writeUint16LE(eocd, 8, central.length);
  writeUint16LE(eocd, 10, central.length);
  writeUint32LE(eocd, 12, offset - centralStart);
  writeUint32LE(eocd, 16, centralStart);
  writeUint16LE(eocd, 20, 0);
  parts.push(eocd);

  return Buffer.concat(parts);
}

function isActiveJob(job: Job): boolean {
  return job.status !== "completed" && job.status !== "archived";
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function makeCoordinationSessionKey(coordinatorId: string, jobId: string, runId: string): string {
  return `agent:${coordinatorId}:subagent:job-${jobId}-${runId}`;
}

function normaliseLocalPath(localPath: string): string {
  return path.resolve(localPath).replace(/[\\/]+$/, "");
}

function resolveWorkspaceIdForLocalPathSync(localPath: string): string | null {
  const target = normaliseLocalPath(localPath);
  const db = getDb();
  const rows = db.prepare("SELECT id, localPath FROM workspaces").all() as Array<{
    id?: string;
    localPath?: string;
  }>;
  for (const row of rows) {
    if (!row.id || !row.localPath) continue;
    if (normaliseLocalPath(row.localPath) === target) {
      return row.id;
    }
  }
  return null;
}

function shouldBackfillRunSession(run: Run): boolean {
  return run.status === "active" || run.status === "done" || run.status === "failed";
}

async function backfillRunSessionKeys(job: Job, runs: Run[]): Promise<void> {
  const coordinatorId = job.team?.coordinator?.agentId?.trim();
  if (!coordinatorId) return;

  for (const run of runs) {
    if (run.coordinatorSessionKey?.trim()) continue;
    if (!shouldBackfillRunSession(run)) continue;
    const sk = makeCoordinationSessionKey(coordinatorId, job.id, run.id);
    run.coordinatorSessionKey = sk;
    await updateRun(run.id, { coordinatorSessionKey: sk });
  }
}


/** Extract the Status block and the active phase from a plan for worker context injection. */
function extractPlanContext(plan: string | undefined, taskTitle: string): string {
  if (!plan?.trim()) return "";

  const lines = plan.split("\n");
  const parts: string[] = [];

  // Extract Status block (## Status until next ##)
  let inStatus = false;
  for (const line of lines) {
    if (/^## Status\b/i.test(line)) { inStatus = true; parts.push(line); continue; }
    if (inStatus && /^## /.test(line)) { inStatus = false; break; }
    if (inStatus) parts.push(line);
  }

  // Find the phase containing this task (match by task title substring)
  const normTitle = taskTitle.toLowerCase().trim();
  let phaseStart = -1;
  let phaseEnd = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (/^### Phase \d/i.test(lines[i])) {
      if (phaseStart >= 0 && phaseEnd === lines.length) phaseEnd = i;
      // Check if this phase contains our task
      for (let j = i + 1; j < lines.length && !/^### Phase \d/i.test(lines[j]); j++) {
        if (lines[j].toLowerCase().includes(normTitle)) {
          phaseStart = i;
          phaseEnd = lines.length;
          break;
        }
      }
    }
  }
  // Find end of matched phase
  if (phaseStart >= 0) {
    for (let i = phaseStart + 1; i < lines.length; i++) {
      if (/^### Phase \d/i.test(lines[i]) || /^## /.test(lines[i])) { phaseEnd = i; break; }
    }
    parts.push("", ...lines.slice(phaseStart, phaseEnd));
  }

  if (parts.length === 0) return "";
  const excerpt = parts.join("\n").trim();
  // Cap at 800 chars to keep worker context lean
  const capped = excerpt.length > 800 ? excerpt.slice(0, 800) + "\n..." : excerpt;
  return `\n\n## Plan Context\n\n${capped}`;
}

async function readPlanFile(workspaceUri: string): Promise<string | null> {
  try {
    return await fs.readFile(path.join(workspaceUri, "plan.md"), "utf-8");
  } catch {
    return null;
  }
}

async function readContextFile(workspaceUri: string): Promise<string | null> {
  try {
    return await fs.readFile(path.join(workspaceUri, "context.md"), "utf-8");
  } catch {
    return null;
  }
}

async function buildTaskWorkerContext(job: Job, task: Task, workspaceRefs: WorkspaceRef[]): Promise<string> {
  const indexes = task.workspaceIndexes?.length ? task.workspaceIndexes : [0];
  const workspaceLines = indexes
    .map((index) => workspaceRefs[index])
    .filter((workspace): workspace is WorkspaceRef => Boolean(workspace))
    .map((workspace, idx) => {
      const realIndex = indexes[idx] ?? 0;
      const label = workspace.label?.trim() ? ` (${workspace.label.trim()})` : "";
      return `- [${realIndex}] ${workspace.provider}:${workspace.uri}${label}${workspace.mountPath ? ` [mount: ${workspace.mountPath}]` : ""}`;
    });

  const sandboxBlock = job.team.config.sandbox?.enabled
    ? buildSandboxConstraints(job.team.config.sandbox, workspaceRefs)
    : "";

  const primaryUri = workspaceRefs[0]?.uri;
  const [planText, contextText] = await Promise.all([
    primaryUri ? readPlanFile(primaryUri) : null,
    primaryUri ? readContextFile(primaryUri) : null,
  ]);
  const planContext = extractPlanContext(planText ?? undefined, task.title);

  return [
    "## Task Assignment",
    "",
    `Job: ${job.title} (${job.id})`,
    `Task: ${task.title} (${task.id})`,
    `Run: ${task.runId}`,
    "",
    task.description ? `Task details: ${task.description}` : "Task details: (none provided)",
    "",
    "Task workspaces:",
    ...(workspaceLines.length > 0 ? workspaceLines : ["- [0] primary workspace"]),
    "",
    ...(sandboxBlock ? [sandboxBlock, ""] : []),
    ...(contextText ? ["## Memory Context", "", contextText.trim(), ""] : []),
    "WORKSPACE OBLIGATION: Save ALL output files, deliverables, and artifacts to the job workspace listed above. Use `workspace_write_file` with the workspace ID, or write directly to the filesystem path shown. Do NOT save outputs to your own agent workspace or any other location. The operator and other agents can only see files in the job workspace. For scratch/temporary files, use `workspace_write_file` with `temp: true` to write to the default workspace's tmp/ folder.",
    "FILE LINK OBLIGATION: When you mention a file you wrote or read in your messages, ALWAYS use the `workspaceLink` value from the `workspace_write_file` response. This renders as a clickable link in the UI. Example: \"Your report is ready: [report.md](workspace://wsId/basePath/report.md)\". Never reference workspace files as plain text.",
    "TASK COMPLETION OBLIGATION: You MUST call `task_complete(taskId, jobId, result)` when finished, or `task_fail(taskId, jobId, reason)` if blocked.",
    "PLAN UPDATE OBLIGATION: After completing or failing, update the living plan. Read the `plan-update` skill, then use `workspace_read_file` and `workspace_write_file` to update `plan.md` in the job workspace.",
    ...(planContext ? [planContext] : []),
  ].join("\n");
}

function buildCoordinatorContext(job: Job, tasks: Task[], agentId: string): string {
  const myTasks = tasks.filter((task) => task.assignedTo === agentId);
  const pendingCount = tasks.filter((task) => task.status === "pending").length;
  const inProgressCount = tasks.filter((task) => ["planning", "approved", "claimed"].includes(task.status)).length;
  const doneCount = tasks.filter((task) => task.status === "done").length;
  const role = job.team.members.find((member) => member.agentId === agentId)?.role ?? "member";

  const lines: string[] = [
    "## Job System",
    "",
    "You are in a job coordination session. Use the delegation workflow and keep work moving until completion.",
    "",
    `### Job: ${job.title} (ID: ${job.id})`,
    `Role: coordinator (${job.team.coordinator.role || role})`,
    `Tasks: ${pendingCount} pending, ${inProgressCount} in progress, ${doneCount} done`,
    "",
    "As coordinator, use the delegation workflow: task_claim -> sessions_spawn (include taskId+jobId+runId and task_complete/task_fail instruction) -> task_link_session. After each announcement, call job_status and proceed to the next task. Do NOT stop until all tasks are done. Use task_retry to re-queue failed tasks.",
    "NEVER do task work yourself. You coordinate and delegate only. Spawn specialist agents (coder, researcher, designer, general) to do the work.",
    "Always call sessions_spawn -- the gateway is correctly configured for agent spawning. Do NOT assume spawn will fail.",
    "If sessions_spawn returns status: \"error\" or \"forbidden\": call task_fail, then teammate_message(toAgentId: \"operator\", inputNeeded: true).",
  ];

  if (myTasks.length > 0) {
    lines.push("");
    lines.push("Current assigned tasks:");
    for (const task of myTasks) {
      lines.push(`- [${task.status}] ${task.title} (ID: ${task.id}, Run: ${task.runId})`);
    }
  }

  lines.push("");
  lines.push("Available job tools: job_create, job_list, job_status, job_run, run_create, run_start, run_complete, task_add, task_claim, task_complete, task_fail, task_retry, task_log, task_attach, task_link_session, teammate_message, teammate_broadcast, teammate_inbox, task_submit_plan, task_approve_plan, task_reject_plan");

  return lines.join("\n");
}

async function ensureJobWorkspaceSelection(
  job: Job,
  selector?: { workspaceIndex?: number; workspaceLabel?: string },
): Promise<{ workspace: WorkspaceRef; workspaceIndex: number; workspaces: WorkspaceRef[] }> {
  let workspaces = Array.isArray(job.workspaces) ? [...job.workspaces] : [];
  let changed = false;

  if (workspaces.length === 0) {
    workspaces = [await initLocalWorkspace(job.id)];
    changed = true;
  }

  const ensured: WorkspaceRef[] = [];
  const primaryLocal = workspaces.find((workspace) => workspace.provider === "local" && workspace.uri.trim().length > 0);

  for (let index = 0; index < workspaces.length; index += 1) {
    const workspace = workspaces[index];
    if (!workspace || typeof workspace.provider !== "string" || typeof workspace.uri !== "string") {
      throw new Error("invalid_workspace_config");
    }

    if (workspace.provider === "local") {
      const hasUri = workspace.uri.trim().length > 0;
      const defaultUri = primaryLocal?.uri ? path.join(primaryLocal.uri, `workspace-${index + 1}`) : undefined;
      const localWorkspace = await initLocalWorkspace(
        hasUri ? job.id : `${job.id}-${index + 1}`,
        hasUri ? workspace.uri : index === 0 ? undefined : defaultUri,
      );
      ensured.push({ ...localWorkspace, mountPath: workspace.mountPath, label: workspace.label });
      ensured[ensured.length - 1].workspaceId = workspace.workspaceId;
      if (!hasUri) changed = true;
    } else {
      if (workspace.uri.trim().length === 0) throw new Error("invalid_workspace_config");
      ensured.push(workspace);
    }
  }

  let resolvedIndex = typeof selector?.workspaceIndex === "number" ? selector.workspaceIndex : 0;
  if (selector?.workspaceLabel) {
    const byLabel = ensured.findIndex(
      (workspace) => workspace.label?.toLowerCase() === selector.workspaceLabel?.toLowerCase(),
    );
    if (byLabel < 0) throw new Error("invalid_workspace_selector");
    resolvedIndex = byLabel;
  }

  if (!Number.isInteger(resolvedIndex) || resolvedIndex < 0 || resolvedIndex >= ensured.length) {
    throw new Error("invalid_workspace_selector");
  }

  if (changed) {
    job.workspaces = ensured;
    job.updatedAt = new Date().toISOString();
    await saveJob(job);
  }

  return { workspace: ensured[resolvedIndex], workspaceIndex: resolvedIndex, workspaces: ensured };
}

const teamOrchestration = {
  id: "team-orchestration",
  name: "Job Orchestration",
  description: "First-class job coordination with task lists, runs, and messaging",
  version: "0.1.0",
  configSchema: emptyPluginConfigSchema(),

  register(api: OpenClawPluginApi) {
    const buildInfo = getBuildInfo();
    api.logger.info(`[plugin] build: ${buildInfo.commit} @ ${buildInfo.builtAt}`);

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
    // Check once at startup, cache the result. Zero disk I/O per request.
    // Two signals (backwards-compat): workspace-state.json has
    // onboardingCompletedAt, OR BOOTSTRAP.md doesn't exist (old installs
    // that completed onboarding before the new marker was introduced).
    {
      const fsSync = require("fs");
      const wsDir = nodePath.join(os.homedir(), ".openclaw", "workspaces", "main");
      const statePath = nodePath.join(wsDir, ".openclaw", "workspace-state.json");
      const bootstrapPath = nodePath.join(wsDir, "BOOTSTRAP.md");
      let done = false;
      try {
        const raw = fsSync.readFileSync(statePath, "utf-8");
        done = raw.includes('"onboardingCompletedAt"');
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
      api.registerService(createOrchestrationService());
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

    // --- Session digest (clean transcript for Engram) ---
    api.registerTool((ctx: any) => createSessionDigestTool(ctx.sessionKey));

    // --- Skills search & refresh ---
    api.registerTool((ctx: any) => createSkillsSearchTool(ctx.workspaceDir, ctx.agentId));
    api.registerTool((ctx: any) => createSkillsLoadTool(ctx.workspaceDir, ctx.agentId));
    api.registerTool((ctx: any) => createSkillsPromoteTool());
    api.registerTool((_ctx: any) => createSkillsRefreshTool(api.logger));

    // --- Tools search (live tool catalogue) ---
    api.registerTool((_ctx: any) => createToolsSearchTool());

    // --- Save memory (step 3 low-friction save) ---
    api.registerTool((ctx: any) => createSaveMemoryTool(ctx.workspaceDir, ctx.sessionKey));

    // --- Flowdown linting ---
    api.registerTool((ctx: any) => createFlowdownLintTool(ctx.workspaceDir));
    api.registerTool((ctx: any) => createFlowdownCheckCapabilitiesTool(ctx.workspaceDir));

    // --- Flowdown execution engine ---
    // Build one FlowEngine per process. All tools / gateway handlers resolve
    // it via getFlowEngine().
    if (!(globalThis as any).__flowEngine) {
      const registryAdapter: FlowRegistryAdapter = {
        getRun: flowGetRun,
        createRun: flowCreateRun,
        applyTransition: flowApplyTransition,
        getActiveRuns: flowGetActiveRuns,
        getChildRunIds: flowGetChildRunIds,
        appendEvent: flowAppendEvent,
      };
      const workspaceAdapter: WorkspaceAdapter = {
        async getWorkspaceLocalPath(workspaceId: string) {
          const ws = await workspaceGet(workspaceId);
          return ws?.localPath ?? null;
        },
      };
      const flowTimers = new Map<string, NodeJS.Timeout>();
      const timerAdapter: TimerAdapter = {
        schedule(runId: string, wakeAtMs: number) {
          const existing = flowTimers.get(runId);
          if (existing) clearTimeout(existing);
          const delay = Math.max(0, wakeAtMs - Date.now());
          const handle = setTimeout(() => {
            flowTimers.delete(runId);
            const engine = (globalThis as any).__flowEngine as FlowEngine | undefined;
            if (!engine) return;
            engine.handleTimerWake(runId).catch((err) => {
              api.logger.warn(`[flowdown] timer wake failed for ${runId}: ${err}`);
            });
          }, delay);
          handle.unref?.();
          flowTimers.set(runId, handle);
        },
        cancel(runId: string) {
          const existing = flowTimers.get(runId);
          if (existing) {
            clearTimeout(existing);
            flowTimers.delete(runId);
          }
        },
      };
      const dispatcher: DispatchAdapter = {
        async dispatch(ctx, run) {
          const prompt = formatDispatchContext(ctx);
          await api.runtime.subagent.run({
            sessionKey: run.sessionId,
            message: prompt,
            extraSystemPrompt: getFlowdownExecutorSystemPrompt(),
            deliver: true,
            idempotencyKey: ctx.dispatchId,
          });
        },
      };
      const engine = new FlowEngine({
        registry: registryAdapter,
        workspace: workspaceAdapter,
        dispatcher,
        timer: timerAdapter,
        operator: {
          async promptOperator({ runId, dispatchId, stepName, question, timeoutMs }) {
            await opAskOperator({
              question,
              source: { kind: "flow", runId, dispatchId, stepName },
              urgency: "normal",
              timeoutMs,
            });
          },
          async cancelPromptsForRun(runId, reason) {
            await opCancelPromptsForFlowRun(runId, reason);
          },
        },
        createSessionId: (agentId: string) => `flowdown:run:${agentId}:${flowNewId()}`,
      });
      (globalThis as any).__flowEngine = engine;
      setFlowEngine(engine);
      api.logger.info("[flowdown] engine initialised");

      // Sweep non-terminal runs left over from a previous gateway
      // process. Runs idle > 10 min are reaped; fresher ones are
      // re-armed (timer wakes, operator-timeout waits, parent-resume
      // notifications) or re-dispatched (running).
      (async () => {
        try {
          const report = await recoverRuns({
            engine,
            registry: registryAdapter,
            timer: timerAdapter,
            log: (msg) => api.logger.info(msg),
          });
          api.logger.info(
            `[flowdown] recovery done: scanned=${report.scanned} reaped=${report.reaped} `
            + `redispatched=${report.redispatched} timersRearmed=${report.timersRearmed} `
            + `childNotifications=${report.childNotifications} errors=${report.errors.length}`,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          api.logger.error(`[flowdown] recovery failed: ${msg}`);
        }

        // Scan flows for structured `## Trigger` declarations and
        // register them with the trigger subsystem. V1 wires cron
        // only; webhook and poller primitives land in later steps.
        try {
          const report = await bootstrapTriggers({
            engine,
            log: (msg) => api.logger.info(msg),
          });
          api.logger.info(
            `[flowdown] triggers registered=${report.registered} `
            + `cronScheduled=${report.cronScheduled} pollerScheduled=${report.pollerScheduled} `
            + `errors=${report.errors.length}`,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          api.logger.error(`[flowdown] trigger bootstrap failed: ${msg}`);
        }
      })();
    } else {
      setFlowEngine((globalThis as any).__flowEngine as FlowEngine);
    }

    api.registerTool((_ctx: any) => createFlowStateTool());
    api.registerTool((ctx: any) => createFlowdownRunTool(ctx.workspaceDir, ctx.agentId));
    api.registerTool((ctx: any) => createFlowStepTool(ctx.workspaceDir, ctx.agentId));
    api.registerTool((_ctx: any) => createFlowdownRunScriptTool());

    // --- User prompt (interactive UI input) ---
    api.registerTool((_ctx: any) => createUserPromptTool());
    api.registerTool((_ctx: any) => createVaultResolveTool());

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
        const avatarPath = nodePath.resolve(workspaceDir, avatarFilename);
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
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("avatar not found");
          return;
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
          const failureMessage = detectToolFailure({
            isError: event?.isError,
            error: event?.error,
            result: event?.result ?? event?.output ?? event?.toolResult,
          });
          if (failureMessage) recordToolFailure(sessionKey, tn, failureMessage);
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
            emitWorkspaceFilesUpdated(ws.id, { action: event.toolName, origin: "builtin_tool" });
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
    api.registerGatewayMethod("flowdown.startRun", async ({ params, respond }: any) => {
      try {
        const engine = (globalThis as any).__flowEngine as FlowEngine;
        const run = await engine.startRun({
          workspaceId: params?.workspaceId,
          flowName: params?.flowName,
          inputs: params?.inputs ?? {},
          agentId: params?.agentId ?? "main",
          triggeredBy: params?.triggeredBy ?? { kind: "ui" },
          mode: params?.mode ?? "live",
        });
        respond(true, { runId: run.id, status: run.status });
      } catch (e: any) {
        respond(false, { error: "start_failed", message: e?.message ?? String(e) });
      }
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
      try {
        const engine = (globalThis as any).__flowEngine as FlowEngine;
        const run = await engine.respondToWait({
          runId: params?.runId,
          dispatchId: params?.dispatchId,
          answer: params?.answer ?? "",
        });
        respond(true, { run });
      } catch (e: any) {
        respond(false, { error: "respond_failed", message: e?.message ?? String(e) });
      }
    });
    api.registerGatewayMethod("flowdown.cancelRun", async ({ params, respond }: any) => {
      try {
        const engine = (globalThis as any).__flowEngine as FlowEngine;
        await engine.cancelRun(params?.runId, params?.reason ?? "cancelled_by_operator");
        respond(true, { cancelled: true });
      } catch (e: any) {
        respond(false, { error: "cancel_failed", message: e?.message ?? String(e) });
      }
    });

    // --- Triggers (subscription registry + kill switch) ---

    api.registerGatewayMethod("flowdown.triggers.list", async ({ respond }: any) => {
      const reg = getTriggerRegistry();
      if (!reg) return respond(true, { subscriptions: [] });
      const cron = getCronScheduler();
      const subs = reg.listSubscriptions().map((s) => ({
        id: s.id,
        flowName: s.flowName,
        flowPath: s.flowPath,
        workspaceId: s.workspaceId,
        type: s.declaration.type,
        state: s.state,
        registeredAt: s.registeredAt,
        lastFiredAt: s.lastFiredAt,
        lastRunId: s.lastRunId,
        lastError: s.lastError,
        fireCount: s.fireCount,
        nextFireAt: s.declaration.type === "cron" ? (cron?.nextFireAt(s.id) ?? null) : null,
        declaration: s.declaration.raw,
      }));
      respond(true, { subscriptions: subs });
    });

    api.registerGatewayMethod("flowdown.triggers.setState", async ({ params, respond }: any) => {
      const reg = getTriggerRegistry();
      if (!reg) return respond(false, { error: "triggers_not_ready" });
      const id = params?.id as string | undefined;
      const state = params?.state as string | undefined;
      if (!id || !state) return respond(false, { error: "missing_params" });
      if (state !== "active" && state !== "draft" && state !== "disabled") {
        return respond(false, { error: "invalid_state", message: `state must be active|draft|disabled (got "${state}")` });
      }
      const applied = reg.setState(id, state);
      if (!applied) return respond(false, { error: "subscription_not_found" });
      respond(true, { id, state: applied });
    });

    api.registerGatewayMethod("flowdown.triggers.killAll", async ({ respond }: any) => {
      // Incident-response kill switch: disables every subscription
      // system-wide. Flows themselves are untouched; the operator can
      // re-enable individual subs via setState once the incident is
      // resolved. Re-bootstrapping (restart or config change) will
      // also re-register at their declared states.
      const reg = getTriggerRegistry();
      const cron = getCronScheduler();
      const poll = getPollScheduler();
      if (!reg) return respond(true, { disabled: 0 });
      const before = reg.listSubscriptions().length;
      reg.disableAll();
      cron?.cancelAll();
      poll?.cancelAll();
      respond(true, { disabled: before });
    });

    api.registerGatewayMethod("flowdown.triggers.testFire", async ({ params, respond }: any) => {
      // Force-fire a subscription regardless of its state. Useful for
      // the UI "test fire" action. Still goes through the registry's
      // fire callback so the audit trail records it.
      //
      // For event subs, synthesise a NormalisedChannelMessage from the
      // declaration's filter (so the flow receives a plausible payload
      // via inputMapping) and run it through EventDispatcher, which
      // applies the filter + inputMapping just like a real message.
      // The operator may pass `params.message` to override the synth.
      const reg = getTriggerRegistry();
      if (!reg) return respond(false, { error: "triggers_not_ready" });
      const id = params?.id as string | undefined;
      if (!id) return respond(false, { error: "missing_id" });
      const sub = reg.getSubscription(id);
      if (!sub) return respond(false, { error: "subscription_not_found" });

      const prev = sub.state;
      if (prev !== "active") reg.setState(id, "active");
      try {
        if (sub.declaration.type === "event") {
          const dispatcher = getEventDispatcher();
          if (!dispatcher) return respond(false, { error: "event_dispatcher_not_ready" });
          const filter = (sub.declaration.raw.filter as Record<string, unknown> | undefined) ?? {};
          const synthesized = {
            channel: (filter.channel as string | undefined) && filter.channel !== "*"
              ? (filter.channel as string)
              : "testfire",
            accountId: (filter.accountId as string | undefined) ?? "testfire",
            chatId: (filter.chatId as string | undefined) ?? "testfire-chat",
            senderId: Array.isArray(filter.from) && filter.from.length > 0
              ? String(filter.from[0])
              : "testfire-sender",
            messageId: `testfire-${Date.now()}`,
            messageType: (filter.messageType as string | undefined) && filter.messageType !== "*"
              ? (filter.messageType as string)
              : "text",
            text: typeof (filter.text as unknown) === "string" && !(filter.text as string).includes("*") && !(filter.text as string).includes("?")
              ? (filter.text as string)
              : "testfire sample message",
            raw: { testFire: true },
          };
          const override = params?.message as Record<string, unknown> | undefined;
          const message = override && typeof override === "object"
            ? { ...synthesized, ...override }
            : synthesized;
          const report = await dispatcher.dispatchChannelMessage(message as any);
          const outcome = report.outcomes.find((o) => o.subscriptionId === id) ?? null;
          respond(true, { outcome, report });
        } else {
          const outcome = await reg.fire(id, { payload: { testFire: true, manual: true } });
          respond(true, { outcome });
        }
      } finally {
        if (prev !== "active") reg.setState(id, prev);
      }
    });

    api.registerGatewayMethod("flowdown.triggers.reregisterFlow", async ({ params, respond }: any) => {
      // Hot-reload a flow's trigger registration without restarting
      // the gateway. Used by the Triggers UI's edit-flow path and by
      // test harnesses that write flow files after boot. Reads
      // flows/<flowName>/FLOW.md from the workspace, cancels any old
      // subs across every primitive, then registers fresh.
      const workspaceId = params?.workspaceId as string | undefined;
      const flowName = params?.flowName as string | undefined;
      if (!workspaceId || !flowName) return respond(false, { error: "missing_params" });
      try {
        const log = (msg: string) => (api as any).log?.info?.(msg);
        const result = await reregisterFlow({ workspaceId, flowName, log });
        respond(true, result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        respond(false, { error: "reregister_failed", message: msg });
      }
    });

    api.registerGatewayMethod("flowdown.triggers.unregisterFlow", async ({ params, respond }: any) => {
      // Explicit unregister path for when a flow file has been
      // deleted or the operator wants to stop every trigger on a
      // flow without touching the file. Idempotent.
      const flowName = params?.flowName as string | undefined;
      if (!flowName) return respond(false, { error: "missing_flow_name" });
      const log = (msg: string) => (api as any).log?.info?.(msg);
      const removed = unregisterFlowTriggers(flowName, log);
      respond(true, { flowName, removed });
    });

    api.registerGatewayMethod("flowdown.dispatch_channel_event", async ({ params, respond }: any) => {
      // Programmatic entry point to the event-trigger matcher --
      // lets tests and the Triggers UI exercise the full
      // filter + fire pipeline without a real channel connection.
      // Once the channel-plugin inbound hook lands, real messages
      // will also flow through EventDispatcher.dispatchChannelMessage;
      // this RPC remains useful for dry-run firing.
      const dispatcher = getEventDispatcher();
      if (!dispatcher) return respond(false, { error: "event_dispatcher_not_ready" });
      const msg = params?.message as Record<string, unknown> | undefined;
      if (!msg || typeof msg !== "object") return respond(false, { error: "missing_message" });
      if (typeof msg.channel !== "string" || !msg.channel) {
        return respond(false, { error: "invalid_message", message: "message.channel required" });
      }
      // NormalisedChannelMessage requires channel + messageType; default messageType to "text"
      // so simple test payloads don't have to spell it out.
      const normalised = { messageType: "text", ...msg };
      const report = await dispatcher.dispatchChannelMessage(normalised as any);
      respond(true, { report });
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
      const event = _event as { messages?: unknown[]; extraSystemPrompt?: string };
      const isFirstTurn = !event.messages || event.messages.length === 0;


      // Resolve agent workspace for prompt config lookup
      const agentEntry = (ctx.config?.agents?.list ?? []).find((a: any) => a.id === agentId || (a.default && agentId === "main"));
      const workspaceDir = agentEntry?.workspace ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
      const promptConfig = await getPromptConfigCached(workspaceDir, resolveRoleHint(agentId));

      // Channel-specific instructions (WEBCHAT.md, VOICE.md, etc.)
      const sourceInstructions = await loadSourceInstructions(workspaceDir, sessionKey);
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
              skillsVisibility.forceLoaded.push({
                name,
                description: name === "forge"
                  ? "Forge UI mechanics: gallery/preview/building modes, panel_command verbs"
                  : "Agent creation decision tree and conversation flow",
                content,
                tier: "core" as const,
              });
            }
          }
        }

        console.log(`[skills-visibility] agent=${agentId} force=${skillsVisibility.forceLoaded.map(s => s.name).join(",")} hinted=${skillsVisibility.hinted.map(s => s.name).join(",")} discoverable=${skillsVisibility.discoverable.length}`);
        skillsPrompt = [
          buildForceLoadedSection(skillsVisibility.forceLoaded),
          buildHintedSection(skillsVisibility.hinted),
        ].filter(Boolean).join("\n\n");
      }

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
      const runtimeFooter = (() => {
        const source = sessionKey ? (sessionKey.includes(":aa:") ? "webchat" : sessionKey.includes(":voice:") ? "voice" : sessionKey.includes(":subagent:") ? "subagent" : "channel") : "unknown";
        const tz = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
        const now = new Date().toISOString();
        return `## Runtime\nagent=\`${agentId}\` | ws=\`${workspaceDir}\` | channel=\`${source}\` | tz=\`${tz}\` | now=\`${now}\``;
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

      const buildSystemPrompt = (jobContextText?: string): string => {
        // Stable ordering. The nano-* skills (force-loaded) define the
        // operating model before personality, user profile, or memory --
        // `nano-main-identity` (main only) + `nano-loop` (all active agents)
        // anchor the block.
        const sections = [
          updateGateDirective, // main-only; empty unless platform is stale -- top so main sees it first
          customPrepend,
          forgeSessionDirective,
          skillsPrompt,        // nano-* are anchored first inside; load before anything else
          systemPaths,
          bootstrapBlock,      // ROLE.md, USER.md, AGENTS.md, memory dumps
          sourceInstructions,  // channel instructions (WEBCHAT.md / VOICE.md)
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
          updateGateDirective,
          customPrepend,
          sourceInstructions,
          voiceContext,
          updatesDirective,
          skillsPrompt,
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

      // Legacy fallback: merge skills + job context + channel instructions + custom text.
      const parts = [customPrepend, sourceInstructions, voiceContext, updatesDirective, skillsPrompt, systemPaths, preloadDirective, sandboxKnowledge, jobContext?.appendSystemContext, customAppend].filter(Boolean);
      if (parts.length > 0) {
        return { appendSystemContext: parts.join("\n\n") };
      }
      return {};
    });

    const stateDir = api.runtime.state.resolveStateDir();
    setStateDir(stateDir);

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

      if (!title || !description || !roleBody) {
        respond(false, { error: "missing_fields", message: "title, description, and roleBody are all required" });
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

        // 2) Overwrite ROLE.md with the draft body.
        try {
          await fs.writeFile(nodePath.join(workspaceDir, "ROLE.md"), roleBody + "\n", "utf-8");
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
        if (forceLoaded.length > 0 || hinted.length > 0) {
          try {
            const {
              readPromptConfig,
              writePromptConfig,
              getDefaultConfig,
              getDefaultForceLoadedSkillsForAgent,
              getDefaultHintedSkills,
            } = await import("./src/prompt-config.js");
            const existing = await readPromptConfig(workspaceDir);
            const base = existing ?? getDefaultConfig(draft.sandbox ? "sandbox" : "worker");
            // Merge pack skills WITH role defaults so forged workers still
            // get the nano-baseline + agent-security force-loads and the
            // common hinted skills (things-we-can-do, google-workspace,
            // git-workspace, engram, etc.). Pack skills come after defaults
            // so they appear second in the prompt; dedupe preserves order
            // of first occurrence. Sandboxed agents get their own sandbox
            // force-load set (kernel only) plus empty hinted -- hints leak
            // platform internals to customer-facing LLMs.
            const roleForceDefaults = getDefaultForceLoadedSkillsForAgent(
              newAgentId,
              !!draft.sandbox,
            );
            const roleHintDefaults = draft.sandbox ? [] : getDefaultHintedSkills(newAgentId);
            const mergedForceLoaded = [...new Set([...roleForceDefaults, ...forceLoaded])];
            const mergedHinted = [...new Set([...hinted, ...roleHintDefaults])];
            await writePromptConfig(workspaceDir, {
              ...base,
              skills: {
                forceLoaded: mergedForceLoaded,
                hinted: mergedHinted,
              },
            });
          } catch (err) {
            api.logger.warn(`[forge.commit] failed to persist skills for ${newAgentId}: ${err}`);
          }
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
      if (agentId === "passthrough") return "passthrough";
      if (agentId === "coordinator") return "coordinator";
      if (agentId === "main") return "main";
      return "worker";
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
      respond(true, {
        forceLoaded: getDefaultForceLoadedSkills(agentId),
        hinted: getDefaultHintedSkills(agentId),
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

    api.registerGatewayMethod("job.healthCheck", async ({ respond }: any) => {
      const jobs = await listJobs();
      const alerts: Array<{
        jobId: string;
        jobTitle: string;
        coordinatorAgentId: string;
        resumePrompt: string;
        sessionKey: string;
        reason: string;
        /** Originating session so the UI can re-parent the coordinator spawn. */
        createdBySession?: string;
        /** Existing coordinator session key -- if still alive, the UI should
         *  inject a resume message into it instead of spawning a new session. */
        existingSessionKey?: string;
      }> = [];

      // Completion notifications for jobs that finished but haven't notified the originating session
      const completions: Array<{
        jobId: string;
        jobTitle: string;
        createdBySession: string;
        summary: string;
      }> = [];

      for (const job of jobs) {
        // Check for completed jobs needing originating-session notification
        if (
          job.status === "completed" &&
          job.createdBySession &&
          !job.orchestrator?.completionNotifiedAt
        ) {
          const runs = await listRuns(job.id);
          const lastDoneRun = [...runs].reverse().find((r) => r.status === "done");
          const summary = lastDoneRun?.summary ?? "Job completed.";

          completions.push({
            jobId: job.id,
            jobTitle: job.title,
            createdBySession: job.createdBySession,
            summary,
          });

          // Mark as notified so we don't repeat
          job.orchestrator = {
            ...job.orchestrator,
            completionNotifiedAt: new Date().toISOString(),
          };
          job.updatedAt = new Date().toISOString();
          await saveJob(job);
        }

        if (!job.orchestrator?.needsResume) continue;
        await ensureJobWorkspace(job);

        const reason = job.orchestrator.needsResumeReason ?? "Unknown";
        const tasks = await listTasks(job.id);
        const pendingTasks = tasks.filter((task) => ["pending", "approved"].includes(task.status));
        const runIdForResume = pendingTasks[0]?.runId ?? `resume-${randomUUID()}`;
        const sessionKey = makeCoordinationSessionKey(job.team.coordinator.agentId, job.id, runIdForResume);

        // Find the existing coordinator session key from active runs so the UI
        // can inject a resume message into it directly (avoiding label collisions
        // and preventing destructive session deletion).
        const activeRuns = (await listRuns(job.id)).filter((r) => r.status === "active" && r.coordinatorSessionKey);
        const existingSessionKey = activeRuns[0]?.coordinatorSessionKey ?? undefined;

        // Pass the old session key so the new coordinator can digest the
        // previous conversation and recover operator decisions/context.
        const resumePrompt = await buildJobResumePrompt(job, pendingTasks, existingSessionKey);

        job.orchestrator = {
          ...job.orchestrator,
          needsResume: false,
          lastResumedAt: new Date().toISOString(),
          resumeAttempts: (job.orchestrator.resumeAttempts ?? 0) + 1,
        };
        job.updatedAt = new Date().toISOString();
        await saveJob(job);

        alerts.push({
          jobId: job.id,
          jobTitle: job.title,
          coordinatorAgentId: job.team.coordinator.agentId,
          resumePrompt,
          sessionKey,
          reason,
          createdBySession: job.createdBySession,
          existingSessionKey,
        });
      }

      respond(true, { alerts, completions });
    });

    // --- Onboarding status (cached -- instant response) ---

    api.registerGatewayMethod("onboarding.status", async ({ respond }: any) => {
      respond(true, { onboarded: !!(globalThis as any).__onboardingDone });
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
          }),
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
              nodePath.join(os.homedir(), ".openclaw", "agents", agentId, "sessions"),
            ).catch(() => [] as string[]);
            for (const f of candidates) {
              if (f.endsWith(".jsonl") && f !== "sessions.json") {
                // Check if this file's session key matches
                const candidate = nodePath.join(
                  os.homedir(), ".openclaw", "agents", agentId, "sessions", f,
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

        // 2. Read source transcript lines, keeping entries up to the cutoff
        const raw = await fs.readFile(sourceFile, "utf-8");
        const lines = raw.split("\n");
        const keptLines: string[] = [];
        let seq = 0;
        let msgCount = 0;

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let parsed: any;
          try { parsed = JSON.parse(trimmed); } catch { continue; }

          const hasMessage = !!parsed.message;
          const isCompaction = parsed.type === "compaction";

          if (hasMessage || isCompaction) {
            seq++;
            // Seq-based cutoff
            if (useSeq && seq > cutoffSeq) break;
            // Legacy count-based cutoff (counts user/assistant only)
            const role = hasMessage ? parsed.message?.role : null;
            const isConversationMsg = role === "user" || role === "assistant";
            if (!useSeq && isConversationMsg) {
              if (msgCount >= legacyCutoff) break;
            }
            if (isConversationMsg) msgCount++;
          }

          keptLines.push(trimmed);
        }

        if (keptLines.length === 0) {
          respond(false, { error: "empty_transcript", message: "Source transcript has no messages to fork." });
          return;
        }

        // 3. Generate new session identity
        const sourceAgentId = parseAgentIdFromKey(sourceSessionKey) || "main";
        const newSessionId = randomUUID();
        const newSessionKey = `agent:${sourceAgentId}:aa:${randomUUID()}`;

        // 4. Write new transcript JSONL
        const sessionsDir = nodePath.join(
          os.homedir(), ".openclaw", "agents", sourceAgentId, "sessions",
        );
        await fs.mkdir(sessionsDir, { recursive: true });
        const newFile = nodePath.join(sessionsDir, `${newSessionId}.jsonl`);
        await fs.writeFile(newFile, keptLines.join("\n") + "\n", "utf-8");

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

        // 2. Read all lines, count seq the same way readSessionMessages does
        //    (increment for entries with .message or type=compaction)
        const raw = await fs.readFile(filePath, "utf-8");
        const lines = raw.split("\n");
        const kept: string[] = [];
        let seq = 0;
        let removedCount = 0;
        let totalMsgCount = 0;

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          let parsed: any;
          try { parsed = JSON.parse(trimmed); } catch { kept.push(trimmed); continue; }

          const hasMessage = !!parsed.message;
          const isCompaction = parsed.type === "compaction";

          if (hasMessage || isCompaction) {
            seq++;
            if (hasMessage) totalMsgCount++;
            if (seqsToRemove.has(seq)) {
              if (hasMessage) removedCount++;
              continue; // skip this entry
            }
          }

          kept.push(trimmed);
        }

        if (removedCount === 0) {
          respond(false, { error: "message_not_found", message: "No matching transcript entries found." });
          return;
        }

        // 3. Rewrite the transcript
        await fs.writeFile(filePath, kept.join("\n") + "\n", "utf-8");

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

        const raw = await fs.readFile(filePath, "utf-8");
        const lines = raw.split("\n");
        const kept: string[] = [];
        let seq = 0;
        let totalMsgCount = 0;
        let removedCount = 0;

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          let parsed: any;
          try { parsed = JSON.parse(trimmed); } catch { kept.push(trimmed); continue; }

          const hasMessage = !!parsed.message;
          const isCompaction = parsed.type === "compaction";

          if (hasMessage || isCompaction) {
            seq++;
            if (hasMessage) totalMsgCount++;
            if (seq > cutoffSeq) {
              if (hasMessage) removedCount++;
              continue; // skip everything after the cutoff
            }
          }

          kept.push(trimmed);
        }

        if (removedCount === 0) {
          respond(true, { ok: true, messagesRemoved: 0, messagesRemaining: totalMsgCount });
          return;
        }

        await fs.writeFile(filePath, kept.join("\n") + "\n", "utf-8");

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

// ---------------------------------------------------------------------------
// Operator channel wiring
// ---------------------------------------------------------------------------

/**
 * Wires the operator-channel module into OpenClaw:
 *   - sync config reader from ~/.openclaw/openclaw.json "operator" section
 *   - outbound sender via openclaw/infra/outbound/message
 *   - flow source callback -> FlowEngine.respondToWait
 *   - gateway methods (operator.*)
 *   - inbound_claim hook -- token-matched replies are routed to the registry
 *     and swallowed so the agent pipeline never sees them
 *   - timeout sweep on a 60s timer
 */
function coerceTarget(obj: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string") out[k] = v;
    else if (v != null) out[k] = String(v);
  }
  return out;
}

interface FlowdownEventDispatchDedupe {
  keys: Set<string>;
  timers: Map<string, ReturnType<typeof setTimeout>>;
}

function getFlowdownEventDispatchDedupe(): FlowdownEventDispatchDedupe {
  const globalKey = "__flowdownEventDispatchDedupe";
  const existing = (globalThis as any)[globalKey] as FlowdownEventDispatchDedupe | undefined;
  if (existing) return existing;
  const created: FlowdownEventDispatchDedupe = {
    keys: new Set<string>(),
    timers: new Map<string, ReturnType<typeof setTimeout>>(),
  };
  (globalThis as any)[globalKey] = created;
  return created;
}

function normaliseFlowdownEventChatKey(channel: string, value: string | undefined): string {
  if (!value) return "";
  const parts = value.split(":").filter(Boolean);
  const channelIdx = parts.findIndex((part) => part === channel);
  if (channelIdx >= 0 && parts[channelIdx + 1]) return parts[channelIdx + 1];
  return value;
}

function normaliseFlowdownEventText(text: string | undefined): string {
  if (!text) return "";
  const metadataEnd = "\n```\n\n";
  const markerIdx = text.lastIndexOf(metadataEnd);
  if (markerIdx >= 0) {
    const candidate = text.slice(markerIdx + metadataEnd.length).trim();
    if (candidate) return candidate;
  }
  return text.trim();
}

function flowdownEventTextKey(text: string | undefined): string {
  const normalised = normaliseFlowdownEventText(text);
  if (!normalised) return "";
  return `${normalised.length}:${normalised.slice(0, 160)}`;
}

function rememberFlowdownEventDispatch(key: string, ttlMs = 5_000): boolean {
  if (!key) return true;
  const dedupe = getFlowdownEventDispatchDedupe();
  if (dedupe.keys.has(key)) return false;
  dedupe.keys.add(key);
  const timer = setTimeout(() => {
    dedupe.keys.delete(key);
    dedupe.timers.delete(key);
  }, ttlMs);
  timer.unref();
  dedupe.timers.set(key, timer);
  return true;
}

function markFlowdownEventDispatch(key: string, ttlMs = 5_000): void {
  if (!key) return;
  const dedupe = getFlowdownEventDispatchDedupe();
  if (dedupe.keys.has(key)) return;
  dedupe.keys.add(key);
  const timer = setTimeout(() => {
    dedupe.keys.delete(key);
    dedupe.timers.delete(key);
  }, ttlMs);
  timer.unref();
  dedupe.timers.set(key, timer);
}

function buildFlowdownEventDispatchKey(args: {
  channel: string;
  chatId?: string;
  text?: string;
}): string {
  const channel = args.channel.trim();
  if (!channel) return "";
  return [
    channel,
    normaliseFlowdownEventChatKey(channel, args.chatId),
    flowdownEventTextKey(args.text),
  ].join("|");
}

function buildFlowdownEventFallbackSuppressKey(args: {
  channel: string;
  text?: string;
}): string {
  const channel = args.channel.trim();
  const textKey = flowdownEventTextKey(args.text);
  if (!channel || !textKey) return "";
  return ["typed", channel, textKey].join("|");
}

function setupOperatorChannel(api: OpenClawPluginApi): void {
  // OpenClaw's own openclaw.json has a strict Zod schema that rejects unknown
  // top-level keys; writing `operator` there crashes the gateway on boot. We
  // keep operator config in its own sibling file.
  const CONFIG_PATH = path.join(os.homedir(), ".openclaw", "operator.json");

  // -- sync config reader -------------------------------------------------
  setOperatorConfigReader((): OperatorConfig => {
    try {
      const raw = fsSync.readFileSync(CONFIG_PATH, "utf-8");
      const parsed = JSON.parse(raw) as { channels?: unknown; routing?: Record<string, string[]> };
      return {
        channels: opNormaliseChannelTargets(parsed.channels),
        routing: (parsed.routing ?? {}) as OperatorConfig["routing"],
      };
    } catch {
      return { channels: {}, routing: {} };
    }
  });

  // -- outbound sender --------------------------------------------------
  // OpenClaw doesn't export a unified send from its plugin-sdk -- only
  // per-channel SDKs. We route to whichever `sendMessage<Channel>(to, text,
  // opts?)` function is exposed on `api.runtime.channel.<id>`.

  setOperatorOutboundSender(async ({ channel, target, text, request }) => {
    // Pick the most likely "to" field. Each channel plugin defines its own
    // target shape, but conventionally one of these is the destination.
    // `label` is UI-only and never a target.
    const to =
      target.chat_id ??
      target.user_id ??
      target.address ??
      target.jid ??
      target.phone ??
      target.to ??
      Object.entries(target).find(([k, v]) => k !== "label" && k !== "account" && k !== "accountId" && typeof v === "string")?.[1];
    if (!to) return { ok: false, error: "no_target_field" };

    const accountId = target.account ?? target.accountId ?? undefined;
    const idempotencyKey = `op_${request.id}_${channel}`;

    // Per-channel send via the plugin runtime surface. OpenClaw exposes
    // per-channel SDK methods on `api.runtime.channel.<id>` with the shape
    // `sendMessage<Channel>(to, text, opts?)`. Channel ids and function
    // names were verified from a live mai build:
    //   telegram:  sendMessageTelegram
    //   slack:     sendMessageSlack
    //   discord:   sendMessageDiscord
    //   signal:    sendMessageSignal
    //   whatsapp:  sendMessageWhatsApp  (capital A)
    //   imessage:  sendMessageIMessage  (capital I)
    //   line:      sendMessageLine
    //   matrix:    thread-bindings only, no send function
    //   email:     not a runtime channel on this build
    const CHANNEL_SEND_FN: Record<string, string> = {
      telegram: "sendMessageTelegram",
      slack:    "sendMessageSlack",
      discord:  "sendMessageDiscord",
      signal:   "sendMessageSignal",
      whatsapp: "sendMessageWhatsApp",
      imessage: "sendMessageIMessage",
      line:     "sendMessageLine",
    };
    const runtime = (api as any)?.runtime;
    const channelRuntime = runtime?.channel?.[channel];

    try {
      const fnName = CHANNEL_SEND_FN[channel];
      const sendFn = fnName ? channelRuntime?.[fnName] : undefined;
      if (typeof sendFn !== "function") {
        if (!channelRuntime) {
          return { ok: false, error: `channel '${channel}' not available on this gateway build` };
        }
        return {
          ok: false,
          error: fnName
            ? `'${fnName}' not exposed on api.runtime.channel.${channel}`
            : `channel '${channel}' has no supported send function`,
        };
      }
      // Plugin-sdk send functions are positional: (to, text, opts?).
      await sendFn(to, text, { accountId, idempotencyKey });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // -- flow source callback: route reply to FlowEngine.respondToWait ------
  registerOperatorSourceCallback("flow", async (source, request) => {
    if (source.kind !== "flow") return { handled: false };
    try {
      const engine = (globalThis as any).__flowEngine as FlowEngine | undefined;
      if (!engine) return { handled: false, error: "flow_engine_not_initialised" };
      await engine.respondToWait({
        runId: source.runId,
        dispatchId: source.dispatchId,
        answer: request.answer ?? "",
      });
      return { handled: true };
    } catch (err) {
      return { handled: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // Non-flow sources have no auto-resume in v1; the answer sits on the row
  // and the caller (agent / job / cron / webhook) polls operator.getRequest.

  // -- gateway methods ----------------------------------------------------
  api.registerGatewayMethod("operator.ask", async ({ params, respond }: any) => {
    try {
      const result = await opAskOperator({
        question: String(params?.question ?? ""),
        context: params?.context,
        source: (params?.source as OperatorRequestSource) ?? { kind: "agent", agentId: "ui" },
        urgency: params?.urgency as Urgency | undefined,
        timeoutMs: typeof params?.timeoutMs === "number" ? params.timeoutMs : undefined,
        channels: Array.isArray(params?.channels) ? params.channels : undefined,
      });
      respond(true, result);
    } catch (e: any) {
      respond(false, { error: "ask_failed", message: e?.message ?? String(e) });
    }
  });

  api.registerGatewayMethod("operator.respondToRequest", async ({ params, respond }: any) => {
    try {
      const result = await opRespondToRequest({
        requestId: params?.requestId,
        token: params?.token,
        answer: String(params?.answer ?? ""),
        via: params?.via ?? "in-app",
        from: params?.from,
      });
      respond(result.ok, result);
    } catch (e: any) {
      respond(false, { error: "respond_failed", message: e?.message ?? String(e) });
    }
  });

  api.registerGatewayMethod("operator.cancelRequest", async ({ params, respond }: any) => {
    try {
      const result = await opCancelRequest({
        requestId: params?.requestId,
        reason: params?.reason ?? "cancelled_by_operator",
      });
      respond(result.ok, result);
    } catch (e: any) {
      respond(false, { error: "cancel_failed", message: e?.message ?? String(e) });
    }
  });

  api.registerGatewayMethod("operator.listRequests", async ({ params, respond }: any) => {
    try {
      const requests = opListRequests({
        status: params?.status,
        limit: typeof params?.limit === "number" ? params.limit : undefined,
      });
      respond(true, { requests });
    } catch (e: any) {
      respond(false, { error: "list_failed", message: e?.message ?? String(e) });
    }
  });

  api.registerGatewayMethod("operator.getRequest", async ({ params, respond }: any) => {
    try {
      const request = opGetRequest(params?.requestId);
      if (!request) return respond(false, { error: "not_found" });
      respond(true, { request });
    } catch (e: any) {
      respond(false, { error: "get_failed", message: e?.message ?? String(e) });
    }
  });

  api.registerGatewayMethod("operator.getConfig", async ({ respond }: any) => {
    try {
      const raw = await fs.readFile(CONFIG_PATH, "utf-8").catch(() => "{}");
      const parsed = JSON.parse(raw) as { channels?: unknown; routing?: Record<string, any> };
      respond(true, {
        channels: opNormaliseChannelTargets(parsed.channels),
        routing: parsed.routing ?? {},
      });
    } catch (e: any) {
      respond(false, { error: "get_config_failed", message: e?.message ?? String(e) });
    }
  });

  // setConfig replaces wholesale per channel id. Clients send either:
  //   - an array of targets (canonical: `[{chat_id, label}, {chat_id}]`)
  //   - a single target object (legacy shortcut; wrapped to a one-element array)
  //   - `null` to disable the channel entirely
  // Routing is merged per urgency tier.
  api.registerGatewayMethod("operator.setConfig", async ({ params, respond }: any) => {
    try {
      const raw = await fs.readFile(CONFIG_PATH, "utf-8").catch(() => "{}");
      const existing = JSON.parse(raw) as { channels?: unknown; routing?: Record<string, any> };
      const mergedChannels = opNormaliseChannelTargets(existing.channels);

      if (params?.channels && typeof params.channels === "object") {
        for (const [id, value] of Object.entries(params.channels)) {
          if (value === null) {
            delete mergedChannels[id];
          } else if (Array.isArray(value)) {
            const arr = value.filter((v): v is Record<string, unknown> => v !== null && typeof v === "object");
            if (arr.length === 0) delete mergedChannels[id];
            else mergedChannels[id] = arr.map((v) => coerceTarget(v));
          } else if (value && typeof value === "object") {
            mergedChannels[id] = [coerceTarget(value as Record<string, unknown>)];
          }
        }
      }

      const mergedRouting: Record<string, string[]> = { ...(existing.routing ?? {}) } as Record<string, string[]>;
      if (params?.routing && typeof params.routing === "object") {
        for (const [k, v] of Object.entries(params.routing)) {
          if (Array.isArray(v)) mergedRouting[k] = v as string[];
        }
      }

      const next = { channels: mergedChannels, routing: mergedRouting };
      await fs.writeFile(CONFIG_PATH, JSON.stringify(next, null, 2) + "\n", "utf-8");
      respond(true, next);
    } catch (e: any) {
      respond(false, { error: "set_config_failed", message: e?.message ?? String(e) });
    }
  });

  // testChannel sends a throwaway ask to every target on a single channel and
  // returns per-target results. The UI can render one pass/fail per target
  // (tagged `channel[label]` or `channel[#index]`).
  api.registerGatewayMethod("operator.testChannel", async ({ params, respond }: any) => {
    try {
      const channel = String(params?.channel ?? "");
      if (!channel) return respond(false, { error: "missing_param", message: "channel is required" });

      const ts = new Date().toISOString();
      const { requestId, notifiedChannels, failedChannels } = await opAskOperator({
        question: `Test notification from Communication page at ${ts}`,
        source: { kind: "agent", agentId: "ui" },
        urgency: "fyi",
        channels: [channel],
        expectReply: false,
      });
      await opCancelRequest({ requestId, reason: "test_send" });
      const ok_ = notifiedChannels.includes(channel);
      respond(true, {
        ok: ok_,
        notified: notifiedChannels,
        failed: failedChannels,
        error: ok_ ? undefined : failedChannels.find((f) => f.channel.startsWith(channel))?.error ?? "send_failed",
      });
    } catch (e: any) {
      respond(false, { error: "test_failed", message: e?.message ?? String(e) });
    }
  });

  // -- per-channel return adapters ----------------------------------------
  // Each adapter owns its platform's return path (binding/quote-reply/
  // token/etc.). Registered before the inbound_claim hook so the router
  // can find them. See planning/operator-channel-return-paths/README.md.
  opRegisterAdapter(inAppAdapter);
  api.logger.info(
    `[operator-channel] registering telegram adapter with pluginId='${api.id}' pluginName='${api.name}' pluginRoot='${api.rootDir ?? api.source}'`,
  );
  opRegisterAdapter(
    createTelegramAdapter({
      pluginId: api.id,
      pluginName: api.name,
      pluginRoot: api.rootDir ?? api.source,
      log: {
        info: (msg: string) => api.logger.info(`[operator-channel/telegram] ${msg}`),
        warn: (msg: string) => api.logger.warn(`[operator-channel/telegram] ${msg}`),
      },
      sendAck: async ({ chatId, accountId, text, idempotencyKey }) => {
        const sendFn = (api as any)?.runtime?.channel?.telegram?.sendMessageTelegram;
        if (typeof sendFn !== "function") {
          throw new Error("sendMessageTelegram not available on runtime");
        }
        await sendFn(chatId, text, { accountId, idempotencyKey });
      },
    }),
  );

  // -- inbound_claim hook (delegating router) -----------------------------
  // OpenClaw fires inbound_claim only for conversations already bound to
  // our plugin. The Telegram adapter binds the chat at outbound time (via
  // createConversationBindingRecord) so subsequent inbound on that chat
  // arrives here. We delegate to the per-channel adapter; if it matches,
  // we route via respondToOperatorRequest and swallow the message so the
  // agent pipeline never sees the operator's reply.
  api.on(
    "inbound_claim",
    async (event: any) => {
      try {
        const channel = typeof event?.channel === "string" ? event.channel : "";
        if (!channel) return { handled: false };
        const adapter = opGetAdapter(channel);
        if (!adapter || !adapter.enabled()) {
          api.logger.info(
            `[operator-channel] inbound_claim: no adapter for channel='${channel}' (skip)`,
          );
          return { handled: false };
        }
        api.logger.info(
          `[operator-channel] inbound_claim: channel=${channel} chat=${event?.conversationId ?? "?"} -> delegating to adapter`,
        );

        const result = await adapter.onInbound({
          channel,
          content: typeof event.content === "string" ? event.content : "",
          accountId: typeof event.accountId === "string" ? event.accountId : undefined,
          conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
          senderId: typeof event.senderId === "string" ? event.senderId : undefined,
          messageId: typeof event.messageId === "string" ? event.messageId : undefined,
          replyToMessageId:
            typeof event?.metadata?.replyToMessageId === "string"
              ? event.metadata.replyToMessageId
              : undefined,
          isGroup: !!event?.isGroup,
          raw: event,
        });

        if (!result.matched) return { handled: false };

        const matchedRequest = opGetRequest(result.requestId);

        await opRespondToRequest({
          requestId: result.requestId,
          answer: result.answer,
          via: channel,
          from: {
            conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
            senderId: result.senderRef ?? (typeof event.senderId === "string" ? event.senderId : undefined),
          },
        });

        // Best-effort: send a short ack back on the same channel so the
        // operator sees their reply landed. Failures are swallowed.
        if (matchedRequest && adapter.acknowledgeInbound) {
          try {
            await adapter.acknowledgeInbound({
              request: matchedRequest,
              event: {
                channel,
                content: typeof event.content === "string" ? event.content : "",
                accountId: typeof event.accountId === "string" ? event.accountId : undefined,
                conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
                senderId: typeof event.senderId === "string" ? event.senderId : undefined,
              },
            });
          } catch (err) {
            api.logger.warn(
              `[operator-channel] acknowledgeInbound failed: ${(err as Error).message}`,
            );
          }
        }

        return { handled: true };
      } catch (err) {
        api.logger.warn(`[operator-channel] inbound_claim error: ${(err as Error).message}`);
        return { handled: false };
      }
    },
    { priority: 100 },
  );

  // -- message_received hook (fire-and-forget safety net) -----------------
  // OpenClaw's inbound_claim only fires for conversations that its plugin-
  // dispatch layer has successfully resolved against the loaded-plugin
  // registry. That resolution is failing for us in production even though
  // the plugin is loaded and the hook is registered -- symptom: OpenClaw
  // sends "The bound plugin Job Orchestration is not currently loaded" and
  // falls through to the main agent. Investigation ongoing.
  //
  // Until that's root-caused, register a message_received hook too. It
  // runs fire-and-forget on every inbound, CAN'T claim/swallow the
  // message, but CAN wake our waiting flow. The main agent will still see
  // the reply and may respond briefly; the flow advances regardless.
  //
  // The hook short-circuits on the same path the adapter uses, so once
  // the binding dispatch is fixed we can keep or drop this cheaply.
  api.on(
    "message_received",
    async (event: any) => {
      try {
        const channel = typeof event?.channel === "string" ? event.channel : "";
        if (!channel) return;
        const adapter = opGetAdapter(channel);
        if (!adapter || !adapter.enabled()) return;

        const result = await adapter.onInbound({
          channel,
          content: typeof event.content === "string" ? event.content : "",
          accountId: typeof event.accountId === "string" ? event.accountId : undefined,
          conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
          senderId: typeof event.senderId === "string" ? event.senderId : undefined,
          messageId: typeof event.messageId === "string" ? event.messageId : undefined,
          replyToMessageId:
            typeof event?.metadata?.replyToMessageId === "string"
              ? event.metadata.replyToMessageId
              : undefined,
          isGroup: !!event?.isGroup,
          raw: event,
        });

        if (!result.matched) return;

        const matchedRequest = opGetRequest(result.requestId);
        await opRespondToRequest({
          requestId: result.requestId,
          answer: result.answer,
          via: channel,
          from: {
            conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
            senderId: result.senderRef ?? (typeof event.senderId === "string" ? event.senderId : undefined),
          },
        });

        if (matchedRequest && adapter.acknowledgeInbound) {
          try {
            await adapter.acknowledgeInbound({
              request: matchedRequest,
              event: {
                channel,
                content: typeof event.content === "string" ? event.content : "",
                accountId: typeof event.accountId === "string" ? event.accountId : undefined,
                conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
                senderId: typeof event.senderId === "string" ? event.senderId : undefined,
              },
            });
          } catch (err) {
            api.logger.warn(
              `[operator-channel] message_received ack failed: ${(err as Error).message}`,
            );
          }
        }
      } catch (err) {
        api.logger.warn(
          `[operator-channel] message_received error: ${(err as Error).message}`,
        );
      }
    },
    { priority: 100 },
  );

  // -- message_received hook: event-trigger dispatch ----------------------
  // Pass-through fan-out to the Flowdown event primitive. Every inbound
  // normalised message is offered to EventDispatcher, which iterates
  // active "event"-type subscriptions, evaluates each filter, and fires
  // matching flows. Does not claim the message -- the operator-channel
  // hook above and the agent pipeline still see it unchanged.
  //
  // Registered separately from the operator-channel hook so concerns
  // stay separated: operator-channel is about routing replies to
  // pending operator_requests; this is about firing declared flow
  // triggers. A single message can do both independently.
  //
  // The plugin-hook event shape (openclaw/src/plugins/types.ts --
  // PluginHookMessageReceivedEvent) only surfaces { from, content,
  // timestamp, metadata }. Channel/account/sender/conversation live
  // under `metadata`. We also accept the richer top-level fields as a
  // fallback for any code path that delivers the inbound_claim-style
  // shape (which does surface them flat).
  api.on(
    "message_received",
    async (event: any) => {
      try {
        const dispatcher = getEventDispatcher();
        if (!dispatcher) return;
        const meta = (event && typeof event.metadata === "object" && event.metadata) || {};
        const pick = (top: unknown, nested: unknown): string | undefined =>
          typeof top === "string" && top ? top :
          typeof nested === "string" && nested ? nested :
          undefined;
        const channel = pick(event?.channel, meta.originatingChannel ?? meta.provider);
        if (!channel) return;
        const text = typeof event?.content === "string" ? event.content : undefined;
        const messageType = typeof event?.messageType === "string"
          ? event.messageType
          : (text ? "text" : "unknown");
        const chatId = pick(
          event?.chatId,
          meta.chatId ?? meta.threadId ?? meta.conversationId ?? event?.conversationId ?? event?.from,
        );
        const dispatchKey = buildFlowdownEventDispatchKey({ channel, chatId, text });
        if (!rememberFlowdownEventDispatch(dispatchKey)) return;
        markFlowdownEventDispatch(buildFlowdownEventFallbackSuppressKey({ channel, text }));
        await dispatcher.dispatchChannelMessage({
          channel,
          accountId: pick(event?.accountId, meta.accountId),
          chatId,
          senderId: pick(event?.senderId, meta.senderId),
          messageId: pick(event?.messageId, meta.messageId),
          messageType,
          text,
          raw: event,
        });
      } catch (err) {
        api.logger.warn(
          `[flowdown-event-trigger] message_received dispatch failed: ${(err as Error).message}`,
        );
      }
    },
    { priority: 150 },
  );

  // -- before_agent_start hook: event-trigger fallback --------------------
  // Some direct channel routes enter the agent runner without a typed
  // message_received event. Keep this as a fallback, deduped with the
  // message_received listener through the global short-window set above.
  api.on(
    "before_agent_start",
    async (event: any, ctx: any) => {
      try {
        const dispatcher = getEventDispatcher();
        if (!dispatcher) return;
        const channel = typeof ctx?.channelId === "string" ? ctx.channelId : undefined;
        if (!channel) return;
        const prompt = typeof event?.prompt === "string" ? event.prompt : "";
        if (!prompt) return;
        const text = normaliseFlowdownEventText(prompt);
        const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "";

        let chatId: string | undefined;
        if (sessionKey) {
          const parts = sessionKey.split(":").filter(Boolean);
          const chanIdx = parts.findIndex((p) => p === channel);
          if (chanIdx >= 0 && parts[chanIdx + 1]) chatId = parts[chanIdx + 1];
          else if (parts.length > 1) chatId = parts[parts.length - 1];
        }

        const dispatchKey = buildFlowdownEventDispatchKey({
          channel,
          chatId: chatId ?? sessionKey,
          text,
        });
        const fallbackSuppressKey = buildFlowdownEventFallbackSuppressKey({ channel, text });
        if (fallbackSuppressKey && !rememberFlowdownEventDispatch(fallbackSuppressKey)) return;
        if (!rememberFlowdownEventDispatch(dispatchKey)) return;

        await dispatcher.dispatchChannelMessage({
          channel,
          chatId,
          messageType: "text",
          text,
          raw: { event, ctx },
        });
      } catch (err) {
        api.logger.warn(
          `[flowdown-event-trigger] before_agent_start dispatch failed: ${(err as Error).message}`,
        );
      }
    },
    { priority: 150 },
  );

  // -- timeout sweep ------------------------------------------------------
  if (!(globalThis as any).__operatorTimeoutSweep) {
    (globalThis as any).__operatorTimeoutSweep = true;
    const sweep = setInterval(async () => {
      try { await opTimeoutPastDeadline(); } catch { /* ignore */ }
    }, 60_000);
    sweep.unref();
  }

  api.logger.info("[operator-channel] wired (gateway methods + inbound_claim + outbound + flow callback)");
}

export default teamOrchestration;
