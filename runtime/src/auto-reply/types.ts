import type { ImageContent } from "@earendil-works/pi-ai";
import type { EmbeddedRunOrigin } from "../agents/pi-embedded-runner/runs.js";
import type { MidTurnSteerLostReason } from "../agents/steering-pending.js";
import type { MidTurnSteerRejectReason } from "../agents/steering.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { InteractiveReply } from "../interactive/payload.js";
import type { EnqueueCommandOptions } from "../process/command-queue.js";
import type { TurnUseContext } from "../sessions/turn-use-context.js";
import type { TypingController } from "./reply/typing.js";

export type BlockReplyContext = {
  abortSignal?: AbortSignal;
  timeoutMs?: number;
};

/** Context passed to onModelSelected callback with actual model used. */
export type ModelSelectedContext = {
  provider: string;
  model: string;
  thinkLevel: string | undefined;
};

export type TypingPolicy = "auto" | "user_message" | "system_event" | "internal_webchat" | "heartbeat";

export type GetReplyOptions = {
  /** Override run id for agent events (defaults to random UUID). */
  runId?: string;
  /** Abort signal for the underlying agent run. */
  abortSignal?: AbortSignal;
  /** Optional inbound images (used for webchat attachments). */
  images?: ImageContent[];
  /** Notifies when an agent run actually starts (useful for webchat command handling). */
  onAgentRunStart?: (runId: string) => void;
  /**
   * The message's session row is saved: a new chat has its session from here on, well before its run starts. Awaited
   * before the message is read further, so a line for the chat goes in here. What it answers was written on that row
   * too, and this turn's own copy takes it.
   */
  onSessionRowSaved?: () => void | Promise<Partial<SessionEntry> | void>;
  /**
   * An ACP harness turn's own writer wrote it into the transcript: its user message (keyed by `runId`), its steps and
   * its reply, masked (`commands/acp-turn-writer.ts`, through `dispatch-acp.ts`). The caller then writes neither the
   * message nor the reply itself (`chat.send`), only a final the turn did not stream (a failure's text).
   */
  onAcpTurnWritten?: () => void;
  /**
   * Fires when the session lane accepts this turn but cannot start it yet,
   * carrying how many turns sit ahead and how many are running (#481). It does
   * NOT fire for a turn that starts immediately -- a false "you are queued" is
   * the inverse defect of the silence this exists to end.
   *
   * NO CONSUMER EXISTS. The webchat surface for this was built and then removed
   * by operator decision on 2026-08-20 (round LOG + issue #481): a message
   * typed mid-turn takes the STEER path and joins the running turn, so this
   * state is practically unreachable by hand in webchat. Nothing sets this
   * today and nothing displays it -- do not assume the queue state is surfaced
   * anywhere. Kept as plumbing so a future consumer supplies a callback rather
   * than re-threading the seam.
   */
  onQueued?: EnqueueCommandOptions["onQueued"];
  /**
   * Hooks for mid-turn steering (message injected into an already-running
   * turn instead of starting a new run). `onAccepted` fires synchronously
   * when the steer is queued; `onRejected(reason)` when it must use the
   * follow-up queue instead; `onDrained` when pi injects it at the next
   * tool-call seam; `onLost(reason)` when an accepted steer's run ended before
   * the seam -- "ended" (natural end; the runner requeues the message as a
   * followup) or "aborted" (user Stop / timeout; the runner does NOT requeue).
   */
  midTurnSteer?: {
    /** Canonical ingress source captured before mutable session routing is applied. */
    origin?: EmbeddedRunOrigin;
    /** Canonical session identity from the authorized browser RPC. */
    sessionKey?: string;
    onAccepted?: () => void;
    onRejected?: (reason: MidTurnSteerRejectReason) => void;
    /**
     * The operator's message could not join the running turn and stopped it instead (T-0133da574a66): it runs as a
     * turn of its own at once, or joins the earlier message of his that the stop let start. Fires in place of
     * `onRejected`.
     */
    onInterrupted?: () => void;
    onDrained?: () => void | Promise<void>;
    onLost?: (reason: MidTurnSteerLostReason) => void | Promise<void>;
  };
  onReplyStart?: () => Promise<void> | void;
  /** Called when the typing controller cleans up (e.g., run ended with NO_REPLY). */
  onTypingCleanup?: () => void;
  onTypingController?: (typing: TypingController) => void;
  isSentry?: boolean;
  /** Policy-level typing control for run classes (user/system/internal/heartbeat). */
  typingPolicy?: TypingPolicy;
  /** Force-disable typing indicators for this run (system/internal/cross-channel routes). */
  suppressTyping?: boolean;
  /** Resolved heartbeat model override (provider/model string from merged per-agent config). */
  sentryModelOverride?: string;
  /** Controls bootstrap workspace context injection (default: full). */
  bootstrapContextMode?: "full" | "lightweight";
  /** If true, suppress tool error warning payloads for this run. */
  suppressToolErrorWarnings?: boolean;
  onPartialReply?: (payload: ReplyPayload) => Promise<void> | void;
  onReasoningStream?: (payload: ReplyPayload) => Promise<void> | void;
  /** Called when a thinking/reasoning block ends. */
  onReasoningEnd?: () => Promise<void> | void;
  /** Called when a new assistant message starts (e.g., after tool call or thinking block). */
  onAssistantMessageStart?: () => Promise<void> | void;
  onBlockReply?: (payload: ReplyPayload, context?: BlockReplyContext) => Promise<void> | void;
  onToolResult?: (payload: ReplyPayload) => Promise<void> | void;
  /**
   * Called with the turn's context for the accounts it may use, as the run reads it (`readTurnUseContextOfRun`), before
   * the run starts, so a side call the dispatch makes after the run returns (a spoken reply, T-1207) is judged by the
   * same turn rather than a second read.
   */
  onTurnUseContext?: (context: TurnUseContext) => void;
  /**
   * Set for a message only its chat's coding harness may answer (`dispatch-acp.ts`, `isHarnessOnlyTurn`). Commands that
   * need no model answer as always; where Arc's own model would start, this is called instead, nothing is replied, and
   * the dispatch gives the message to the harness.
   */
  onHandToHarness?: () => void;
  /**
   * Set for a command the operator's side sent in a chat on a coding harness. A skill it names goes to the harness as
   * the text this is given; a command with a message after it is answered with what to send instead
   * (`reply/harness-command-answer.ts`). No model of Arc's own answers either.
   */
  onHandSkillToHarness?: (text: string) => void;
  /** Set when dispatching a queued composer command so a harness refusal names what to do instead. */
  queuedComposerCommand?: boolean;
  /** Called when a tool phase starts/updates, before summary payloads are emitted. */
  onToolStart?: (payload: {
    name?: string;
    phase?: string;
    /** The call only reads (`canon/tool-call-only-reads.ts`): it changed nothing. */
    onlyReads?: boolean;
  }) => Promise<void> | void;
  /** Called when context auto-compaction starts (allows UX feedback during the pause). */
  onCompactionStart?: () => Promise<void> | void;
  /** Called when context auto-compaction completes. */
  onCompactionEnd?: () => Promise<void> | void;
  /** Called when the actual model is selected (including after fallback).
   * Use this to get model/provider/thinkLevel for responsePrefix template interpolation. */
  onModelSelected?: (ctx: ModelSelectedContext) => void;
  disableBlockStreaming?: boolean;
  /** Timeout for block reply delivery (ms). */
  blockReplyTimeoutMs?: number;
  /** If provided, only load these skills for this session (empty = no skills). */
  skillFilter?: string[];
  /** Mutable ref to track if a reply was sent (for Slack "first" threading mode). */
  hasRepliedRef?: { value: boolean };
  /** Override agent timeout in seconds (0 = no timeout). Threads through to resolveAgentTimeoutMs. */
  timeoutOverrideSeconds?: number;
};

