import type { ConfiguredRunModel, RunModelChoice } from "../../../agents/agent-scope.js";
import type { ExecToolDefaults } from "../../../agents/bash-tools.js";
import type { AutoPickOrigin } from "../../../agents/routing/router.js";
import type { ResolvedPoolRef } from "../../../agents/routing/session-pool-rule.js";
import type { SessionOwnerAuthoritySource } from "../../../agents/session-owner-authority.js";
import type { SkillSnapshot } from "../../../agents/skills.js";
import type { AttemptThinkingInputs } from "../../../agents/thinking-resolution.js";
import type { TraceStep } from "../../../canon/displacement.js";
import type { PlayerOneConfig } from "../../../config/config.js";
import type { SessionEntry } from "../../../config/sessions.js";
import type { EnqueueCommandOptions } from "../../../process/command-queue.js";
import type { InputProvenance } from "../../../sessions/input-provenance.js";
import type { InboundSystemEntry } from "../../../sessions/system-entry.js";
import type { UiResponseStamp } from "../../../ui-cards/stamp.js";
import type { OriginatingChannelType } from "../../templating.js";
import type { ElevatedLevel, ReasoningLevel, ThinkLevel, VerboseLevel } from "../directives.js";

export type QueueMode = "steer" | "followup" | "collect" | "steer-backlog" | "interrupt" | "queue";

export type QueueDropPolicy = "old" | "new" | "summarize";

export type QueueSettings = {
  mode: QueueMode;
  debounceMs?: number;
  cap?: number;
  /** True only when `cap` was explicitly configured (inline, session, or `messages.queue.cap`), never for `DEFAULT_QUEUE_CAP`. */
  capExplicit?: boolean;
  dropPolicy?: QueueDropPolicy;
};

export type QueueDedupeMode = "message-id" | "prompt" | "none";

export type QueuedFollowupCancellationDisposition = "cancelled" | "paused";

export class QueuedFollowupCancelledError extends Error {
  readonly code = "queued_followup_cancelled";

  constructor(
    readonly runId: string,
    readonly disposition: QueuedFollowupCancellationDisposition,
  ) {
    super(`Queued follow-up ${disposition}`);
    this.name = "QueuedFollowupCancelledError";
  }
}

export function isQueuedFollowupCancelledError(error: unknown): error is QueuedFollowupCancelledError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "queued_followup_cancelled" &&
    typeof (error as { runId?: unknown }).runId === "string" &&
    ((error as { disposition?: unknown }).disposition === "cancelled" ||
      (error as { disposition?: unknown }).disposition === "paused")
  );
}

