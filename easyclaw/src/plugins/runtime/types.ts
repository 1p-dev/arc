import type {
  DeliverSessionInputParams,
  DeliverSessionInputResult,
} from "../../agents/session-input/types.js";
import type { ConnectionRuntime } from "../../connections/types.js";
import type { EngramRuntimeAdapter } from "../../engram/types.js";
import type {
  EngramMemorySettings,
  EngramMemorySettingsPatch,
  EngramSleepCheckpointInput,
  EngramSleepCheckpointResult,
  EngramSleepCompletionInput,
  EngramSleepCompletionResult,
  EngramSleepTriggerInput,
  EngramSleepTriggerResult,
} from "../../plugin-sdk/engram.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { InputSystemEntry } from "../../sessions/system-entry.js";
import type {
  TeamChatCausalChain,
  TeamChatMessageDescriptor,
  TeamChatRunContext,
} from "../../sessions/team-chat.js";
import type { GatewayMessageChannel } from "../../utils/message-channel.js";
import type { PluginRuntimeChannel } from "./types-channel.js";
import type { PluginRuntimeCore, RuntimeLogger } from "./types-core.js";

export type { RuntimeLogger };

// ── Subagent runtime types ──────────────────────────────────────────

export type SubagentRunParams = {
  sessionKey: string;
  message: string;
  provider?: string;
  model?: string;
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
  idempotencyKey?: string;
  /** Trusted delivery identity stamped on the persisted user turn. */
  clientMessageId?: string;
  /** Explicit per-run Model Router context. Never infer live state from a session key. */
  routing?: {
    surface?: string;
    voiceMode?: boolean;
  };
  /** Run a typed system entry as the turn input instead of prompting with `message`. */
  inputSystemEntry?: InputSystemEntry;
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
  task: string;
  agentId: string;
  sessionKey?: string;
  label?: string;
  routeRole?: string;
  cleanup?: "delete" | "keep";
  expectsCompletionMessage?: boolean;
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

export type PluginRuntimeEngram = {
  registerRuntimeAdapter: (adapter: EngramRuntimeAdapter) => () => void;
  completeSleep: (input: EngramSleepCompletionInput) => Promise<EngramSleepCompletionResult>;
  checkpointSleep: (input: EngramSleepCheckpointInput) => Promise<EngramSleepCheckpointResult>;
  triggerSleep: (input: EngramSleepTriggerInput) => Promise<EngramSleepTriggerResult>;
  updateMemorySettings: (
    slug: string,
    patch: EngramMemorySettingsPatch,
  ) => Promise<EngramMemorySettings>;
};

/** Trusted in-process runtime surface injected into native plugins. */
export type PluginRuntime = PluginRuntimeCore & {
  engram: PluginRuntimeEngram;
  connections: ConnectionRuntime;
  sessionInput: {
    /** Durably queue input for a chat, steering an active turn or starting one when idle. */
    deliver: (params: DeliverSessionInputParams) => Promise<DeliverSessionInputResult>;
  };
  subagent: {
    run: (params: SubagentRunParams) => Promise<SubagentRunResult>;
    spawn: (params: SubagentSpawnParams) => Promise<SubagentSpawnResult>;
    send: (params: SubagentSendParams) => Promise<SubagentSendResult>;
    post: (params: SubagentPostParams) => Promise<SubagentPostResult>;
    waitForRun: (params: SubagentWaitParams) => Promise<SubagentWaitResult>;
    getSessionMessages: (
      params: SubagentGetSessionMessagesParams,
    ) => Promise<SubagentGetSessionMessagesResult>;
    getSessionGroup: (params: SubagentGetSessionGroupParams) => SubagentGetSessionGroupResult;
    /** @deprecated Use getSessionMessages. */
    getSession: (params: SubagentGetSessionParams) => Promise<SubagentGetSessionResult>;
    deleteSession: (params: SubagentDeleteSessionParams) => Promise<void>;
  };
  channel: PluginRuntimeChannel;
};
