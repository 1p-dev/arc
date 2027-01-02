import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import type { AppConnectionMark } from "../../apps/app-credential.js";
import type { createDefaultDeps } from "../../cli/deps.js";
import type { HealthSummary } from "../../commands/health.js";
import type { CronService } from "../../cron/service.js";
import type { createSubsystemLogger } from "../../logging/subsystem.js";
import type { VerifiedInboundFileReadGrant } from "../../sessions/inbound-read-grants.js";
import type { WizardSession } from "../../wizard/session.js";
import type { ApiKeyCaller } from "../api-key-caller.js";
import type { ChatAbortControllerEntry } from "../chat-abort.js";
import type { ExecApprovalManager } from "../exec-approval-manager.js";
import type { LocalRuntimeGatewayCapabilityMetadata } from "../local-runtime-capability.js";
import type { MaintenanceTasksControl } from "../maintenance-tasks.js";
import type { NodeRegistry } from "../node-registry.js";
import type { PlatformCallerConnection } from "../platform-caller.js";
import type { PlatformTokenConnection } from "../platform-token-connection.js";
import type { ConnectParams, ErrorShape, RequestFrame } from "../protocol/index.js";
import type { GatewayBroadcastFn, GatewayBroadcastToConnIdsFn } from "../server-broadcast.js";
import type { ChannelRuntimeSnapshot } from "../server-channels.js";
import type { DedupeEntry } from "../server-shared.js";

type SubsystemLogger = ReturnType<typeof createSubsystemLogger>;

