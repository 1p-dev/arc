import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { isEngramAgentId } from "../engram/runtime-policy.js";
import { callGateway } from "../gateway/call.js";
import { FALLBACK_AGENT_ID } from "../gateway/http-utils.js";
import { recordLoopHolderAround } from "../infra/loop-holders.js";
import { resolvePluginTools } from "../plugins/tools.js";
import { getActiveRuntimeWebToolsMetadata } from "../secrets/runtime.js";
import type { TeamChatCausalChain, TeamChatRunContext } from "../sessions/team-chat.js";
import type { GatewayMessageChannel } from "../utils/message-channel.js";
import { createWebPictures } from "../web-pictures/store.js";
import { resolveSessionAgentId, resolveSessionAgentIds } from "./agent-scope.js";
import type { RunAnswerFacts } from "./answer-target-of-run.js";
import { withAuthProfileStoreReadScope } from "./auth-profiles/store.js";
import { isAgentJailed } from "./policy/local-resource-principal.js";
import type { SandboxBackendHandle } from "./sandbox/backend.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.js";
import type { SessionOwnerAuthoritySource } from "./session-owner-authority.js";
import type { SpawnedToolContext } from "./spawned-context.js";
import type { ToolFsPolicy } from "./tool-fs-policy.js";
import { createAgentChatTool } from "./tools/agent-chat-tool.js";
import { createAgentsListTool } from "./tools/agents-list-tool.js";
import { createBrowserTool } from "./tools/browser-tool.js";
import { createCallSayTool } from "./tools/call-say-tool.js";
import { createChannelInboundTool } from "./tools/channel-inbound-tool.js";
import { createChannelPairingTool } from "./tools/channel-pairing-tool.js";
import { createChatFoldersTool } from "./tools/chat-folders-tool.js";
import type { AnyAgentTool } from "./tools/common.js";
import { createConnectionsTool } from "./tools/connections-tool.js";
import { createCronTool } from "./tools/cron-tool.js";
import { createDecideTool } from "./tools/decide-tool.js";
import { createEmbeddingsTool } from "./tools/embeddings-tool.js";
import { createGatewayTool } from "./tools/gateway-tool.js";
import { createImageGenerateTool } from "./tools/image-generate-tool.js";
import { createImageTool } from "./tools/image-tool.js";
import { createMessageTool } from "./tools/message-tool.js";
import { nodesCallReachesComputer } from "./tools/nodes-reach.js";
import { createNodesTool, nodesCallCanonicalPath, nodesCallComputerName } from "./tools/nodes-tool.js";
import { createPdfTool } from "./tools/pdf-tool.js";
import { createPermissionRequestTool } from "./tools/permission-request-tool.js";
import { createPhoneLineTool } from "./tools/phone-line-tool.js";
import { deviceTakeOverRefusal } from "./tools/policy/device-take-over.js";
import {
  type OperatorDeviceTurn,
  resolveSessionOperatorDeviceDenial,
  withOperatorDeviceCheckAtCall,
} from "./tools/policy/operator-devices.js";
import { TEAMMATE_SEND_TOOL_NAME } from "./tools/policy/teammate-tools.js";
import { createRemoteSendTool } from "./tools/remote-send-tool.js";
import { createResourceStatusTool } from "./tools/resource-status-tool.js";
import { createSessionReportsTool } from "./tools/session-reports-tool.js";
import { createSessionStatusTool } from "./tools/session-status-tool.js";
import { createSessionsHistoryTool } from "./tools/sessions-history-tool.js";
import { createSessionsListTool } from "./tools/sessions-list-tool.js";
import { createSessionsSendTool } from "./tools/sessions-send-tool.js";
import { createSessionsSpawnTool } from "./tools/sessions-spawn-tool.js";
import { createSessionsYieldTool } from "./tools/sessions-yield-tool.js";
import { createSubagentsTool } from "./tools/subagents-tool.js";
import { createSummariseFileTool } from "./tools/summarise-file-tool.js";
import { createTeammateSendTool } from "./tools/teammate-send-tool.js";
import { createTeammateTool } from "./tools/teammate-tool.js";
import { createTimerTool } from "./tools/timer-tool.js";
import { createTtsTool } from "./tools/tts-tool.js";
import { createWebFetchTool, createWebSearchTool } from "./tools/web-tools.js";
import { createWebhookTool } from "./tools/webhook-tool.js";
import { resolveWorkspaceRoot } from "./workspace-dir.js";