export type FollowupRun = {
  prompt: string;
  /**
   * System-provided request context delivered as a hidden entry ahead of the
   * clean turn. It stays out of both the visible body and the base prompt.
   */
  inboundSystemContext?: string;
  /**
   * Typed model-only entries about this message (`inbound-media`), written into
   * the transcript immediately before its turn. Unlike `inboundSystemContext`
   * they are durable typed entries: the model reads them labelled as system
   * messages, the UI renders them by type, and the sender's message holds only
   * what the sender sent.
   */
  inboundSystemEntries?: InboundSystemEntry[];
  /** Exact door-verified attachment paths for this message (e.g. web uploads). */
  inboundAttachmentPaths?: readonly string[];
  /** Provider message ID, when available (for deduplication). */
  messageId?: string;
  summaryLine?: string;
  enqueuedAt: number;
  /**
   * Originating channel for reply routing.
   * When set, replies should be routed back to this provider
   * instead of using the session's lastChannel.
   */
  originatingChannel?: OriginatingChannelType;
  /**
   * Originating destination for reply routing.
   * The chat/channel/user ID where the reply should be sent.
   */
  originatingTo?: string;
  /** Provider account id (multi-account). */
  originatingAccountId?: string;
  /** Thread id for reply routing (Telegram topic id or Matrix thread event id). */
  originatingThreadId?: string | number;
  /** Chat type for context-aware threading (e.g., DM vs channel). */
  originatingChatType?: string;
  /**
   * Keeps an RPC-owned dispatch alive when its message has to wait in the
   * followup queue. Channel messages are fire-and-forget and leave this unset.
   */
  deferredDispatch?: {
    runId?: string;
    abortSignal?: AbortSignal;
    onAgentRunStart?: (runId: string) => void;
    /** Fires when the session lane parks this turn behind running work (#481). */
    onQueued?: EnqueueCommandOptions["onQueued"];
    /** Set synchronously before the follow-up runner reaches its first await. */
    started?: boolean;
    settle: (error?: unknown) => void;
  };
  run: {
    agentId: string;
    agentDir: string;
    sessionId: string;
    sessionKey?: string;
    messageProvider?: string;
    agentAccountId?: string;
    groupId?: string;
    groupChannel?: string;
    groupSpace?: string;
    senderId?: string;
    senderName?: string;
    senderUsername?: string;
    senderE164?: string;
    senderIsOwner?: boolean;
    /** The sender may run the chat's commands, `/compact` among them (`resolveCommandAuthorization`). */
    senderMayCommand?: true;
    /**
     * WHICH arm granted that owner authority -- the connection, the session
     * stamp, or nothing. Carried beside `senderIsOwner` because a refusal that
     * cannot name its arm is unreadable: the int-8 probe of mai read
     * `authoritySource=absent` on every `chat.send` refusal while the agent RPC
     * named `none`, and the field was simply not on this type
     * (`.local/next-stage/mai-probe-int8.md`, FAIL 1).
     */
    ownerAuthoritySource?: SessionOwnerAuthoritySource;
    /** True strictly when this exact turn was started by the primary operator's own user message. */
    primaryOperatorTurn?: boolean;
    sessionFile: string;
    workspaceDir: string;
    config: PlayerOneConfig;
    skillsSnapshot?: SkillSnapshot;
    provider: string;
    model: string;
    authProfileId?: string;
    authProfileIdSource?: "auto" | "user";
    /** Explicit profile id named on the session's `model@<profileId>` pin. */
    pinnedProfileId?: string;
    /** The account a person picked for this chat, or for the parent whose pick it runs on, as the message arrived. */
    pickedAccountId?: string;
    /** The run is on the chat's own pick: the walk tries it on every account that serves it first (T-15b94974f8f3). */
    pickedModel?: boolean;
    /** With `pickedModel`: how Auto came to it, when Auto chose it: another model may then answer a refusal. */
    pickedByAuto?: AutoPickOrigin;
    /** The operator set the model for this channel or for heartbeats (config). Only one written as a name gives way. */
    configuredModel?: ConfiguredRunModel;
    /** The channel and surface the message's route was read for. */
    routedAs?: RunModelChoice["routedAs"];
    /** The pin is the operator's own pick (`isOperatorModelPin`): only then may a `<router>/<model>` use the router. */
    operatorPickedModel?: boolean;
    /** The run inherited a deliberate pick from a parent chat (not a promoted fallback). */
    inheritedPickedModel?: boolean;
    /** Optional hard payer-affinity allowlist for the primary candidate (`@profileId` pin or route). */
    primaryAllowedProfileIds?: readonly string[];
    /**
     * The message's route names an account for this model. Its accounts are worked out when the run starts
     * (`run-route-accounts.ts`), as the route or the pool may have changed while the message waited. `named` is the
     * account the route named when the message came; `own` is the chat's own account, which goes first.
     */
    routeAccount?: { named: string; own?: string };
    /** Active account pool ID to fence account selection, rotation, and compaction strictly to the pool. */
    poolId?: string;
    /** Internal-only already-resolved pool for this turn; never persisted to any store. */
    resolvedPool?: ResolvedPoolRef;
    thinkLevel?: ThinkLevel;
    /**
     * The inputs each fallback candidate resolves its own level from
     * (agents/thinking-resolution.ts): the route's per-entry levels and the
     * session-level inputs. `thinkLevel` stays the primary's level for readers
     * that want one number; when this is present the attempt asks per model.
     */
    attemptThinking?: AttemptThinkingInputs;
    /** Route-compile drops ahead of the fallback walk, so channel turns carry the same trace as web turns. */
    priorTrace?: ReadonlyArray<TraceStep>;
    /** The chat's fast mode switch for this turn (`chatFastModeOfTurn`); each attempt asks `fastModeOfAttempt`. */
    fastMode?: boolean;
    verboseLevel?: VerboseLevel;
    reasoningLevel?: ReasoningLevel;
    elevatedLevel?: ElevatedLevel;
    execOverrides?: Pick<ExecToolDefaults, "host" | "security" | "ask" | "node">;
    bashElevated?: {
      enabled: boolean;
      allowed: boolean;
      defaultLevel: ElevatedLevel;
    };
    /** A person is in front of this turn and can answer an exec approval. */
    attended?: boolean;
    timeoutMs: number;
    blockReplyBreak: "text_end" | "message_end";
    ownerNumbers?: string[];
    clientMessageId?: string;
    /** A card press (private-repo/1p/plans/ui-cards/), carried to the user entry with the client message id. */
    uiResponse?: UiResponseStamp;
    replyToMessage?: boolean;
    inputProvenance?: InputProvenance;
    extraSystemPrompt?: string;
    enforceFinalTag?: boolean;
  };
};

export type ResolveQueueSettingsParams = {
  cfg: PlayerOneConfig;
  channel?: string;
  sessionEntry?: SessionEntry;
  inlineMode?: QueueMode;
  inlineOptions?: Partial<QueueSettings>;
};
