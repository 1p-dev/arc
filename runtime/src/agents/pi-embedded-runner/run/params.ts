import type { ImageContent } from "@earendil-works/pi-ai";
import type { AnswerTarget } from "../../../auto-reply/answer-target.js";
import type { ReasoningLevel, ThinkLevel, VerboseLevel } from "../../../auto-reply/thinking.js";
import type { ReplyPayload } from "../../../auto-reply/types.js";
import type { PlayerOneConfig } from "../../../config/config.js";
import type { EnqueueCommandOptions } from "../../../process/command-queue.js";
import type { enqueueCommand } from "../../../process/command-queue.js";
import type { VerifiedInboundFileReadGrant } from "../../../sessions/inbound-read-grants.js";
import type { InputProvenance } from "../../../sessions/input-provenance.js";
import type { MessageOrigin } from "../../../sessions/message-origin.js";
import type { InboundSystemEntry, InputSystemEntry } from "../../../sessions/system-entry.js";
import type { TeamChatRunContext } from "../../../sessions/team-chat.js";
import type { ScheduledJobMakers } from "../../../sessions/turn-scheduled-jobs.js";
import type { UiResponseStamp } from "../../../ui-cards/stamp.js";
import type { ExecElevatedDefaults, ExecToolDefaults } from "../../bash-tools.js";
import type { AgentStreamParams } from "../../command/types.js";
import type { ModelFallbackTransition } from "../../model-fallback.js";
import type { RouteNamedAccount } from "../../model-fallback.types.js";
import type { BlockReplyPayload } from "../../pi-embedded-payloads.js";
import type { BlockReplyChunking, ToolResultFormat } from "../../pi-embedded-subscribe.js";
import type { SessionOwnerAuthoritySource } from "../../session-owner-authority.js";
import type { SkillSnapshot } from "../../skills.js";
import type { EmbeddedRunOrigin, EmbeddedRunSteeringClosure } from "../runs.js";
import type { CompactOnlyRunRequest } from "./compact-only.js";

// Simplified tool definition for client-provided tools (OpenResponses hosted tools)
export type ClientToolDefinition = {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
};