type PlayerOneToolsDeps = {
  callGateway: typeof callGateway;
  loadConfig: typeof loadConfig;
  config?: PlayerOneConfig;
};

const defaultPlayerOneToolsDeps: PlayerOneToolsDeps = {
  callGateway,
  loadConfig,
};

let playerOneToolsDeps: PlayerOneToolsDeps = defaultPlayerOneToolsDeps;

export function createPlayerOneTools(
  options?: {
    sandboxBrowserBridgeUrl?: string;
    allowHostBrowserControl?: boolean;
    agentSessionKey?: string;
    /** Provider serving the current model attempt. */
    modelProvider?: string;
    /** Model serving the current attempt. */
    modelId?: string;
    /** The provider account (auth profile id) serving the current attempt. */
    authProfileId?: string;
    agentChannel?: GatewayMessageChannel;
    agentAccountId?: string;
    /** Delivery target (e.g. telegram:group:123:topic:456) for topic/thread routing. */
    agentTo?: string;
    /** What the run says of where its answer goes (`answer-target-of-run.ts`). */
    runAnswer?: RunAnswerFacts;
    /** Thread/topic identifier for routing replies to the originating thread. */
    agentThreadId?: string | number;
    agentDir?: string;
    sandboxRoot?: string;
    sandboxFsBridge?: SandboxFsBridge;
    /** The run's sandbox, for a tool that must run a command inside it rather than on the host. */
    sandboxBackend?: Pick<SandboxBackendHandle, "runShellCommand">;
    fsPolicy?: ToolFsPolicy;
    sandboxed?: boolean;
    config?: PlayerOneConfig;
    pluginToolAllowlist?: string[];
    /** Current channel ID for auto-threading (Slack). */
    currentChannelId?: string;
    /** Current thread timestamp for auto-threading (Slack). */
    currentThreadTs?: string;
    /** Current inbound message id for action fallbacks (e.g. Telegram react). */
    currentMessageId?: string | number;
    /** Reply-to mode for Slack auto-threading. */
    replyToMode?: "off" | "first" | "all";
    /** Mutable ref to track if a reply was sent (for "first" mode). */
    hasRepliedRef?: { value: boolean };
    /** If true, the model has native vision capability */
    modelHasVision?: boolean;
    /** If true, nodes action="invoke" can call media-returning commands directly. */
    allowMediaInvokeCommands?: boolean;
    /** Explicit agent ID override for cron/hook sessions. */
    requesterAgentIdOverride?: string;
    /** Require explicit message targets (no implicit last-route sends). */
    requireExplicitMessageTarget?: boolean;
    /** If true, omit the message tool from the tool list. */
    disableMessageTool?: boolean;
    /** Trusted sender id from inbound context (not tool args). */
    requesterSenderId?: string | null;
    /** Whether the requesting sender is an owner. */
    senderIsOwner?: boolean;
    /** Which arm of the owner-authority resolver made this an owner turn. */
    ownerAuthoritySource?: SessionOwnerAuthoritySource;
    /** True strictly when this exact turn was started by the primary operator's own user message. */
    primaryOperatorTurn?: boolean;
    /** Inbound provenance kind for this turn (`external_user`, `internal_system`, `inter_session`, `remote_peer`). */
    inputProvenanceKind?: string;
    /** True when this turn belongs to a telephony phone call. */
    telephonyTurn?: boolean;
    /** Ephemeral session UUID, regenerated when the chat is reset. */
    sessionId?: string;
    /** The run this tool set serves (one turn), for tools that keep per-turn state. */
    runId?: string;
    /** Trusted causal context for team-chat tools in this run. */
    teamChatChain?: TeamChatCausalChain;
    /** Private callback context for same-session internal continuations. */
    teamChat?: TeamChatRunContext;
    /**
     * Workspace directory to pass to spawned subagents for inheritance.
     * Defaults to workspaceDir. Use this to pass the actual agent workspace when the
     * session itself is running in a copied-workspace sandbox (`ro` or `none`) so
     * subagents inherit the real workspace path instead of the sandbox copy.
     */
    spawnWorkspaceDir?: string;
    /** Callback invoked when sessions_yield tool is called. */
    onYield?: (message: string) => Promise<void> | void;
    /** Allow plugin tools for this tool set to late-bind the runtime subagent. */
    allowGatewaySubagentBinding?: boolean;
    /**
     * Who this run is, for whether it may reach the operator's paired devices
     * (`tools/policy/operator-devices.ts`). Absent, it is read from this tool
     * set's own session, agent, owner flag and channel.
     */
    operatorDeviceTurn?: OperatorDeviceTurn;
  } & SpawnedToolContext,
): AnyAgentTool[] {
  return recordLoopHolderAround(
    () => "tools:create-player-one",
    () => withAuthProfileStoreReadScope(() => buildPlayerOneTools(options)),
  );
}

