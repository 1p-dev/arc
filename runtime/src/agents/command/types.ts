import type { HeldAccount } from "../../agents/auth-profiles/held-account.js";
import type { AgentInternalEvent } from "../../agents/internal-events.js";
import type { ClientToolDefinition } from "../../agents/pi-embedded-runner/run/params.js";
import type { SessionOwnerAuthoritySource } from "../../agents/session-owner-authority.js";
import type { SpawnedRunMetadata } from "../../agents/spawned-context.js";
import type { ChannelOutboundTargetMode } from "../../channels/plugins/types.js";
import type { EnqueueCommandOptions } from "../../process/command-queue.js";
import type { VerifiedInboundFileReadGrant } from "../../sessions/inbound-read-grants.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { InputSystemEntry } from "../../sessions/system-entry.js";
import type { TeamChatRunContext } from "../../sessions/team-chat.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import type { UiResponseStamp } from "../../ui-cards/stamp.js";

/** Image content block for Claude API multimodal messages. */
export type ImageContent = {
  type: "image";
  data: string;
  mimeType: string;
};

export type AgentStreamParams = {
  /** Provider stream params override (best-effort). */
  temperature?: number;
  maxTokens?: number;
  /** Provider fast-mode override (best-effort). */
  fastMode?: boolean;
};

export type AgentRunContext = {
  messageChannel?: string;
  accountId?: string;
  /**
   * Canonical ingress identity for the turn. This stays separate from mutable
   * outbound delivery fields so mid-turn steering can guard the actual source.
   */
  turnSource?: {
    provider?: string;
    accountId?: string;
    to?: string;
    threadId?: string | number;
  };
  groupId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  currentChannelId?: string;
  currentThreadTs?: string;
  replyToMode?: "off" | "first" | "all";
  hasRepliedRef?: { value: boolean };
  /**
   * Model Router context for this run (src/agents/routing/). Entry points set
   * what they know (openai-http: surface; voice: voiceMode + surface; job/flow
   * spawns: taskKind/jobId/flowId); agentId/session/channel are filled in by
   * the agent command itself. Subagent spawns inherit the parent's values
   * unless they pin their own.
   */
  routing?: {
    surface?: string;
    voiceMode?: boolean;
    taskKind?: string;
    jobId?: string;
    flowId?: string;
    /** Caller-declared run scope (e.g. "auto-title"); wins over the
     *  session-key-derived scope. */
    scope?: string;
    /** The calling chat's account, for a run by need (agents/model-picks.ts). */
    account?: { provider: string; profileId?: string; model?: string };
    /**
     * The project this run is routed as, in place of the session's own filing.
     * Set only in process, by an ingress that has decided it for a caller it
     * trusts (a Fold call for a Memory Space, gateway/fold-project-routing.ts);
     * never read from a wire request.
     */
    projectId?: string;
  };
};

