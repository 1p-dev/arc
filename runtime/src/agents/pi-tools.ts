import type { PlayerOneConfig } from "../config/config.js";
import type { ModelCompatConfig } from "../config/types.models.js";
import type { ToolLoopDetectionConfig } from "../config/types.tools.js";
import { isEngramAgentId } from "../engram/runtime-policy.js";
import { createNativeEngramTools } from "../engram/tools.js";
import { createAgentProtectedPathPolicy } from "../infra/agent-protected-path.js";
import { resolveMergedSafeBinProfileFixtures } from "../infra/exec-safe-bin-runtime-policy.js";
import { logWarn } from "../logger.js";
import { dropToolsTakingOperatorNames } from "../plugins/operator-extensions/tool-names.js";
import { inheritPluginToolMeta } from "../plugins/tool-provenance.js";
import { dropPluginToolsShadowingCore } from "../plugins/tool-shadowing.js";
import { getPluginToolMeta } from "../plugins/tools.js";
import { isSubagentSessionKey } from "../routing/session-key.js";
import type { TeamChatCausalChain, TeamChatRunContext } from "../sessions/team-chat.js";
import { resolveGatewayMessageChannel } from "../utils/message-channel.js";
import { resolveAgentConfig } from "./agent-scope.js";
import type { RunAnswerFacts } from "./answer-target-of-run.js";
import { createApplyPatchTool } from "./apply-patch.js";
import { resolveExecStartingOrigin } from "./bash-tools.exec.js";
import { createExecTool, createProcessTool, type ExecToolDefaults, type ProcessToolDefaults } from "./bash-tools.js";
import { listChannelAgentTools } from "./channel-tools.js";
import type { ModelAuthMode } from "./model-auth.js";
import { hasNativeWebSearchTool } from "./model-compat.js";
import { resolveImageSanitizationLimits } from "./model-image-limits.js";
import {
  isToolAllowedByPolicies,
  resolveEffectiveToolPolicy,
  resolveGroupToolPolicy,
  resolveSubagentToolPolicyForSession,
} from "./pi-tools.policy.js";
import {
  assertRequiredParams,
  createHostWorkspaceEditTool,
  createHostWorkspaceReadTool,
  createHostWorkspaceWriteTool,
  createSandboxedEditTool,
  createSandboxedReadTool,
  createSandboxedWriteTool,
  normalizeToolParams,
  patchToolSchemaForClaudeCompatibility,
  wrapToolWorkspaceRootGuard,
  wrapToolWorkspaceRootGuardWithOptions,
  wrapToolParamNormalization,
  wrapToolRepoRulesOnRead,
  wrapToolWorkspaceWriteNotice,
} from "./pi-tools.read.js";
import { cleanToolSchemaForGemini, normalizeToolParameters } from "./pi-tools.schema.js";
import { sandboxSearchAllowsRegex } from "./pi-tools.search-regex-gate.js";
import { createSandboxedSearchTool } from "./pi-tools.search.js";
import type { AnyAgentTool } from "./pi-tools.types.js";
import { wrapToolsForRun } from "./pi-tools.wrap.js";
import type { SoundReach } from "./played-sound.js";
import { createPlayerOneTools } from "./player-one-tools.js";
import { isAgentJailed } from "./policy/local-resource-principal.js";
import { requiredRuntimeToolNames } from "./required-runtime-tools.js";
import type { SandboxContext } from "./sandbox.js";
import { jailCeiling } from "./sandbox/jail-floor.js";
import type { SessionOwnerAuthoritySource } from "./session-owner-authority.js";
import { createToolFsPolicy, resolveToolFsConfig } from "./tool-fs-policy.js";
import { applyToolPolicyPipeline, buildDefaultToolPolicyPipelineSteps } from "./tool-policy-pipeline.js";
import {
  applyOwnerOnlyToolPolicy,
  collectExplicitAllowlist,
  isOwnerOnlyTool,
  mergeAlsoAllowPolicy,
  resolveToolProfilePolicy,
  wrapOwnerOnlyToolRefusal,
  type ToolPolicyLike,
} from "./tool-policy.js";
import { hidingForOutsideReaders } from "./tool-result-mask/as-written.js";
import type { OperatorDeviceTurn } from "./tools/policy/operator-devices.js";
import { operatorToolsGrantedInRun } from "./tools/policy/operator-tool-grant.js";
import { resolveWorkspaceRoot } from "./workspace-dir.js";

function isOpenAIProvider(provider?: string) {
  const normalized = provider?.trim().toLowerCase();
  return normalized === "openai" || normalized === "openai-codex";
}

