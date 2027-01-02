import type { SessionSystemPromptReport } from "../../config/sessions/types.js";
import type { AbortReason } from "../abort-reason.js";
import type { CompactionImpossibleFitReason } from "../compaction-policy.js";
import type { MessagingToolSend } from "../pi-embedded-messaging.js";
import type { VirtualAccountFailureTrace } from "../providers/virtual-account-adapter.js";
import type { CompactOnlyOutcome } from "./run/compact-only.js";
import type { AssembledPromptInput } from "./run/prompt-dry-run.js";

export type EmbeddedPiAgentMeta = {
  sessionId: string;
  /** A command-line run started this program session itself rather than resuming one (`agents/cli-runner.ts`). */
  cliSessionStarted?: boolean;
  /** The CLI turn lifecycle already persisted `cliSessionId` before releasing the run (`agents/cli-turn-lifecycle.ts`). */
  cliSessionPersisted?: boolean;
  provider: string;
  model: string;
  compactionCount?: number;
  promptTokens?: number;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
  /**
   * Usage from the last individual API call (not accumulated across tool-use
   * loops or compaction retries). Used for context-window utilization display
   * (`totalTokens` in sessions.json) because the accumulated `usage.input`
   * sums input tokens from every API call in the run, which overstates the
   * actual context size.
   */
  lastCallUsage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
  /**
   * The account that served the answering attempt is on a plan
   * (`accountServesOnPlan`), so its messages were priced at zero. A caller that
   * re-estimates the run's cost from its token counts passes this on, and the
   * estimate is zero as the messages were.
   */
  accountPlan?: true;
};

export type EmbeddedPiRunMeta = {
  durationMs: number;
  agentMeta?: EmbeddedPiAgentMeta;
  aborted?: boolean;
  /**
   * Stopped during the check that follows a compaction, before the turn's message was handed to the model: no attempt
   * wrote the message, so the caller writes it. Not set for a turn that leaves nothing when it is stopped
   * (`discardAbortedTurnWithoutReply`).
   */
  stoppedBeforePrompt?: true;
  systemPromptReport?: SessionSystemPromptReport;
  error?: {
    kind:
      | "context_overflow"
      | "compaction_failure"
      | "role_ordering"
      | "image_size"
      | "retry_limit"
      /** The last call spent its whole output allowance on thinking (`agents/output-spent-on-thinking.ts`). */
      | "output_spent_on_thinking"
      | CompactionImpossibleFitReason;
    message: string;
    /** Structured failure trace (secrets/emails stripped) when a virtual account failed. */
    failureTrace?: VirtualAccountFailureTrace;
  };
  /** Structured failure trace (secrets/emails stripped) recorded on a failed virtual-account turn. */
  virtualAccountFailureTrace?: VirtualAccountFailureTrace;
  /** Stop reason for the agent run (e.g., "completed", "tool_calls"). */
  stopReason?: string;
  /** Structured cancellation cause once the whole run, including fallbacks, is terminal. */
  abortReason?: AbortReason;
  /** Pending tool calls when stopReason is "tool_calls". */
  pendingToolCalls?: Array<{
    id: string;
    name: string;
    arguments: string;
  }>;
  /** A provider ended before executing a tool call because its JSON was malformed. */
  malformedToolCall?: {
    toolName?: string;
    parseError: string;
  };
};

export type EmbeddedPiRunResult = {
  payloads?: Array<{
    text?: string;
    mediaUrl?: string;
    mediaUrls?: string[];
    replyToId?: string;
    isError?: boolean;
  }>;
  meta: EmbeddedPiRunMeta;
  // True if a messaging tool (telegram, whatsapp, discord, slack, sessions_send)
  // successfully sent a message. Used to suppress agent's confirmation text.
  didSendViaMessagingTool?: boolean;
  // True when the run sent a deterministic approval prompt instead of a reply.
  didSendDeterministicApprovalPrompt?: boolean;
  // Texts successfully sent via messaging tools during the run.
  messagingToolSentTexts?: string[];
  // Media URLs successfully sent via messaging tools during the run.
  messagingToolSentMediaUrls?: string[];
  // Messaging tool targets that successfully sent a message during the run.
  messagingToolSentTargets?: MessagingToolSend[];
  // Count of successful cron.add tool calls in this run.
  successfulCronAdds?: number;
  // The request a `promptDryRun` run assembled instead of sending.
  promptDryRun?: AssembledPromptInput;
  // What a `compactOnly` run made of its compaction.
  compactOnly?: CompactOnlyOutcome;
};

export type EmbeddedPiCompactResult = {
  ok: boolean;
  compacted: boolean;
  reason?: string;
  result?: {
    summary: string;
    firstKeptEntryId: string;
    tokensBefore: number;
    tokensAfter?: number;
    /** True when compaction proved non-reductive (e.g. transcript grew past sanity baseline). */
    nonReductive?: boolean;
    details?: unknown;
  };
};

export type EmbeddedSandboxInfo = {
  enabled: boolean;
  workspaceDir?: string;
  containerWorkspaceDir?: string;
  workspaceAccess?: "none" | "ro" | "rw";
  agentWorkspaceMount?: string;
  browserBridgeUrl?: string;
  browserNoVncUrl?: string;
  hostBrowserAllowed?: boolean;
  elevated?: {
    allowed: boolean;
    defaultLevel: "on" | "off" | "ask" | "full";
  };
};