function buildPlayerOneTools(options?: Parameters<typeof createPlayerOneTools>[0]): AnyAgentTool[] {
  const resolvedConfig = options?.config ?? playerOneToolsDeps.config;
  // A test dependency override is deliberately static. Production callers
  // pass the current attempt snapshot in options.config, while team-chat tools
  // use the live loader so site_admin A2A changes apply within that attempt.
  const injectedConfig = playerOneToolsDeps.config;
  const loadTeamChatConfig = injectedConfig ? () => injectedConfig : playerOneToolsDeps.loadConfig;
  const workspaceDir = resolveWorkspaceRoot(options?.workspaceDir);
  const spawnWorkspaceDir = resolveWorkspaceRoot(options?.spawnWorkspaceDir ?? options?.workspaceDir);
  const runtimeWebTools = getActiveRuntimeWebToolsMetadata();
  const sandbox =
    options?.sandboxRoot && options?.sandboxFsBridge
      ? { root: options.sandboxRoot, bridge: options.sandboxFsBridge }
      : undefined;
  const imageTool = options?.agentDir?.trim()
    ? createImageTool({
        config: options?.config,
        agentDir: options.agentDir,
        workspaceDir,
        sandbox,
        fsPolicy: options?.fsPolicy,
        // The same session image_generate stages through, so the path one tool
        // returns is a path the other accepts (N7, v0.3.193 shakedown).
        sessionKey: options?.agentSessionKey,
        agentId: options?.requesterAgentIdOverride,
        runId: options?.runId,
        modelHasVision: options?.modelHasVision,
      })
    : null;
  const imageGenerateTool = createImageGenerateTool({
    config: options?.config,
    agentDir: options?.agentDir,
    workspaceDir,
    sandbox,
    fsPolicy: options?.fsPolicy,
    // Lets the tool stage a generated file where the chat will keep it, so the
    // path it returns is still true when the caller reads it back this turn.
    sessionKey: options?.agentSessionKey,
    agentId: options?.requesterAgentIdOverride,
    runId: options?.runId,
  });
  const pdfTool = options?.agentDir?.trim()
    ? createPdfTool({
        config: options?.config,
        agentDir: options.agentDir,
        workspaceDir,
        sandbox,
        fsPolicy: options?.fsPolicy,
        sessionKey: options?.agentSessionKey,
        agentId: options?.requesterAgentIdOverride,
        runId: options?.runId,
      })
    : null;
  // One picture store for the run's web tools, so the turn's budget of
  // fetched pictures is one budget across web_search and web_fetch.
  const webPictures = createWebPictures();
  const webSearchTool = createWebSearchTool({
    config: options?.config,
    sandboxed: options?.sandboxed,
    runtimeWebSearch: runtimeWebTools?.search,
    pictures: webPictures,
  });
  const webFetchTool = createWebFetchTool({
    config: options?.config,
    sandboxed: options?.sandboxed,
    runtimeFirecrawl: runtimeWebTools?.fetch.firecrawl,
    pictures: webPictures,
  });
  const messageTool = options?.disableMessageTool
    ? null
    : createMessageTool({
        agentAccountId: options?.agentAccountId,
        agentSessionKey: options?.agentSessionKey,
        sessionId: options?.sessionId,
        config: options?.config,
        currentChannelId: options?.currentChannelId,
        currentChannelProvider: options?.agentChannel,
        currentThreadTs: options?.currentThreadTs,
        currentMessageId: options?.currentMessageId,
        replyToMode: options?.replyToMode,
        hasRepliedRef: options?.hasRepliedRef,
        sandboxRoot: options?.sandboxRoot,
        requireExplicitTarget: options?.requireExplicitMessageTarget,
        requesterSenderId: options?.requesterSenderId ?? undefined,
      });
  const requesterAgentId = resolveSessionAgentId({
    sessionKey: options?.agentSessionKey,
    config: options?.config,
  });
  const sandboxBackend = options?.sandboxBackend;
  const summariseFileTool =
    requesterAgentId === FALLBACK_AGENT_ID
      ? null
      : createSummariseFileTool({
          agentId: requesterAgentId,
          runAgentId: options?.requesterAgentIdOverride,
          sessionKey: options?.agentSessionKey,
          ...(options?.modelProvider ? { modelProvider: options.modelProvider } : {}),
          ...(options?.modelId ? { modelId: options.modelId } : {}),
          workspaceDir,
          // A sandboxed agent's documents are converted inside its sandbox,
          // through the backend's own command channel (A5, 2026-10-19).
          sandbox:
            sandbox && sandboxBackend
              ? { ...sandbox, runCommand: (command) => sandboxBackend.runShellCommand(command) }
              : sandbox,
        });
  const timerTool =
    requesterAgentId === FALLBACK_AGENT_ID || isEngramAgentId(requesterAgentId)
      ? null
      : createTimerTool({
          agentSessionKey: options?.agentSessionKey,
          config: resolvedConfig,
          agentChannel: options?.agentChannel,
          agentAccountId: options?.agentAccountId,
          agentTo: options?.agentTo,
          agentThreadId: options?.agentThreadId,
          // The turn setting a timer, whose origin the callback carries.
          operatorDeviceTurn: options?.operatorDeviceTurn ?? { runId: options?.runId },
        });
  const chatFoldersTool =
    requesterAgentId === FALLBACK_AGENT_ID || isEngramAgentId(requesterAgentId)
      ? null
      : createChatFoldersTool({
          agentSessionKey: options?.agentSessionKey,
        });
  // Telephone lines and live-call control (private-repo/1p/plans/voice/sections/03-telephony-bridge.md).
  // register and remove gate on the sender's owner flag in-tool; the rest
  // answer honestly when the agent has no line.
  const phoneLineTool =
    requesterAgentId === FALLBACK_AGENT_ID || isEngramAgentId(requesterAgentId)
      ? null
      : createPhoneLineTool({
          agentId: requesterAgentId,
          sessionKey: options?.agentSessionKey,
          senderIsOwner: options?.senderIsOwner,
        });
  // The voice reply: say this on the live call in THIS chat, and end it when
  // asked. One verb over `phone_line control` with no line and no chat to name,
  // which is what puts it on the sandbox jail floor (SANDBOX_BUILTINS). Every
  // other agent drives its calls through `phone_line` itself and never sees it.
  const callSayTool =
    requesterAgentId === FALLBACK_AGENT_ID || isEngramAgentId(requesterAgentId)
      ? null
      : createCallSayTool({
          agentId: requesterAgentId,
          sessionKey: options?.agentSessionKey,
          senderIsOwner: options?.senderIsOwner,
        });
  // A sandboxed agent's answer to the other side of a chat another instance
  // opened: the `teammate` send to the chat's own key, with nothing to name.
  // On the jail floor (SANDBOX_BUILTINS), so it is built for every jailed run
  // and the allow list its persisted policy names always finds it; the turn's
  // tool list offers it only in a connection chat
  // (`a2aHostedChatOffersRemoteSend`), and anywhere else it refuses in words.
  // Never built for an ordinary agent, which sends with `teammate`.
  const agentJailed = isAgentJailed(requesterAgentId, { sessionKey: options?.agentSessionKey });
  const remoteSendTool = agentJailed
    ? createRemoteSendTool({ sessionKey: options?.agentSessionKey, teamChatChain: options?.teamChatChain })
    : null;
  const channelPairingAgentIds = resolveSessionAgentIds({
    sessionKey: options?.agentSessionKey,
    config: resolvedConfig,
    agentId: options?.requesterAgentIdOverride,
  });
  const isDefaultSessionAgent = channelPairingAgentIds.sessionAgentId === channelPairingAgentIds.defaultAgentId;
  const channelPairingTool = isDefaultSessionAgent ? createChannelPairingTool() : null;
  // Same gate as channel_pairing: it reads and writes the operator's own
  // channel account config, so it belongs to the default agent's session.
  const channelInboundTool = isDefaultSessionAgent ? createChannelInboundTool() : null;
  const operatorDeviceTurn: OperatorDeviceTurn = options?.operatorDeviceTurn ?? {
    sessionKey: options?.agentSessionKey,
    agentId: options?.requesterAgentIdOverride,
    runId: options?.runId,
  };
  // Every action of `nodes` is on one of the operator's paired devices. Omit
  // the tool only when the SESSION itself can never reach devices (hosted
  // chat, non-local agent, shared/contact chat, harness session), so per-turn
  // origin shifts (e.g. an operator message into a teammate's session) keep
  // the tool block stable for prompt caching; each call still enforces the
  // full per-turn inside rule through `withOperatorDeviceCheckAtCall`, as
  // `exec` and `browser` do.
  // The turn a side model locates elements for, in a page (`browser`) or in a window (`nodes` input_steps).
  const locateContext = {
    agentId: requesterAgentId,
    sessionKey: options?.agentSessionKey,
    config: options?.config,
    agentDir: options?.agentDir,
    modelProvider: options?.modelProvider,
    modelId: options?.modelId,
    jailed: agentJailed,
  };
  const nodesTool = resolveSessionOperatorDeviceDenial(operatorDeviceTurn)
    ? null
    : withOperatorDeviceCheckAtCall(
        operatorDeviceTurn,
        createNodesTool({
          agentSessionKey: options?.agentSessionKey,
          agentChannel: options?.agentChannel,
          agentAccountId: options?.agentAccountId,
          currentChannelId: options?.currentChannelId,
          currentThreadTs: options?.currentThreadTs,
          config: options?.config,
          modelHasVision: options?.modelHasVision,
          modelProvider: options?.modelProvider,
          modelId: options?.modelId,
          allowMediaInvokeCommands: options?.allowMediaInvokeCommands,
          locate: locateContext,
        }),
        // Every action but listing the nodes and their status reaches the computer, under the inside rule.
        nodesCallReachesComputer,
        // A turn refused for its outside label alone may take the one call over (`device-take-over.ts`).
        async ({ refusal, turn, args }) => {
          const callArgs = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
          return await deviceTakeOverRefusal({
            refusal,
            turn,
            tool: "nodes",
            args: callArgs,
            surface: "computer",
            computerName: async () => await nodesCallComputerName(callArgs),
            resolveCanonicalPath: async () => await nodesCallCanonicalPath(callArgs),
          });
        },
      );
  // One set of options for `teammate` and its send-only form, which a coding
  // agent holds in its place (tools/teammate-send-tool.ts).
  const teammateOptions = {
    agentSessionKey: options?.agentSessionKey,
    teamChatChain: options?.teamChatChain,
    operatorDeviceTurn,
    agentChannel: options?.agentChannel,
    agentAccountId: options?.agentAccountId,
    agentTo: options?.agentTo,
    agentThreadId: options?.agentThreadId,
    agentGroupId: options?.agentGroupId,
    agentGroupChannel: options?.agentGroupChannel,
    agentGroupSpace: options?.agentGroupSpace,
    workspaceDir: spawnWorkspaceDir,
    sandboxed: options?.sandboxed,
    runId: options?.runId,
    senderIsOwner: options?.senderIsOwner,
    ownerAuthoritySource: options?.ownerAuthoritySource,
    // The model that places work a start names no agent for is chosen on this turn's account.
    agentDir: options?.agentDir,
    modelProvider: options?.modelProvider,
    modelId: options?.modelId,
    config: resolvedConfig,
    loadConfig: loadTeamChatConfig,
    callGateway: playerOneToolsDeps.callGateway,
  };
  const tools: AnyAgentTool[] = [
    ...(chatFoldersTool ? [chatFoldersTool] : []),
    ...(phoneLineTool ? [phoneLineTool] : []),
    ...(callSayTool ? [callSayTool] : []),
    ...(remoteSendTool ? [remoteSendTool] : []),
    createBrowserTool({
      sandboxBridgeUrl: options?.sandboxBrowserBridgeUrl,
      allowHostControl: options?.allowHostBrowserControl,
      agentSessionKey: options?.agentSessionKey,
      operatorDeviceTurn,
      locate: locateContext,
    }),
    ...(nodesTool ? [nodesTool] : []),
    // Agents never change permissions; they ask (private-repo/1p/plans/exec-approvals/
    // agent-permission-modes.md, section 9). A sandboxed agent's owner asks
    // on its behalf, so a jailed agent is not given the tool.
    ...(agentJailed
      ? []
      : [
          createPermissionRequestTool({
            agentId: requesterAgentId,
            sessionKey: options?.agentSessionKey,
            operatorDeviceTurn,
          }),
        ]),
    ...(channelPairingTool ? [channelPairingTool] : []),
    ...(channelInboundTool ? [channelInboundTool] : []),
    createCronTool({
      agentSessionKey: options?.agentSessionKey,
      // The turn's own channel identity, stamped onto jobs this turn creates.
      turnProvider: options?.agentChannel,
      turnSenderId: options?.requesterSenderId ?? undefined,
      turnAccountId: options?.agentAccountId,
      operatorDeviceTurn,
    }),
    ...(timerTool ? [timerTool] : []),
    createWebhookTool({
      agentSessionKey: options?.agentSessionKey,
    }),
    createConnectionsTool({
      agentId: requesterAgentId,
      sessionKey: options?.agentSessionKey,
      senderIsOwner: options?.senderIsOwner,
      sandboxed: options?.sandboxed,
      messageChannel: options?.agentChannel,
      agentAccountId: options?.agentAccountId,
      messageTo: options?.agentTo,
      messageThreadId: options?.agentThreadId,
    }),
    ...(messageTool ? [messageTool] : []),
    createTtsTool({
      agentChannel: options?.agentChannel,
      config: options?.config,
      agentId: channelPairingAgentIds.sessionAgentId,
    }),
    imageGenerateTool,
    // Attached unconditionally, like image_generate above and for the same
    // reason (#91): with no judgment provider connected it answers "not
    // connected" rather than vanishing from under a catalogue that lists it.
    createDecideTool({
      config: options?.config,
      agentDir: options?.agentDir,
      sessionKey: options?.agentSessionKey,
      runId: options?.runId,
    }),
    // Attached unconditionally for the same reason: with no embedding model it says so and sends nothing.
    // The run's own workspace, unresolved: with none, large vectors are refused rather than written beside the gateway.
    createEmbeddingsTool({ config: options?.config, agentDir: options?.agentDir, workspaceDir: options?.workspaceDir }),
    createGatewayTool({
      agentSessionKey: options?.agentSessionKey,
      runId: options?.runId,
      config: options?.config,
    }),
    createAgentsListTool({
      agentSessionKey: options?.agentSessionKey,
      requesterAgentIdOverride: options?.requesterAgentIdOverride,
    }),
    createSessionsListTool({
      agentSessionKey: options?.agentSessionKey,
      sandboxed: options?.sandboxed,
      runId: options?.runId,
      senderIsOwner: options?.senderIsOwner,
      config: resolvedConfig,
      callGateway: playerOneToolsDeps.callGateway,
    }),
    createSessionsHistoryTool({
      agentSessionKey: options?.agentSessionKey,
      sandboxed: options?.sandboxed,
      runId: options?.runId,
      senderIsOwner: options?.senderIsOwner,
      config: resolvedConfig,
      callGateway: playerOneToolsDeps.callGateway,
    }),
    createSessionReportsTool({
      agentSessionKey: options?.agentSessionKey,
      sandboxed: options?.sandboxed,
      runId: options?.runId,
      config: resolvedConfig,
      callGateway: playerOneToolsDeps.callGateway,
    }),
    createTeammateTool(teammateOptions),
    createTeammateSendTool(teammateOptions),
    createSessionsSendTool({
      agentSessionKey: options?.agentSessionKey,
      teamChatChain: options?.teamChatChain,
      operatorDeviceTurn,
      runId: options?.runId,
      agentChannel: options?.agentChannel,
      agentAccountId: options?.agentAccountId,
      agentTo: options?.agentTo,
      agentThreadId: options?.agentThreadId,
      agentGroupId: options?.agentGroupId,
      agentGroupChannel: options?.agentGroupChannel,
      agentGroupSpace: options?.agentGroupSpace,
      workspaceDir: spawnWorkspaceDir,
      sandboxed: options?.sandboxed,
      config: resolvedConfig,
      loadConfig: loadTeamChatConfig,
      callGateway: playerOneToolsDeps.callGateway,
    }),
    createAgentChatTool({
      agentSessionKey: options?.agentSessionKey,
      teamChatChain: options?.teamChatChain,
      operatorDeviceTurn,
      runId: options?.runId,
      agentChannel: options?.agentChannel,
      agentAccountId: options?.agentAccountId,
      agentTo: options?.agentTo,
      agentThreadId: options?.agentThreadId,
      agentGroupId: options?.agentGroupId,
      agentGroupChannel: options?.agentGroupChannel,
      agentGroupSpace: options?.agentGroupSpace,
      workspaceDir: spawnWorkspaceDir,
      sandboxed: options?.sandboxed,
      config: resolvedConfig,
      loadConfig: loadTeamChatConfig,
      callGateway: playerOneToolsDeps.callGateway,
    }),
    createSessionsYieldTool({
      sessionId: options?.sessionId,
      onYield: options?.onYield,
    }),
    createSessionsSpawnTool({
      agentSessionKey: options?.agentSessionKey,
      agentChannel: options?.agentChannel,
      agentAccountId: options?.agentAccountId,
      agentTo: options?.agentTo,
      runAnswer: options?.runAnswer,
      agentThreadId: options?.agentThreadId,
      agentGroupId: options?.agentGroupId,
      agentGroupChannel: options?.agentGroupChannel,
      agentGroupSpace: options?.agentGroupSpace,
      sandboxed: options?.sandboxed,
      requesterAgentIdOverride: options?.requesterAgentIdOverride,
      workspaceDir: spawnWorkspaceDir,
      operatorDeviceTurn,
      runId: options?.runId,
      senderIsOwner: options?.senderIsOwner,
      ownerAuthoritySource: options?.ownerAuthoritySource,
    }),
    createSubagentsTool({
      agentSessionKey: options?.agentSessionKey,
      sandboxed: options?.sandboxed,
      runId: options?.runId,
      senderIsOwner: options?.senderIsOwner,
    }),
    createSessionStatusTool({
      agentSessionKey: options?.agentSessionKey,
      config: resolvedConfig,
      sandboxed: options?.sandboxed,
      runId: options?.runId,
      agentGroupId: options?.agentGroupId,
      runAnswer: options?.runAnswer,
      senderIsOwner: options?.senderIsOwner,
    }),
    createResourceStatusTool(),
    ...(summariseFileTool ? [summariseFileTool] : []),
    ...(webSearchTool ? [webSearchTool] : []),
    ...(webFetchTool ? [webFetchTool] : []),
    ...(imageTool ? [imageTool] : []),
    ...(pdfTool ? [pdfTool] : []),
  ];

  const pluginTools = resolvePluginTools({
    context: {
      config: options?.config,
      workspaceDir,
      agentDir: options?.agentDir,
      agentId: requesterAgentId,
      sessionKey: options?.agentSessionKey,
      modelProvider: options?.modelProvider,
      modelId: options?.modelId,
      ...(options?.authProfileId ? { authProfileId: options.authProfileId } : {}),
      sessionId: options?.sessionId,
      runId: options?.runId,
      teamChatChain: options?.teamChatChain,
      teamChat: options?.teamChat,
      messageChannel: options?.agentChannel,
      agentAccountId: options?.agentAccountId,
      messageTo: options?.agentTo,
      messageThreadId: options?.agentThreadId,
      groupId: options?.agentGroupId,
      groupChannel: options?.agentGroupChannel,
      groupSpace: options?.agentGroupSpace,
      requesterSenderId: options?.requesterSenderId ?? undefined,
      senderIsOwner: options?.senderIsOwner ?? undefined,
      ownerAuthoritySource: options?.ownerAuthoritySource,
      primaryOperatorTurn: options?.primaryOperatorTurn,
      inputProvenanceKind: options?.inputProvenanceKind,
      telephonyTurn: options?.telephonyTurn,
      operatorDeviceTurn,
      sandboxed: options?.sandboxed,
    },
    existingToolNames: new Set(tools.map((tool) => tool.name)),
    toolAllowlist: options?.pluginToolAllowlist,
    allowGatewaySubagentBinding: options?.allowGatewaySubagentBinding,
  });

  // [patch] Rename core tool names with oc_ prefix to avoid LLM confusion.
  // Keep list: runtime, web_search, web_fetch, image_generate, webhook and connections stay unprefixed.
  const KEEP_NAMES = new Set([
    "gateway",
    "web_search",
    "web_fetch",
    "image_generate",
    "decide",
    "embeddings",
    "webhook",
    "connections",
    "channel_pairing",
    "channel_inbound",
    "permission_request",
    "summarise_file",
    "timer",
    "teammate",
    TEAMMATE_SEND_TOOL_NAME,
    "chat_folders",
    "session_reports",
    "phone_line",
    "call_say",
    "remote_send",
  ]);
  for (const tool of tools) {
    if (!KEEP_NAMES.has(tool.name)) {
      (tool as { name: string }).name = `oc_${tool.name}`;
    }
  }

  return [...tools, ...pluginTools];
}

export const __testing = {
  setDepsForTest(overrides?: Partial<PlayerOneToolsDeps>) {
    playerOneToolsDeps = overrides
      ? {
          ...defaultPlayerOneToolsDeps,
          ...overrides,
        }
      : defaultPlayerOneToolsDeps;
  },
};