const TOOL_DENY_BY_MESSAGE_PROVIDER: Readonly<Record<string, readonly string[]>> = {
  // The voice pipeline extracts spoken text only and synthesises it itself, so
  // a TTS tool call on a live call produces audio nothing consumes. Worse, the
  // tool tells the agent to reply silently afterwards, which leaves the caller
  // hearing nothing. Registered name, not the canonical one -- the oc_ rename
  // silently disabled this entry for months.
  voice: ["oc_tts"],
};
const TOOL_DENY_FOR_XAI_PROVIDERS = new Set(["web_search"]);
function normalizeMessageProvider(messageProvider?: string): string | undefined {
  const normalized = messageProvider?.trim().toLowerCase();
  return normalized && normalized.length > 0 ? normalized : undefined;
}

function applyMessageProviderToolPolicy(tools: AnyAgentTool[], messageProvider?: string): AnyAgentTool[] {
  const normalizedProvider = normalizeMessageProvider(messageProvider);
  if (!normalizedProvider) {
    return tools;
  }
  const deniedTools = TOOL_DENY_BY_MESSAGE_PROVIDER[normalizedProvider];
  if (!deniedTools || deniedTools.length === 0) {
    return tools;
  }
  const deniedSet = new Set(deniedTools);
  return tools.filter((tool) => !deniedSet.has(tool.name));
}

function applyModelProviderToolPolicy(
  tools: AnyAgentTool[],
  params?: { modelCompat?: ModelCompatConfig },
): AnyAgentTool[] {
  if (!hasNativeWebSearchTool(params?.modelCompat)) {
    return tools;
  }
  // Models with a native web_search tool cannot receive Player One's
  // web_search at the same time or the request will collide.
  return tools.filter((tool) => !TOOL_DENY_FOR_XAI_PROVIDERS.has(tool.name));
}

function isApplyPatchAllowedForModel(params: { modelProvider?: string; modelId?: string; allowModels?: string[] }) {
  const allowModels = Array.isArray(params.allowModels) ? params.allowModels : [];
  if (allowModels.length === 0) {
    return true;
  }
  const modelId = params.modelId?.trim();
  if (!modelId) {
    return false;
  }
  const normalizedModelId = modelId.toLowerCase();
  const provider = params.modelProvider?.trim().toLowerCase();
  const normalizedFull =
    provider && !normalizedModelId.includes("/") ? `${provider}/${normalizedModelId}` : normalizedModelId;
  return allowModels.some((entry) => {
    const normalized = entry.trim().toLowerCase();
    if (!normalized) {
      return false;
    }
    return normalized === normalizedModelId || normalized === normalizedFull;
  });
}

function resolveExecConfig(params: { cfg?: PlayerOneConfig; agentId?: string }) {
  const cfg = params.cfg;
  const globalExec = cfg?.tools?.exec;
  const agentExec = cfg && params.agentId ? resolveAgentConfig(cfg, params.agentId)?.tools?.exec : undefined;
  return {
    host: agentExec?.host ?? globalExec?.host,
    security: agentExec?.security ?? globalExec?.security,
    ask: agentExec?.ask ?? globalExec?.ask,
    node: agentExec?.node ?? globalExec?.node,
    nodeHost: agentExec?.nodeHost ?? globalExec?.nodeHost,
    nodeOutput: agentExec?.nodeOutput ?? globalExec?.nodeOutput,
    pathPrepend: agentExec?.pathPrepend ?? globalExec?.pathPrepend,
    safeBins: agentExec?.safeBins ?? globalExec?.safeBins,
    strictInlineEval: agentExec?.strictInlineEval ?? globalExec?.strictInlineEval,
    safeBinTrustedDirs: agentExec?.safeBinTrustedDirs ?? globalExec?.safeBinTrustedDirs,
    safeBinProfiles: resolveMergedSafeBinProfileFixtures({
      global: globalExec,
      local: agentExec,
    }),
    backgroundMs: agentExec?.backgroundMs ?? globalExec?.backgroundMs,
    timeoutSec: agentExec?.timeoutSec ?? globalExec?.timeoutSec,
    approvalRunningNoticeMs: agentExec?.approvalRunningNoticeMs ?? globalExec?.approvalRunningNoticeMs,
    cleanupMs: agentExec?.cleanupMs ?? globalExec?.cleanupMs,
    notifyOnExit: agentExec?.notifyOnExit ?? globalExec?.notifyOnExit,
    notifyOnExitEmptySuccess: agentExec?.notifyOnExitEmptySuccess ?? globalExec?.notifyOnExitEmptySuccess,
    applyPatch: agentExec?.applyPatch ?? globalExec?.applyPatch,
  };
}

