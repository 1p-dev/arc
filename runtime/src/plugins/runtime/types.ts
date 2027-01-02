import type { QueuedRunState } from "../../agents/pi-embedded-runner/queued-runs.js";
import type {
  CancelSessionInputParams,
  CancelSessionInputResult,
  DeliverSessionInputParams,
  DeliverSessionInputResult,
  EnsureSessionInputTargetParams,
  EnsureSessionInputTargetResult,
  SessionInputDeliveryStatusParams,
  SessionInputDeliveryStatusResult,
  SessionOverrides,
} from "../../agents/session-input/types.js";
import type { OperatorDeviceTurn } from "../../agents/tools/policy/operator-devices.js";
import type { CompactionSettings } from "../../config/compaction-settings.js";
import type { ConnectionRuntime } from "../../connections/types.js";
import type {
  EngramMemoryCoordinatorState,
  EngramMemorySettings,
  EngramMemorySettingsPatch,
  EngramSleepTriggerInput,
  EngramSleepTriggerResult,
  EngramMemoryDeletion,
} from "../../engram/types.js";
import type { PluginRuntimeMemorySpaces } from "../../memory-spaces/provider.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { InputSystemEntry } from "../../sessions/system-entry.js";
import type { TeamChatCausalChain, TeamChatMessageDescriptor, TeamChatRunContext } from "../../sessions/team-chat.js";
import type { GatewayMessageChannel } from "../../utils/message-channel.js";
import type { PluginRuntimeChannel } from "./types-channel.js";
import type { PluginRuntimeCore, RuntimeLogger } from "./types-core.js";

export type { RuntimeLogger };

// ── Subagent runtime types ──────────────────────────────────────────

export type SubagentRunParams = {
  sessionKey: string;
  message: string;
  /** Prepared RPC attachments for a durable multimodal user turn. */
  attachments?: Array<{
    mimeType: string;
    fileName?: string;
    content: string;
  }>;
  agentId?: string;
  provider?: string;
  model?: string;
  /** Session settings applied atomically before this queued turn starts. */
  sessionOverrides?: SessionOverrides;
  /**
   * Route this run's model by capability role (e.g. "coding", "reasoning")
   * instead of pinning a model. Sets a per-session capability route so the
   * model router assigns a catalogue-graded model for that role; the coordinator
   * uses this to give code/research workers a domain-appropriate model. Below an
   * explicit `model`. Unknown/ungraded roles fall back to the normal default.
   */
  routeRole?: string;
  extraSystemPrompt?: string;
  lane?: string;
  deliver?: boolean;
  /** Preserve the originating channel destination for same-session continuations. */
  channel?: GatewayMessageChannel;
  accountId?: string;
  to?: string;
  threadId?: string | number;
  groupId?: string;
  groupChannel?: string;
  groupSpace?: string;
  idempotencyKey?: string;
  /** Trusted delivery identity stamped on the persisted user turn. */
  clientMessageId?: string;
  /** Explicit per-run Model Router context. Never infer live state from a session key. */
  routing?: {
    surface?: string;
    voiceMode?: boolean;
  };
  /** The run scope routing rules can target, declared directly; a `routeRole` derives one when this is absent. */
  routingScope?: string;
  /**
   * The account a job by need runs on: the calling chat's provider and model
   * (agents/model-picks.ts). The need tier keeps its pick to that account.
   */
  routingAccount?: { provider: string; profileId?: string; model?: string };
  /** Run a typed system entry as the turn input instead of prompting with `message`. */
  inputSystemEntry?: InputSystemEntry;
  /** Append a prepared batch of typed entries, then continue the agent exactly once. */
  inputSystemEntries?: InputSystemEntry[];
  /** Persist the assistant result for model continuity without exposing it to user surfaces. */
  suppressAssistantDisplay?: boolean;
  inputProvenance?: InputProvenance;
  teamChat?: TeamChatRunContext;
  /** In-process only. Opaque coordinator authority for the reserved Engram agent. */
  engramAdmission?: object;
};

export type SubagentRunResult = {
  runId: string;
};