export type AgentCommandOpts = {
  message: string;
  /**
   * Called with the turn's context for the accounts it may use, as the run reads it, so a side call the caller makes
   * with the reply after the run returns (a Discord voice channel speaking it, T-1207) is judged by the same turn.
   */
  onTurnUseContext?: (context: TurnUseContext) => void;
  /** Optional image attachments for multimodal messages. */
  images?: ImageContent[];
  /** Optional client-provided tools (OpenResponses hosted tools). */
  clientTools?: ClientToolDefinition[];
  /** Agent id override (must exist in config). */
  agentId?: string;
  /** Per-run provider override. */
  provider?: string;
  /** Per-run model override. */
  model?: string;
  to?: string;
  sessionId?: string;
  sessionKey?: string;
  thinking?: string;
  thinkingOnce?: string;
  verbose?: string;
  json?: boolean;
  /**
   * Print the reply to the runtime's log: the CLI's `agent` command, which asked to see it, is the only
   * caller that sets this. A gateway's stdout is the tenant log, so ingress never prints (see delivery.ts).
   */
  printReply?: boolean;
  /**
   * The turn is the operator's own live voice call, so a pool that stops it is explained in full. Set by the gateway from
   * its own record of the call and of the request, never from a request's fields.
   */
  callerReadsPoolRefusal?: boolean;
  timeout?: string;
  deliver?: boolean;
  /** Override delivery target (separate from session routing). */
  replyTo?: string;
  /** Override delivery channel (separate from session routing). */
  replyChannel?: string;
  /** Override delivery account id (separate from session routing). */
  replyAccountId?: string;
  /** Override delivery thread/topic id (separate from session routing). */
  threadId?: string | number;
  /** Message channel context (webchat|voicewake|whatsapp|...). */
  messageChannel?: string;
  channel?: string; // delivery channel (whatsapp|telegram|...)
  /** Account ID for multi-account channel routing (e.g., WhatsApp account). */
  accountId?: string;
  /** Context for embedded run routing (channel/account/thread). */
  runContext?: AgentRunContext;
  /** Whether this caller is authorized for owner-only tools (defaults true for local CLI calls). */
  senderIsOwner?: boolean;
  /**
   * Which arm of the owner-authority resolver made this an owner turn. Omit it
   * only when `senderIsOwner` is the caller's own verdict on its connection: the
   * finished run then marks the session as the owner's, as `connection` does
   * (`updateSessionStoreAfterAgentRun`).
   */
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  /** True strictly when this exact turn was started by the primary operator's own user message. */
  primaryOperatorTurn?: boolean;
  /** What the primary operator typed on their own dashboard connection to start this turn; the `agent` door alone sets it. */
  operatorTypedText?: string;
  /**
   * In-process only. Answer the message that already waits at the end of the transcript, on one account and no other:
   * nothing is written for it again, no other account or model is tried, and the chat's row keeps its own choice
   * (`gateway/answer-failed/`). The caller has made sure that no earlier try did anything for it. Goes with a `provider` and a `model@account` that name the same account.
   */
  storedTurn?: {
    onlyAccount: HeldAccount;
    /** Throws when the message no longer waits. Asked in the session's lane, before the transcript is read. */
    stillWaits: () => Promise<void>;
    /** The same before a summary that is made ahead of the turn, which `stillWaits` then takes as this turn's own. */
    beforeSummary: () => Promise<void>;
    /** True while no request of the turn can have left. */
    nothingLeft: () => boolean;
  };
  /** Whether this caller is authorized to use provider/model per-run overrides. */
  allowModelOverride?: boolean;
  /** Whether an authorized per-run override may select any runtime-catalogue model. */
  allowCatalogModelOverride?: boolean;
  /** In-process HTTP bridge authority for the reserved passthrough principal. */
  allowPassthroughSession?: boolean;
  /** In-process durable `session-input` queue dispatch marker. */
  sessionInputDispatch?: true;
  /** In-process only. Opt in to stopping a CLI turn on a newer operator message; defaults to false. */
  allowCliOperatorStop?: boolean;
  /** Group/spawn metadata for subagent policy inheritance and routing context. */
  groupId?: SpawnedRunMetadata["groupId"];
  groupChannel?: SpawnedRunMetadata["groupChannel"];
  groupSpace?: SpawnedRunMetadata["groupSpace"];
  spawnedBy?: SpawnedRunMetadata["spawnedBy"];
  deliveryTargetMode?: ChannelOutboundTargetMode;
  bestEffortDeliver?: boolean;
  /** The caller reads the reply aloud in the channel its message came from: a notice for the chat waits for the chat's next written reply. */
  replyIsSpoken?: boolean;
  abortSignal?: AbortSignal;
  /**
   * In-process only. Aborting while this queued turn waits before starting withdraws it from the lane
   * (`CommandLaneWithdrawnError`) so the input queue takes its message back (`given-back-turn.ts`).
   */
  withdrawSignal?: AbortSignal;
  /** In-process only. Fires synchronously the moment the turn commits to running, past every withdrawal point. */
  onTurnStarted?: () => void;
  /**
   * When the run is aborted before it produced any reply text, remove the
   * turn's own transcript artefacts (its typed input entry and the empty
   * aborted assistant message) instead of leaving them. A telephony provider
   * cancels a turn at every pause while the caller is still speaking, so an
   * ordinary call would otherwise litter the chat with abandoned partial
   * utterances; a turn that had already spoken keeps its partial reply.
   */
  discardAbortedTurnWithoutReply?: boolean;
  /** Fires at session-lane enqueue when the turn must wait for running work (#481). */
  onQueued?: EnqueueCommandOptions["onQueued"];
  lane?: string;
  runId?: string;
  extraSystemPrompt?: string;
  internalEvents?: AgentInternalEvent[];
  /** Use a canonical typed system entry as this run's actual turn input. */
  inputSystemEntry?: InputSystemEntry;
  /** Append a prepared batch of typed entries, then continue the agent exactly once. */
  inputSystemEntries?: InputSystemEntry[];
  /** Keep the assistant result in model history but hide it from user surfaces. */
  suppressAssistantDisplay?: boolean;
  /** Browser-generated identity persisted as per-message metadata, never message text. */
  clientMessageId?: string;
  /**
   * When this turn's message was queued, for a turn the durable input queue delivers: on a coding harness it cuts
   * only a running turn that started before then, and waits behind a newer one (`AcpRunTurnInput.queuedAt`).
   */
  queuedAt?: number;
  /** A card press, persisted as per-message metadata beside it (private-repo/1p/plans/ui-cards/, seam S5). */
  uiResponse?: UiResponseStamp;
  /** True when the inbound user turn used the provider's native Reply action. */
  replyToMessage?: boolean;
  inputProvenance?: InputProvenance;
  teamChat?: TeamChatRunContext;
  /**
   * Parse inline slash directives (e.g. "/model x") out of the message text.
   * Defaults to true (operator chat). API ingress (openai-compat) MUST set
   * false: its payloads are machine-built and may EMBED directive-shaped
   * text -- a document chunk containing "/model switch" would set a session
   * model override of "switch" and dispatch as anthropic/switch. The `agent`
   * method sets false for every turn whose text is somebody else's words: a
   * `remote_peer` turn or an app's turn on /v1 (`inputProvenanceAllowsCommands`).
   */
  parseInlineDirectives?: boolean;
  /** Per-call stream param overrides (best-effort). */
  streamParams?: AgentStreamParams;
  /** Explicit workspace directory override (for subagents to inherit parent workspace). */
  workspaceDir?: SpawnedRunMetadata["workspaceDir"];
  /** In-process only. Opaque coordinator authority for the reserved Engram agent. */
  engramAdmission?: object;
  /** In-process only. Re-verified workspace files this one turn may open on an outside turn. */
  inboundReadGrants?: readonly VerifiedInboundFileReadGrant[];
  /** In-process only. Runtime-authored Inbox entry context and missing/unavailable attachment lines for a coding app. */
  harnessReplyNote?: string;
  /** In-process only. Select the gateway-pinned plugin registry for this run. */
  allowGatewaySubagentBinding?: boolean;
};

export type AgentCommandIngressOpts = Omit<AgentCommandOpts, "senderIsOwner" | "allowModelOverride" | "printReply"> & {
  /** Ingress callsites must always pass explicit owner-tool authorization state. */
  senderIsOwner: boolean;
  /** Ingress callsites must always pass explicit model-override authorization state. */
  allowModelOverride: boolean;
};