export function resolveToolLoopDetectionConfig(params: {
  cfg?: PlayerOneConfig;
  agentId?: string;
}): ToolLoopDetectionConfig | undefined {
  const global = params.cfg?.tools?.loopDetection;
  const agent =
    params.agentId && params.cfg ? resolveAgentConfig(params.cfg, params.agentId)?.tools?.loopDetection : undefined;

  if (!agent) {
    return global;
  }
  if (!global) {
    return agent;
  }

  return {
    ...global,
    ...agent,
    detectors: {
      ...global.detectors,
      ...agent.detectors,
    },
  };
}

export const __testing = {
  cleanToolSchemaForGemini,
  normalizeToolParams,
  patchToolSchemaForClaudeCompatibility,
  wrapToolParamNormalization,
  assertRequiredParams,
  applyModelProviderToolPolicy,
} as const;

function hasConcreteAllowEntry(policy: ToolPolicyLike | undefined): boolean {
  if (!Array.isArray(policy?.allow)) {
    return false;
  }
  return policy.allow.some((entry) => {
    const normalized = entry.trim().toLowerCase();
    return normalized.length > 0 && normalized !== "*" && !normalized.startsWith("group:");
  });
}

function isBlanketDenyAllWithoutConcreteAllow(policies: ReadonlyArray<ToolPolicyLike | undefined>): boolean {
  let hasBlanketDeny = false;
  for (const policy of policies) {
    if (!policy) {
      continue;
    }
    if (hasConcreteAllowEntry(policy)) {
      return false;
    }
    if (Array.isArray(policy.deny) && policy.deny.some((entry) => entry.trim() === "*")) {
      hasBlanketDeny = true;
    }
  }
  return hasBlanketDeny;
}