export type GatewayClient = {
  connect: ConnectParams;
  connId?: string;
  clientIp?: string;
  canvasHostUrl?: string;
  canvasCapability?: string;
  canvasCapabilityExpiresAtMs?: number;
  /** Internal-only auth context that cannot be supplied through runtime RPC payloads. */
  internal?: {
    /** In-process only. Set by `createSyntheticOperatorClient` for runtime/plugin dispatches. */
    syntheticOperator?: true;
    /** Server-issued only. Direct local host CLI connection with admin scope. */
    localHostOperator?: boolean;
    allowModelOverride?: boolean;
    /**
     * In-process only. The durable queue is dispatching a row whose account pool override the gateway stamped on an
     * owner connection (`poolOverrideAuthorized`): the `agent` RPC applies that one row's pool as the owner's pick.
     */
    allowPoolOverride?: true;
    /**
     * In-process only. The durable queue is dispatching a message the operator's own connection queued
     * (`isOperatorQueuedMessage`): the `agent` RPC stamps that one turn's message with the operator's origin. It is no
     * owner authority: the turn's owner tools are decided as for any queued row.
     */
    operatorQueuedMessage?: true;
    primaryOperatorQueued?: true;
    /**
     * In-process only. Re-verified workspace files carried by one queued turn
     * (e.g. an operator Inbox reply) that `read` / `workspace_read_file` may open
     * on an outside turn, for that turn only. Never wire-settable, never inherited.
     */
    inboundReadGrants?: readonly VerifiedInboundFileReadGrant[];
    /**
     * In-process only. Runtime-authored Inbox entry context and missing/unavailable
     * attachment lines for an ACP coding-app turn. Never wire-settable, never inherited.
     */
    harnessReplyNote?: string;
    /**
     * In-process only. The durable queue is dispatching a card's answer that the card's door accepted when it was queued
     * (`cardPressAccepted`): the door takes this one card's press again, under the key it was queued with.
     */
    queuedCardPress?: { uiId: string; pressKey: string };
    /**
     * In-process only. Set exclusively by durable `session-input` queue
     * dispatches (`runGatewaySubagentFromSessionInput`) so a retry of a failed
     * attempt clears its prior failed dedupe snapshot when no run is active.
     */
    sessionInputDispatch?: true;
    /**
     * In-process only. The durable queue's withdrawal signal for a handed-out non-composer turn: aborting it before the
     * turn starts takes the turn out of the session lane (`CommandLaneWithdrawnError`) so the operator's messages run first.
     */
    withdrawSignal?: AbortSignal;
    allowInternalSystemEntry?: boolean;
    allowEphemeralSessionDelete?: boolean;
    /** Trusted ACP bridge may initialize a missing ACP session before metadata is attached. */
    allowAcpSessionCreate?: boolean;
    /**
     * The runtime's own backend connection, bound to the canonical gateway
     * device identity, may vouch for a `createdBy` it puts on the wire: the
     * in-process cron tool stamps the channel identity of the turn it runs
     * inside, which no connection carries. Every other connection either has an
     * identity of its own to be stamped with, or none to vouch with.
     */
    allowCronCreatedBy?: boolean;
    /**
     * In-process only. The runtime's own durable session-input dispatch may
     * carry the remote author it derived from an authenticated A2A grant; no
     * connection may name somebody on another instance.
     */
    allowRemoteAuthorAttribution?: boolean;
    /**
     * Server-issued only. The runtime's own backend connection, its durable
     * session-input dispatch and its plugin runtime's runs may state the
     * origin a message carries (`sessions/message-origin.ts`); no other
     * connection may.
     */
    allowMessageOrigin?: boolean;
    /** Internal-only authority delegated to one typed system-entry turn. */
    trustedRunAuthority?: "owner";
    /**
     * In-process only. A card button pressed in a channel chat
     * (`ui-cards/channels`): the `crd` path checked the presser against the
     * card's allowed senders and the card's delivery, and the doors accept
     * this one card's press as the operator's chat UI's would.
     */
    uiCardChannelPress?: { uiId: string; channel: string; senderId: string };
    /**
     * In-process only. Set exclusively by verified direct-operator channel approval button
     * dispatch (`resolveExecApprovalAsChatButton`) after checking `isChannelOperatorIdentity`.
     */
    operatorDirectApproval?: true;
    /**
     * In-process only. The durable queue is dispatching the owner's own message
     * in a chat another instance opened, and its row carries the gateway's
     * proof that the person wrote it on an owner-bearing connection: the
     * owner's authority for that one turn, never the session's.
     */
    ownerTurnAuthority?: true;
    localRuntimeCapability?: LocalRuntimeGatewayCapabilityMetadata;
    /** In-process only. A coding harness calling through `/mcp` with its API key (`gateway/api-key-caller.ts`). */
    apiKeyCaller?: ApiKeyCaller;
    /** In-process only. Opaque coordinator authority for an Engram run. */
    engramAdmission?: object;
    /**
     * Server-issued only. The connection authenticated with an Arc app's credential (`apps/app-credential.ts`): the
     * app it is, and the credential every call checks is still live (`apps/permissions/`).
     */
    app?: AppConnectionMark;
    /**
     * Server-issued only. The connection signed in with an instance token (`gateway/platform-token.ts`): the person and
     * the platform device it named, and the clock `auth.renew` moves.
     */
    platformToken?: PlatformTokenConnection;
    /**
     * Server-issued only. Software authenticated with an exchanged platform token through the operator-registered
     * checker (`gateway/platform-caller.ts`): the verified actor, expiry clock, and per-frame checker closure.
     */
    platformCaller?: PlatformCallerConnection;
  };
};

export type RespondFn = (ok: boolean, payload?: unknown, error?: ErrorShape, meta?: Record<string, unknown>) => void;

