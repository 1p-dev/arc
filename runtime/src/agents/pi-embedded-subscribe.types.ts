import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import type { ReasoningLevel, VerboseLevel } from "../auto-reply/thinking.js";
import type { ReplyPayload } from "../auto-reply/types.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import type { HookRunner } from "../plugins/hooks.js";
import type { BlockReplyChunking } from "./pi-embedded-block-chunker.js";
import type { BlockReplyPayload } from "./pi-embedded-payloads.js";

export type ToolResultFormat = "markdown" | "plain";

export type SubscribeEmbeddedPiSessionParams = {
  session: AgentSession;
  /** Caller-owned writer for durable mid-run transcript entries. */
  sessionManager?: SessionManager;
  runId: string;
  hookRunner?: HookRunner;
  verboseLevel?: VerboseLevel;
  reasoningMode?: ReasoningLevel;
  toolResultFormat?: ToolResultFormat;
  shouldEmitToolResult?: () => boolean;
  shouldEmitToolOutput?: () => boolean;
  onToolResult?: (payload: ReplyPayload) => void | Promise<void>;
  onReasoningStream?: (payload: { text?: string; mediaUrls?: string[] }) => void | Promise<void>;
  /** Called when a thinking/reasoning block ends (</think> tag processed). */
  onReasoningEnd?: () => void | Promise<void>;
  onBlockReply?: (payload: BlockReplyPayload) => void | Promise<void>;
  /** Flush pending block replies (e.g., before tool execution to preserve message boundaries). */
  onBlockReplyFlush?: () => void | Promise<void>;
  blockReplyBreak?: "text_end" | "message_end";
  blockReplyChunking?: BlockReplyChunking;
  onPartialReply?: (payload: { text?: string; mediaUrls?: string[] }) => void | Promise<void>;
  onAssistantMessageStart?: () => void | Promise<void>;
  /**
   * Authoritative prompt occupancy from the completed provider sub-call, and
   * whether a tool batch and another model call follow it.
   */
  onAssistantPromptTokens?: (promptTokens: number, reply: { callFollows: boolean }) => void;
  onAgentEvent?: (evt: { stream: string; data: Record<string, unknown> }) => void | Promise<void>;
  /** Keep lifecycle events, but suppress assistant stream events for an internal turn. */
  suppressAssistantDisplay?: boolean;
  /** Suppress lifecycle start/end/error events (for an internal pre-turn inside a parent run). */
  suppressLifecycleEvents?: boolean;
  enforceFinalTag?: boolean;
  config?: PlayerOneConfig;
  sessionKey?: string;
  /** Ephemeral session UUID, regenerated when the chat is reset. */
  sessionId?: string;
  /** Agent identity for hook context — resolved from session config in attempt.ts. */
  agentId?: string;
  /** The attempt-local signal, used only to distinguish structured timeout/yield endings. */
  runAbortSignal?: AbortSignal;
  /** Keep attempt timeouts non-terminal until the caller finishes retry/fallback handling. */
  deferAttemptTimeoutLifecycle?: boolean;
};

export type { BlockReplyChunking } from "./pi-embedded-block-chunker.js";