export function createPlayerOneCodingTools(options?: {
  agentId?: string;
  exec?: ExecToolDefaults & ProcessToolDefaults;
  messageProvider?: string;
  agentAccountId?: string;
  messageTo?: string;
  /** What the run says of where its answer goes (`answer-target-of-run.ts`). */
  runAnswer?: RunAnswerFacts;
  messageThreadId?: string | number;
  sandbox?: SandboxContext | null;
  sessionKey?: string;
  /** Ephemeral session UUID, regenerated when the chat is reset. */
  sessionId?: string;
  /** Stable run identifier for this agent invocation. */
  runId?: string;
  /**
   * Enforce the outside-turn dispatch gate even if `runId` is omitted (real
   * embedded runs always set this so a missing `runId` fails closed rather
   * than silently bypassing the gate).
   */
  enforceOutsideTurnGate?: boolean;
  /** Trusted causal context for team-chat tools in this run. */
  teamChatChain?: TeamChatCausalChain;
  /** Private callback context for same-session internal continuations. */
  teamChat?: TeamChatRunContext;
  agentDir?: string;
  workspaceDir?: string;
  /**
   * Workspace directory that spawned subagents should inherit.
   * When sandboxing uses a copied workspace (`ro` or `none`), workspaceDir is the
   * sandbox copy but subagents should inherit the real agent workspace instead.
   * Defaults to workspaceDir when not set.
   */
  spawnWorkspaceDir?: string;
  config?: PlayerOneConfig;
  abortSignal?: AbortSignal;
  /**
   * Provider of the currently selected model (used for provider-specific tool quirks).
   * Example: "anthropic", "openai", "google", "openai-codex".
   */
  modelProvider?: string;
  /** Model id for the current provider (used for model-specific tool gating). */
  modelId?: string;
  /** The provider account (auth profile id) serving the current attempt (whoami names it). */
  authProfileId?: string;
  /** Model context window in tokens (used to scale read-tool output budget). */
  modelContextWindowTokens?: number;
  /** Resolved runtime model compatibility hints. */
  modelCompat?: ModelCompatConfig;
  /**
   * Auth mode for the current provider. We only need this for Anthropic OAuth
   * tool-name blocking quirks.
   */
  modelAuthMode?: ModelAuthMode;
  /** Current channel ID for auto-threading (Slack). */
  currentChannelId?: string;
  /** Current thread timestamp for auto-threading (Slack). */
  currentThreadTs?: string;
  /** Current inbound message id for action fallbacks (e.g. Telegram react). */
  currentMessageId?: string | number;
  /** Group id for channel-level tool policy resolution. */
  groupId?: string | null;
  /** Group channel label (e.g. #general) for channel-level tool policy resolution. */
  groupChannel?: string | null;
  /** Group space label (e.g. guild/team id) for channel-level tool policy resolution. */
  groupSpace?: string | null;
  /** Parent session key for subagent group policy inheritance. */
  spawnedBy?: string | null;
  senderId?: string | null;
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
  /** Reply-to mode for Slack auto-threading. */
  replyToMode?: "off" | "first" | "all";
  /** Mutable ref to track if a reply was sent (for "first" mode). */
  hasRepliedRef?: { value: boolean };
  /** Allow plugin tools for this run to late-bind the runtime subagent. */
  allowGatewaySubagentBinding?: boolean;
  /** If true, the model has native vision capability */
  modelHasVision?: boolean;
  /** Whether an audio file the read tool opens reaches a model that hears it (`played-sound.ts`) */
  soundReach?: SoundReach;
  /** Require explicit message targets (no implicit last-route sends). */
  requireExplicitMessageTarget?: boolean;
  /** If true, omit the message tool from the tool list. */
  disableMessageTool?: boolean;
  /** Whether the sender is an owner (required for owner-only tools). */
  senderIsOwner?: boolean;
  /**
   * A phone call's turn (the telephony routing scope). It reaches the runtime
   * as `webchat`, so this is how the operator-device rule knows `senderIsOwner`
   * is the phone line's verdict on the caller.
   */
  telephonyTurn?: boolean;
  /**
   * Which arm of the one owner-authority resolver made this an owner turn
   * (`agents/session-owner-authority.ts`). Carried for the `[tools-load]`
   * refusal line only: `session-stamp` there means the run held owner
   * authority solely because the session carries the stamp.
   */
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  /** True strictly when this exact turn was started by the primary operator's own user message. */
  primaryOperatorTurn?: boolean;
  /** Inbound provenance kind for this turn (`external_user`, `internal_system`, `inter_session`, `remote_peer`). */
  inputProvenanceKind?: string;
  /** Callback invoked when sessions_yield tool is called. */
  onYield?: (message: string) => Promise<void> | void;
  /** Collect policy-filtered, refusing owner-only stubs for deferred declaration on inside non-owner turns. */
  onDeferredOwnerOnlyTools?: (tools: AnyAgentTool[]) => void;
}): AnyAgentTool[] {
  if (isEngramAgentId(options?.agentId)) {
    return createNativeEngramTools({
      agentId: options?.agentId,
      sessionKey: options?.sessionKey,
      onYield: options?.onYield,
    });
  }

  const sandbox = options?.sandbox?.enabled ? options.sandbox : undefined;
  const {
    agentId,
    globalPolicy,
    globalProviderPolicy,
    agentPolicy,
    agentProviderPolicy,
    profile,
    providerProfile,
    profileAlsoAllow,
    providerProfileAlsoAllow,
  } = resolveEffectiveToolPolicy({
    config: options?.config,
    sessionKey: options?.sessionKey,
    agentId: options?.agentId,
    modelProvider: options?.modelProvider,
    modelId: options?.modelId,
  });
  const groupPolicy = resolveGroupToolPolicy({
    config: options?.config,
    sessionKey: options?.sessionKey,
    spawnedBy: options?.spawnedBy,
    messageProvider: options?.messageProvider,
    groupId: options?.groupId,
    groupChannel: options?.groupChannel,
    groupSpace: options?.groupSpace,
    accountId: options?.agentAccountId,
    senderId: options?.senderId,
    senderName: options?.senderName,
    senderUsername: options?.senderUsername,
    senderE164: options?.senderE164,
  });
  const profilePolicy = resolveToolProfilePolicy(profile);
  const providerProfilePolicy = resolveToolProfilePolicy(providerProfile);

  const profilePolicyWithAlsoAllow = mergeAlsoAllowPolicy(profilePolicy, profileAlsoAllow);
  const providerProfilePolicyWithAlsoAllow = mergeAlsoAllowPolicy(providerProfilePolicy, providerProfileAlsoAllow);
  const requiredToolNames = requiredRuntimeToolNames(options?.config, agentId, !!sandbox);
  // Prefer sessionKey for process isolation scope to prevent cross-session process visibility/killing.
  // Fallback to agentId if no sessionKey is available (e.g. legacy or global contexts).
  const scopeKey = options?.exec?.scopeKey ?? options?.sessionKey ?? (agentId ? `agent:${agentId}` : undefined);
  const subagentPolicy =
    isSubagentSessionKey(options?.sessionKey) && options?.sessionKey
      ? resolveSubagentToolPolicyForSession(options.config, options.sessionKey)
      : undefined;
  // Fast fail-closed exit: when no runtime floor tool is protected and an
  // active policy step denies `*` (e.g. passthrough / deny-all relays) with no
  // concrete allowlist entries that could emit stale-name warnings, the policy
  // pipeline is guaranteed to return `[]`, so skip constructing all tools.
  if (
    requiredToolNames.length === 0 &&
    isBlanketDenyAllWithoutConcreteAllow([
      profilePolicyWithAlsoAllow,
      providerProfilePolicyWithAlsoAllow,
      globalPolicy,
      globalProviderPolicy,
      agentPolicy,
      agentProviderPolicy,
      groupPolicy,
      sandbox?.tools,
      subagentPolicy,
    ])
  ) {
    return [];
  }
  const allowBackground = isToolAllowedByPolicies("process", [
    profilePolicyWithAlsoAllow,
    providerProfilePolicyWithAlsoAllow,
    globalPolicy,
    globalProviderPolicy,
    agentPolicy,
    agentProviderPolicy,
    groupPolicy,
    sandbox?.tools,
    subagentPolicy,
  ]);
  const execConfig = resolveExecConfig({ cfg: options?.config, agentId });
  const fsConfig = resolveToolFsConfig({ cfg: options?.config, agentId });
  const fsPolicy = createToolFsPolicy({
    workspaceOnly: fsConfig.workspaceOnly,
  });
  const sandboxRoot = sandbox?.workspaceDir;
  const sandboxFsBridge = sandbox?.fsBridge;
  const allowWorkspaceWrites = sandbox?.workspaceAccess !== "ro";
  const workspaceRoot = resolveWorkspaceRoot(options?.workspaceDir);
  const protectedPathPolicy = createAgentProtectedPathPolicy({
    capabilityRoots: [...new Set([workspaceRoot, sandboxRoot].filter((value): value is string => !!value))],
    additionalProtectedPaths: options?.agentDir?.trim()
      ? [
          {
            path: options.agentDir,
            kind: "tree",
            label: "agent runtime state",
          },
        ]
      : [],
  });
  const workspaceOnly = fsPolicy.workspaceOnly;
  const applyPatchConfig = execConfig.applyPatch;
  // Secure by default: apply_patch is workspace-contained unless explicitly disabled.
  // (tools.fs.workspaceOnly is a separate umbrella flag for read/write/edit/apply_patch.)
  const applyPatchWorkspaceOnly = workspaceOnly || applyPatchConfig?.workspaceOnly !== false;
  const applyPatchEnabled =
    !!applyPatchConfig?.enabled &&
    isOpenAIProvider(options?.modelProvider) &&
    isApplyPatchAllowedForModel({
      modelProvider: options?.modelProvider,
      modelId: options?.modelId,
      allowModels: applyPatchConfig?.allowModels,
    });

  if (sandboxRoot && !sandboxFsBridge) {
    throw new Error("Sandbox filesystem bridge is unavailable.");
  }
  const imageSanitization = resolveImageSanitizationLimits(options?.config, {
    provider: options?.modelProvider,
    id: options?.modelId,
  });

  const read = sandboxRoot
    ? createSandboxedReadTool({
        root: sandboxRoot,
        bridge: sandboxFsBridge!,
        protectedPathPolicy,
        modelContextWindowTokens: options?.modelContextWindowTokens, // secret-scan-ok: token-count limit
        imageSanitization,
        soundReach: options?.soundReach,
      })
    : createHostWorkspaceReadTool(workspaceRoot, {
        workspaceOnly,
        protectedPathPolicy,
        modelContextWindowTokens /* secret-scan-ok: token-count limit */: options?.modelContextWindowTokens,
        imageSanitization,
        soundReach: options?.soundReach,
      });
  const guardedRead = sandboxRoot
    ? workspaceOnly
      ? wrapToolWorkspaceRootGuardWithOptions(read, sandboxRoot, {
          containerWorkdir: sandbox.containerWorkdir,
        })
      : read
    : wrapToolRepoRulesOnRead(
        workspaceOnly ? wrapToolWorkspaceRootGuard(read, workspaceRoot) : read,
        workspaceRoot,
        options?.sessionKey,
        { workspaceOnly, protectedPathPolicy },
      );
  const base: AnyAgentTool[] = [guardedRead];
  if (!sandboxRoot) {
    const edit = createHostWorkspaceEditTool(workspaceRoot, {
      workspaceOnly,
      protectedPathPolicy,
    });
    const write = createHostWorkspaceWriteTool(workspaceRoot, {
      workspaceOnly,
      protectedPathPolicy,
    });
    const notice = (tool: AnyAgentTool) =>
      wrapToolWorkspaceWriteNotice(tool, workspaceRoot, options?.sessionKey, {
        workspaceOnly,
        protectedPathPolicy,
      });
    base.push(
      notice(workspaceOnly ? wrapToolWorkspaceRootGuard(edit, workspaceRoot) : edit),
      notice(workspaceOnly ? wrapToolWorkspaceRootGuard(write, workspaceRoot) : write),
    );
  }
  const { cleanupMs: cleanupMsOverride, ...execDefaults } = options?.exec ?? {};
  // Who this run is, once, for every surface that can reach the operator's
  // paired devices: exec host=node here, the browser and nodes tools below.
  const operatorDeviceTurn: OperatorDeviceTurn = {
    sessionKey: options?.sessionKey,
    agentId,
    spawnedBy: options?.spawnedBy,
    runId: options?.runId,
    telephonyTurn: options?.telephonyTurn,
  };
  const execTool = createExecTool({
    ...execDefaults,
    host: options?.exec?.host ?? execConfig.host,
    security: options?.exec?.security ?? execConfig.security,
    ask: options?.exec?.ask ?? execConfig.ask,
    node: options?.exec?.node ?? execConfig.node,
    nodeHost: options?.exec?.nodeHost ?? execConfig.nodeHost,
    nodeOutput: options?.exec?.nodeOutput ?? execConfig.nodeOutput,
    pathPrepend: options?.exec?.pathPrepend ?? execConfig.pathPrepend,
    safeBins: options?.exec?.safeBins ?? execConfig.safeBins,
    strictInlineEval: options?.exec?.strictInlineEval ?? execConfig.strictInlineEval,
    safeBinTrustedDirs: options?.exec?.safeBinTrustedDirs ?? execConfig.safeBinTrustedDirs,
    safeBinProfiles: options?.exec?.safeBinProfiles ?? execConfig.safeBinProfiles,
    agentId,
    cwd: workspaceRoot,
    allowBackground,
    scopeKey,
    sessionKey: options?.sessionKey,
    runId: options?.runId,
    messageProvider: options?.messageProvider,
    currentChannelId: options?.currentChannelId,
    currentThreadTs: options?.currentThreadTs,
    accountId: options?.agentAccountId,
    senderIsOwner: options?.senderIsOwner === true,
    backgroundMs: options?.exec?.backgroundMs ?? execConfig.backgroundMs,
    timeoutSec: options?.exec?.timeoutSec ?? execConfig.timeoutSec,
    approvalRunningNoticeMs: options?.exec?.approvalRunningNoticeMs ?? execConfig.approvalRunningNoticeMs,
    notifyOnExit: options?.exec?.notifyOnExit ?? execConfig.notifyOnExit,
    notifyOnExitEmptySuccess: options?.exec?.notifyOnExitEmptySuccess ?? execConfig.notifyOnExitEmptySuccess,
    operatorDeviceTurn,
    protectedPathPolicy,
    sandbox: sandbox
      ? {
          containerName: sandbox.containerName,
          workspaceDir: sandbox.workspaceDir,
          containerWorkdir: sandbox.containerWorkdir,
          env: sandbox.backend?.env ?? sandbox.docker.env,
          buildExecSpec: sandbox.backend?.buildExecSpec.bind(sandbox.backend),
          finalizeExec: sandbox.backend?.finalizeExec?.bind(sandbox.backend),
        }
      : undefined,
  });
  const processTool = hidingForOutsideReaders(
    createProcessTool({
      cleanupMs: cleanupMsOverride ?? execConfig.cleanupMs,
      scopeKey,
      sessionKey: options?.sessionKey,
    }),
    options?.sessionKey,
    () => resolveExecStartingOrigin({ operatorDeviceTurn }),
  );
  const applyPatchTool =
    !applyPatchEnabled || (sandboxRoot && !allowWorkspaceWrites)
      ? null
      : createApplyPatchTool({
          cwd: sandboxRoot ?? workspaceRoot,
          sandbox: sandboxRoot && allowWorkspaceWrites ? { root: sandboxRoot, bridge: sandboxFsBridge! } : undefined,
          workspaceOnly: applyPatchWorkspaceOnly,
          protectedPathPolicy,
        });
  const tools: AnyAgentTool[] = [
    ...base,
    ...(sandboxRoot
      ? allowWorkspaceWrites
        ? [
            workspaceOnly
              ? wrapToolWorkspaceRootGuardWithOptions(
                  createSandboxedEditTool({
                    root: sandboxRoot,
                    bridge: sandboxFsBridge!,
                    protectedPathPolicy,
                  }),
                  sandboxRoot,
                  {
                    containerWorkdir: sandbox.containerWorkdir,
                  },
                )
              : createSandboxedEditTool({
                  root: sandboxRoot,
                  bridge: sandboxFsBridge!,
                  protectedPathPolicy,
                }),
            workspaceOnly
              ? wrapToolWorkspaceRootGuardWithOptions(
                  createSandboxedWriteTool({
                    root: sandboxRoot,
                    bridge: sandboxFsBridge!,
                    protectedPathPolicy,
                  }),
                  sandboxRoot,
                  {
                    containerWorkdir: sandbox.containerWorkdir,
                  },
                )
              : createSandboxedWriteTool({
                  root: sandboxRoot,
                  bridge: sandboxFsBridge!,
                  protectedPathPolicy,
                }),
          ]
        : []
      : []),
    // sandbox_search: read-only workspace search for jailed agents (fills their
    // no-search gap). Constructed whenever sandboxed (no write access needed);
    // reachability is still gated by the jail allowlist (SANDBOX_BUILTINS).
    ...(sandboxRoot
      ? [
          createSandboxedSearchTool({
            root: sandboxRoot,
            bridge: sandboxFsBridge!,
            allowRegex: sandboxSearchAllowsRegex(options?.agentId, options?.sessionKey),
          }),
        ]
      : []),
    ...(applyPatchTool ? [applyPatchTool as unknown as AnyAgentTool] : []),
    execTool as unknown as AnyAgentTool,
    processTool as unknown as AnyAgentTool,
    // Channel docking: include channel-defined agent tools (login, etc.).
    ...listChannelAgentTools({ cfg: options?.config }),
    ...createPlayerOneTools({
      sandboxBrowserBridgeUrl: sandbox?.browser?.bridgeUrl,
      allowHostBrowserControl: sandbox ? sandbox.browserAllowHostControl : true,
      agentSessionKey: options?.sessionKey,
      modelProvider: options?.modelProvider,
      modelId: options?.modelId,
      authProfileId: options?.authProfileId,
      teamChatChain: options?.teamChatChain,
      teamChat: options?.teamChat,
      agentChannel: resolveGatewayMessageChannel(options?.messageProvider),
      agentAccountId: options?.agentAccountId,
      agentTo: options?.messageTo,
      runAnswer: options?.runAnswer,
      agentThreadId: options?.messageThreadId,
      agentGroupId: options?.groupId ?? null,
      agentGroupChannel: options?.groupChannel ?? null,
      agentGroupSpace: options?.groupSpace ?? null,
      agentDir: options?.agentDir,
      sandboxRoot,
      sandboxFsBridge,
      sandboxBackend: sandbox?.backend,
      fsPolicy,
      workspaceDir: workspaceRoot,
      spawnWorkspaceDir: options?.spawnWorkspaceDir ? resolveWorkspaceRoot(options.spawnWorkspaceDir) : undefined,
      sandboxed: !!sandbox,
      config: options?.config,
      pluginToolAllowlist: [
        ...collectExplicitAllowlist([
          profilePolicy,
          providerProfilePolicy,
          globalPolicy,
          globalProviderPolicy,
          agentPolicy,
          agentProviderPolicy,
          groupPolicy,
          sandbox?.tools,
          subagentPolicy,
        ]),
        ...requiredToolNames,
      ],
      currentChannelId: options?.currentChannelId,
      currentThreadTs: options?.currentThreadTs,
      currentMessageId: options?.currentMessageId,
      replyToMode: options?.replyToMode,
      hasRepliedRef: options?.hasRepliedRef,
      modelHasVision: options?.modelHasVision,
      requireExplicitMessageTarget: options?.requireExplicitMessageTarget,
      disableMessageTool: options?.disableMessageTool,
      requesterAgentIdOverride: agentId,
      requesterSenderId: options?.senderId,
      senderIsOwner: options?.senderIsOwner,
      ownerAuthoritySource: options?.ownerAuthoritySource,
      primaryOperatorTurn: options?.primaryOperatorTurn,
      inputProvenanceKind: options?.inputProvenanceKind,
      telephonyTurn: options?.telephonyTurn,
      sessionId: options?.sessionId,
      runId: options?.runId,
      onYield: options?.onYield,
      allowGatewaySubagentBinding: options?.allowGatewaySubagentBinding,
      operatorDeviceTurn,
    }),
  ];
  // Core names stay the core's (#74) and operator tool names their claimant's,
  // before any policy reads a name.
  const unshadowed = dropToolsTakingOperatorNames(dropPluginToolsShadowingCore(tools));
  // The operator-tool grant (tools/policy/operator-tool-grant.ts) joins the
  // profile step, the one that strips plugin tools for a profile-backed agent.
  // Only tools built from an operator package's own registration count, and
  // the agent step after it still applies the agent's deny.
  const agentEntry = options?.config && agentId ? resolveAgentConfig(options.config, agentId) : undefined;
  const operatorToolGrant = operatorToolsGrantedInRun({
    tools: unshadowed,
    toolMeta: getPluginToolMeta,
    entry: agentEntry ? { id: agentId, sandbox: agentEntry.sandbox, tools: agentEntry.tools } : null,
    sandboxed: !!sandbox,
  });
  const toolsForMessageProvider = applyMessageProviderToolPolicy(unshadowed, options?.messageProvider);
  const toolsForModelProvider = applyModelProviderToolPolicy(toolsForMessageProvider, {
    modelCompat: options?.modelCompat,
  });
  // Security: treat unknown/undefined as unauthorized (opt-in, not opt-out)
  const senderIsOwner = options?.senderIsOwner === true;
  const keepOwnerOnlyDeferred = !senderIsOwner && typeof options?.onDeferredOwnerOnlyTools === "function";
  const toolsByAuthorization = keepOwnerOnlyDeferred
    ? toolsForModelProvider.map((tool) =>
        isOwnerOnlyTool(tool) ? inheritPluginToolMeta(tool, wrapOwnerOnlyToolRefusal(tool)) : tool,
      )
    : applyOwnerOnlyToolPolicy(toolsForModelProvider, senderIsOwner);
  const subagentFiltered = applyToolPolicyPipeline({
    tools: toolsByAuthorization,
    toolMeta: (tool) => getPluginToolMeta(tool),
    warn: logWarn,
    steps: [
      ...buildDefaultToolPolicyPipelineSteps({
        profilePolicy: mergeAlsoAllowPolicy(profilePolicyWithAlsoAllow, operatorToolGrant),
        profile,
        providerProfilePolicy: providerProfilePolicyWithAlsoAllow,
        providerProfile,
        globalPolicy,
        globalProviderPolicy,
        agentPolicy,
        agentProviderPolicy,
        groupPolicy,
        agentId,
      }),
      { policy: sandbox?.tools, label: "sandbox tools.allow" },
      { policy: subagentPolicy, label: "subagent tools.allow" },
    ],
    protectedToolNames: requiredToolNames,
    // `applyOwnerOnlyToolPolicy` above has already removed the owner-only
    // tools for a non-owner sender, so an allowlist that names one matches
    // nothing here. Saying so is the difference between "stale, remove it"
    // and "registered, comes back in an owner session".
    ownerOnlyToolsDropped: !senderIsOwner && !keepOwnerOnlyDeferred,
  });
  // THE JAIL CEILING, at construction (review of 2026-10-20; audit item 10).
  // The pipeline above intersects the agent's own lists with the jail's, and
  // both are written by something other than the floor's generator: a stale
  // or hand-edited config would be built as written. A jailed agent's run
  // keeps only names inside the ceiling the invoke gate and the turn decider
  // apply, so the three agree. Keyed on the registration, as the decider is,
  // so a run that arrived without its sandbox context is cut all the same.
  const withinJail = isAgentJailed(agentId, { sessionKey: options?.sessionKey }) ? jailCeiling(agentId ?? "") : null;
  const ceilingFiltered = withinJail ? subagentFiltered.filter((tool) => withinJail(tool.name)) : subagentFiltered;
  // Always normalize tool JSON Schemas before handing them to pi-agent/pi-ai.
  // Without this, some providers (notably OpenAI) will reject root-level union schemas.
  // Provider-specific cleaning: Gemini needs constraint keywords stripped, but Anthropic expects them.
  const normalized = ceilingFiltered.map((tool) =>
    inheritPluginToolMeta(
      tool,
      normalizeToolParameters(tool, {
        modelProvider: options?.modelProvider,
        modelId: options?.modelId,
        modelCompat: options?.modelCompat,
      }),
    ),
  );
  const callableTools = keepOwnerOnlyDeferred ? normalized.filter((tool) => !isOwnerOnlyTool(tool)) : normalized;
  if (keepOwnerOnlyDeferred) {
    options.onDeferredOwnerOnlyTools?.(normalized.filter((tool) => isOwnerOnlyTool(tool)));
  }
  const withAbort = wrapToolsForRun(callableTools, {
    agentId,
    sessionKey: options?.sessionKey,
    sessionId: options?.sessionId,
    runId: options?.runId,
    ...(options?.enforceOutsideTurnGate ? { enforceOutsideTurnGate: true } : {}),
    loopDetection: resolveToolLoopDetectionConfig({ cfg: options?.config, agentId }),
    skipPluginHooks: isEngramAgentId(agentId),
    sandboxed: Boolean(options?.sandbox?.enabled),
    abortSignal: options?.abortSignal,
  });

  // NOTE: Keep canonical (lowercase) tool names here.
  // pi-ai's Anthropic OAuth transport remaps tool names to Claude Code-style names
  // on the wire and maps them back for tool dispatch.
  return withAbort;
}