export type GatewayRequestContext = {
  deps: ReturnType<typeof createDefaultDeps>;
  cron: CronService;
  cronStorePath: string;
  execApprovalManager?: ExecApprovalManager;
  loadGatewayModelCatalog: () => Promise<ModelCatalogEntry[]>;
  getHealthCache: () => HealthSummary | null;
  refreshHealthSnapshot: (opts?: { probe?: boolean }) => Promise<HealthSummary>;
  logHealth: { error: (message: string) => void };
  logGateway: SubsystemLogger;
  incrementPresenceVersion: () => number;
  getHealthVersion: () => number;
  broadcast: GatewayBroadcastFn;
  broadcastToConnIds: GatewayBroadcastToConnIdsFn;
  // [patch:g1] Force-close any live connection authenticated as this deviceId.
  // Used by device revoke/remove so a revoked browser is cut off immediately
  // instead of keeping its open socket until it reconnects.
  closeDeviceConnections: (deviceId: string, code: number, reason: string) => void;
  /**
   * The device ids with a live connection right now.
   *
   * The same connection table `closeDeviceConnections` walks, so the `connected`
   * flag on a Devices row and the socket a remove would cut off can never
   * disagree. Browsers are in it as well as computers: a node is one kind of
   * client and the table holds them all.
   */
  listConnectedDeviceIds: () => ReadonlySet<string>;
  nodeSendToSession: (sessionKey: string, event: string, payload: unknown) => void;
  nodeSendToAllSubscribed: (event: string, payload: unknown) => void;
  nodeSubscribe: (nodeId: string, sessionKey: string) => void;
  nodeUnsubscribe: (nodeId: string, sessionKey: string) => void;
  nodeUnsubscribeAll: (nodeId: string) => void;
  hasConnectedMobileNode: () => boolean;
  hasExecApprovalClients?: () => boolean;
  nodeRegistry: NodeRegistry;
  agentRunSeq: Map<string, number>;
  chatAbortControllers: Map<string, ChatAbortControllerEntry>;
  chatAbortedRuns: Map<string, number>;
  chatRunBuffers: Map<string, string>;
  chatDeltaSentAt: Map<string, number>;
  chatDeltaLastBroadcastLen: Map<string, number>;
  addChatRun: (sessionId: string, entry: { sessionKey: string; clientRunId: string }) => void;
  removeChatRun: (
    sessionId: string,
    clientRunId: string,
    sessionKey?: string,
  ) => { sessionKey: string; clientRunId: string } | undefined;
  subscribeSessionEvents: (connId: string) => void;
  unsubscribeSessionEvents: (connId: string) => void;
  subscribeSessionMessageEvents: (
    connId: string,
    sessionKey: string,
    options?: import("../server-chat.js").SessionMessageSubscribeOptions,
  ) => boolean;
  unsubscribeSessionMessageEvents: (connId: string, sessionKey: string) => void;
  unsubscribeAllSessionEvents: (connId: string) => void;
  getSessionEventSubscriberConnIds: () => ReadonlySet<string>;
  registerToolEventRecipient: (runId: string, connId: string) => void;
  dedupe: Map<string, DedupeEntry>;
  wizardSessions: Map<string, WizardSession>;
  findRunningWizard: () => string | null;
  purgeWizardSession: (id: string) => void;
  getRuntimeSnapshot: () => ChannelRuntimeSnapshot;
  startChannel: (channel: import("../../channels/plugins/types.js").ChannelId, accountId?: string) => Promise<void>;
  stopChannel: (channel: import("../../channels/plugins/types.js").ChannelId, accountId?: string) => Promise<void>;
  markChannelLoggedOut: (
    channelId: import("../../channels/plugins/types.js").ChannelId,
    cleared: boolean,
    accountId?: string,
  ) => void;
  wizardRunner: (
    opts: import("../../commands/onboard-types.js").OnboardOptions,
    runtime: import("../../runtime.js").RuntimeEnv,
    prompter: import("../../wizard/prompts.js").WizardPrompter,
  ) => Promise<void>;
  broadcastVoiceWakeChanged: (triggers: string[]) => void;
  /**
   * The gateway maintenance scheduler's tasks and their controls, for the
   * `maintenance.tasks.*` methods (#69). Absent when the gateway runs no
   * maintenance scheduler (the minimal test gateway); those methods then answer
   * that background tasks are not available.
   */
  maintenanceTasks?: MaintenanceTasksControl;
};

export type GatewayRequestOptions = {
  req: RequestFrame;
  client: GatewayClient | null;
  isWebchatConnect: (params: ConnectParams | null | undefined) => boolean;
  respond: RespondFn;
  context: GatewayRequestContext;
};

export type GatewayRequestHandlerOptions = {
  req: RequestFrame;
  params: Record<string, unknown>;
  client: GatewayClient | null;
  isWebchatConnect: (params: ConnectParams | null | undefined) => boolean;
  respond: RespondFn;
  context: GatewayRequestContext;
};

export type GatewayRequestHandler = (opts: GatewayRequestHandlerOptions) => Promise<void> | void;

export type GatewayRequestHandlers = Record<string, GatewayRequestHandler>;
