import type { VoiceCallConfig } from "../config.js";
import type { VoiceCallProvider } from "../providers/base.js";
import type { AccountPoolRefusal, CallId, CallRecord } from "../types.js";

export type TranscriptWaiter = {
  resolve: (text: string) => void;
  reject: (err: Error) => void;
  timeout: NodeJS.Timeout;
  turnToken?: string;
};

export type CallManagerRuntimeState = {
  activeCalls: Map<CallId, CallRecord>;
  providerCallIdMap: Map<string, CallId>;
  processedEventIds: Set<string>;
  /** Provider call IDs we already sent a reject hangup for; avoids duplicate hangup calls. */
  rejectedProviderCallIds: Set<string>;
};

export type CallManagerRuntimeDeps = {
  provider: VoiceCallProvider | null;
  config: VoiceCallConfig;
  storePath: string;
  webhookUrl: string | null;
};

export type CallManagerTransientState = {
  activeTurnCalls: Set<CallId>;
  transcriptWaiters: Map<CallId, TranscriptWaiter>;
  maxDurationTimers: Map<CallId, NodeJS.Timeout>;
  initialMessageInFlight: Set<CallId>;
};

export type CallManagerHooks = {
  /** Optional runtime hook invoked after an event transitions a call into answered state. */
  onCallAnswered?: (call: CallRecord) => void;
  /**
   * Why a call may not start now because no voice account may serve callers (T-1207): the line, its pool and the reason,
   * which core has told the operator; undefined when it may. A caller's turn is outside whatever number calls, so no
   * number is let past it. `from` is the number the call comes from, whose chat's project may decide the pool.
   */
  voiceRefusal?: (from: string | undefined) => AccountPoolRefusal | undefined;
  /**
   * Why the line's account pool can't hold a conversation now, asked before an outbound one is dialled; core has told
   * the operator. The call is then not placed, and the agent that asked for it is told why.
   */
  conversationRefusal?: (from: string | undefined) => Promise<AccountPoolRefusal | undefined>;
};

export type CallManagerContext = CallManagerRuntimeState &
  CallManagerRuntimeDeps &
  CallManagerTransientState &
  CallManagerHooks;
