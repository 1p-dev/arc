import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ThinkLevel } from "../../../auto-reply/thinking.js";
import type { SessionSystemPromptReport } from "../../../config/sessions/types.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import type { PluginHookBeforeAgentStartResult } from "../../../plugins/types.js";
import type { AbortReason } from "../../abort-reason.js";
import type { PlayerOneCompactionRequest } from "../../compaction-scheduler.js";
import type { ResolvedProviderAuth } from "../../model-auth.js";
import type { MessagingToolSend } from "../../pi-embedded-messaging.js";
import type { AuthProfilesCredentialStore, DiscoveredModelRegistry } from "../../pi-model-discovery.js";
import type { OutboundTransportError } from "../../providers/outbound-transport.js";
import type { VirtualAccountFailureTrace } from "../../providers/virtual-account-adapter.js";
import type { ToolErrorContext } from "../../tools/tool-error-context.js";
import type { NormalizedUsage } from "../../usage.js";
import type { CompactOnlySkipReason } from "./compact-only.js";
import type { CompactionCacheCallCheckpoint } from "./compaction-cache-call-seam.js";
import type { RunEmbeddedPiAgentParams } from "./params.js";
import type { AssembledPromptInput } from "./prompt-dry-run.js";

type EmbeddedRunAttemptBase = Omit<
  RunEmbeddedPiAgentParams,
  "provider" | "model" | "authProfileId" | "authProfileIdSource" | "thinkLevel" | "lane" | "enqueue"
>;

export type EmbeddedRunAttemptParams = EmbeddedRunAttemptBase & {
  /** Pluggable context engine for ingest/assemble/compact lifecycle. */
  contextEngine?: ContextEngine;
  /** Resolved model context window in tokens for assemble/compact budgeting. */
  contextTokenBudget?: number;
  /** True when the resolved context window is an estimated default rather than a known limit. */
  contextWindowEstimated?: boolean;
  /**
   * The trigger's own compaction paused this turn: in the attempt that resumes
   * it, the trigger waits for a reply measured under the threshold before it
   * can fire again.
   */
  compactionTriggerDisarmed?: boolean;
  /** Auth profile resolved for this attempt's provider/model call. */
  authProfileId?: string;
  poolId?: string;
  allowedProfileIds?: readonly string[];
  /** Credential class selected for this attempt, without account identity. */
  credentialType?: ResolvedProviderAuth["mode"];
  /** Canonical billing kind of the serving account, without account identity. */
  accountKind?: ResolvedProviderAuth["accountKind"];
  /** Source for the resolved auth profile (user-locked or automatic). */
  authProfileIdSource?: "auto" | "user";
  /** Skip pre-content same-account transient retries (e.g. when probing a cooling account). */
  skipPreContentRetry?: boolean;
  /** Another account or model can take the turn if this account reaches its limit (`canLeaveLimitedAccount`). */
  canLeaveLimitedAccount?: boolean;
  /** Called as a request is handed to the provider's transport. */
  onProviderRequest?: () => void;
  provider: string;
  modelId: string;
  model: Model<Api>;
  /**
   * The model's cost before the account-plan wrap (`applyAccountPlanCost`).
   * `model` is priced for this attempt's account; the compaction safeguard,
   * which rotates accounts on its own, prices each of its bindings from this.
   * Absent, `model.cost` is taken as the listed price.
   */
  listedModelCost?: Model<Api>["cost"];
  authStorage: AuthProfilesCredentialStore;
  modelRegistry: DiscoveredModelRegistry;
  thinkLevel: ThinkLevel;
  legacyBeforeAgentStartResult?: PluginHookBeforeAgentStartResult;
};

export type EmbeddedRunAttemptResult = {
  aborted: boolean;
  timedOut: boolean;
  abortReason?: AbortReason;
  /** True if the timeout occurred while compaction was in progress or pending. */
  timedOutDuringCompaction: boolean;
  promptError: unknown;
  sessionIdUsed: string;
  bootstrapPromptWarningSignaturesSeen?: string[];
  bootstrapPromptWarningSignature?: string;
  systemPromptReport?: SessionSystemPromptReport;
  messagesSnapshot: AgentMessage[];
  assistantTexts: string[];
  toolMetas: Array<{ toolName: string; meta?: string }>;
  lastAssistant: AssistantMessage | undefined;
  lastToolError?: {
    toolName: string;
    meta?: string;
    error?: string;
    errorContext?: ToolErrorContext;
    mutatingAction?: boolean;
    actionFingerprint?: string;
  };
  didSendViaMessagingTool: boolean;
  didSendDeterministicApprovalPrompt?: boolean;
  messagingToolSentTexts: string[];
  messagingToolSentMediaUrls: string[];
  messagingToolSentTargets: MessagingToolSend[];
  successfulCronAdds?: number;
  cloudCodeAssistFormatError: boolean;
  attemptUsage?: NormalizedUsage;
  /** Last non-zero provider call usage recorded during this attempt, preserved when the attempt ends on a synthetic zero-usage error. */
  lastCallUsage?: NormalizedUsage;
  compactionCount?: number;
  /** Player One-owned threshold or exhausted-output compaction queued at a safe seam. */
  playerOneCompactionRequest?: PlayerOneCompactionRequest;
  /** Provider dispatch paused before a subcall so Player One can compact, then resume. */
  playerOneCompactionPaused?: boolean;
  /** The summary the attempt made for that compaction itself, from the turn's own request. */
  compactionCacheCallCheckpoint?: CompactionCacheCallCheckpoint;
  /** Why a run that only compacts (`run/compact-only.ts`) made no checkpoint. */
  compactOnlySkipReason?: CompactOnlySkipReason;
  /** Conservative pre-call fit warning, confirmed only if the provider rejects the prompt. */
  preflightImpossibleFitReason?: "base_prompt_exceeds_model_window";
  /** Structured failure trace (secrets/emails stripped) recorded when a virtual account failed. */
  virtualAccountFailureTrace?: VirtualAccountFailureTrace;
  /** Typed outbound transport refusal (e.g. removed/unavailable router account) caught inside the stream wrapper. */
  outboundTransportError?: OutboundTransportError;
  /** Client tool call detected (OpenResponses hosted tools). */
  clientToolCall?: { name: string; params: Record<string, unknown> };
  /** True when sessions_yield tool was called during this attempt. */
  yieldDetected?: boolean;
  /**
   * The agent switched its own model and the turn stopped at a safe seam to
   * resume on it (`run/model-switch-seam.ts`); run.ts raises it to the walk.
   */
  modelSwitchRequest?: { provider: string; model: string; thinkLevel?: ThinkLevel };
  /** The request a `promptDryRun` attempt assembled instead of sending. */
  promptDryRun?: AssembledPromptInput;
  /** True when the attempt's pre-content stream retry wrapper already exhausted its same-account retry budget. */
  preContentRetriesExhausted?: boolean;
};