export type RunEmbeddedPiAgentParams = {
  sessionId: string;
  sessionKey?: string;
  agentId?: string;
  messageChannel?: string;
  messageProvider?: string;
  agentAccountId?: string;
  /** Canonical ingress source used only for mid-turn steering isolation. */
  origin?: EmbeddedRunOrigin;
  /** What initiated this agent run, for example "user", "heartbeat", or "cron". */
  trigger?: string;
  /** Delivery target (e.g. telegram:group:123:topic:456) for topic/thread routing. */
  messageTo?: string;
  /** Where a scheduled job's answer is delivered, when it is; empty when that can't be told. No tool policy reads it. */
  answerTarget?: AnswerTarget;
  /** Thread/topic identifier for routing replies to the originating thread. */
  messageThreadId?: string | number;
  /** Group id for channel-level tool policy resolution. */
  groupId?: string | null;
  /** Group channel label (e.g. #general) for channel-level tool policy resolution. */
  groupChannel?: string | null;
  /** Group space label (e.g. guild/team id) for channel-level tool policy resolution. */
  groupSpace?: string | null;
  /** Parent session key for subagent policy inheritance. */
  spawnedBy?: string | null;
  senderId?: string | null;
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
  /** Whether the sender is an owner (required for owner-only tools). */
  senderIsOwner?: boolean;
  /**
   * A phone call's turn (the telephony routing scope): `senderIsOwner` is the
   * phone line's verdict on the caller. Such turns reach the runtime as
   * `webchat`, so the operator-device rule reads this instead of the channel.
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
  /** What the primary operator typed on their own dashboard connection to start this turn; the `agent` door alone sets it. */
  operatorTypedText?: string;
  /**
   * Close this run to mid-turn messages (`runs.ts` `closedToSteering`): what
   * arrives in the chat meanwhile waits and takes a turn of its own after it.
   * An `owner-turn` run is closed whatever this says.
   */
  closedToSteering?: EmbeddedRunSteeringClosure;
  /**
   * True when this attempt is a non-primary candidate of the model-fallback
   * chain. Hook-supplied provider/model overrides (before_model_resolve) are
   * NOT applied on fallback retries -- re-applying them would clamp every
   * candidate to the same overriding model and defeat fallback entirely.
   */
  isFallbackRetry?: boolean;
  /** With `isFallbackRetry`: the turn is tried again from the start on its own model, after a passing fault. */
  retriesOwnModel?: true;
  /**
   * True when this attempt is the operator's own `<router>/<model>` pick that
   * no synced account serves (`ModelFallbackRunOptions.operatorPickedModel`):
   * the account order admits the plain router connection. Never set on
   * automatic routes, fallbacks, or Auto's or an agent's pin.
   */
  operatorPickedModel?: boolean;
  /**
   * Continue the already-persisted user turn through the core Agent loop instead
   * of appending another user message. Used when a provider fails after
   * session.prompt() has recorded the original turn.
   */
  resumeFailedTurn?: boolean;
  /**
   * The caller's walk has models behind this one, so a failure goes back to it. Unset, the run knows only the fallbacks
   * its session key's route has, which leaves out a scheduled job's own and those of a rule for a channel.
   */
  callerHasFallbacks?: boolean;
  /**
   * A routing rule chose the model, so `callerHasFallbacks` says all there is behind it. A failure goes back to the
   * caller's walk also when that is nothing, since the walk names the rule. A router's rest is waited out before that.
   */
  callerNamesRule?: boolean;
  /**
   * The caller's walk still has a model queued behind this one, so a failure goes back to it. Unlike
   * `callerHasFallbacks`, which speaks of the whole chain, it is unset on the last model and for a caller with no walk.
   */
  callerHasNextCandidate?: boolean;
  /**
   * The run is for this account alone (`auth-profiles/held-account.ts`): a hook doesn't change its model, the chat's
   * account doesn't take over after a wait, and with the account gone it ends instead of finding another sign-in.
   * Goes with `allowedProfileIds` naming the same account. The message it answers waits in the transcript, and its caller
   * has made sure that no earlier try did anything for it.
   */
  onlyAccountId?: string;
  /**
   * The caller runs this inside the model-fallback walk, which takes a
   * `ModelSwitchRequest`: an agent's own model switch then moves the running
   * turn onto the new model (`run/model-switch-seam.ts`). Unset, the switch
   * applies from the next run, as it did before.
   */
  acceptsModelSwitch?: boolean;
  /**
   * Fires once when this run's actionable input is durably present in Pi's
   * SessionManager. Model fallback and in-run auth rotation use this explicit
   * boundary to decide whether to continue or submit the original input.
   */
  onTurnPersisted?: () => void;
  /**
   * Pure authority check run after the session/global lanes and transcript
   * write lock are acquired, immediately before transcript repair/open.
   */
  beforeSessionAccess?: () => void | Promise<void>;
  /** Fresh projected prompt occupancy, updated at both compaction monitor seams. */
  /** Authoritative prompt usage reported by a completed provider call.
   * `measuredOn` names the model whose tokenizer produced the count (#503);
   * the attempt-level invoker omits it and the runner wraps in the model. */
  onProviderPromptTokens?: (promptTokens: number, measuredOn?: { provider: string; model: string }) => void;
  /** Requested model replaced before dispatch; recorded without marking this attempt as a retry. */
  preDispatchFallbackTransition?: ModelFallbackTransition;
  /** Typed model transition appended before a fallback candidate starts. */
  fallbackTransition?: ModelFallbackTransition;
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
  /** Require explicit message tool targets (no implicit last-route sends). */
  requireExplicitMessageTarget?: boolean;
  /** If true, omit the message tool from the tool list. */
  disableMessageTool?: boolean;
  /** Allow runtime plugins for this run to late-bind the gateway subagent. */
  allowGatewaySubagentBinding?: boolean;
  sessionFile: string;
  workspaceDir: string;
  agentDir?: string;
  config?: PlayerOneConfig;
  skillsSnapshot?: SkillSnapshot;
  prompt: string;
  /** Typed internal turn input; `prompt` remains a non-visible run description. */
  inputSystemEntry?: InputSystemEntry;
  /** Prepared typed entries appended in order before one model continuation. */
  inputSystemEntries?: InputSystemEntry[];
  /** Persist the assistant result while suppressing user-facing events and payloads. */
  suppressAssistantDisplay?: boolean;
  /** Suppress lifecycle start/end/error events for an internal pre-turn inside a parent run. */
  suppressLifecycleEvents?: boolean;
  /**
   * Internal pre-compaction check hook: intercepts `oc_subagents(action="compact")`
   * during a `pre-compaction-check` turn and captures the confirmed pin ids
   * without scheduling a competing in-turn compaction.
   */
  onPreCompactionConfirmed?: (confirmedPins: readonly string[]) => void;
  /** Fires once this run acquires its lanes and turn slot (and was not withdrawn while queued). */
  onRunStarted?: () => void;
  /** Browser-generated identity attached only to the persisted user-message copy. */
  clientMessageId?: string;
  /**
   * The id this run minted as its turn started (`run.ts`), never a caller's: written on the session row's
   * `lastTurnStart` and stamped on every user-role message the run persists (`sessions/turn-start-transcript.ts`).
   */
  turnStartId?: string;
  /** A card press, attached only to the persisted user-message copy (private-repo/1p/plans/ui-cards/). */
  uiResponse?: UiResponseStamp;
  /** Provider-native Reply marker attached only to the persisted user-message copy. */
  replyToMessage?: boolean;
  /**
   * System-provided request context injected as a HIDDEN custom_message
   * immediately before the turn. The model reads it this turn and on replay,
   * while the transcript shows only the clean turn.
   */
  inboundSystemContext?: string;
  /**
   * Typed model-only entries about this turn's input (`inbound-media`), written
   * through the live session immediately before the turn, after the request
   * context. The note they carry is also where this turn's channel pictures
   * are found for a vision model, as it was when it rode the prompt.
   */
  inboundSystemEntries?: InboundSystemEntry[];
  /**
   * Exact door-verified attachment paths for the current turn (e.g. web uploads
   * validated by `chat.send`) that an outside turn may open with `read`. Never
   * populated from untrusted message text.
   */
  inboundAttachmentPaths?: readonly string[];
  /**
   * Re-verified workspace file grants for the current turn (e.g. Inbox replies
   * delivered through the session-input queue) that an outside turn may open
   * with `read` or `workspace_read_file`, for this turn only.
   */
  inboundReadGrants?: readonly VerifiedInboundFileReadGrant[];
  images?: ImageContent[];
  /** Optional client-provided tools (OpenResponses hosted tools). */
  clientTools?: ClientToolDefinition[];
  /** Disable built-in tools for this run (LLM-only mode). */
  disableTools?: boolean;
  provider?: string;
  model?: string;
  authProfileId?: string;
  authProfileIdSource?: "auto" | "user";
  /**
   * Hard payer-affinity profile allowlist (from `@profileId` chain entries or migrated
   * router pins). Restricts selection and in-run rotation strictly to these profiles so
   * dispatch never widens onto a direct or other-router account.
   */
  allowedProfileIds?: readonly string[];
  /** `allowedProfileIds` is in the order to ask them (`routing/route-accounts.ts`), not only who may be asked. */
  allowedInOrder?: boolean;
  /**
   * The account the turn's rule, pool or default names for this model. When it is removed in Arc by the time the run
   * picks an account, only the chat's own account, first in `allowedProfileIds`, may answer; without one the run stops.
   */
  routeAccount?: RouteNamedAccount;
  /**
   * The account a person picked for the chat, whatever account `authProfileId` gives the run. When its extension is gone
   * or can't be checked by the time the run picks an account, the run stops: no other account pays.
   */
  pickedAccountId?: string;
  /**
   * The run names its own model: it moves to another account at a limit as any run does, and the chat keeps the account
   * saved on its row.
   */
  keepSessionAccount?: true;
  /**
   * Active account pool ID (D-1203). When set to a non-default or unreadable pool,
   * acts as a hard payer fence restricting account selection, rotation, and key resolution
   * strictly to accounts in that pool (intersected with `allowedProfileIds` if both are set).
   */
  poolId?: string;
  /**
   * The chat's account pools could not be read, and `poolId` only stands in for them. The turn itself may go on, on an
   * account that needs no sign-in; every side call it makes is refused a stored account (`payingPoolIdOf`).
   */
  poolStoreUnavailableFenced?: true;
  /**
   * Explicit provider/account-health probe. Provider failures always surface
   * as FailoverError to the direct probe caller. When a profile is selected it
   * may be tried through an existing cooldown, but sibling-account rotation is
   * disabled. Internal diagnostic surface only; ordinary user/session pins
   * remain preferences.
   */
  authProfileProbe?: boolean;
  thinkLevel?: ThinkLevel;
  fastMode?: boolean;
  /** The chat's own fast mode switch is on and this is the chat's model (`run/chat-fast-mode.ts`). */
  chatFastMode?: true;
  verboseLevel?: VerboseLevel;
  reasoningLevel?: ReasoningLevel;
  toolResultFormat?: ToolResultFormat;
  /** If true, suppress tool error warning payloads for this run (including mutating tools). */
  suppressToolErrorWarnings?: boolean;
  /** Bootstrap context mode for workspace file injection. */
  bootstrapContextMode?: "full" | "lightweight";
  /** Run kind hint for context mode behavior. */
  bootstrapContextRunKind?: "default" | "heartbeat" | "cron";
  /** Seen bootstrap truncation warning signatures for this session (once mode dedupe). */
  bootstrapPromptWarningSignaturesSeen?: string[];
  /** Last shown bootstrap truncation warning signature for this session. */
  bootstrapPromptWarningSignature?: string;
  execOverrides?: Pick<ExecToolDefaults, "host" | "security" | "ask" | "node">;
  bashElevated?: ExecElevatedDefaults;
  /**
   * This run has somebody in front of it who can answer an exec approval. Set
   * by the chat reply path and by nothing else: a scheduled run, a spawned
   * subagent, a job worker, an agent-RPC / CLI / HTTP turn, a voice call and
   * the session-memory hook all leave it absent, and exec then refuses a gated
   * command by name rather than raising a card that expires unanswered.
   */
  attended?: boolean;
  timeoutMs: number;
  runId: string;
  abortSignal?: AbortSignal;
  /** See AgentCommandOpts.discardAbortedTurnWithoutReply. */
  discardAbortedTurnWithoutReply?: boolean;
  /** Let the caller emit the terminal timeout only after profile/model fallback is exhausted. */
  deferAttemptTimeoutLifecycle?: boolean;
  shouldEmitToolResult?: () => boolean;
  shouldEmitToolOutput?: () => boolean;
  onPartialReply?: (payload: { text?: string; mediaUrls?: string[] }) => void | Promise<void>;
  onAssistantMessageStart?: () => void | Promise<void>;
  onBlockReply?: (payload: BlockReplyPayload) => void | Promise<void>;
  onBlockReplyFlush?: () => void | Promise<void>;
  blockReplyBreak?: "text_end" | "message_end";
  blockReplyChunking?: BlockReplyChunking;
  onReasoningStream?: (payload: { text?: string; mediaUrls?: string[] }) => void | Promise<void>;
  onReasoningEnd?: () => void | Promise<void>;
  onToolResult?: (payload: ReplyPayload) => void | Promise<void>;
  onAgentEvent?: (evt: { stream: string; data: Record<string, unknown> }) => void;
  /** Fires at session-lane enqueue when this turn must wait for running work
   *  (#481). Threaded end to end but UNSET by every caller: there is no UI
   *  consumer, by operator decision on 2026-08-20. */
  onQueued?: EnqueueCommandOptions["onQueued"];
  /** Opt-in withdrawal: aborting this signal while the turn is still QUEUED on
   *  the session lane removes it and rejects with CommandLaneWithdrawnError.
   *  A turn already withdrawn when it gets past the global lane and its turn
   *  slot is refused with the same error before it starts.
   *  Deliberately NOT defaulted to abortSignal -- that would change abort
   *  behaviour for every run type. A consumer arms it for its own runs and
   *  handles that error itself. */
  withdrawSignal?: EnqueueCommandOptions["signal"];
  lane?: string;
  enqueue?: typeof enqueueCommand;
  extraSystemPrompt?: string;
  inputProvenance?: InputProvenance;
  /**
   * Where the message that starts this turn came from, for a turn whose
   * message has no provenance to carry it: a webhook's or a scheduled job's
   * run, and any other the run itself records it on from the origin it reads.
   * A message with provenance carries its origin there (`sessions/message-origin.ts`).
   */
  messageOrigin?: MessageOrigin;
  /**
   * Producer-stamped webhook endpoint ID (`whk_...`) or `hooks.mappings` ID for
   * a hook ingress run (T-1210). Never read from request payloads.
   */
  hookSourceId?: string;
  /**
   * The scheduled jobs whose run this is, by id: the job itself, then the jobs
   * the turn that made it descends from (`parentJobs`). Set by the scheduler's
   * run and never by a hook's: the turn carries them, and so does every message
   * it sends (`sessions/turn-scheduled-jobs.ts`).
   */
  scheduledJobs?: string[];
  /** And by id, the maker the scheduler stamped on each as the job fired (`cron/scheduled-lineage.ts`). */
  scheduledJobMakers?: ScheduledJobMakers;
  /** Owner authority withheld for this run (e.g. scheduled job set from a harness-notice turn). */
  ownerAuthorityWithheld?: boolean;
  teamChat?: TeamChatRunContext;
  streamParams?: AgentStreamParams;
  ownerNumbers?: string[];
  enforceFinalTag?: boolean;
  /**
   * Allow a single run attempt even when all auth profiles are in cooldown,
   * but only for inferred transient cooldowns like `rate_limit` or `overloaded`.
   *
   * This is used by model fallback when trying sibling models on providers
   * where transient service pressure is often model-scoped.
   */
  allowTransientCooldownProbe?: boolean;
  /** `ModelFallbackRunOptions.onModelRefusal`: throw a refusal of this model with no fallback configured too. */
  onModelRefusal?: "leave" | "leave-after-accounts";
  /**
   * Assemble the turn and stop before the provider request (`run/prompt-dry-run.ts`):
   * the result carries the request as `promptDryRun`, no model is called, no
   * llm_input/llm_output/agent_end hook fires and no auth bookkeeping runs. The
   * caller owns `sessionFile` and removes it (`prompt-config.assemble`).
   */
  promptDryRun?: boolean;
  /**
   * A run that only compacts (`run/compact-only.ts`): it builds the request
   * this session's next turn would send, makes the compaction call in place of
   * the model call, stores the summary and ends. `prompt` is ignored, nothing
   * is written for an input and nothing is delivered; the result carries
   * `compactOnly`. Started by the compaction service
   * (`agents/compaction-request.ts`), never by a turn.
   */
  compactOnly?: CompactOnlyRunRequest;
};