export type SubagentSpawnParams = {
  requesterSessionKey: string;
  /**
   * The spawning turn, so a helper a turn that may not reach the operator's
   * paired devices starts is stamped (`agents/tools/policy/operator-devices.ts`).
   */
  requesterDeviceTurn?: OperatorDeviceTurn;
  task: string;
  /**
   * The chat's name and one-line description, as `teammate action=start`
   * takes them: a job coordinator is named by its job, a worker by its task.
   * Without a title the chat is named by the first readable line of `task`.
   */
  title?: string;
  description?: string;
  agentId: string;
  sessionKey?: string;
  label?: string;
  /**
   * Pin the child session to this model, exactly as an operator pinning it
   * from the dashboard would. Above `routeRole` and above the configured
   * `subagents.model`; the order is `agents/session-model-authority.ts`.
   * Refused by name when the catalogue does not carry it, before the child
   * session is created.
   */
  model?: string;
  /** The reasoning effort level to pin beside `model`, from the same ladder. */
  thinking?: string;
  /**
   * Start the child on Auto: its first turn asks the decision model for its
   * model and effort (agents/auto-model). Never beside `model` or `thinking`;
   * refused when no decision model can answer.
   */
  autoModel?: true;
  routeRole?: string;
  /**
   * The child's own compaction settings, in their one shape
   * (`config/compaction-settings.ts`), written as the agent's before its first
   * turn. A value the session's writer refuses fails the spawn, and no child
   * is left. Only a turn from inside this installation may set them, judged
   * on the spawning run's facts (`compactionSettingsTurnRefusal`); this
   * runtime carries none, so a spawn through it that names them is refused.
   */
  compaction?: CompactionSettings;
  cleanup?: "delete" | "keep";
  expectsCompletionMessage?: boolean;
  suppressCompletionAnnounce?: boolean;
  inputProvenance?: InputProvenance;
  teamChat?: TeamChatRunContext;
};

export type SubagentSpawnResult = {
  runId: string;
  childSessionKey: string;
};

export type SubagentPostParams = {
  fromSessionKey: string;
  targetSessionKey: string;
  message: string;
  teamChatChain?: TeamChatCausalChain;
  jobId?: string;
  taskId?: string;
  idempotencyKey?: string;
};

export type SubagentPostResult = {
  postId: string;
  threadId: string;
  sessionKey?: string;
  teamChatMessages?: TeamChatMessageDescriptor[];
};

export type SubagentSendParams = {
  fromSessionKey: string;
  targetSessionKey: string;
  message: string;
  teamChatChain?: TeamChatCausalChain;
  jobId?: string;
  taskId?: string;
  replyTo?: string[];
  idempotencyKey?: string;
  channel?: GatewayMessageChannel;
  accountId?: string;
  to?: string;
  threadId?: string | number;
  groupId?: string;
  groupChannel?: string;
  groupSpace?: string;
};

export type SubagentSendResult = {
  status: "accepted";
  runId: string;
  replyId: string;
  deliveryId: string;
  threadId: string;
  sessionKey?: string;
  teamChatMessages?: TeamChatMessageDescriptor[];
};

export type SubagentWaitParams = {
  runId: string;
  timeoutMs?: number;
};

export type SubagentWaitResult = {
  status: "ok" | "error" | "timeout";
  error?: string;
  /** True only when this wait slice expired without a terminal run result. */
  waitExpired?: boolean;
  /** On an error: why every model failed, when that is how the run ended (a `FailoverReason` code). */
  failoverReason?: string;
  /** On a cooldown-only error: epoch ms when the first cooling account resets. */
  cooldownResetAt?: number;
  /** On an error: its code, when a waiter acts on it (`infra/run-error-code.ts`). */
  errorCode?: string;
  /** On a non-expired timeout from an aborted end: structured abort reason (`agents/abort-reason.ts`). */
  abortReason?: string;
  /** On a timeout, a run still waiting in a lane to start: where, and behind how many. */
  queued?: QueuedRunState;
};

export type SubagentGetSessionMessagesParams = {
  sessionKey: string;
  limit?: number;
};

export type SubagentGetSessionMessagesResult = {
  messages: unknown[];
};

export type SubagentSessionGroupMember = {
  key: string;
  sessionId?: string;
  agentId: string;
  parentKey?: string;
  parentRelation?: "spawnedBy" | "parentSessionKey";
  childKeys: string[];
};

export type SubagentGetSessionGroupParams = {
  sessionKey: string;
};

export type SubagentGetSessionGroupResult = {
  rootKey: string;
  activeKey: string;
  members: SubagentSessionGroupMember[];
} | null;

/** @deprecated Use SubagentGetSessionMessagesParams. */
export type SubagentGetSessionParams = SubagentGetSessionMessagesParams;

/** @deprecated Use SubagentGetSessionMessagesResult. */
export type SubagentGetSessionResult = SubagentGetSessionMessagesResult;

export type SubagentDeleteSessionParams = {
  sessionKey: string;
  deleteTranscript?: boolean;
};