export type ReplyPayload = {
  text?: string;
  mediaUrl?: string;
  mediaUrls?: string[];
  interactive?: InteractiveReply;
  btw?: {
    question: string;
  };
  replyToId?: string;
  replyToTag?: boolean;
  /** True when [[reply_to_current]] was present but not yet mapped to a message id. */
  replyToCurrent?: boolean;
  /** Send audio as voice message (bubble) instead of audio file. Defaults to false. */
  audioAsVoice?: boolean;
  isError?: boolean;
  /** Arc's own sentence on why a coding harness refused the message, for the person in their own dashboard chat. */
  isHarnessRefusal?: true;
  /** Marks this payload as a reasoning/thinking block. Channels that do not
   *  have a dedicated reasoning lane (e.g. WhatsApp, web) should suppress it. */
  isReasoning?: boolean;
  /** Marks this payload as a compaction status notice (start/end).
   *  Should be excluded from TTS transcript accumulation so compaction
   *  status lines are not synthesised into the spoken assistant reply. */
  isCompactionNotice?: boolean;
  /** Channel-specific payload data (per-channel envelope). */
  channelData?: Record<string, unknown>;
  /** Internal: run by the reply dispatcher, or `routeReply`, once this payload was delivered; skipped when the send fails. */
  onDelivered?: () => void | Promise<void>;
};
