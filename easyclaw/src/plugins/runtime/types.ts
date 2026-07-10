import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { TeamChatRunContext } from "../../sessions/team-chat.js";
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
  idempotencyKey?: string;
  inputProvenance?: InputProvenance;
  teamChat?: TeamChatRunContext;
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
  jobId?: string;
  taskId?: string;
  idempotencyKey?: string;
};

export type SubagentPostResult = {
  postId: string;
  threadId: string;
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

/** @deprecated Use SubagentGetSessionMessagesParams. */
export type SubagentGetSessionParams = SubagentGetSessionMessagesParams;

/** @deprecated Use SubagentGetSessionMessagesResult. */
export type SubagentGetSessionResult = SubagentGetSessionMessagesResult;

export type SubagentDeleteSessionParams = {
  sessionKey: string;
  deleteTranscript?: boolean;
};

/** Trusted in-process runtime surface injected into native plugins. */
export type PluginRuntime = PluginRuntimeCore & {
  subagent: {
    run: (params: SubagentRunParams) => Promise<SubagentRunResult>;
    spawn: (params: SubagentSpawnParams) => Promise<SubagentSpawnResult>;
    post: (params: SubagentPostParams) => Promise<SubagentPostResult>;
    waitForRun: (params: SubagentWaitParams) => Promise<SubagentWaitResult>;
    getSessionMessages: (
      params: SubagentGetSessionMessagesParams,
    ) => Promise<SubagentGetSessionMessagesResult>;
    /** @deprecated Use getSessionMessages. */
    getSession: (params: SubagentGetSessionParams) => Promise<SubagentGetSessionResult>;
    deleteSession: (params: SubagentDeleteSessionParams) => Promise<void>;
  };
  channel: PluginRuntimeChannel;
};