export type PreparedAgentTaskAttachment = {
  name: string;
  /** Bounded text already held by the caller. */
  text?: string;
  /** Load one bounded attachment only when the runtime is ready to stage it. */
  loadText?: () => string | Promise<string>;
};

export type PreparedAgentTaskPreparedResult = {
  text: string;
  severity?: "info" | "warn" | "error";
  data?: Record<string, unknown>;
};

export type PreparedAgentTaskParams = {
  targetSessionKey: string;
  sourceTool: string;
  idempotencyKey: string;
  taskId?: string;
  agentId?: string;
  routeRole?: string;
  /** The run scope the task declares (e.g. `summarise-file`), so its need and an operator rule can find it. Wins over the scope `routeRole` derives. */
  routingScope?: string;
  /** The calling chat's account, so a task by need stays on it (agents/model-picks.ts). */
  routingAccount?: { provider: string; profileId?: string; model?: string };
  prompt: string;
  attachments?: PreparedAgentTaskAttachment[];
  /** Run and clean up the prepared task without waking the target session. */
  suppressResultDelivery?: boolean;
  /** Optional authority proof forwarded only to the target-session delivery. */
  engramAdmission?: object;
  prepareResult?: (input: {
    taskId: string;
    text: string;
  }) => PreparedAgentTaskPreparedResult | Promise<PreparedAgentTaskPreparedResult>;
  prepareError?: (input: {
    taskId: string;
    error: unknown;
  }) => PreparedAgentTaskPreparedResult | Promise<PreparedAgentTaskPreparedResult>;
};

export type PreparedAgentTaskRunResult = {
  taskId: string;
  hiddenSessionKey: string;
  status: "complete" | "failed";
};

export type PluginRuntimePreparedAgentTask = {
  run: (params: PreparedAgentTaskParams) => Promise<PreparedAgentTaskRunResult>;
  start: (params: PreparedAgentTaskParams) => Pick<PreparedAgentTaskRunResult, "taskId" | "hiddenSessionKey">;
};

export type PluginRuntimeEngram = {
  getMemoryStates: (slugs: readonly string[]) => Promise<EngramMemoryCoordinatorState[]>;
  triggerSleep: (input: EngramSleepTriggerInput) => Promise<EngramSleepTriggerResult>;
  updateMemorySettings: (slug: string, patch: EngramMemorySettingsPatch) => Promise<EngramMemorySettings>;
  /**
   * Remove a Memory Space from the coordinator, settling any queued or running
   * work for it first. Without this the coordinator row outlives the Space
   * (old tracker #643).
   */
  deleteMemory: (slug: string) => Promise<EngramMemoryDeletion>;
};

/** Trusted in-process runtime surface injected into native plugins. */
export type PluginRuntime = PluginRuntimeCore & {
  engram: PluginRuntimeEngram;
  memorySpaces: PluginRuntimeMemorySpaces;
  connections: ConnectionRuntime;
  sessionInput: {
    /** Create and bind a delivery target for an existing live chat catalogue row. */
    ensureTarget: (params: EnsureSessionInputTargetParams) => Promise<EnsureSessionInputTargetResult>;
    /** Durably queue input for a chat, steering an active turn or starting one when idle. */
    deliver: (params: DeliverSessionInputParams) => Promise<DeliverSessionInputResult>;
    /** Reconcile one caller-owned delivery identity against durable queue authority. */
    deliveryStatus: (params: SessionInputDeliveryStatusParams) => Promise<SessionInputDeliveryStatusResult>;
    /** Cancel a queued or preprocessing delivery before its agent turn starts. */
    cancel: (params: CancelSessionInputParams) => Promise<CancelSessionInputResult>;
  };
  preparedAgentTask: PluginRuntimePreparedAgentTask;
  subagent: {
    run: (params: SubagentRunParams) => Promise<SubagentRunResult>;
    spawn: (params: SubagentSpawnParams) => Promise<SubagentSpawnResult>;
    send: (params: SubagentSendParams) => Promise<SubagentSendResult>;
    post: (params: SubagentPostParams) => Promise<SubagentPostResult>;
    waitForRun: (params: SubagentWaitParams) => Promise<SubagentWaitResult>;
    getSessionMessages: (params: SubagentGetSessionMessagesParams) => Promise<SubagentGetSessionMessagesResult>;
    getSessionGroup: (params: SubagentGetSessionGroupParams) => SubagentGetSessionGroupResult;
    /** @deprecated Use getSessionMessages. */
    getSession: (params: SubagentGetSessionParams) => Promise<SubagentGetSessionResult>;
    deleteSession: (params: SubagentDeleteSessionParams) => Promise<void>;
  };
  channel: PluginRuntimeChannel;
};
