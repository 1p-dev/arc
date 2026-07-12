/**
 * Two-tier chat synchronisation hook.
 *
 * Tier 1 -- WebSocket streaming: a persistent, session-scoped subscription to
 *   `agent` events gives real-time text, tool status, and lifecycle updates.
 *   The subscription filters by `sessionKey` (not `runId`) so that follow-up
 *   runs from the gateway are picked up immediately without waiting for a poll.
 *
 * Tier 2 -- Periodic re-fetch: polls `chat.history` every N seconds to catch
 *   messages added by other agents or sessions.
 *
 * Together these give live updates to any open chat window.
 *
 * Text animation: the gateway throttles streaming events to ~150ms intervals.
 * To avoid visible text "jumps", new characters are revealed progressively
 * using requestAnimationFrame between gateway events.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import type { GatewayClient } from "@/gateway/client";
import type { RawChatMessage, ChatContentBlock } from "@/lib/message-converter";
import { mapRawChatMessages } from "@/lib/message-converter";
import type { TransformAssistantText } from "@/components/assistant-ui/AgentRuntimeProvider";
import { OC_COMPACTING_SENTINEL } from "@/components/chat/CompactionRunningIndicator";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { classifyLLMError } from "@/lib/llm-error-classifier";
import {
  buildSignedWorkspaceFileUrl,
  extractAttachmentManifest,
  type ChatAttachmentRef,
} from "@/lib/chat-attachment-store";
import { chatDebug } from "@/lib/chat-debug";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface AgentEventPayload {
  runId: string;
  stream: string;
  seq?: number;
  sessionKey?: string;
  data?: {
    text?: string;
    delta?: string;
    phase?: string;
    error?: unknown;
    /** Tool result/end frames carry `isError` (boolean); the gateway never
     *  emits `error` on these, so the tool-completion handler reads this. */
    isError?: boolean;
    name?: string;
    toolCallId?: string;
    args?: Record<string, unknown>;
    result?: unknown;
    partialResult?: unknown;
    /** Validated descriptors retained by the gateway when ordinary tool
     *  result details are hidden at non-full verbosity. */
    teamChatMessages?: unknown[];
    /** Lifecycle `error` frames: attempt-level failover error while the
     *  gateway's model-fallback loop retries under the same runId -- not the
     *  run's outcome. */
    fallbackPending?: boolean;
    /** Lifecycle `fallback` frames: the model that actually answered, and
     *  whether it was sticky-promoted to the session selection. */
    promoted?: boolean;
    activeProvider?: string;
    activeModel?: string;
    selectedProvider?: string;
    selectedModel?: string;
    reasonSummary?: string;
  };
}

interface ActiveTool {
  toolCallId: string;
  toolName: string;
  args?: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
  done: boolean;
}

export interface ToolEventInfo {
  toolName: string;
  toolCallId: string;
  args?: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
}

export interface RunCompleteInfo {
  sessionKey: string;
  runId: string;
  messages: RawChatMessage[];
  success: boolean;
  /** When success is false, the error text from the lifecycle event (if available). */
  error?: string;
}

export interface UseChatSyncOptions {
  /** Seed messages from SessionContext to avoid a redundant first fetch. */
  initialMessages?: RawChatMessage[];
  /** Polling interval in ms. Default 8000. */
  pollIntervalMs?: number;
  /** Agent ID for the gateway request. */
  agentId?: string;
  /** Currently selected/effective model. Snapshotted at send time so error messages can name the model the run was using. */
  currentModel?: string | null;
  /** Optional streaming text transform (e.g. strip artifact blocks). May have side effects -- only called from event handlers, never during render. */
  transformAssistantText?: TransformAssistantText;
  /** Pure text-only transform for server history messages. Called inside useMemo (render phase) so it MUST NOT trigger state updates. Falls back to transformAssistantText when not provided. */
  stripAssistantText?: (text: string) => string;
  /** Fires when a tool call completes (phase=end/result). */
  onToolComplete?: (info: ToolEventInfo) => void;
  /** Fires when a run completes (lifecycle:end). */
  onRunComplete?: (info: RunCompleteInfo) => void;
}

export interface RpcAttachment {
  mimeType: string;
  content?: string;  // base64 when forwarded to the gateway
  fileName?: string;
  workspaceId?: string;
  path?: string;
  size?: number;
  url?: string;
}

interface PendingSend {
  id: string;
  /** ORIGIN session key -- the chat this message was composed in. Every flush
   *  path must send to THIS key (or re-home the item to its origin's stored
   *  queue), never to the currently-active session: reading the live session
   *  key at flush time let a message queued in a not-ready chat be delivered
   *  into whatever chat the user switched to (#119). */
  sessionKey: string;
  text: string;
  extraSystemPrompt?: string;
  attachments?: RpcAttachment[];
  displayText?: string;
  suppressPreview?: boolean;
  /** Session-mode overrides (model / thinkingLevel / fastMode / ...) forwarded
   *  to the `agent` RPC so a brand-new session is born in the chosen mode -- no
   *  /model command turn, no second round-trip. Open key/value bag; validated
   *  gateway-side. Only set on the first message of a new chat. */
  sessionOverrides?: Record<string, unknown>;
  preview?: RawChatMessage;
  /** "delivering" = steered into the RUNNING turn via chat.send; the row is
   *  server-owned and clears on the gateway's "steered" chat event (or at run
   *  end). Absent/undefined = waiting in the local queue. */
  status?: "delivering";
}

export interface QueuedChatMessagePreview {
  id: string;
  preview: RawChatMessage;
  /** "delivering" = steered into the running turn, awaiting the drain seam. */
  status?: "delivering";
}

interface StoredPendingSend {
  id: string;
  /** Origin session key. Optional for payloads stored before the field existed;
   *  those deserialize with the storage key they were read from, which IS their
   *  origin (the queue store is per-session). */
  sessionKey?: string;
  text: string;
  extraSystemPrompt?: string;
  attachments?: RpcAttachment[];
  displayText?: string;
  suppressPreview?: boolean;
  sessionOverrides?: Record<string, unknown>;
}

export interface SendMessageOptions {
  suppressPreview?: boolean;
  /** Session-mode overrides forwarded to the `agent` RPC (see PendingSend). */
  sessionOverrides?: Record<string, unknown>;
}

interface StoredQueueState {
  version: 1;
  paused: boolean;
  pending: StoredPendingSend[];
  editingId?: string | null;
}

export interface UseChatSyncResult {
  messages: RawChatMessage[];
  queuedMessages: QueuedChatMessagePreview[];
  queuedCount: number;
  isRunning: boolean;
  /** True until the first history fetch for this session resolves. Lets the
   *  Thread drive its open skeleton off the single authoritative loader instead
   *  of a separate seed fetch in SessionContext. */
  isLoadingHistory: boolean;
  isQueuePaused: boolean;
  /** Session-level model override (provider/model) from the server, if any. */
  modelOverride: string | null;
  /** EFFECTIVE session thinking level from the server (override or resolved default). */
  sessionThinkingLevel: string | null;
  /** Session fast-mode override from the server, if set. */
  sessionFastMode: boolean | null;
  /** Transient fallback in effect: the selected model could not answer and
   *  runs are landing on `active`. Null when selection and runtime agree. */
  sessionModelFallback: SessionModelFallback | null;
  /** True when older history exists before the oldest currently-loaded message. */
  hasMoreOlder: boolean;
  /** Fetch and prepend the next older page via chat.history.page. Resolves to
   *  the number of older messages prepended (0 if none / at start of history). */
  loadOlder: () => Promise<number>;
  sendMessage: (
    text: string,
    extraSystemPrompt?: string,
    attachments?: RpcAttachment[],
    displayText?: string,
    options?: SendMessageOptions,
  ) => Promise<void>;
  removeQueuedMessage: (id: string) => void;
  updateQueuedMessage: (id: string, text: string, displayText?: string) => void;
  moveQueuedMessage: (id: string, targetId: string) => void;
  clearQueuedMessages: () => void;
  editingQueuedId: string | null;
  startEditingQueued: (id: string) => void;
  stopEditingQueued: () => void;
  sendNowFromQueue: (id: string) => Promise<void>;
  pauseQueue: () => void;
  resumeQueue: () => void;
  cancelRun: () => Promise<void>;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Backstop heartbeat interval. The WebSocket carries all live changes -- new
// messages (agent stream events) and mutations (session_index.updated:
// delete/rewind/fork/append) -- plus an immediate reconcile on reconnect, so
// this periodic fetch is just a safety net for silently-dropped events and
// should be mostly inert. (Was 8s, which re-downloaded the whole transcript.)
const DEFAULT_POLL_INTERVAL = 60_000;
const POLL_BACKOFF_MAX = 120_000;
const QUEUE_STORAGE_VERSION = 1;
const QUEUED_SEND_GRACE_MS = 1_000;
const QUEUE_NEXT_SEND_DELAY_MS = 1_500;
const AUTO_CONTINUATION_PENDING_TIMEOUT_MS = 120_000;
const MUTATION_RECONCILE_DELAY_MS = 300;
const RUNNING_APPEND_RECONCILE_DELAY_MS = 600;
const ACTIVITY_RECONCILE_DELAY_MS = 1_250;
const ACTIVITY_RECONCILE_SILENCE_MS = 3_500;
const LIVE_TEAM_CHAT_MESSAGE_PREFIX = "live-team-chat:";
/** Page size for server-backed load-older (chat.history.page). */
const OLDER_PAGE_SIZE = 100;

/** How many recent messages the initial load + each poll pulls via `chat.history`.
 *  The thread only renders the last INITIAL_WINDOW (50); older history is virtual-
 *  paged in on demand via chat.history.page (load-older). 175 gives a comfortable
 *  scroll buffer above the window without re-downloading the whole transcript
 *  (was 500 -- the source of the multi-hundred-KB poll payloads). */
const HISTORY_FETCH_LIMIT = 175;

/** Characters revealed per animation frame (~60fps = ~16ms per frame). */
const CHARS_PER_FRAME = 3;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface HumanisedError {
  heading: string;
  body: string;
  hint?: string;
}

// Translates known provider rejection shapes into actionable chat copy. The
// raw provider string is kept (in a code block when multi-line, inline
// otherwise) so the underlying error is still visible for debugging.
function humaniseProviderError(raw: string): HumanisedError {
  const detail = extractErrorDetail(raw);

  // Aborts (user Stop, superseded run, candidate timeout, dropped connection)
  // must not render as a raw "Request was aborted." error bubble.
  const classified = classifyLLMError(detail);
  if (classified?.type === "aborted") {
    return {
      heading: "Response stopped",
      body: classified.reason ?? "Stopped (reason unknown).",
    };
  }

  // OpenAI Codex / ChatGPT OAuth: plan-gated model rejection.
  // Example: {"detail":"The 'gpt-5.2-codex' model is not supported when using Codex with a ChatGPT account."}
  const planGate = /the\s+'([^']+)'\s+model\s+is\s+not\s+supported\s+when\s+using\s+codex\s+with\s+a\s+chatgpt\s+account/i.exec(detail);
  if (planGate) {
    const modelId = planGate[1];
    return {
      heading: "Model not available on your ChatGPT plan",
      body: `\`${modelId}\` is gated to ChatGPT Pro, Team, or Enterprise.`,
      hint: "Switch to `gpt-5.4` (works on ChatGPT Plus) via the model picker, or upgrade your ChatGPT plan.",
    };
  }

  const isMultiLine = detail.includes("\n");
  return {
    heading: "Error",
    body: isMultiLine ? `\`\`\`\n${detail}\n\`\`\`` : `\`${detail}\``,
  };
}

// Unwraps common provider error envelopes: {detail: "..."}, {error: {message: "..."}},
// {message: "..."}, or a bare JSON string. Returns the original text if no
// recognisable shape is found.
function extractErrorDetail(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return trimmed;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.detail === "string") return parsed.detail;
    if (typeof parsed.message === "string") return parsed.message;
    const nestedError = parsed.error as { message?: unknown } | undefined;
    if (nestedError && typeof nestedError.message === "string") return nestedError.message;
  } catch {
    // Fall through -- not valid JSON, just return the raw text.
  }
  return trimmed;
}

/** "Selected X, running on Y" — the gateway's transient-fallback notice state
 *  (chat.activity `modelFallback`). Both refs are "provider/model" strings. */
export interface SessionModelFallback {
  selected: string;
  active: string;
  reason: string | null;
}

function normalizeModelFallback(value: unknown): SessionModelFallback | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  if (typeof r.selected !== "string" || typeof r.active !== "string") return null;
  if (!r.selected || !r.active || r.selected === r.active) return null;
  return {
    selected: r.selected,
    active: r.active,
    reason: typeof r.reason === "string" && r.reason ? r.reason : null,
  };
}

interface FetchHistoryResult {
  messages: RawChatMessage[];
  /** Server-reported session run status (e.g. "running", "done", null). */
  status: string | null;
  /** Run ID of the currently active run, if any. */
  activeRunId: string | null;
  /** Server observed same-session work queued or active even without a run id. */
  queuedRunPending: boolean;
  /** Session-level model override (provider/model) set via /model directive, if any. */
  modelOverride: string | null;
  /** EFFECTIVE session thinking level (override or resolved default); null on old gateways. */
  thinkingLevel: string | null;
  /** Session fast-mode override, if set. */
  fastMode: boolean | null;
  /** Transient fallback notice ("selected X, running on Y"); null when none. */
  modelFallback: SessionModelFallback | null;
  /** Server-side marker that the current turn is between tools_load and its automatic follow-up. */
  autoContinuationPending: AutoContinuationPendingInfo | null;
  /** Gateway-owned summary of the current user-visible session state. */
  sessionActivity: SessionActivityInfo | null;
}

interface AutoContinuationPendingInfo {
  kind: string;
  scheduledAt?: number;
  expiresAt?: number;
}

type SessionActivityState =
  | "running"
  | "queued"
  | "tool_continuation"
  | "waiting_for_user"
  | "failed"
  | "stopped"
  | "idle";

interface SessionActivityInfo {
  state: SessionActivityState;
  active: boolean;
  awaitingUser: boolean;
  source?: string;
  activeRunId?: string;
  queuedRunPending?: boolean;
  autoContinuationPending?: AutoContinuationPendingInfo | null;
  status?: string | null;
}

interface AutoContinuationPendingState extends AutoContinuationPendingInfo {
  source: "history" | "tool-result";
  sourceRunId?: string;
  expiresAt: number;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeAutoContinuationPending(raw: unknown): AutoContinuationPendingInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  const kind = typeof data.kind === "string" && data.kind.trim() ? data.kind.trim() : "";
  if (!kind) return null;
  const scheduledAt = finiteNumber(data.scheduledAt);
  const expiresAt = finiteNumber(data.expiresAt);
  if (expiresAt !== undefined && Date.now() > expiresAt) return null;
  return {
    kind,
    ...(scheduledAt !== undefined ? { scheduledAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

const SESSION_ACTIVITY_STATES = new Set<SessionActivityState>([
  "running",
  "queued",
  "tool_continuation",
  "waiting_for_user",
  "failed",
  "stopped",
  "idle",
]);

function normalizeSessionActivity(raw: unknown): SessionActivityInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  const state =
    typeof data.state === "string" && SESSION_ACTIVITY_STATES.has(data.state as SessionActivityState)
      ? data.state as SessionActivityState
      : null;
  if (!state) return null;
  const active =
    typeof data.active === "boolean"
      ? data.active
      : state === "running" || state === "queued" || state === "tool_continuation";
  const autoContinuationPending = normalizeAutoContinuationPending(data.autoContinuationPending);
  return {
    state,
    active,
    awaitingUser: data.awaitingUser === true || state === "waiting_for_user",
    source: typeof data.source === "string" ? data.source : undefined,
    activeRunId: typeof data.activeRunId === "string" ? data.activeRunId : undefined,
    queuedRunPending: data.queuedRunPending === true || state === "queued",
    autoContinuationPending,
    status: typeof data.status === "string" ? data.status : null,
  };
}

function resultObject(value: unknown): Record<string, unknown> | null {
  if (!value) return null;
  if (typeof value === "object") return value as Record<string, unknown>;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function isToolsLoadAutoContinuationScheduled(value: unknown): boolean {
  const obj = resultObject(value);
  const autoBump = obj?.autoBump;
  return Boolean(
    autoBump &&
    typeof autoBump === "object" &&
    (autoBump as { scheduled?: unknown }).scheduled === true,
  );
}

const TOOLS_LOADED_CONTINUATION_MARKER = "[[oc:tools-loaded]]";

function messageText(msg: RawChatMessage): string {
  if (typeof msg.content === "string") return msg.content;
  return msg.content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n");
}

function isToolsLoadedContinuationMessage(msg: RawChatMessage): boolean {
  return msg.role === "user" && messageText(msg).includes(TOOLS_LOADED_CONTINUATION_MARKER);
}

function findLastToolsLoadedContinuationIndex(messages: RawChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isToolsLoadedContinuationMessage(messages[i])) return i;
  }
  return -1;
}

function historyShowsAutoContinuationProgress(messages: RawChatMessage[]): boolean {
  const markerIndex = findLastToolsLoadedContinuationIndex(messages);
  if (markerIndex < 0) return false;

  for (let i = markerIndex + 1; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "assistant" || msg.role === "toolResult") return true;
  }
  return false;
}

function historyEndsWithAssistantText(messages: RawChatMessage[]): boolean {
  const last = messages.at(-1);
  return Boolean(last && last.role === "assistant" && messageText(last).trim());
}

/** System-entry types that represent a failed run -- the durable record the
 *  gateway now writes for any failure, detailed or not (including the detail-less
 *  `run-incomplete`). */
const FAILURE_SYSTEM_ENTRY_TYPES = new Set([
  "api-error", "rate-limit", "usage-limit", "overloaded", "billing",
  "auth", "timeout", "context-overflow", "transport", "run-incomplete",
]);

/** True when the transcript's last message is a persisted failure system entry.
 *  Once the gateway has persisted the failure in order, the detail-less
 *  client-side float is redundant and must suppress itself (so the card renders
 *  in transcript order rather than floating to the bottom). */
function historyEndsWithFailureSystemEntry(messages: RawChatMessage[]): boolean {
  const last = messages.at(-1);
  return Boolean(last?.system && FAILURE_SYSTEM_ENTRY_TYPES.has(last.system.type));
}

function isScheduledToolsLoadResult(msg: RawChatMessage): boolean {
  return (
    msg.role === "toolResult" &&
    msg.toolName === "tools_load" &&
    !msg.isError &&
    isToolsLoadAutoContinuationScheduled(messageText(msg))
  );
}

function pendingInfoFromMessage(msg: RawChatMessage): AutoContinuationPendingInfo | null {
  const scheduledAt = msg.createdAt?.getTime();
  const baseTime = finiteNumber(scheduledAt) ?? Date.now();
  const expiresAt = baseTime + AUTO_CONTINUATION_PENDING_TIMEOUT_MS;
  if (Date.now() > expiresAt) return null;
  return { kind: "tools_load", scheduledAt: baseTime, expiresAt };
}

function deriveAutoContinuationPendingFromHistory(messages: RawChatMessage[]): AutoContinuationPendingInfo | null {
  const markerIndex = findLastToolsLoadedContinuationIndex(messages);
  if (markerIndex >= 0) {
    if (historyShowsAutoContinuationProgress(messages)) return null;
    return pendingInfoFromMessage(messages[markerIndex]);
  }

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (isScheduledToolsLoadResult(msg)) {
      return pendingInfoFromMessage(msg);
    }
    if (msg.role === "assistant" || msg.role === "toolResult") return null;
  }
  return null;
}

function hasToolsLoadContinuationCandidate(tools: ActiveTool[]): boolean {
  return tools.some((tool) => tool.toolName === "tools_load" && !tool.isError);
}

/**
 * Load the recent history window + run-state for a session. Messages come from
 * the byte-offset paged path (chat.history.page, O(page)); run-state and the
 * model override come from the cheap chat.activity (a tail read). This avoids
 * the whole-transcript read that core chat.history does, which froze the
 * single-threaded gateway on large chats. Falls back to the legacy chat.history
 * when the paged RPC is unavailable (older gateway/plugin).
 */
async function fetchHistory(
  gw: GatewayClient,
  sessionKey: string,
): Promise<FetchHistoryResult> {
  const t0 = Date.now();
  const [pageRes, actRes] = await Promise.all([
    gw.request("chat.history.page", { sessionKey, limit: HISTORY_FETCH_LIMIT }),
    gw.request("chat.activity", { sessionKey }),
  ]);
  const roundTripMs = Date.now() - t0;

  // Paged path unavailable (older gateway/plugin) -> legacy whole-transcript read.
  if (!pageRes.ok || !pageRes.payload) {
    return fetchHistoryLegacy(gw, sessionKey);
  }

  const raw = (pageRes.payload as { messages?: Record<string, unknown>[] }).messages ?? [];
  const act = (actRes.ok ? actRes.payload : null) as {
    status?: string;
    activeRunId?: string;
    queuedRunPending?: boolean;
    providerOverride?: string;
    modelOverride?: string;
    thinkingLevel?: string;
    fastMode?: boolean;
    modelFallback?: unknown;
    autoContinuationPending?: unknown;
    sessionActivity?: unknown;
    activity?: unknown;
  } | null;

  if (chatDebug.enabled) {
    let bytes = 0;
    try { bytes = JSON.stringify(pageRes.payload).length; } catch { /* ignore */ }
    chatDebug.log("perf", "chat.history.page:resp", { sessionKey, data: { roundTripMs, msgCount: raw.length, bytes } },
      `${roundTripMs}ms · ${raw.length} msgs · ${Math.round(bytes / 1024)}KB (paged open)`);
  }

  const status = typeof act?.status === "string" ? act.status : null;
  const activeRunId = typeof act?.activeRunId === "string" ? act.activeRunId : null;
  const queuedRunPending = act?.queuedRunPending === true;
  const prov = typeof act?.providerOverride === "string" ? act.providerOverride : null;
  const model = typeof act?.modelOverride === "string" ? act.modelOverride : null;
  const modelOverride = prov && model ? `${prov}/${model}` : null;
  const thinkingLevel = typeof act?.thinkingLevel === "string" ? act.thinkingLevel : null;
  const fastMode = typeof act?.fastMode === "boolean" ? act.fastMode : null;
  const modelFallback = normalizeModelFallback(act?.modelFallback);
  const autoContinuationPending = normalizeAutoContinuationPending(act?.autoContinuationPending);
  const sessionActivity = normalizeSessionActivity(act?.sessionActivity ?? act?.activity);

  return {
    messages: mapRawChatMessages(raw),
    status,
    activeRunId,
    queuedRunPending,
    modelOverride,
    thinkingLevel,
    fastMode,
    modelFallback,
    autoContinuationPending,
    sessionActivity,
  };
}

/**
 * Legacy whole-transcript history loader (chat.history). Fallback for gateways
 * without the paged chat.history.page RPC. NOTE: core chat.history reads the
 * whole transcript regardless of `limit`, so this is the slow path we avoid on
 * modern gateways.
 */
async function fetchHistoryLegacy(
  gw: GatewayClient,
  sessionKey: string,
): Promise<FetchHistoryResult> {
  const t0 = Date.now();
  const res = await gw.request("chat.history", { sessionKey, limit: HISTORY_FETCH_LIMIT });
  const roundTripMs = Date.now() - t0;
  if (!res.ok || !res.payload) {
    chatDebug.log("perf", "chat.history:fail", { sessionKey, data: { roundTripMs } },
      `${roundTripMs}ms · request failed`);
    return {
      messages: [],
      status: null,
      activeRunId: null,
      queuedRunPending: false,
      modelOverride: null,
      thinkingLevel: null,
      fastMode: null,
      modelFallback: null,
      autoContinuationPending: null,
      sessionActivity: null,
    };
  }
  const payload = res.payload as {
    messages?: Record<string, unknown>[];
    status?: string;
    activeRunId?: string;
    queuedRunPending?: boolean;
    providerOverride?: string;
    modelOverride?: string;
    thinkingLevel?: string;
    fastMode?: boolean;
    autoContinuationPending?: unknown;
    sessionActivity?: unknown;
    activity?: unknown;
  };
  const raw = payload.messages ?? [];
  // Phase 0 load-time instrumentation: server round-trip + payload size. The
  // gateway reads the whole transcript regardless of `limit`, so a large
  // roundTripMs here points at the gateway read, not the UI.
  if (chatDebug.enabled) {
    let bytes = 0;
    try { bytes = JSON.stringify(res.payload).length; } catch { /* ignore */ }
    chatDebug.log("perf", "chat.history:resp", { sessionKey, data: { roundTripMs, msgCount: raw.length, bytes } },
      `${roundTripMs}ms · ${raw.length} msgs · ${Math.round(bytes / 1024)}KB`);
  }
  const status = typeof payload.status === "string" ? payload.status : null;
  const activeRunId = typeof payload.activeRunId === "string" ? payload.activeRunId : null;
  const queuedRunPending = payload.queuedRunPending === true;
  const prov = typeof payload.providerOverride === "string" ? payload.providerOverride : null;
  const model = typeof payload.modelOverride === "string" ? payload.modelOverride : null;
  const modelOverride = prov && model ? `${prov}/${model}` : null;
  const thinkingLevel = typeof payload.thinkingLevel === "string" ? payload.thinkingLevel : null;
  const fastMode = typeof payload.fastMode === "boolean" ? payload.fastMode : null;
  const autoContinuationPending = normalizeAutoContinuationPending(payload.autoContinuationPending);
  const sessionActivity = normalizeSessionActivity(payload.sessionActivity ?? payload.activity);

  const messages = mapRawChatMessages(raw);
  return {
    messages,
    status,
    activeRunId,
    queuedRunPending,
    modelOverride,
    thinkingLevel,
    fastMode,
    // Legacy chat.history predates the fallback notice field.
    modelFallback: null,
    autoContinuationPending,
    sessionActivity,
  };
}

async function fetchSessionActivity(
  gw: GatewayClient,
  sessionKey: string,
): Promise<SessionActivityInfo | null> {
  const t0 = Date.now();
  const res = await gw.request("chat.activity", { sessionKey });
  const roundTripMs = Date.now() - t0;
  if (!res.ok || !res.payload) {
    chatDebug.log("perf", "chat.activity:fail", { sessionKey, data: { roundTripMs } },
      `${roundTripMs}ms · request failed`);
    return null;
  }
  const payload = res.payload as {
    sessionActivity?: unknown;
    activity?: unknown;
  };
  const activity = normalizeSessionActivity(payload.sessionActivity ?? payload.activity ?? payload);
  chatDebug.log("perf", "chat.activity:resp", {
    sessionKey,
    data: { roundTripMs, state: activity?.state, active: activity?.active },
  }, `${roundTripMs}ms · ${activity?.state ?? "unknown"}`);
  return activity;
}

function isAuthoritativeInactiveActivity(activity: SessionActivityInfo): boolean {
  return !activity.active && (
    activity.state === "waiting_for_user" ||
    activity.state === "failed" ||
    activity.state === "stopped" ||
    activity.state === "idle"
  );
}

/** Smallest transcript seq across the given messages, or null if none carry one. */
function minTranscriptSeq(msgs: RawChatMessage[]): number | null {
  let min: number | null = null;
  for (const m of msgs) {
    // Include coveredSeqs: seqs of hidden/skipped messages (e.g. the hidden
    // kickoff at seq 1) folded onto a rendered entry, so the load-older floor
    // reflects the true oldest transcript seq, not just the visible ones.
    for (const s of m.transcriptSeqs ?? []) if (min == null || s < min) min = s;
    for (const s of m.coveredSeqs ?? []) if (min == null || s < min) min = s;
  }
  return min;
}

/** Combine on-demand older pages with the polled set, dropping any older entry
 *  whose messageId already appears in the polled set (defensive de-dup at the
 *  seam). Older pages are strictly older, so in practice there is no overlap. */
function combineOlderServer(older: RawChatMessage[], server: RawChatMessage[]): RawChatMessage[] {
  if (older.length === 0) return server;
  const serverIds = new Set(server.map((m) => m.messageId).filter(Boolean));
  const filtered = older.filter((m) => !m.messageId || !serverIds.has(m.messageId));
  return filtered.length > 0 ? [...filtered, ...server] : server;
}

function sameTeamChatMessage(left: RawChatMessage, right: RawChatMessage): boolean {
  const a = left.teamChat;
  const b = right.teamChat;
  if (!a || !b) return false;
  return (
    a.threadId === b.threadId &&
    a.direction === b.direction &&
    (a.runId ?? "") === (b.runId ?? "") &&
    a.fromSessionKey === b.fromSessionKey &&
    (a.toSessionKey ?? "") === (b.toSessionKey ?? "") &&
    messageText(left) === messageText(right)
  );
}

/** True when two team-chat rows share the exchange correlation tuple that
 *  stableMessageId keys team-chat rows on. A live preview and a durable row
 *  with the same tuple get the SAME assistant-ui id (by design, so the card
 *  doesn't remount as it settles) -- which means they must never coexist in
 *  the rendered array, even when their text drifted apart (client-side text
 *  transforms make exact-text matching unreliable). */
function collidingTeamChatId(left: RawChatMessage, right: RawChatMessage): boolean {
  const a = left.teamChat;
  const b = right.teamChat;
  // Rows without a runId don't use the tuple-based id, so they can't collide.
  if (!a?.runId || !b?.runId) return false;
  return (
    a.threadId === b.threadId &&
    a.runId === b.runId &&
    a.direction === b.direction &&
    a.fromSessionKey === b.fromSessionKey &&
    (a.toSessionKey ?? "") === (b.toSessionKey ?? "")
  );
}

function sameTranscriptMessage(left: RawChatMessage, right: RawChatMessage): boolean {
  if (left.messageId && right.messageId && left.messageId === right.messageId) return true;
  const rightSeqs = new Set(right.transcriptSeqs ?? []);
  if ((left.transcriptSeqs ?? []).some((seq) => rightSeqs.has(seq))) return true;
  return (
    (left.messageId?.startsWith(LIVE_TEAM_CHAT_MESSAGE_PREFIX) === true ||
      right.messageId?.startsWith(LIVE_TEAM_CHAT_MESSAGE_PREFIX) === true) &&
    sameTeamChatMessage(left, right)
  );
}

/** sameTranscriptMessage plus the preview-vs-durable correlation-tuple
 *  fallback, so a text drift can't leave a preview and its durable row in the
 *  array with a colliding assistant-ui id. Kept out of sameTranscriptMessage
 *  itself so callers can prefer exact matches first (see
 *  upsertTeamChatMessages). */
function sameOrCollidingTranscriptMessage(left: RawChatMessage, right: RawChatMessage): boolean {
  if (sameTranscriptMessage(left, right)) return true;
  const leftIsPreview = left.messageId?.startsWith(LIVE_TEAM_CHAT_MESSAGE_PREFIX) === true;
  const rightIsPreview = right.messageId?.startsWith(LIVE_TEAM_CHAT_MESSAGE_PREFIX) === true;
  return leftIsPreview !== rightIsPreview && collidingTeamChatId(left, right);
}

function upsertTeamChatMessages(
  current: RawChatMessage[],
  incoming: RawChatMessage[],
): RawChatMessage[] {
  if (incoming.length === 0) return current;
  let next = current;
  for (const message of incoming) {
    // Exact identity (id / seq / preview text) wins; only when nothing matches
    // exactly does the correlation-tuple fallback unify a drifted preview with
    // its durable row, so it can never displace a better match further down.
    let index = next.findIndex((candidate) => sameTranscriptMessage(candidate, message));
    if (index < 0) {
      index = next.findIndex((candidate) => sameOrCollidingTranscriptMessage(candidate, message));
    }
    if (index >= 0) {
      if (next[index].messageId === message.messageId) continue;
      const existingIsPreview = next[index].messageId?.startsWith(LIVE_TEAM_CHAT_MESSAGE_PREFIX);
      const incomingIsPreview = message.messageId?.startsWith(LIVE_TEAM_CHAT_MESSAGE_PREFIX);
      if (!existingIsPreview && incomingIsPreview) continue;
      if (next === current) next = [...current];
      next[index] = message;
      continue;
    }
    if (next === current) next = [...current];
    next.push(message);
  }
  return next;
}

function mapToolTeamChatMessages(
  toolName: string,
  toolCallId: string,
  descriptors: unknown,
): RawChatMessage[] {
  const normalizedToolName = toolName.replace(/^oc_/, "");
  if (
    normalizedToolName !== "agent_chat" &&
    normalizedToolName !== "sessions_send" &&
    normalizedToolName !== "teammate_message"
  ) {
    return [];
  }
  if (!Array.isArray(descriptors)) return [];
  const raw = descriptors.map((descriptor, index) => {
    const record = descriptor && typeof descriptor === "object" && !Array.isArray(descriptor)
      ? descriptor as Record<string, unknown>
      : {};
    return {
      role: "user",
      content: record.message,
      timestamp: Date.now(),
      teamChat: record.teamChat,
      provenance: record.provenance,
      __openclaw: {
        id: `${LIVE_TEAM_CHAT_MESSAGE_PREFIX}${toolCallId}:${index}`,
      },
    };
  });
  return mapRawChatMessages(raw).filter((message) => Boolean(message.teamChat));
}

interface PushedTeamChatMessage {
  message: RawChatMessage;
  version: number;
}

/**
 * Append the clientId dedup marker to an outgoing message so optimistic sends
 * reconcile with the server echo on fetch. Applied to slash commands too: the
 * gateway timestamp guard keeps the command body raw and command detection
 * tolerates the trailing marker, so clientId-based dedup is preserved for them.
 */
function appendClientIdMarker(text: string, clientId: string): string {
  return `${text}\n<!-- clientId:${clientId} -->`;
}

/**
 * Build an in-progress assistant message from streaming state.
 */
function buildStreamingMessage(
  text: string,
  tools: ActiveTool[],
): RawChatMessage {
  const blocks: ChatContentBlock[] = [];

  if (text) {
    blocks.push({ type: "text", text });
  }

  for (const tool of tools) {
    blocks.push({
      type: "tool_use",
      id: tool.toolCallId,
      name: tool.toolName,
      input: tool.args,
    });
    if (tool.done && tool.result != null) {
      blocks.push({
        type: "tool_result",
        tool_use_id: tool.toolCallId,
        content: typeof tool.result === "string" ? tool.result : JSON.stringify(tool.result),
        is_error: tool.isError,
      });
    }
  }

  return {
    role: "assistant",
    content: blocks,
    createdAt: new Date(),
  };
}

/**
 * Rebuild attachment blocks from the attachment manifest stored in the
 * user message text. This keeps attachments reload-safe without relying
 * on localStorage or special-case image workspaces.
 */
async function injectPersistedAttachments(
  messages: RawChatMessage[],
  gw: GatewayClient,
): Promise<RawChatMessage[]> {
  let changed = false;
  const result: RawChatMessage[] = [];

  for (const msg of messages) {
    if (msg.role !== "user" && msg.role !== "assistant") {
      result.push(msg);
      continue;
    }

    const rawText =
      typeof msg.content === "string"
        ? msg.content
        : msg.content
            .filter((block) => block.type === "text" && typeof block.text === "string")
            .map((block) => block.text ?? "")
            .join("\n");
    const { text, attachments: rawAttachments } = extractAttachmentManifest(rawText);
    if (rawAttachments.length === 0) {
      result.push(msg);
      continue;
    }

    // Deduplicate by path (dual-eval can produce duplicate manifests)
    const seenPaths = new Set<string>();
    const attachments = rawAttachments.filter((ref) => {
      if (seenPaths.has(ref.path)) return false;
      seenPaths.add(ref.path);
      return true;
    });

    const mediaBlocks: ChatContentBlock[] = [];
    for (const ref of attachments) {
      try {
        const url = await buildSignedWorkspaceFileUrl(gw, ref, {
          download: !ref.mimeType.startsWith("image/") && !ref.mimeType.startsWith("audio/"),
          fileName: ref.fileName,
        });
        mediaBlocks.push(buildAttachmentContentBlock(ref, url));
      } catch {
        // Skip unreachable media
      }
    }

    const nextContent: ChatContentBlock[] = [];
    if (text.trim().length > 0) {
      nextContent.push({ type: "text", text });
    }
    nextContent.push(...mediaBlocks);

    result.push({
      ...msg,
      content: nextContent.length > 0 ? nextContent : text,
    });
    changed = true;
  }

  return changed ? result : messages;
}

function buildAttachmentContentBlock(
  ref: ChatAttachmentRef,
  url: string,
): ChatContentBlock {
  if (ref.mimeType.startsWith("image/")) {
    return {
      type: "image",
      source: { type: "url", url },
      url,
      fileName: ref.fileName,
      mimeType: ref.mimeType,
      size: ref.size,
      workspaceId: ref.workspaceId,
      path: ref.path,
    } as ChatContentBlock;
  }

  if (ref.mimeType.startsWith("audio/")) {
    return {
      type: "audio",
      source: { type: "url", url },
      url,
      fileName: ref.fileName,
      mimeType: ref.mimeType,
      size: ref.size,
      workspaceId: ref.workspaceId,
      path: ref.path,
    } as ChatContentBlock;
  }

  return {
    type: "file",
    source: { type: "url", url },
    url,
    fileName: ref.fileName,
    mimeType: ref.mimeType,
    size: ref.size,
    workspaceId: ref.workspaceId,
    path: ref.path,
  } as ChatContentBlock;
}

function buildOptimisticUserMessage(
  text: string,
  attachments?: RpcAttachment[],
): RawChatMessage {
  if (!attachments?.length) {
    return {
      role: "user",
      content: text,
      createdAt: new Date(),
    };
  }

  const blocks: ChatContentBlock[] = [];
  if (text.trim()) {
    blocks.push({ type: "text", text });
  }

  for (const att of attachments) {
    if (att.mimeType.startsWith("image/")) {
      if (att.url) {
        blocks.push({
          type: "image",
          source: { type: "url", url: att.url },
          url: att.url,
          fileName: att.fileName,
          mimeType: att.mimeType,
          size: att.size,
          workspaceId: att.workspaceId,
          path: att.path,
        } as ChatContentBlock);
      } else if (att.content) {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: att.mimeType,
            data: att.content,
          },
        } as ChatContentBlock);
      }
      continue;
    }

    if (att.mimeType.startsWith("audio/")) {
      if (att.url) {
        blocks.push({
          type: "audio",
          source: { type: "url", url: att.url },
          url: att.url,
          fileName: att.fileName,
          mimeType: att.mimeType,
          size: att.size,
          workspaceId: att.workspaceId,
          path: att.path,
        } as ChatContentBlock);
      } else if (att.content) {
        const binary = atob(att.content);
        const bytes = new Uint8Array(binary.length);
        for (let j = 0; j < binary.length; j++) bytes[j] = binary.charCodeAt(j);
        const blob = new Blob([bytes], { type: att.mimeType });
        const blobUrl = URL.createObjectURL(blob);
        blocks.push({
          type: "audio",
          source: { type: "url", url: blobUrl },
          url: blobUrl,
          fileName: att.fileName,
          mimeType: att.mimeType,
          size: att.size,
          workspaceId: att.workspaceId,
          path: att.path,
        } as ChatContentBlock);
      }
      continue;
    }

    if (att.url) {
      blocks.push({
        type: "file",
        source: { type: "url", url: att.url },
        url: att.url,
        fileName: att.fileName,
        mimeType: att.mimeType,
        size: att.size,
        workspaceId: att.workspaceId,
        path: att.path,
      } as ChatContentBlock);
    }
  }

  return {
    role: "user",
    content: blocks.length > 0 ? blocks : text,
    createdAt: new Date(),
  };
}

function queueStorageKey(sessionKey: string): string {
  return `agency-agent:chat-queue:${sessionKey}`;
}

function serializePendingSend(pending: PendingSend): StoredPendingSend {
  return {
    id: pending.id,
    sessionKey: pending.sessionKey,
    text: pending.text,
    extraSystemPrompt: pending.extraSystemPrompt,
    attachments: pending.attachments,
    displayText: pending.displayText,
    suppressPreview: pending.suppressPreview,
    sessionOverrides: pending.sessionOverrides,
    // Deliberately NOT persisting `status`: a "delivering" row's chat.send may
    // not have reached the gateway before a reload/crash. Restoring it as a
    // plain queued row re-sends it; the idempotencyKey (= row id) makes that a
    // no-op if the first send did land, so the message is delivered
    // exactly once instead of being silently dropped.
  };
}

/** `contextSessionKey` is the storage key the entry was read from -- the
 *  correct origin for legacy payloads stored before sessionKey existed. */
function deserializePendingSend(stored: StoredPendingSend, contextSessionKey: string): PendingSend {
  const preview = stored.suppressPreview
    ? undefined
    : buildOptimisticUserMessage(stored.displayText ?? stored.text, stored.attachments);
  if (preview) {
    preview.messageId = `client:${stored.id}`;
  }
  return {
    id: stored.id,
    sessionKey: stored.sessionKey ?? contextSessionKey,
    text: stored.text,
    extraSystemPrompt: stored.extraSystemPrompt,
    attachments: stored.attachments,
    displayText: stored.displayText,
    suppressPreview: stored.suppressPreview,
    sessionOverrides: stored.sessionOverrides,
    preview,
  };
}

function readStoredQueueState(sessionKey: string): StoredQueueState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(queueStorageKey(sessionKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredQueueState>;
    if (parsed.version !== QUEUE_STORAGE_VERSION) return null;
    if (!Array.isArray(parsed.pending)) return null;
    return {
      version: QUEUE_STORAGE_VERSION,
      paused: Boolean(parsed.paused),
      pending: parsed.pending.filter((entry): entry is StoredPendingSend =>
        Boolean(entry) &&
        typeof entry.id === "string" &&
        typeof entry.text === "string",
      ),
      editingId: typeof parsed.editingId === "string" ? parsed.editingId : null,
    };
  } catch {
    return null;
  }
}

function writeStoredQueueState(
  sessionKey: string,
  pending: PendingSend[],
  paused: boolean,
  editingId?: string | null,
): void {
  if (typeof window === "undefined") return;
  const key = queueStorageKey(sessionKey);
  if (pending.length === 0 && !paused && !editingId) {
    window.localStorage.removeItem(key);
    return;
  }
  const payload: StoredQueueState = {
    version: QUEUE_STORAGE_VERSION,
    paused,
    pending: pending.map(serializePendingSend),
    editingId: editingId ?? undefined,
  };
  try {
    window.localStorage.setItem(key, JSON.stringify(payload));
  } catch {
    // Best-effort persistence only. If storage is full, keep the in-memory queue.
  }
}

/**
 * Re-home a pending send to its ORIGIN session's stored queue (#119). Used when
 * a flush path finds an item whose origin is no longer the active session: the
 * message must never be retargeted at the current chat, so it goes back to its
 * origin's localStorage queue and flushes when the user returns to that chat
 * (the restore effect pumps non-empty restored queues). Appends without
 * disturbing the origin queue's paused/editing state; dedupes by id.
 */
function rehomePendingToOrigin(pending: PendingSend): void {
  if (typeof window === "undefined" || !pending.sessionKey) return;
  try {
    const existing = readStoredQueueState(pending.sessionKey);
    const entries = existing?.pending ?? [];
    if (!entries.some((entry) => entry.id === pending.id)) {
      entries.push(serializePendingSend(pending));
    }
    const payload: StoredQueueState = {
      version: QUEUE_STORAGE_VERSION,
      paused: existing?.paused ?? false,
      pending: entries,
      editingId: existing?.editingId ?? undefined,
    };
    window.localStorage.setItem(queueStorageKey(pending.sessionKey), JSON.stringify(payload));
  } catch {
    // Best-effort: worst case the message stays only in memory for this tab.
  }
}

// Append a small italic footer naming the model the failing run was using. The
// caller has already built the main error body (humanised or inline) so this
// just glues a consistent footer onto every error bubble.
function withModelFooter(body: string, model: string | null | undefined): string {
  return model ? `${body}\n\n_Model: \`${model}\`_` : body;
}

function stringifyRunError(raw: unknown, fallback = "The agent run failed."): string {
  if (typeof raw === "string" && raw.trim()) return raw;
  if (raw && typeof raw === "object") {
    const message = (raw as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
    try {
      const json = JSON.stringify(raw, null, 2);
      if (json && json !== "{}") return json;
    } catch {
      // Fall through to fallback.
    }
  }
  return fallback;
}

function buildRunErrorMessage(errorId: string, errText: string, model: string | null): RawChatMessage {
  const humanised = humaniseProviderError(errText);
  const isMultiLine = humanised.body.includes("\n");
  const baseBody = isMultiLine
    ? `**${humanised.heading}**\n\n${humanised.body}`
    : `**${humanised.heading}:** ${humanised.body}`;
  const withHint = humanised.hint
    ? `${baseBody}\n\n${humanised.hint}`
    : baseBody;
  return {
    role: "assistant",
    content: [{ type: "text", text: withModelFooter(withHint, model) }],
    createdAt: new Date(),
    messageId: errorId,
  };
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useChatSync(
  sessionKey: string | null,
  options?: UseChatSyncOptions,
): UseChatSyncResult {
  const gateway = useGateway();
  const pollInterval = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL;
  const transformRef = useRef(options?.transformAssistantText);
  transformRef.current = options?.transformAssistantText;
  const onToolCompleteRef = useRef(options?.onToolComplete);
  onToolCompleteRef.current = options?.onToolComplete;
  const onRunCompleteRef = useRef(options?.onRunComplete);
  onRunCompleteRef.current = options?.onRunComplete;

  // Canonical messages from server
  const [serverMessages, setServerMessages] = useState<RawChatMessage[]>(
    () => options?.initialMessages ?? [],
  );
  // True until the first authoritative fetch resolves for this session. The hook
  // remounts per session (ChatArtifactWorkspace keys on the session key) so this
  // re-initialises each open. A seeded session starts false -- it already has
  // content to show, so no skeleton.
  const [isLoadingHistory, setIsLoadingHistory] = useState(
    () => (options?.initialMessages?.length ?? 0) === 0,
  );
  // Older history pages loaded on demand via chat.history.page (server-backed
  // pagination beyond the polled tail). Kept separate from serverMessages so the
  // poll / stream / merge logic is completely untouched; combined only at render
  // time. Strictly older than serverMessages, so they never overlap the
  // optimistic / streaming tail. Reset when the session changes.
  const [olderMessages, setOlderMessages] = useState<RawChatMessage[]>([]);
  const olderMessagesRef = useRef<RawChatMessage[]>([]);
  olderMessagesRef.current = olderMessages;
  const serverMessagesRef = useRef<RawChatMessage[]>(serverMessages);
  serverMessagesRef.current = serverMessages;
  const pushedTeamChatMessagesRef = useRef<Map<string, PushedTeamChatMessage>>(new Map());
  const pushedTeamChatVersionRef = useRef(0);
  const provisionalTeamChatMessagesRef = useRef<Map<string, RawChatMessage>>(new Map());
  const terminalTeamChatReconcileRef = useRef(false);
  const historyFetchSequenceRef = useRef(0);
  const latestAppliedHistoryFetchRef = useRef(0);
  const loadingOlderRef = useRef(false);
  // Session-level model override from gateway (provider/model)
  const [modelOverride, setModelOverride] = useState<string | null>(null);
  const [sessionThinkingLevel, setSessionThinkingLevel] = useState<string | null>(null);
  const [sessionFastMode, setSessionFastMode] = useState<boolean | null>(null);
  const [sessionModelFallback, setSessionModelFallback] = useState<SessionModelFallback | null>(
    null,
  );
  // Streaming state
  const [isRunning, _setIsRunning] = useState(false);
  const isRunningRef = useRef(false);
  const setIsRunning = useCallback((v: boolean) => {
    isRunningRef.current = v;
    if (v) runAdoptedAtRef.current = Date.now();
    _setIsRunning(v);
  }, []);
  const streamTextRef = useRef("");           // Full target text from gateway
  const displayedTextRef = useRef("");        // Currently displayed (animated) text
  const streamToolsRef = useRef<ActiveTool[]>([]);
  const lastEmittedRef = useRef({ text: "", toolCount: 0, toolsDone: 0 });
  const [streamingMessage, setStreamingMessage] = useState<RawChatMessage | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const cancelledRunIdsRef = useRef<Set<string>>(new Set());
  const streamGenRef = useRef(0);  // bumped on each new run; guards stale cleanup
  const autoContinuationPendingRef = useRef<AutoContinuationPendingState | null>(null);
  const autoContinuationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Track the model selection so error messages can name the model the run was using.
  // currentModelRef follows the latest option value; runModelRef snapshots it at send time
  // so a mid-run model switch doesn't misattribute the failure.
  const currentModelRef = useRef<string | null>(options?.currentModel ?? null);
  currentModelRef.current = options?.currentModel ?? null;
  const runModelRef = useRef<string | null>(null);
  // Injected (client-only) error bubbles. Cleared on the next user send, but only after
  // they've been visible for at least ERROR_STICKY_MS so a rapid retry still sees the cause.
  const injectedErrorRef = useRef<Map<string, number>>(new Map());
  // Run-failure prefixes ever injected this mount. The 15s stale-prune removes a
  // float AND its injectedErrorRef entry, so without this guard a session stuck
  // in `failed` status would re-inject a fresh (un-dismissed) float on every poll
  // -- the "keeps floating / dismiss won't stick" loop. Not cleared by the prune;
  // reset naturally on the per-session remount.
  const everInjectedRunFailureRef = useRef<Set<string>>(new Set());
  const lastWsEventRef = useRef(0);  // timestamp of last WebSocket event for this session
  const lastRunClearedAtRef = useRef(0);  // when we last cleared isRunning (prevents fetch bounce)
  const runAdoptedAtRef = useRef(0);  // when isRunning became true (for stale-run detection)
  const cancelRunCoreRef = useRef<(() => Promise<void>) | null>(null);
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const animFrameRef = useRef<number | null>(null);

  // Polling state
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollBackoffRef = useRef(pollInterval);
  const lastMsgCountRef = useRef(0);
  const forceNextFetchRef = useRef(false);
  const isMountedRef = useRef(true);
  const [pendingSends, setPendingSends] = useState<PendingSend[]>([]);
  const pendingSendsRef = useRef<PendingSend[]>([]);
  const sendBusyRef = useRef(false);
  const steerSendBusyRef = useRef(false);
  const pumpSendQueueRef = useRef<(() => Promise<void>) | null>(null);
  const [isQueuePaused, _setIsQueuePaused] = useState(false);
  const isQueuePausedRef = useRef(false);
  const restoreNeedsPumpRef = useRef(false);
  const queuedSendGraceUntilRef = useRef(0);
  const queuePumpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mutationReconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activityReconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [editingQueuedId, _setEditingQueuedId] = useState<string | null>(null);
  const editingQueuedIdRef = useRef<string | null>(null);

  const injectRunFailure = useCallback((params: {
    runId?: string | null;
    error?: unknown;
    fallback?: string;
  }): string => {
    const runId = params.runId?.trim() || `status:${sessionKeyRef.current ?? "session"}`;
    const errorPrefix = `error:${runId}`;
    const errText = stringifyRunError(params.error, params.fallback);
    // Show a given run failure at most once per mount. Re-injecting after the
    // stale-prune removed it is what made the detail-less card float back and
    // ignore dismissal on a stuck-`failed` session.
    if (everInjectedRunFailureRef.current.has(errorPrefix)) {
      return errText;
    }
    if (
      Array.from(injectedErrorRef.current.keys()).some((id) => id.startsWith(errorPrefix)) ||
      serverMessagesRef.current.some((msg) => msg.messageId?.startsWith(errorPrefix))
    ) {
      return errText;
    }
    const errorMsg = buildRunErrorMessage(errorPrefix, errText, runModelRef.current);
    everInjectedRunFailureRef.current.add(errorPrefix);
    injectedErrorRef.current.set(errorPrefix, Date.now());
    chatDebug.log("state", "error-injected", { sessionKey: sessionKeyRef.current ?? undefined, runId: params.runId ?? undefined }, errText.slice(0, 100));
    setServerMessages((prev) => (
      prev.some((msg) => msg.messageId?.startsWith(errorPrefix)) ? prev : [...prev, errorMsg]
    ));
    lastMsgCountRef.current += 1;
    return errText;
  }, []);

  const syncPendingSends = useCallback((next: PendingSend[]) => {
    pendingSendsRef.current = next;
    setPendingSends(next);
  }, []);

  const setQueuePaused = useCallback((next: boolean) => {
    isQueuePausedRef.current = next;
    _setIsQueuePaused(next);
  }, []);

  const setEditingQueuedId = useCallback((next: string | null) => {
    editingQueuedIdRef.current = next;
    _setEditingQueuedId(next);
  }, []);

  const resetStreamState = useCallback(() => {
    streamTextRef.current = "";
    displayedTextRef.current = "";
    streamToolsRef.current = [];
    lastEmittedRef.current = { text: "", toolCount: 0, toolsDone: 0 };
  }, []);

  const ingestToolTeamChatEvent = useCallback((payload: AgentEventPayload) => {
    const data = payload.data;
    const toolCallId = data?.toolCallId;
    const name = data?.name;
    if (!toolCallId || !name) return;
    const liveTeamChatMessages = mapToolTeamChatMessages(
      name,
      toolCallId,
      data.teamChatMessages,
    );
    if (liveTeamChatMessages.length === 0) return;
    for (const message of liveTeamChatMessages) {
      if (message.messageId) {
        provisionalTeamChatMessagesRef.current.set(message.messageId, message);
      }
    }
    setServerMessages((prev) => upsertTeamChatMessages(prev, liveTeamChatMessages));
  }, []);

  const clearAutoContinuationPending = useCallback((reason: string, logSessionKey?: string) => {
    const existing = autoContinuationPendingRef.current;
    if (!existing) return;
    autoContinuationPendingRef.current = null;
    if (autoContinuationTimerRef.current) {
      clearTimeout(autoContinuationTimerRef.current);
      autoContinuationTimerRef.current = null;
    }
    chatDebug.log("state", "auto-continuation-cleared", {
      sessionKey: logSessionKey ?? sessionKeyRef.current ?? undefined,
      runId: existing.sourceRunId,
      data: { reason, source: existing.source, kind: existing.kind },
    }, reason);
  }, []);

  const getActiveAutoContinuationPending = useCallback(() => {
    const pending = autoContinuationPendingRef.current;
    if (!pending) return null;
    if (Date.now() <= pending.expiresAt) return pending;
    clearAutoContinuationPending("expired");
    return null;
  }, [clearAutoContinuationPending]);

  const markAutoContinuationPending = useCallback((params: {
    source: AutoContinuationPendingState["source"];
    kind?: string;
    scheduledAt?: number;
    expiresAt?: number;
    sourceRunId?: string | null;
    sessionKey?: string;
  }) => {
    const now = Date.now();
    const expiresAt = Math.max(
      finiteNumber(params.expiresAt) ?? now + AUTO_CONTINUATION_PENDING_TIMEOUT_MS,
      now + 1_000,
    );
    const pending: AutoContinuationPendingState = {
      kind: params.kind?.trim() || "tools_load",
      source: params.source,
      ...(finiteNumber(params.scheduledAt) !== undefined ? { scheduledAt: params.scheduledAt } : {}),
      expiresAt,
      ...(params.sourceRunId ? { sourceRunId: params.sourceRunId } : {}),
    };
    autoContinuationPendingRef.current = pending;
    queuedSendGraceUntilRef.current = Math.max(queuedSendGraceUntilRef.current, expiresAt);
    if (autoContinuationTimerRef.current) clearTimeout(autoContinuationTimerRef.current);
    const timeoutMs = Math.max(1_000, expiresAt - now + 250);
    autoContinuationTimerRef.current = setTimeout(() => {
      if (!isMountedRef.current) return;
      const active = getActiveAutoContinuationPending();
      if (active) return;
      autoContinuationTimerRef.current = null;
      if (!activeRunIdRef.current && isRunningRef.current) {
        chatDebug.log("state", "auto-continuation-timeout", {
          sessionKey: sessionKeyRef.current ?? undefined,
          runId: pending.sourceRunId,
          data: { source: pending.source, kind: pending.kind },
        }, "Clearing stalled auto-continuation state");
        lastRunClearedAtRef.current = Date.now();
        queuedSendGraceUntilRef.current = 0;
        setIsRunning(false);
        setStreamingMessage(null);
        resetStreamState();
        queueMicrotask(() => {
          void pumpSendQueueRef.current?.();
        });
      }
    }, timeoutMs);

    setIsRunning(true);
    setStreamingMessage((prev) => prev ?? buildStreamingMessage("", streamToolsRef.current));
    chatDebug.log("state", "auto-continuation-pending", {
      sessionKey: params.sessionKey ?? sessionKeyRef.current ?? undefined,
      runId: pending.sourceRunId,
      data: { source: pending.source, kind: pending.kind, expiresAt },
    }, `${pending.kind} via ${pending.source}`);
  }, [getActiveAutoContinuationPending, resetStreamState, setIsRunning]);

  const clearRuntimeState = useCallback((reason: string, logSessionKey?: string, runId?: string | null) => {
    const key = logSessionKey ?? sessionKeyRef.current ?? undefined;
    chatDebug.log("state", "runtime-cleared", {
      sessionKey: key,
      runId: runId ?? activeRunIdRef.current ?? undefined,
      data: { reason },
    }, reason);

    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    queuedSendGraceUntilRef.current = 0;
    clearAutoContinuationPending(reason, key);
    activeRunIdRef.current = null;
    lastRunClearedAtRef.current = Date.now();
    setIsRunning(false);
    setStreamingMessage(null);
    resetStreamState();

    if (queuePumpTimerRef.current) clearTimeout(queuePumpTimerRef.current);
    queuePumpTimerRef.current = setTimeout(() => {
      queuePumpTimerRef.current = null;
      void pumpSendQueueRef.current?.();
    }, QUEUE_NEXT_SEND_DELAY_MS);
  }, [clearAutoContinuationPending, resetStreamState, setIsRunning]);

  const applySessionActivitySnapshot = useCallback((
    activity: SessionActivityInfo,
    reason: string,
    logSessionKey?: string,
    repliedInHistory?: boolean,
  ): boolean => {
    const key = logSessionKey ?? sessionKeyRef.current ?? undefined;

    if (activity.state === "tool_continuation" && activity.active) {
      const pending = activity.autoContinuationPending ?? { kind: "tools_load" };
      markAutoContinuationPending({
        source: "history",
        kind: pending.kind,
        scheduledAt: pending.scheduledAt,
        expiresAt: pending.expiresAt,
        sessionKey: key,
      });
      activeRunIdRef.current = null;
      setStreamingMessage((prev) => prev ?? buildStreamingMessage("", streamToolsRef.current));
      chatDebug.log("state", "activity-tool-continuation", {
        sessionKey: key,
        data: { reason },
      }, reason);
      return true;
    }

    if (activity.active) {
      clearAutoContinuationPending(`activity-${activity.state}`, key);
      queuedSendGraceUntilRef.current = 0;
      if (activity.activeRunId) activeRunIdRef.current = activity.activeRunId;
      if (!isRunningRef.current) streamGenRef.current += 1;
      setIsRunning(true);
      setStreamingMessage((prev) => prev ?? {
        role: "assistant",
        content: [],
        createdAt: new Date(),
      });
      chatDebug.log("state", "activity-active", {
        sessionKey: key,
        runId: activity.activeRunId,
        data: { state: activity.state, reason },
      }, `${activity.state} via ${reason}`);
      return true;
    }

    if (isAuthoritativeInactiveActivity(activity)) {
      const hasLocalRuntimeState =
        isRunningRef.current ||
        Boolean(activeRunIdRef.current) ||
        Boolean(getActiveAutoContinuationPending());
      if (activity.state === "idle" && !hasLocalRuntimeState) {
        clearAutoContinuationPending(`activity-${activity.state}`, key);
        activeRunIdRef.current = null;
        return true;
      }
      if (activity.state === "failed") {
        // A sticky `failed` status can linger from an earlier turn that errored
        // and then fell back to a working model. If the visible transcript
        // already ends with an assistant reply, the run succeeded as far as the
        // user is concerned -- don't surface a detail-less "run failed" bubble.
        if (repliedInHistory) {
          chatDebug.log("state", "activity-failed-suppressed-after-reply", {
            sessionKey: key,
            runId: activity.activeRunId,
            data: { reason },
          }, "transcript ends with assistant reply");
        } else {
          injectRunFailure({
            runId: activeRunIdRef.current ?? activity.activeRunId ?? `status:${key ?? "session"}`,
            fallback: "The agent run failed. The server session activity is `failed`, but no detailed lifecycle error reached this browser.",
          });
        }
      }
      clearRuntimeState(`activity-${activity.state}:${reason}`, key, activity.activeRunId);
      return true;
    }

    return false;
  }, [
    clearAutoContinuationPending,
    clearRuntimeState,
    getActiveAutoContinuationPending,
    injectRunFailure,
    markAutoContinuationPending,
    setIsRunning,
  ]);

  // Cleanup on unmount
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
      if (queuePumpTimerRef.current) clearTimeout(queuePumpTimerRef.current);
      if (autoContinuationTimerRef.current) clearTimeout(autoContinuationTimerRef.current);
      if (mutationReconcileTimerRef.current) clearTimeout(mutationReconcileTimerRef.current);
      if (activityReconcileTimerRef.current) clearTimeout(activityReconcileTimerRef.current);
    };
  }, []);

  // Reset on-demand older pages when the session changes (they belong to the
  // previous session). The combined view falls back to serverMessages alone.
  useEffect(() => {
    setOlderMessages([]);
    setSessionModelFallback(null);
    pushedTeamChatMessagesRef.current.clear();
    pushedTeamChatVersionRef.current = 0;
    provisionalTeamChatMessagesRef.current.clear();
    terminalTeamChatReconcileRef.current = false;
    historyFetchSequenceRef.current = 0;
    latestAppliedHistoryFetchRef.current = 0;
    loadingOlderRef.current = false;
    clearAutoContinuationPending("session-change", sessionKey ?? undefined);
    if (activityReconcileTimerRef.current) {
      clearTimeout(activityReconcileTimerRef.current);
      activityReconcileTimerRef.current = null;
    }
  }, [clearAutoContinuationPending, sessionKey]);

  useEffect(() => {
    sendBusyRef.current = false;
    if (!sessionKey) {
      syncPendingSends([]);
      setQueuePaused(false);
      setEditingQueuedId(null);
      restoreNeedsPumpRef.current = false;
      queuedSendGraceUntilRef.current = 0;
      if (queuePumpTimerRef.current) {
        clearTimeout(queuePumpTimerRef.current);
        queuePumpTimerRef.current = null;
      }
      return;
    }
    const restored = readStoredQueueState(sessionKey);
    // Restored rows never carry a "delivering" status (it isn't persisted), so
    // a row that was mid-send at reload comes back as a plain queued row and
    // re-sends -- idempotency-deduped, so exactly-once rather than lost.
    syncPendingSends(
      restored?.pending.map((stored) => deserializePendingSend(stored, sessionKey)) ?? [],
    );
    setQueuePaused(restored?.paused ?? false);
    // Restore editing state -- composer text is now persisted in localStorage
    // so the user can continue editing after a reload.
    setEditingQueuedId(restored?.editingId ?? null);
    restoreNeedsPumpRef.current = Boolean(restored && restored.pending.length > 0 && !restored.paused);
  }, [sessionKey, setQueuePaused, setEditingQueuedId, syncPendingSends]);

  useEffect(() => {
    if (!sessionKey) return;
    // Transitional-render guard (#119): when the session key prop changes,
    // this effect can fire with the PREVIOUS session's pendingSends state
    // (the restore effect's setState lands next render). Writing those under
    // the new key both poisoned the new session's stored queue with foreign
    // messages (the wrong-conversation delivery on the next restore+pump) and
    // could clobber the new session's own stored queue. Persist only when
    // every item belongs to this session; foreign items are already durable
    // under their origin key from the persist runs while it was active.
    if (pendingSends.some((pending) => pending.sessionKey !== sessionKey)) return;
    writeStoredQueueState(sessionKey, pendingSends, isQueuePaused, editingQueuedId);
  }, [sessionKey, pendingSends, isQueuePaused, editingQueuedId]);

  // -------------------------------------------------------------------------
  // Tier 2: Periodic re-fetch
  // -------------------------------------------------------------------------

  const doFetch = useCallback(async () => {
    const key = sessionKeyRef.current;
    if (!key || gateway.status !== "connected") return;

    const fetchSequence = historyFetchSequenceRef.current + 1;
    historyFetchSequenceRef.current = fetchSequence;
    // Snapshot the generation counter before the async fetch so we can
    // detect if a new sendMessage() fired while we were waiting.
    const genBefore = streamGenRef.current;
    const pushedVersionBeforeFetch = pushedTeamChatVersionRef.current;
    const reconcileTerminalPreviews = terminalTeamChatReconcileRef.current;

    try {
      const result = await fetchHistory(gateway, key);
      if (!isMountedRef.current) return;

      // Rebuild attachment blocks from the persisted attachment manifest.
      const fetchedMsgs = await injectPersistedAttachments(result.messages, gateway);
      if (!isMountedRef.current) return;
      if (sessionKeyRef.current !== key) return;

      // If a new run started while we were fetching, the server data is
      // stale and would overwrite the optimistic user message. Skip before
      // mutating any pushed/provisional reconciliation state as well.
      if (streamGenRef.current !== genBefore) {
        chatDebug.log("fetch", "fetch-stale-gen", { sessionKey: key },
          `gen was ${genBefore}, now ${streamGenRef.current} -- skipping`);
        return;
      }
      if (fetchSequence < latestAppliedHistoryFetchRef.current) {
        chatDebug.log("fetch", "fetch-stale-order", { sessionKey: key },
          `fetch ${fetchSequence} completed after ${latestAppliedHistoryFetchRef.current} -- skipping`);
        return;
      }
      latestAppliedHistoryFetchRef.current = fetchSequence;

      // A session.message push can race an older history request. Retain typed
      // rows that the in-flight response has not caught up with yet; once the
      // authoritative page contains the same id/seq, retire the pushed copy.
      for (const [id, pushed] of pushedTeamChatMessagesRef.current) {
        if (
          fetchedMsgs.some((message) => sameTranscriptMessage(message, pushed.message)) ||
          pushed.version <= pushedVersionBeforeFetch
        ) {
          pushedTeamChatMessagesRef.current.delete(id);
        }
      }
      for (const [id, provisional] of provisionalTeamChatMessagesRef.current) {
        if (
          fetchedMsgs.some(
            (message) =>
              sameTeamChatMessage(message, provisional) ||
              collidingTeamChatId(message, provisional),
          )
        ) {
          provisionalTeamChatMessagesRef.current.delete(id);
        }
      }
      if (reconcileTerminalPreviews) {
        provisionalTeamChatMessagesRef.current.clear();
        terminalTeamChatReconcileRef.current = false;
      }
      const msgs = upsertTeamChatMessages(
        upsertTeamChatMessages(
          fetchedMsgs,
          [...pushedTeamChatMessagesRef.current.values()].map((entry) => entry.message),
        ),
        [...provisionalTeamChatMessagesRef.current.values()],
      );

      // Clear force flag if set (e.g. after seeding from SessionContext).
      if (forceNextFetchRef.current) forceNextFetchRef.current = false;

      // ID-based merge: take server messages as the authority, then
      // append any client-side optimistic messages (client:* IDs) that
      // the server hasn't acknowledged yet.  This guarantees a user
      // message that was shown to the user is never erased by a fetch
      // that arrives before the server has persisted it.
      const serverIdSet = new Set(msgs.map((m) => m.messageId).filter(Boolean));
      // Also collect the text of recent server user messages so we can
      // detect optimistic messages that the server persisted under a
      // different ID (e.g. sendNowFromQueue stamps client:X but the
      // server assigns seq:N).
      const serverUserTexts = new Set<string>();
      for (let i = msgs.length - 1; i >= 0 && i >= msgs.length - 10; i--) {
        const m = msgs[i];
        if (m.role !== "user") continue;
        const t = typeof m.content === "string" ? m.content : m.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
        if (t) serverUserTexts.add(t);
      }
      setServerMessages((prev) => {
        // Collect optimistic messages still not in the server set
        // Collect client IDs extracted during fetchHistory (from the
        // <!-- clientId:UUID --> embedded in message text before stripping).
        const serverClientIds = new Set<string>();
        // Runs for which the gateway has now persisted a system error entry --
        // the client-injected transient error for the same run is redundant and
        // should be dropped so we don't render two error cards.
        const persistedErrorRunIds = new Set<string>();
        for (const m of msgs) {
          if (m.clientId) serverClientIds.add(m.clientId);
          const runId = m.system?.data?.runId;
          if (m.system && typeof runId === "string") persistedErrorRunIds.add(runId);
        }

        const clientOrphans = prev.filter((m) => {
          // Preserve synthetic error messages (injected client-side on run
          // failure) -- unless the gateway has since persisted a system entry
          // for the same run, in which case drop the transient duplicate.
          if (m.messageId?.startsWith("error:")) {
            return !persistedErrorRunIds.has(m.messageId.slice("error:".length));
          }
          if (!m.messageId?.startsWith("client:")) return false;
          if (serverIdSet.has(m.messageId)) return false;
          // Extract the UUID from client:UUID and check if the server has it
          const clientUuid = m.messageId.slice("client:".length);
          if (serverClientIds.has(clientUuid)) return false;
          // Text match fallback
          if (m.role === "user") {
            const t = typeof m.content === "string" ? m.content : (Array.isArray(m.content) ? m.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("") : "");
            if (t && serverUserTexts.has(t)) return false;
          }
          return true;
        });
        const merged = clientOrphans.length > 0
          ? [...msgs, ...clientOrphans]
          : msgs;
        // Skip update if nothing actually changed (same count + same IDs)
        if (merged.length === prev.length && merged.every((m, i) => m.messageId === prev[i]?.messageId)) {
          return prev;
        }
        chatDebug.log("fetch", "fetch-merged", { sessionKey: key },
          `server=${msgs.length} orphans=${clientOrphans.length} total=${merged.length} (was ${prev.length})`);
        lastMsgCountRef.current = merged.length;
        return merged;
      });

      // Update session-level model override from server
      setModelOverride(result.modelOverride);
      setSessionThinkingLevel(result.thinkingLevel);
      setSessionFastMode(result.fastMode);
      setSessionModelFallback(result.modelFallback);

      // --- Server-authoritative activity detection ---
      // New gateways return `sessionActivity`, a single resolved state for the
      // session. Older gateways still expose the legacy fields below.
      const activity = result.sessionActivity;
      // Don't re-adopt a "running" status if we just cleared isRunning
      // from a lifecycle:end event -- the server may not have cleaned up
      // its abort controller yet (race condition).
      const recentlyClearedRun = Date.now() - lastRunClearedAtRef.current < 5000;
      const serverRunning = activity ? activity.active : result.status === "running";
      const serverQueuedRunning = activity?.state === "queued" || result.queuedRunPending === true;
      const historyAutoContinuationPending = deriveAutoContinuationPendingFromHistory(msgs);
      const historyCompletedWithAssistantText = historyEndsWithAssistantText(msgs);
      // A real reply OR the durable failure system entry the gateway now persists
      // both count as "resolved": each supersedes the detail-less client float, so
      // we don't render the failure twice (durable entry in order + float).
      const historyEndsResolved =
        historyCompletedWithAssistantText || historyEndsWithFailureSystemEntry(msgs);
      let historyRecoveredContinuation = false;
      if (activity) {
        const suppressStaleHistoryRunning =
          activity.active &&
          !isRunningRef.current &&
          recentlyClearedRun &&
          activity.state !== "queued" &&
          activity.state !== "tool_continuation";
        if (suppressStaleHistoryRunning) {
          chatDebug.log("state", "history-active-suppressed", {
            sessionKey: key,
            runId: activity.activeRunId,
            data: { state: activity.state },
          }, "Ignoring stale post-end activity");
        } else {
          applySessionActivitySnapshot(activity, "history", key, historyEndsResolved);
        }
      } else if (serverRunning) {
        clearAutoContinuationPending("history-running", key);
        queuedSendGraceUntilRef.current = 0;
      } else if (result.autoContinuationPending) {
        markAutoContinuationPending({
          source: "history",
          kind: result.autoContinuationPending.kind,
          scheduledAt: result.autoContinuationPending.scheduledAt,
          expiresAt: result.autoContinuationPending.expiresAt,
          sessionKey: key,
        });
      } else if (historyAutoContinuationPending) {
        markAutoContinuationPending({
          source: "history",
          kind: historyAutoContinuationPending.kind,
          scheduledAt: historyAutoContinuationPending.scheduledAt,
          expiresAt: historyAutoContinuationPending.expiresAt,
          sessionKey: key,
        });
      } else if (getActiveAutoContinuationPending()) {
        historyRecoveredContinuation =
          result.status === "failed" || historyShowsAutoContinuationProgress(msgs);
        if (historyRecoveredContinuation) {
          clearAutoContinuationPending("history-continuation-recovered", key);
          queuedSendGraceUntilRef.current = 0;
        }
      }

      // Server confirms run is still active -- reset the stale-run
      // watchdog so it doesn't auto-abort a healthy long-running call
      // that just hasn't emitted streaming events recently.
      if (serverRunning && isRunningRef.current) {
        lastWsEventRef.current = Date.now();
      }

      if (
        serverRunning &&
        !isRunningRef.current &&
        (!recentlyClearedRun || serverQueuedRunning)
      ) {
        // Server says a run is active but we didn't know -- adopt it.
        // This handles returning to a mid-run session or tab refocus.
        const runId = activity?.activeRunId ?? result.activeRunId;
        chatDebug.log("state", "fetch-detected-running", { sessionKey: key, runId: runId ?? undefined },
          `Server reports running, adopting`);
        if (runId) {
          activeRunIdRef.current = runId;
        }
        streamGenRef.current += 1;
        setIsRunning(true);
        // Inject an empty streaming message so assistant-ui has an
        // in-progress message to render the thinking equalizer on.
        // Without this, isRunning=true but no message shows the animation.
        setStreamingMessage({
          role: "assistant",
          content: [],
          createdAt: new Date(),
        });
      } else if (!serverRunning && isRunningRef.current) {
        // Server says no run is active but we think one is -- the run
        // ended without us receiving lifecycle:end (WS disconnect, etc.).
        // Only clear after a brief silence to avoid racing with events
        // that are in-flight from the same run.
        const wsSilent = Date.now() - lastWsEventRef.current > 3000;
        const withinQueuedSendGrace = Date.now() < queuedSendGraceUntilRef.current;
        const continuationPending = Boolean(getActiveAutoContinuationPending());
        const authoritativeInactive = Boolean(activity && !activity.active);
        const forceClearInactive =
          activity?.state === "waiting_for_user" ||
          activity?.state === "failed" ||
          activity?.state === "stopped";
        if (
          (
            authoritativeInactive ||
            wsSilent ||
            historyRecoveredContinuation ||
            historyCompletedWithAssistantText
          ) &&
          (!withinQueuedSendGrace || forceClearInactive) &&
          !continuationPending
        ) {
          chatDebug.log("state", "fetch-detected-idle", { sessionKey: key },
            `Server reports idle, clearing isRunning (was runId=${activeRunIdRef.current?.slice(-6) ?? "none"})`);
          if (
            (result.status === "failed" || activity?.state === "failed") &&
            !historyEndsResolved
          ) {
            injectRunFailure({
              runId: activeRunIdRef.current ?? activity?.activeRunId ?? result.activeRunId ?? `status:${key}`,
              fallback: "The agent run failed. The server session status is `failed`, but no detailed lifecycle error reached this browser.",
            });
          }
          activeRunIdRef.current = null;
          lastRunClearedAtRef.current = Date.now();
          setIsRunning(false);
          setStreamingMessage(null);
          resetStreamState();
          if (queuePumpTimerRef.current) clearTimeout(queuePumpTimerRef.current);
          queuePumpTimerRef.current = setTimeout(() => {
            queuePumpTimerRef.current = null;
            void pumpSendQueueRef.current?.();
          }, QUEUE_NEXT_SEND_DELAY_MS);
        }
      }

      // Reset backoff on success
      pollBackoffRef.current = pollInterval;
    } catch {
      // Back off on failure
      pollBackoffRef.current = Math.min(pollBackoffRef.current * 2, POLL_BACKOFF_MAX);
    }
  }, [
    gateway,
    pollInterval,
    applySessionActivitySnapshot,
    clearAutoContinuationPending,
    getActiveAutoContinuationPending,
    injectRunFailure,
    markAutoContinuationPending,
    resetStreamState,
    setIsRunning,
  ]);

  const reconcileSessionActivity = useCallback(async (reason: string) => {
    const key = sessionKeyRef.current;
    if (!key || gateway.status !== "connected") return;
    // Snapshot the run generation before the async fetch. If a new send fires
    // while this reconcile is in flight, the snapshot we are about to apply is
    // stale and must not clobber the fresh optimistic run state (mirrors the
    // stale-gen guard in doFetch). Without this, a reconcile started just before
    // a send could apply the previous turn's "stopped" over the new run.
    const genBefore = streamGenRef.current;
    try {
      const activity = await fetchSessionActivity(gateway, key);
      if (!isMountedRef.current || sessionKeyRef.current !== key) return;
      if (streamGenRef.current !== genBefore) {
        chatDebug.log("state", "activity-reconcile-stale-gen", { sessionKey: key, data: { reason } },
          `gen was ${genBefore}, now ${streamGenRef.current} -- skipping`);
        return;
      }
      if (!activity) {
        await doFetch();
        return;
      }

      chatDebug.log("state", "activity-reconcile", {
        sessionKey: key,
        runId: activity.activeRunId,
        data: { reason, state: activity.state, active: activity.active },
      }, `${activity.state} via ${reason}`);

      applySessionActivitySnapshot(
        activity,
        reason,
        key,
        historyEndsWithAssistantText(serverMessagesRef.current),
      );
      await doFetch();
    } catch {
      await doFetch();
    }
  }, [applySessionActivitySnapshot, doFetch, gateway]);

  const scheduleActivityReconcile = useCallback((delayMs: number, reason: string) => {
    if (activityReconcileTimerRef.current) clearTimeout(activityReconcileTimerRef.current);
    activityReconcileTimerRef.current = setTimeout(() => {
      activityReconcileTimerRef.current = null;
      void reconcileSessionActivity(reason);
    }, delayMs);
  }, [reconcileSessionActivity]);

  useEffect(() => {
    if (!sessionKey || gateway.status !== "connected" || !restoreNeedsPumpRef.current) return;
    restoreNeedsPumpRef.current = false;
    void doFetch().finally(() => {
      queueMicrotask(() => {
        void pumpSendQueueRef.current?.();
      });
    });
  }, [sessionKey, gateway.status, doFetch]);

  // --- Rev-cursor heartbeat (the inert backstop) ---
  // The WebSocket carries all live changes (stream + session_index.updated), so
  // this periodic probe just asks the indexed history-page for the transcript's
  // current `rev` -- its `fileSize:mtimeMs` change key -- via a tiny `after`
  // request (limit 1). Unchanged rev => nothing happened => noop (a few bytes,
  // not the whole transcript). Changed rev => adopt it and run ONE full reconcile
  // via doFetch (which also refreshes run status). Falls back to a plain doFetch
  // against a gateway that doesn't yet return `rev`.
  const knownRevRef = useRef<string | null>(null);
  const heartbeat = useCallback(async () => {
    const key = sessionKeyRef.current;
    if (!key || gateway.status !== "connected") return;
    // Highest transcript seq we currently hold (the forward cursor).
    let ourLatest = 0;
    for (const m of serverMessagesRef.current) {
      if (!m.transcriptSeqs) continue;
      for (const s of m.transcriptSeqs) if (s > ourLatest) ourLatest = s;
    }
    try {
      const res = await gateway.request("chat.history.page", { sessionKey: key, after: ourLatest, limit: 1 });
      if (!isMountedRef.current) return;
      const rev = res.ok && res.payload ? (res.payload as { rev?: string }).rev : undefined;
      if (typeof rev !== "string") {
        // Gateway without rev support (not yet deployed) -- full reconcile.
        await doFetch();
        return;
      }
      if (rev === knownRevRef.current) {
        chatDebug.log("perf", "heartbeat:noop", { sessionKey: key }, `rev=${rev} unchanged`);
        return;
      }
      chatDebug.log("perf", "heartbeat:changed", { sessionKey: key },
        `rev ${knownRevRef.current ?? "none"} -> ${rev}, reconciling`);
      knownRevRef.current = rev;
      await doFetch();
    } catch {
      // ignore -- next heartbeat retries; the WS covers live changes meanwhile
    }
  }, [gateway, doFetch]);

  const schedulePoll = useCallback(() => {
    if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    pollTimerRef.current = setTimeout(() => {
      if (!isMountedRef.current) return;
      void heartbeat().then(() => {
        if (isMountedRef.current) schedulePoll();
      });
    }, pollBackoffRef.current);
  }, [heartbeat]);

  // Start/stop polling when sessionKey changes
  useEffect(() => {
    if (!sessionKey) {
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
      return;
    }

    // useChatSync is the single authoritative loader (chat.history + WS + poll).
    // `serverMessages` is already seeded from `initialMessages` at mount (the
    // useState initializer) for the sidebar's instant paint; this effect just
    // runs the one authoritative fetch + starts the poll loop.
    //
    // Crucially we DON'T re-apply `initialMessages` when it changes: a deep-link
    // mounts with no seed (continueSession resolves later), so re-applying that
    // late seed would clobber the data this fetch already loaded -- and the seed
    // is lossier (it drops toolResult rows) so it churns the count (e.g. 4→3→4).
    // The seed lost the race; ignore it. `initialMessages` is therefore NOT a
    // dependency of this effect.
    if (serverMessagesRef.current.length > 0) lastMsgCountRef.current = serverMessagesRef.current.length;
    void doFetch().then(() => {
      if (!isMountedRef.current) return;
      setIsLoadingHistory(false);
      schedulePoll();
    });

    return () => {
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [sessionKey, schedulePoll, doFetch]);

  // Visibility-aware polling: pause when tab is hidden
  useEffect(() => {
    const handler = () => {
      if (document.hidden) {
        if (pollTimerRef.current) {
          clearTimeout(pollTimerRef.current);
          pollTimerRef.current = null;
        }
      } else {
        // Tab visible again -- immediate fetch then resume
        void doFetch().then(() => {
          if (isMountedRef.current) schedulePoll();
        });
      }
    };
    document.addEventListener("visibilitychange", handler);
    return () => document.removeEventListener("visibilitychange", handler);
  }, [doFetch, schedulePoll]);

  const scheduleMutationReconcile = useCallback((delayMs: number, reason: string) => {
    if (mutationReconcileTimerRef.current) clearTimeout(mutationReconcileTimerRef.current);
    mutationReconcileTimerRef.current = setTimeout(() => {
      mutationReconcileTimerRef.current = null;
      chatDebug.log("fetch", "mutation-reconcile", {
        sessionKey: sessionKeyRef.current ?? undefined,
        data: { reason, delayMs },
      }, reason);
      void doFetch();
    }, delayMs);
  }, [doFetch]);

  // Unified compaction signal -- the server fires chat.compaction.start /
  // .end from the embedded runner's before/after compaction hooks, which BOTH
  // the manual `/compact` and the in-run overflow auto-compaction go through.
  // We drive the same animated "Compacting…" widget (via the OC sentinel on
  // the streaming overlay) from a single listener, regardless of trigger. The
  // local sentinel that sendSlashCommand sets for /compact is harmless
  // redundancy -- it just shows instantly while this push event arrives a
  // poll-tick later (and survives the doFetch after the end event).
  // Debounce timer for transcript-mutation reconciles (coalesce a burst of
  // session_index.updated, e.g. streamed audio-chunk appends).
  useOrchestrationEvents(useCallback((event) => {
    if (event.entityId !== sessionKeyRef.current) return;

    // Compaction: drive the animated "Compacting…" widget; reconcile on end.
    if (event.type === "chat.compaction.start") {
      setStreamingMessage(buildStreamingMessage(OC_COMPACTING_SENTINEL, []));
      return;
    }
    if (event.type === "chat.compaction.end") {
      // Clear the indicator and pull fresh history so the new compaction divider
      // + reply land in the thread without a reload.
      setStreamingMessage(null);
      void doFetch();
      return;
    }

    // Transcript mutations from ANY browser (delete / rewind / fork / append)
    // broadcast session_index.updated over the shared WS. React live so remote
    // edits land immediately rather than waiting for the slow backstop -- this is
    // what lets the periodic poll go inert. During an active run, append events
    // are still useful as a missed-lifecycle recovery signal; delay that fetch
    // briefly so it does not fight the live stream, but do not drop it.
    if (event.type === "session_index.updated") {
      const action = (event.payload as { action?: string } | undefined)?.action;
      if (action === "append_message" && (isRunningRef.current || getActiveAutoContinuationPending())) {
        scheduleMutationReconcile(RUNNING_APPEND_RECONCILE_DELAY_MS, "append-during-run");
        return;
      }
      scheduleMutationReconcile(MUTATION_RECONCILE_DELAY_MS, action ?? "session-index-updated");
      return;
    }
  }, [doFetch, getActiveAutoContinuationPending, scheduleMutationReconcile]));

  // Gateway reconnection: immediate re-fetch on reconnect
  useEffect(() => {
    const unsub = gateway.onStatus((status) => {
      if (status === "connected" && sessionKeyRef.current) {
        void doFetch().then(() => {
          if (isMountedRef.current) schedulePoll();
          queueMicrotask(() => {
            void pumpSendQueueRef.current?.();
          });
        });
      }
    });
    return unsub;
  }, [gateway, doFetch, schedulePoll]);

  // Stale-run watchdog: when the UI believes a run is active but the stream
  // goes quiet, reconcile against `chat.activity`, the gateway-owned session
  // state snapshot. This is deliberately a state check, not a local timeout
  // guess: activity decides whether the UI remains active, adopts a missed run,
  // or clears to waiting/failed/stopped.
  //
  // - After a short silence: read `chat.activity` and then reconcile history.
  // - After 10 min silence: the LLM call is likely hung (Anthropic HTTP
  //   request hanging, network issue, etc.). The gateway's abort controller
  //   won't expire for hours (48h default timeout), so the server will keep
  //   reporting "running" forever.  Force-abort the run from the UI side so
  //   the user isn't stuck staring at a thinking indicator indefinitely.
  //   (Was 2 min, but long-running tool calls -- code generation, web search,
  //   multi-step reasoning -- legitimately go silent for several minutes.)
  useEffect(() => {
    const WATCHDOG_INTERVAL_MS = 3_000;
    const STALE_ABORT_THRESHOLD_MS = 10 * 60_000; // 10 minutes
    const timer = setInterval(() => {
      if (!isMountedRef.current || !sessionKeyRef.current) return;
      if (!isRunningRef.current) return;

      const now = Date.now();
      const silenceSince = lastWsEventRef.current || runAdoptedAtRef.current;
      const silenceMs = now - silenceSince;

      // If we got a WS event recently, the run is healthy
      if (silenceMs < ACTIVITY_RECONCILE_SILENCE_MS) return;

      const sessionKey = sessionKeyRef.current;

      if (silenceMs >= STALE_ABORT_THRESHOLD_MS) {
        // Hung run: no streaming activity for 10+ minutes AND the server
        // reconcile hasn't confirmed the run is still active. The gateway's
        // abort controller has a multi-hour timeout so it will never clean
        // itself up. Abort from the client side.
        chatDebug.log("state", "stale-run-abort", { sessionKey },
          `No streaming data for ${Math.round(silenceMs / 1000)}s, aborting hung run`);
        void cancelRunCoreRef.current?.();
        return;
      }

      // Shorter silence: reconcile with the gateway-owned session activity in
      // case the stream slipped but the session has moved on.
      chatDebug.log("state", "stale-run-watchdog", { sessionKey },
        `No WS activity for ${Math.round(silenceMs / 1000)}s, reconciling activity`);
      void reconcileSessionActivity("stale-run-watchdog");
    }, WATCHDOG_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [reconcileSessionActivity]);

  // -------------------------------------------------------------------------
  // Tier 1: WebSocket streaming (persistent, session-scoped)
  // -------------------------------------------------------------------------

  // Emit the current displayed text + tools as a streaming message.
  // Defined outside sendMessage so the persistent listener can use it.
  // Caches the last emitted text + tool count to skip redundant state
  // updates (which would cause expensive re-renders on every frame).

  const emitStreamingMsg = useCallback((displayText: string, forceUpdate?: boolean) => {
    const key = sessionKeyRef.current ?? "";
    const transformedText = transformRef.current
      ? transformRef.current({
          text: displayText,
          runId: activeRunIdRef.current ?? "",
          done: false,
          sessionKey: key,
        })
      : displayText;

    // Never let transformed text shrink on screen -- if the transform
    // strips content (e.g. artifact blocks mid-stream), hold the previous
    // text until the new transformed output catches up.
    const last = lastEmittedRef.current;
    const effectiveText = transformedText.length >= last.text.length
      ? transformedText
      : last.text;

    const toolCount = streamToolsRef.current.length;
    const toolsDone = streamToolsRef.current.filter((t) => t.done).length;
    if (!forceUpdate && effectiveText === last.text && toolCount === last.toolCount && toolsDone === last.toolsDone) {
      return; // identical output -- skip re-render
    }
    last.text = effectiveText;
    last.toolCount = toolCount;
    last.toolsDone = toolsDone;

    setStreamingMessage(buildStreamingMessage(effectiveText, streamToolsRef.current));
  }, []);

  // Animation loop: progressively reveal characters from streamTextRef
  // toward the full target text, CHARS_PER_FRAME at a time.
  const animateText = useCallback(() => {
    animFrameRef.current = null;
    const target = streamTextRef.current;
    const current = displayedTextRef.current;

    if (current.length >= target.length) return; // caught up

    const nextLen = Math.min(current.length + CHARS_PER_FRAME, target.length);
    displayedTextRef.current = target.slice(0, nextLen);
    emitStreamingMsg(displayedTextRef.current);

    if (nextLen < target.length) {
      animFrameRef.current = requestAnimationFrame(animateText);
    }
  }, [emitStreamingMsg]);

  const startAnimation = useCallback(() => {
    if (!animFrameRef.current) {
      animFrameRef.current = requestAnimationFrame(animateText);
    }
  }, [animateText]);

  // Persistent agent event listener -- lives for the lifetime of the
  // sessionKey.  Filters by sessionKey so follow-up runs (new runIds on the
  // same session) are picked up immediately.
  useEffect(() => {
    if (!sessionKey) return;

    const unsub = gateway.on("agent", (raw: unknown) => {
      const p = raw as AgentEventPayload;

      // Filter: only events for our session
      if (p.sessionKey !== sessionKey) return;
      lastWsEventRef.current = Date.now();

      // Debug: log every event for this session
      const evtLabel = p.stream === "lifecycle" || p.stream === "tool"
        ? `${p.stream}:${p.data?.phase ?? "?"}`
        : p.stream;
      chatDebug.log("ws", evtLabel, {
        sessionKey: p.sessionKey,
        runId: p.runId,
        gatewaySeq: p.seq,
        data: p.stream === "assistant"
          ? { textLen: p.data?.text?.length, deltaLen: p.data?.delta?.length }
          : p.data,
      }, p.stream === "tool" ? `${p.data?.name} [${p.data?.toolCallId?.slice(-6)}]` : evtLabel);

      // Track the active run.  When we see a lifecycle:start for a run we
      // didn't initiate (follow-up), adopt it.
      if (p.stream === "lifecycle" && p.data?.phase === "start") {
        // Reject events from runs we explicitly cancelled
        if (cancelledRunIdsRef.current.has(p.runId)) {
          chatDebug.log("state", "start-rejected-cancelled", { sessionKey, runId: p.runId },
            "Ignoring lifecycle:start for cancelled run");
          return;
        }
        // New run starting on our session -- enter streaming mode
        if (activeRunIdRef.current !== p.runId) {
          clearAutoContinuationPending("lifecycle-start", sessionKey);
          // Flush the previous run's streamed text into server messages
          // before starting a new overlay.
          if (streamTextRef.current || streamToolsRef.current.length > 0) {
            chatDebug.log("state", "flush-prev-run", { sessionKey, runId: activeRunIdRef.current },
              `Flushing prev run text(${streamTextRef.current.length}) tools(${streamToolsRef.current.length})`);
            void doFetch();
          }
          resetStreamState();
          activeRunIdRef.current = p.runId;
        }
        queuedSendGraceUntilRef.current = 0;
        streamGenRef.current += 1;
        chatDebug.log("state", "run-adopted", { sessionKey, runId: p.runId },
          `gen=${streamGenRef.current}`);
        setStreamingMessage(null);
        setIsRunning(true);
        return;
      }

      // Ignore events from runs we're not tracking
      if (!activeRunIdRef.current || p.runId !== activeRunIdRef.current) {
        chatDebug.log("state", "event-ignored", { sessionKey, runId: p.runId },
          `Not tracking this run (active=${activeRunIdRef.current?.slice(-6) ?? "none"})`);
        return;
      }

      if (p.stream === "assistant" && p.data?.text) {
        streamTextRef.current = p.data.text;
        startAnimation();
      }

      if (p.stream === "tool" && p.data) {
        const { toolCallId, name, args, result, partialResult } = p.data;
        const phase = p.data.phase as string | undefined;
        if (toolCallId && name) {
          ingestToolTeamChatEvent(p);
          const existing = streamToolsRef.current.find((t) => t.toolCallId === toolCallId);
          if (phase === "start") {
            if (!existing) {
              streamToolsRef.current = [
                ...streamToolsRef.current,
                { toolCallId, toolName: name, args, done: false },
              ];
              chatDebug.log("state", "tool-added", { sessionKey, runId: p.runId },
                `${name} [${toolCallId.slice(-6)}] total=${streamToolsRef.current.length}`);
            }
          } else if (phase === "update" && existing) {
            existing.result = partialResult ?? existing.result;
          } else if (phase === "end" || phase === "result") {
            // Normally the matching "start" event created `existing`. But the
            // start can be missed -- it can arrive before this run is adopted,
            // or out of order relative to "result" (seen with preview_url in a
            // resumed post-yield run). When that happens we must NOT drop the
            // completion: side-effects keyed off onToolComplete (preview_url
            // opening/refreshing the preview pane, panel_command, etc.) would
            // silently never fire -- the symptom was a second preview_url that
            // left the pane stuck on the previous mount. Synthesize the entry
            // from the result event so the completion always lands. The gateway
            // omits `args` on "result" (only "start" carries them), so a
            // synthesized entry has no args -- downstream consumers fall back to
            // fields in the result (see handleToolComplete's preview_url url
            // fallback).
            let tool = existing;
            if (!tool) {
              tool = { toolCallId, toolName: name, args, done: false };
              streamToolsRef.current = [...streamToolsRef.current, tool];
              chatDebug.log("state", "tool-end-without-start", { sessionKey, runId: p.runId },
                `${name} [${toolCallId.slice(-6)}] synthesized (start missed)`);
            }
            tool.done = true;
            tool.result = result ?? tool.result;
            tool.isError = Boolean(p.data.isError);
            chatDebug.log("state", "tool-done", { sessionKey, runId: p.runId },
              `${name} [${toolCallId.slice(-6)}] isError=${tool.isError}`);
            if (
              name === "tools_load" &&
              !tool.isError &&
              isToolsLoadAutoContinuationScheduled(tool.result)
            ) {
              markAutoContinuationPending({
                source: "tool-result",
                kind: "tools_load",
                sourceRunId: p.runId,
                sessionKey,
              });
              scheduleActivityReconcile(ACTIVITY_RECONCILE_DELAY_MS, "tools-load-result");
            }
            onToolCompleteRef.current?.({
              toolName: tool.toolName,
              toolCallId: tool.toolCallId,
              args: tool.args,
              result: tool.result,
              isError: tool.isError,
            });
          }
          // Tool updates render immediately (no animation needed)
          emitStreamingMsg(displayedTextRef.current);
        }
      }

      if (p.stream === "lifecycle") {
        const phase = p.data?.phase;
        if (phase === "end" || (phase === "error" && p.data?.fallbackPending !== true)) {
          terminalTeamChatReconcileRef.current = true;
        }
        // Sticky fallback promotion: the gateway moved the session's model
        // selection onto the fallback that answered. Update the override live so
        // the composer picker follows without waiting for the next history poll.
        // Transient fallbacks (promoted=false) leave the selection alone but
        // surface a live "selected X, running on Y" notice for the chip.
        if (phase === "fallback") {
          const prov = typeof p.data?.activeProvider === "string" ? p.data.activeProvider : "";
          const model = typeof p.data?.activeModel === "string" ? p.data.activeModel : "";
          if (p.data?.promoted === true) {
            if (prov && model) {
              chatDebug.log("state", "fallback-promoted", { sessionKey, runId: p.runId }, `${prov}/${model}`);
              setModelOverride(`${prov}/${model}`);
            }
            setSessionModelFallback(null);
          } else if (prov && model) {
            const selProv =
              typeof p.data?.selectedProvider === "string" ? p.data.selectedProvider : "";
            const selModel = typeof p.data?.selectedModel === "string" ? p.data.selectedModel : "";
            const selected = selProv && selModel ? `${selProv}/${selModel}` : null;
            const active = `${prov}/${model}`;
            if (selected && selected !== active) {
              chatDebug.log("state", "fallback-transient", { sessionKey, runId: p.runId }, `${selected} -> ${active}`);
              setSessionModelFallback({
                selected,
                active,
                reason: typeof p.data?.reasonSummary === "string" ? p.data.reasonSummary : null,
              });
            }
          }
        }
        // Attempt-level failover error: the gateway's model-fallback loop still
        // owns this run and a configured fallback is about to retry under the
        // SAME runId (server-chat withholds the chat error frame and durable
        // entry for the same reason). Treating it as terminal here painted a
        // false error card and stopped the spinner between attempts -- ignore
        // it and keep streaming; the run's true terminal event follows (a clean
        // "end" on the fallback candidate, or the run-level error after every
        // candidate failed, which carries no fallbackPending tag).
        if (phase === "error" && p.data?.fallbackPending === true) {
          chatDebug.log("state", "lifecycle:error-fallback-pending", { sessionKey, runId: p.runId },
            "Attempt-level failover; fallback retry pending under same runId -- keeping run active");
          return;
        }
        if (phase === "end" || phase === "error") {
          chatDebug.log("state", `lifecycle:${phase}`, { sessionKey, runId: p.runId },
            `text=${streamTextRef.current.length} tools=${streamToolsRef.current.length} displayed=${displayedTextRef.current.length}`);

          // Cancel any pending animation and show final text immediately
          if (animFrameRef.current) {
            cancelAnimationFrame(animFrameRef.current);
            animFrameRef.current = null;
          }
          displayedTextRef.current = streamTextRef.current;
          // On run end, reset the monotonic guard so the final transformed
          // text is authoritative (artifact blocks are fully stripped).
          lastEmittedRef.current = { text: "", toolCount: 0, toolsDone: 0 };
          emitStreamingMsg(displayedTextRef.current, true);

          // If the run errored, inject a synthetic error message so the
          // user sees what went wrong -- even if partial text was produced.
          const hasError = phase === "error" || p.data?.error;
          let runErrorText: string | undefined;
          if (hasError) {
            clearAutoContinuationPending("lifecycle-error", sessionKey);
            runErrorText = injectRunFailure({
              runId: p.runId,
              error: p.data?.error,
              fallback: "The agent run failed. No detailed error was included in the lifecycle event.",
            });
          }

          const completedRunId = activeRunIdRef.current;
          const runSuccess = phase !== "error" && !p.data?.error;
          const continuationPending = runSuccess && (
            Boolean(getActiveAutoContinuationPending()) ||
            hasToolsLoadContinuationCandidate(streamToolsRef.current)
          );
          if (!continuationPending) {
            queuedSendGraceUntilRef.current = 0;
          }
          activeRunIdRef.current = null;
          lastRunClearedAtRef.current = Date.now();
          if (continuationPending) {
            setIsRunning(true);
            setStreamingMessage((prev) => prev ?? buildStreamingMessage("", streamToolsRef.current));
            scheduleActivityReconcile(ACTIVITY_RECONCILE_DELAY_MS, "lifecycle-continuation-handoff");
            chatDebug.log("state", "run-ended-awaiting-continuation", { sessionKey, runId: completedRunId },
              "Keeping thread active for tools_load continuation");
          } else {
            setIsRunning(false);
            scheduleActivityReconcile(ACTIVITY_RECONCILE_DELAY_MS, `lifecycle-${phase}`);
            queueMicrotask(() => {
              void pumpSendQueueRef.current?.();
            });
          }
          // Fetch authoritative server version, then clear streaming overlay.
          // Guard: if a new run started while we were fetching, don't wipe
          // the new streaming message.
          const gen = streamGenRef.current;
          chatDebug.log("fetch", "post-run-fetch-start", { sessionKey, runId: completedRunId },
            `gen=${gen}`);
          void doFetch().then(() => {
            if (!isMountedRef.current) return;
            if (streamGenRef.current !== gen) {
              chatDebug.log("state", "post-run-fetch-stale", { sessionKey, runId: completedRunId },
                `gen was ${gen}, now ${streamGenRef.current} -- skipping overlay clear`);
              return;
            }
            if (continuationPending && getActiveAutoContinuationPending()) {
              chatDebug.log("state", "overlay-kept-for-continuation", { sessionKey, runId: completedRunId },
                "Auto-continuation still pending after post-run fetch");
              return;
            }

            chatDebug.log("state", "overlay-cleared", { sessionKey, runId: completedRunId },
              "Streaming message cleared after fetch");
            setStreamingMessage(null);
            resetStreamState();

            // Fire onRunComplete after we have authoritative messages
            if (onRunCompleteRef.current && sessionKey && completedRunId) {
              // Read the latest serverMessages via a state snapshot
              // (setServerMessages won't have flushed yet, but doFetch
              // just updated them).  Use a micro-task to let state settle.
              queueMicrotask(() => {
                // Re-read from the DOM-scheduled state isn't reliable,
                // so we just pass the messages we fetched.
                fetchHistory(gateway, sessionKey).then((result) => {
                  chatDebug.log("fetch", "run-complete-callback", { sessionKey, runId: completedRunId },
                    `${result.messages.length} messages`);
                  onRunCompleteRef.current?.({
                    sessionKey,
                    runId: completedRunId,
                    messages: result.messages,
                    success: runSuccess,
                    error: runErrorText,
                  });
                }).catch(() => {});
              });
            }
          });
        }
      }
    });

    return unsub;
  }, [
    sessionKey,
    gateway,
    clearAutoContinuationPending,
    doFetch,
    emitStreamingMsg,
    getActiveAutoContinuationPending,
    ingestToolTeamChatEvent,
    injectRunFailure,
    markAutoContinuationPending,
    resetStreamState,
    scheduleActivityReconcile,
    setIsRunning,
    startAnimation,
  ]);

  // A viewer can attach after a run started (including a Telegram-originated
  // turn), in which case live tool updates arrive on the session-scoped mirror
  // rather than the initiating connection's run-scoped `agent` stream.
  useEffect(() => {
    if (!sessionKey) return;
    return gateway.on("session.tool", (raw: unknown) => {
      const payload = raw as AgentEventPayload;
      if (payload.sessionKey !== sessionKey || payload.stream !== "tool") return;
      ingestToolTeamChatEvent(payload);
    });
  }, [gateway, ingestToolTeamChatEvent, sessionKey]);

  // Typed transcript appends are already broadcast durably by the gateway.
  // Consume team-chat rows directly so cards appear while the containing agent
  // turn is still running; the normal history fetch remains the backstop.
  useEffect(() => {
    if (!sessionKey) return;

    return gateway.on("session.message", (raw: unknown) => {
      const event = raw as { sessionKey?: unknown; message?: unknown };
      if (event.sessionKey !== sessionKey) return;
      if (!event.message || typeof event.message !== "object" || Array.isArray(event.message)) {
        return;
      }
      const mapped = mapRawChatMessages([event.message as Record<string, unknown>])
        .filter((message) => Boolean(message.teamChat));
      if (mapped.length === 0) return;

      for (const message of mapped) {
        if (message.messageId) {
          pushedTeamChatVersionRef.current += 1;
          pushedTeamChatMessagesRef.current.set(message.messageId, {
            message,
            version: pushedTeamChatVersionRef.current,
          });
        }
        for (const [id, provisional] of provisionalTeamChatMessagesRef.current) {
          if (
            sameTeamChatMessage(message, provisional) ||
            collidingTeamChatId(message, provisional)
          ) {
            provisionalTeamChatMessagesRef.current.delete(id);
          }
        }
      }
      lastWsEventRef.current = Date.now();
      setServerMessages((prev) => upsertTeamChatMessages(prev, mapped));
    });
  }, [gateway, sessionKey]);

  // -------------------------------------------------------------------------
  // Layer 2: sessions.changed events -- independent signal for run lifecycle
  // -------------------------------------------------------------------------
  // The gateway broadcasts these to clients that called sessions.subscribe
  // (done in store.ts on connect). This catches run start/end even when the
  // agent event stream misses them (WS reconnect, late join, etc.).

  useEffect(() => {
    if (!sessionKey) return;

    const unsub = gateway.on("sessions.changed", (raw: unknown) => {
      const evt = raw as {
        sessionKey?: string;
        phase?: string;
        runId?: string;
        status?: string;
        reason?: string;
        thinkingLevel?: string;
        fastMode?: boolean;
        error?: unknown;
        session?: { status?: string; error?: unknown };
        sessionActivity?: unknown;
        activity?: unknown;
      };
      if (evt.sessionKey !== sessionKey) return;
      const activity = normalizeSessionActivity(evt.sessionActivity ?? evt.activity);

      // Keep the composer's effort/fast chip in sync with server-side setting
      // changes (a patch from another tab, a typed /think, an agent switch).
      // The broadcast carries the raw entry values; the local patch response
      // remains the authoritative correction for changes made here.
      if (evt.reason === "patch") {
        setSessionThinkingLevel(typeof evt.thinkingLevel === "string" ? evt.thinkingLevel : null);
        setSessionFastMode(typeof evt.fastMode === "boolean" ? evt.fastMode : null);
        // A manual patch clears the gateway's fallback notice state (a model
        // switch resolves the mismatch); drop the local notice too and let the
        // next run/fetch re-assert it if the mismatch persists.
        setSessionModelFallback(null);
      }

      chatDebug.log("ws", `sessions.changed:${evt.phase ?? "?"}`, { sessionKey, runId: evt.runId },
        `status=${evt.status ?? "?"} activity=${activity?.state ?? "?"}`);

      if (evt.phase === "start" && evt.runId) {
        // A run started on our session -- enter streaming mode if we
        // don't already know about it (avoids double-triggering with
        // the agent lifecycle:start handler above).
        if (!isRunningRef.current || activeRunIdRef.current !== evt.runId) {
          // Skip if we already cancelled this run
          if (cancelledRunIdsRef.current.has(evt.runId)) return;

          clearAutoContinuationPending("session-start", sessionKey);
          resetStreamState();
          activeRunIdRef.current = evt.runId;
          queuedSendGraceUntilRef.current = 0;
          streamGenRef.current += 1;
          setIsRunning(true);
          // Inject empty streaming message so the thinking equalizer renders
          // while we wait for actual agent events to arrive.
          setStreamingMessage({
            role: "assistant",
            content: [],
            createdAt: new Date(),
          });
          chatDebug.log("state", "session-event-start", { sessionKey, runId: evt.runId },
            `gen=${streamGenRef.current}`);
        }
      }

      if (activity?.state === "queued" && activity.active && !isRunningRef.current) {
        activeRunIdRef.current = null;
        queuedSendGraceUntilRef.current = 0;
        streamGenRef.current += 1;
        setIsRunning(true);
        setStreamingMessage((prev) => prev ?? {
          role: "assistant",
          content: [],
          createdAt: new Date(),
        });
        chatDebug.log("state", "session-event-queued", { sessionKey, runId: evt.runId },
          `gen=${streamGenRef.current}`);
      }

      if (activity?.state === "tool_continuation" && activity.active && !isRunningRef.current) {
        const pending = activity.autoContinuationPending ?? { kind: "tools_load" };
        markAutoContinuationPending({
          source: "history",
          kind: pending.kind,
          scheduledAt: pending.scheduledAt,
          expiresAt: pending.expiresAt,
          sessionKey,
        });
        activeRunIdRef.current = null;
        streamGenRef.current += 1;
        setIsRunning(true);
        setStreamingMessage((prev) => prev ?? buildStreamingMessage("", streamToolsRef.current));
        chatDebug.log("state", "session-event-tool-continuation", { sessionKey, runId: evt.runId },
          `gen=${streamGenRef.current}`);
      }

      const authoritativeActivityEnd =
        activity?.state === "tool_continuation" ||
        activity?.state === "waiting_for_user" ||
        activity?.state === "failed" ||
        activity?.state === "stopped";
      if ((evt.phase === "end" || evt.phase === "error") && (isRunningRef.current || authoritativeActivityEnd)) {
        // Run ended -- only clear if it matches the run we're tracking
        // (or we have no tracked run, meaning we adopted via fetch).
        if (!activeRunIdRef.current || activeRunIdRef.current === evt.runId || authoritativeActivityEnd) {
          chatDebug.log("state", "session-event-end", { sessionKey, runId: evt.runId },
            `phase=${evt.phase}`);
          const failed =
            evt.phase === "error" ||
            evt.status === "failed" ||
            evt.session?.status === "failed" ||
            activity?.state === "failed";
          if (failed) {
            clearAutoContinuationPending("session-error", sessionKey);
            injectRunFailure({
              runId: evt.runId ?? activeRunIdRef.current,
              error: evt.error ?? evt.session?.error,
              fallback: "The agent run failed. No detailed error was included in the session event.",
            });
          }
          const activityContinuationPending = !failed && activity?.state === "tool_continuation" && activity.active;
          if (activityContinuationPending) {
            const pending = activity.autoContinuationPending ?? { kind: "tools_load" };
            markAutoContinuationPending({
              source: "history",
              kind: pending.kind,
              scheduledAt: pending.scheduledAt,
              expiresAt: pending.expiresAt,
              sessionKey,
            });
          }
          const continuationPending = !failed && (
            activityContinuationPending ||
            Boolean(getActiveAutoContinuationPending()) ||
            hasToolsLoadContinuationCandidate(streamToolsRef.current)
          );
          if (!continuationPending) {
            queuedSendGraceUntilRef.current = 0;
          }
          activeRunIdRef.current = null;
          lastRunClearedAtRef.current = Date.now();
          if (continuationPending) {
            setIsRunning(true);
            setStreamingMessage((prev) => prev ?? buildStreamingMessage("", streamToolsRef.current));
            scheduleActivityReconcile(ACTIVITY_RECONCILE_DELAY_MS, "session-continuation-handoff");
            chatDebug.log("state", "session-ended-awaiting-continuation", { sessionKey, runId: evt.runId },
              "Keeping thread active for tools_load continuation");
          } else {
            setIsRunning(false);
            scheduleActivityReconcile(ACTIVITY_RECONCILE_DELAY_MS, `session-${evt.phase}`);
            queueMicrotask(() => {
              void pumpSendQueueRef.current?.();
            });
          }
          const gen = streamGenRef.current;
          void doFetch().then(() => {
            if (!isMountedRef.current) return;
            if (streamGenRef.current !== gen) return;
            if (continuationPending && getActiveAutoContinuationPending()) return;
            setStreamingMessage(null);
            resetStreamState();
          });
        }
      }
    });

    return unsub;
  }, [
    sessionKey,
    gateway,
    clearAutoContinuationPending,
    doFetch,
    getActiveAutoContinuationPending,
    injectRunFailure,
    markAutoContinuationPending,
    resetStreamState,
    scheduleActivityReconcile,
    setIsRunning,
  ]);

  // -------------------------------------------------------------------------
  // Instant abort teardown -- react to the gateway's "chat" state:"aborted"
  // broadcast the moment it arrives, instead of waiting for the run to unwind
  // into a lifecycle:end. Without this the spinner keeps "thinking" after an
  // abort (user Stop from another client, or a gateway-initiated stop) until
  // the slower lifecycle/sessions.changed signal lands.
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (!sessionKey) return;

    const unsub = gateway.on("chat", (raw: unknown) => {
      const evt = raw as
        | { runId?: string; sessionKey?: string; state?: string; abortReason?: string }
        | undefined;
      if (!evt) return;
      // A mid-run steer settled server-side (drained into the running turn,
      // or requeued as a followup at run end): clear its queued row and pull
      // the transcript, which now carries the message at its real position.
      if (evt.state === "steered") {
        if (evt.sessionKey !== sessionKey || !evt.runId) return;
        if (!pendingSendsRef.current.some((p) => p.id === evt.runId)) return;
        chatDebug.log("ui", "steer-drained", { sessionKey, runId: evt.runId }, "queued row cleared");
        syncPendingSends(pendingSendsRef.current.filter((p) => p.id !== evt.runId));
        void doFetch();
        return;
      }
      // The run was stopped before this steer was delivered. Don't drop the
      // message: revert its in-flight row back to a normal queued item and hold
      // the whole queue paused so nothing auto-restarts. The user resumes it
      // deliberately (Resume button, or by sending again).
      if (evt.state === "paused") {
        if (evt.sessionKey !== sessionKey || !evt.runId) return;
        if (!pendingSendsRef.current.some((p) => p.id === evt.runId)) return;
        chatDebug.log("ui", "steer-paused", { sessionKey, runId: evt.runId }, "row reverted, queue paused");
        syncPendingSends(
          pendingSendsRef.current.map((p) =>
            p.id === evt.runId ? { ...p, status: undefined } : p,
          ),
        );
        setQueuePaused(true);
        return;
      }
      if (evt.state !== "aborted") return;
      if (evt.sessionKey !== sessionKey) return;
      // Only react to the run we're tracking (or react when we have none, to be
      // safe after a reconnect/late-join).
      if (activeRunIdRef.current && evt.runId && activeRunIdRef.current !== evt.runId) return;

      chatDebug.log("state", "chat-aborted", { sessionKey, runId: evt.runId },
        `reason=${evt.abortReason ?? "unknown"}`);

      // Ignore any late agent events for this aborted run.
      if (evt.runId) cancelledRunIdsRef.current.add(evt.runId);

      // Stop processing immediately.
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = null;
      }
      queuedSendGraceUntilRef.current = 0;
      clearAutoContinuationPending("chat-aborted", sessionKey);
      activeRunIdRef.current = null;
      lastRunClearedAtRef.current = Date.now();
      setIsRunning(false);
      setStreamingMessage(null);
      resetStreamState();
      queueMicrotask(() => {
        void pumpSendQueueRef.current?.();
      });

      // Reconcile with the authoritative transcript (pulls the persisted abort
      // notice / cleaned aborted message). Guard against a newer run starting.
      const gen = streamGenRef.current;
      void doFetch().then(() => {
        if (!isMountedRef.current) return;
        if (streamGenRef.current !== gen) return;
        setStreamingMessage(null);
        resetStreamState();
      });
    });

    return unsub;
  }, [sessionKey, gateway, clearAutoContinuationPending, doFetch, resetStreamState, setIsRunning, syncPendingSends]);

  // Slash commands have no command layer on the `agent` gateway method, so we
  // route them through `chat.send`: it intercepts the command server-side and
  // keeps the stored body raw (no injected timestamp). There is no streaming
  // agent run for an intercepted command, so we send, then refresh history to
  // surface the result and clear the running state.
  const sendSlashCommand = useCallback(async (pending: PendingSend): Promise<void> => {
    // Origin-bound (#119). Callers (performSendMessageNow / sendNowFromQueue)
    // only reach here when the origin IS the active session, so the local UI
    // side-effects below still target the right view.
    const key = pending.sessionKey;
    if (!key) return;
    const attachments = pending.attachments
      ?.filter((att) => att.content && (att.mimeType.startsWith("image/") || att.mimeType.startsWith("audio/")))
      .map((att) => ({ mimeType: att.mimeType, content: att.content!, fileName: att.fileName }));
    const fail = (msg: string) => {
      const errorId = `error:${pending.id}:cmd`;
      injectedErrorRef.current.set(errorId, Date.now());
      const errorMsg: RawChatMessage = {
        role: "assistant",
        content: [{ type: "text", text: withModelFooter(`**Error:** \`${msg}\``, runModelRef.current) }],
        createdAt: new Date(),
        messageId: errorId,
      };
      setServerMessages((prev) => [...prev, errorMsg]);
      lastMsgCountRef.current += 1;
    };

    // Show an explicit in-progress message while the command runs. chat.send
    // acks immediately and runs the command (e.g. compaction) asynchronously
    // with no streaming output, so otherwise there is only a bare spinner.
    // Rendered via the streaming overlay (cleared in finally when the result
    // lands), so it survives history polls during a long compaction.
    const commandName = pending.text.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    // For /compact, carry a sentinel that AssistantMessage swaps for the
    // animated compacting widget; other commands show a plain running line.
    const runningText =
      commandName === "/compact"
        ? OC_COMPACTING_SENTINEL
        : `Running \`${commandName}\`…`;
    setStreamingMessage(buildStreamingMessage(runningText, []));

    try {
      const res = await gateway.request("chat.send", {
        sessionKey: key,
        message: appendClientIdMarker(pending.text, pending.id),
        idempotencyKey: pending.id,
        ...(attachments?.length ? { attachments } : {}),
      });
      if (!res.ok) {
        fail((res.error as { message?: string })?.message ?? "Request failed");
        return;
      }
      // chat.send acks immediately and runs the command (e.g. compaction)
      // asynchronously. Keep the running indicator on and wait for the
      // command's completion -- the gateway's "chat" final event for this
      // runId -- before refreshing, so the result (divider + reply) lands and
      // the optimistic turn reconciles instead of being dropped mid-flight.
      const runId = (res.payload as { runId?: string } | undefined)?.runId;
      if (runId) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const settle = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            unsub();
            resolve();
          };
          const unsub = gateway.on("chat", (raw: unknown) => {
            const evt = raw as { runId?: string; state?: string } | undefined;
            if (evt?.runId === runId && evt.state === "final") settle();
          });
          const timer = setTimeout(settle, 120_000);
        });
      }
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    } finally {
      setStreamingMessage(null);
      resetStreamState();
      queuedSendGraceUntilRef.current = 0;
      setIsRunning(false);
      void doFetch();
    }
  }, [gateway, doFetch, resetStreamState, setIsRunning]);

  const performSendMessageNow = useCallback(async (pending: PendingSend) => {
    // Send to the ORIGIN session, never the live one (#119). If the user
    // switched chats between dequeue and this call, re-home the item to its
    // origin's stored queue instead of delivering it into the wrong
    // conversation (and instead of injecting its preview into the wrong view).
    const key = pending.sessionKey;
    if (!key || (!pending.text.trim() && !pending.attachments?.length)) return;
    if (key !== sessionKeyRef.current) {
      rehomePendingToOrigin(pending);
      chatDebug.log("ui", "send-rehomed", { sessionKey: key }, "origin no longer active; message returned to its chat's queue");
      return;
    }

    chatDebug.log("ui", "send-message", { sessionKey: key },
      `text=${pending.text.length} attachments=${pending.attachments?.length ?? 0}`);

    // Drop client-injected error bubbles from the previous turn -- but only
    // those that have been visible long enough to read. Keeps a rapid retry
    // (e.g. user types again immediately after a failure) from wiping the
    // error context out from under them.
    const ERROR_STICKY_MS = 15_000;
    const now = Date.now();
    const staleErrorIds: string[] = [];
    injectedErrorRef.current.forEach((injectedAt, id) => {
      if (now - injectedAt >= ERROR_STICKY_MS) staleErrorIds.push(id);
    });
    if (staleErrorIds.length > 0) {
      const staleSet = new Set(staleErrorIds);
      setServerMessages((prev) => prev.filter((m) => !m.messageId || !staleSet.has(m.messageId)));
      lastMsgCountRef.current = Math.max(0, lastMsgCountRef.current - staleErrorIds.length);
      for (const id of staleErrorIds) injectedErrorRef.current.delete(id);
      chatDebug.log("ui", "stale-errors-pruned", { sessionKey: key }, `${staleErrorIds.length}`);
    }

    if (pending.preview) {
      setServerMessages((prev) => [...prev, pending.preview]);
      lastMsgCountRef.current += 1;
    }

    // Reset streaming state -- don't create an empty placeholder message.
    // The streaming overlay will appear once actual content arrives.
    resetStreamState();
    streamGenRef.current += 1;
    queuedSendGraceUntilRef.current = Date.now() + QUEUED_SEND_GRACE_MS;

    setStreamingMessage(null);
    setIsRunning(true);

    // Snapshot the model so a mid-run switch doesn't misattribute the failure,
    // and so the error footer names the model the gateway is actually using.
    runModelRef.current = currentModelRef.current;

    try {
      const gatewayAttachments = pending.attachments
        ?.filter((att) => att.content && (att.mimeType.startsWith("image/") || att.mimeType.startsWith("audio/")))
        .map((att) => ({
          mimeType: att.mimeType,
          content: att.content!,
          fileName: att.fileName,
        }));

      // Slash commands have no command layer on the `agent` method -- route
      // them through chat.send instead (it intercepts the command and keeps the
      // body raw, so no timestamp leaks). No streaming agent run follows.
      if (pending.text.trimStart().startsWith("/")) {
        await sendSlashCommand(pending);
        return;
      }

      // Embed the client UUID so the server stores it and we can match
      // the optimistic message to the server version on fetch (skipped for
      // slash commands so the gateway command parser sees a clean line).
      const messageWithClientId = appendClientIdMarker(pending.text, pending.id);

      try {
        (window as unknown as { __lastRpc?: unknown }).__lastRpc = {
          fn: "sendImmediate(1442)",
          hasExtra: !!pending.extraSystemPrompt,
          extraLen: pending.extraSystemPrompt?.length ?? 0,
          idempotencyKey: pending.id,
        };
      } catch { /* ignore */ }
      const res = await gateway.request("agent", {
        message: messageWithClientId,
        agentId: options?.agentId || undefined,
        sessionKey: key,
        ...(pending.extraSystemPrompt ? { extraSystemPrompt: pending.extraSystemPrompt } : {}),
        ...(gatewayAttachments?.length ? { attachments: gatewayAttachments } : {}),
        ...(pending.sessionOverrides ? { sessionOverrides: pending.sessionOverrides } : {}),
        idempotencyKey: pending.id,
      });

      if (!res.ok) {
        const errMsg = (res.error as { message?: string })?.message ?? "Request failed";
        const errorId = `error:${pending.id}:req`;
        const errorMsg: RawChatMessage = {
          role: "assistant",
          content: [{ type: "text", text: withModelFooter(`**Error:** \`${errMsg}\``, runModelRef.current) }],
          createdAt: new Date(),
          messageId: errorId,
        };
        injectedErrorRef.current.set(errorId, Date.now());
        setServerMessages((prev) => [...prev, errorMsg]);
        lastMsgCountRef.current += 1;
        setStreamingMessage(null);
        resetStreamState();
        queuedSendGraceUntilRef.current = 0;
        setIsRunning(false);
        return;
      }

      const payload = res.payload as { runId?: string } | undefined;
      activeRunIdRef.current = payload?.runId ?? null;
      chatDebug.log("ui", "send-response", { sessionKey: key, runId: activeRunIdRef.current ?? undefined },
        `runId=${activeRunIdRef.current ?? "none"}`);

      if (!activeRunIdRef.current) {
        const errorId = `error:${pending.id}:no-run`;
        const errorMsg: RawChatMessage = {
          role: "assistant",
          content: [{ type: "text", text: withModelFooter("**Error:** `No runId received -- the agent may not have started.`", runModelRef.current) }],
          createdAt: new Date(),
          messageId: errorId,
        };
        injectedErrorRef.current.set(errorId, Date.now());
        setServerMessages((prev) => [...prev, errorMsg]);
        lastMsgCountRef.current += 1;
        setStreamingMessage(null);
        resetStreamState();
        queuedSendGraceUntilRef.current = 0;
        setIsRunning(false);
      }
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err);
      const errorId = `error:${pending.id}:catch`;
      const errorMsg: RawChatMessage = {
        role: "assistant",
        content: [{ type: "text", text: withModelFooter(`**Error:** \`${errText}\``, runModelRef.current) }],
        createdAt: new Date(),
        messageId: errorId,
      };
      injectedErrorRef.current.set(errorId, Date.now());
      setServerMessages((prev) => [...prev, errorMsg]);
      lastMsgCountRef.current += 1;
      setStreamingMessage(null);
      resetStreamState();
      queuedSendGraceUntilRef.current = 0;
      setIsRunning(false);
    }
  }, [gateway, options?.agentId, resetStreamState, setIsRunning, sendSlashCommand]);

  const cancelRunCore = useCallback(async () => {
    const key = sessionKeyRef.current;
    if (!key) return;
    const runId = activeRunIdRef.current;
    if (runId) cancelledRunIdsRef.current.add(runId);
    queuedSendGraceUntilRef.current = 0;
    clearAutoContinuationPending("cancel-run", key);
    setIsRunning(false);
    activeRunIdRef.current = null;
    // Bump generation so any in-flight fetches from the old run are ignored
    streamGenRef.current += 1;
    const gen = streamGenRef.current;
    // Clear streaming overlay immediately so old text disappears on stop
    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    setStreamingMessage(null);
    resetStreamState();
    // Send the abort FIRST so the server persists partial text before we fetch
    await gateway.request("chat.abort", runId ? { sessionKey: key, runId } : { sessionKey: key });
    // Only fetch if no new run started while we were awaiting the abort
    if (streamGenRef.current === gen) {
      void doFetch();
    }
  }, [gateway, clearAutoContinuationPending, setIsRunning, resetStreamState, doFetch]);
  cancelRunCoreRef.current = cancelRunCore;

  // Mid-run delivery: steer the queue head into the running turn. Only the
  // HEAD is considered (FIFO order must hold), and only plain text messages --
  // commands, attachments and override-carrying sends keep today's
  // hold-until-run-end behaviour. chat.send routes into the auto-reply
  // pipeline where queue mode "steer" (webchat default) injects the message
  // at the next tool-call seam; idempotencyKey doubles as the runId the
  // gateway's "steered" event echoes back to clear the row.
  const steerSendMidRun = useCallback(async () => {
    if (steerSendBusyRef.current || isQueuePausedRef.current) return;
    const activeKey = sessionKeyRef.current;
    // Steer the first NOT-YET-delivering item so the self-chain below drains
    // the ENTIRE queue mid-run, not just the head (already-delivering rows are
    // in flight; skipping them lets the next queued message steer immediately).
    const head = pendingSendsRef.current.find(
      (p) => p.sessionKey === activeKey && p.status !== "delivering",
    );
    if (!head) return;
    const text = head.text.trim();
    // A mid-run steer can only carry TEXT into the running turn. Commands need
    // the command layer (sendSlashCommand) and attachments/images need the
    // full run path, so those keep the hold-until-run-end behaviour.
    // extraSystemPrompt / sessionOverrides (model/effort) cannot apply to an
    // already-running turn anyway, so we do NOT block on them -- they'd only
    // ever matter for a fresh turn, which the user can start when idle.
    const reasons = {
      textLen: text.length,
      isCommand: text.startsWith("/"),
      hasAttach: !!head.attachments?.length,
      hasExtra: !!head.extraSystemPrompt,
      hasOverrides: !!head.sessionOverrides,
      overrides: head.sessionOverrides ?? null,
    };
    const eligible = text.length > 0 && !reasons.isCommand && !reasons.hasAttach;
    if (!eligible) return;

    steerSendBusyRef.current = true;
    syncPendingSends(pendingSendsRef.current.map((p) =>
      p.id === head.id ? { ...p, status: "delivering" as const } : p,
    ));
    chatDebug.log("ui", "steer-send", { sessionKey: activeKey ?? "" }, `id=${head.id}`);
    try {
      const res = await gateway.request("chat.send", {
        sessionKey: head.sessionKey,
        message: head.text,
        idempotencyKey: head.id,
      });
      if (!res.ok) {
        throw new Error((res.error as { message?: string })?.message ?? "steer send failed");
      }
      // Next queued item (if any) can steer too; pi drains them in order.
      if (isMountedRef.current && isRunningRef.current) {
        queueMicrotask(() => {
          void steerSendMidRun();
        });
      }
    } catch (err) {
      chatDebug.log("ui", "steer-send-failed", { sessionKey: activeKey ?? "" },
        err instanceof Error ? err.message : String(err));
      // Revert to queued; the end-of-run pump delivers it normally.
      syncPendingSends(pendingSendsRef.current.map((p) =>
        p.id === head.id ? { ...p, status: undefined } : p,
      ));
    } finally {
      steerSendBusyRef.current = false;
    }
  }, [gateway, syncPendingSends]);

  const pumpSendQueue = useCallback(async () => {
    if (sendBusyRef.current || isQueuePausedRef.current) return;

    if (isRunningRef.current || getActiveAutoContinuationPending()) {
      // Mid-run: deliver into the RUNNING turn via chat.send (queue mode
      // "steer") instead of holding the message until the run ends. The row
      // stays visible as "delivering" until the gateway's "steered" chat
      // event confirms pi drained it at a tool-call seam.
      //
      // Steer whenever a run is active and we're NOT in an auto-continuation
      // window (the client starts the continuation turn itself; steering then
      // would race it). We deliberately do NOT require activeRunIdRef: a run
      // adopted from history/activity has isRunning=true but no local runId,
      // and it is exactly the case we must steer into. The gateway is the
      // authority on whether a live stream exists -- if not, it enqueues the
      // message as a followup (graceful fallback).
      const willSteer = isRunningRef.current && !getActiveAutoContinuationPending();
      if (willSteer) {
        void steerSendMidRun();
      }
      return;
    }

    // Any "delivering" rows surviving to an idle pump are server-owned (the
    // steer either drained or was requeued as a followup turn at run end);
    // re-sending them here would duplicate the message.
    if (pendingSendsRef.current.some((p) => p.status === "delivering")) {
      syncPendingSends(pendingSendsRef.current.filter((p) => p.status !== "delivering"));
    }

    // Origin guard (#119): the in-memory queue can briefly hold another
    // session's items after a chat switch (the frozen-runtime-key window keeps
    // this hook instance mounted while the session key prop changes). Never
    // flush those here -- re-home each to its origin session's stored queue,
    // where the restore effect pumps it when the user returns to that chat.
    const activeKey = sessionKeyRef.current;
    const foreign = pendingSendsRef.current.filter((p) => p.sessionKey !== activeKey);
    if (foreign.length > 0) {
      for (const item of foreign) rehomePendingToOrigin(item);
      syncPendingSends(pendingSendsRef.current.filter((p) => p.sessionKey === activeKey));
      chatDebug.log("ui", "queue-rehomed", { sessionKey: activeKey ?? "" }, `${foreign.length} item(s) returned to origin`);
    }

    const pending = pendingSendsRef.current;
    if (pending.length === 0) return;

    const [next, ...rest] = pending;
    if (!next) return;

    sendBusyRef.current = true;
    syncPendingSends(rest);
    try {
      await performSendMessageNow(next);
    } finally {
      sendBusyRef.current = false;
      if (isMountedRef.current) {
        queueMicrotask(() => {
          void pumpSendQueue();
        });
      }
    }
  }, [getActiveAutoContinuationPending, performSendMessageNow, steerSendMidRun, syncPendingSends]);
  pumpSendQueueRef.current = pumpSendQueue;

  const sendMessage = useCallback(async (
    text: string,
    extraSystemPrompt?: string,
    attachments?: RpcAttachment[],
    displayText?: string,
    options?: SendMessageOptions,
  ) => {
    const key = sessionKeyRef.current;
    if (!key || (!text.trim() && !attachments?.length)) return;

    const pendingId = crypto.randomUUID();
    const preview = options?.suppressPreview
      ? undefined
      : buildOptimisticUserMessage(displayText ?? text, attachments);
    if (preview) {
      preview.messageId = `client:${pendingId}`;
    }
    syncPendingSends([
      ...pendingSendsRef.current,
      {
        id: pendingId,
        // Bind to the session it was composed in (#119): flush paths send to
        // THIS key, never to whatever chat is active when the queue drains.
        sessionKey: key,
        text,
        extraSystemPrompt,
        attachments,
        displayText,
        suppressPreview: options?.suppressPreview,
        sessionOverrides: options?.sessionOverrides,
        preview,
      },
    ]);
    chatDebug.log("ui", "message-enqueued", { sessionKey: key }, `pending=${pendingSendsRef.current.length}`);
    // A deliberate new send resumes a queue the user paused with Stop: they
    // want this message (and the parked ones it rides with) delivered now.
    if (isQueuePausedRef.current) setQueuePaused(false);
    await pumpSendQueue();
  }, [pumpSendQueue, syncPendingSends, setQueuePaused]);

  // A "delivering" row was already steered into the running turn; there is no
  // server-side retraction, so remove/edit/reorder on it would be a false
  // cancel (the message still injects). Guard every mutation at the source.
  const isDelivering = (id: string) =>
    pendingSendsRef.current.find((pending) => pending.id === id)?.status === "delivering";

  const removeQueuedMessage = useCallback((id: string) => {
    if (!id || isDelivering(id)) return;
    syncPendingSends(
      pendingSendsRef.current.filter((pending) => pending.id !== id),
    );
  }, [syncPendingSends]);

  const updateQueuedMessage = useCallback((id: string, text: string, displayText?: string) => {
    if (!id || isDelivering(id)) return;
    syncPendingSends(
      pendingSendsRef.current.map((pending) => {
        if (pending.id !== id) return pending;
        const preview = buildOptimisticUserMessage(displayText ?? text, pending.attachments);
        preview.messageId = `client:${pending.id}`;
        return { ...pending, text, displayText, preview };
      }),
    );
  }, [syncPendingSends]);

  const moveQueuedMessage = useCallback((id: string, targetId: string) => {
    if (!id || !targetId || id === targetId) return;
    if (isDelivering(id) || isDelivering(targetId)) return;
    const next = [...pendingSendsRef.current];
    const fromIndex = next.findIndex((pending) => pending.id === id);
    const toIndex = next.findIndex((pending) => pending.id === targetId);
    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return;
    const [moved] = next.splice(fromIndex, 1);
    if (!moved) return;
    next.splice(toIndex, 0, moved);
    syncPendingSends(next);
  }, [syncPendingSends]);

  const clearQueuedMessages = useCallback(() => {
    // Keep delivering rows: they are already in flight and clear on their own
    // "steered" event.
    syncPendingSends(pendingSendsRef.current.filter((pending) => pending.status === "delivering"));
    setEditingQueuedId(null);
  }, [syncPendingSends, setEditingQueuedId]);

  const startEditingQueued = useCallback((id: string) => {
    if (isDelivering(id)) return;
    setEditingQueuedId(id);
  }, [setEditingQueuedId]);

  const stopEditingQueued = useCallback(() => {
    setEditingQueuedId(null);
  }, [setEditingQueuedId]);

  const pauseQueue = useCallback(() => {
    setQueuePaused(true);
  }, [setQueuePaused]);

  const resumeQueue = useCallback(() => {
    setQueuePaused(false);
    if (isMountedRef.current) {
      if (queuePumpTimerRef.current) {
        clearTimeout(queuePumpTimerRef.current);
        queuePumpTimerRef.current = null;
      }
      queueMicrotask(() => {
        void pumpSendQueueRef.current?.();
      });
    }
  }, [setQueuePaused]);

  const sendNowFromQueue = useCallback(async (id: string) => {
    const item = pendingSendsRef.current.find((p) => p.id === id);
    if (!item) return;
    // Origin-bound (#119): "send now" delivers to the chat the message was
    // composed in. A foreign item (stale queue during a chat switch) is
    // re-homed to its origin's stored queue rather than sent anywhere.
    const key = item.sessionKey;
    if (!key) return;
    if (key !== sessionKeyRef.current) {
      syncPendingSends(pendingSendsRef.current.filter((p) => p.id !== id));
      rehomePendingToOrigin(item);
      return;
    }
    // Pull it out of the queue -- no optimistic message. The item was
    // visible in the queue panel; it will appear in the chat thread once
    // the next fetch picks it up from the server (~200ms). This avoids
    // duplication from mismatched client/server message IDs.
    syncPendingSends(pendingSendsRef.current.filter((p) => p.id !== id));
    // Fire the RPC. The server appends it to the transcript.
    const gatewayAttachments = item.attachments
      ?.filter((att) => att.content && (att.mimeType.startsWith("image/") || att.mimeType.startsWith("audio/")))
      .map((att) => ({ mimeType: att.mimeType, content: att.content!, fileName: att.fileName }));
    try {
      (window as unknown as { __lastRpc?: unknown }).__lastRpc = {
        fn: "sendPendingOrImmediate(1660)",
        hasExtra: !!item.extraSystemPrompt,
        extraLen: item.extraSystemPrompt?.length ?? 0,
        idempotencyKey: item.id,
      };
    } catch { /* ignore */ }
    if (item.text.trimStart().startsWith("/")) {
      await sendSlashCommand(item);
      return;
    }
    await gateway.request("agent", {
      message: appendClientIdMarker(item.text, item.id),
      agentId: options?.agentId || undefined,
      sessionKey: key,
      ...(item.extraSystemPrompt ? { extraSystemPrompt: item.extraSystemPrompt } : {}),
      ...(gatewayAttachments?.length ? { attachments: gatewayAttachments } : {}),
      ...(item.sessionOverrides ? { sessionOverrides: item.sessionOverrides } : {}),
      idempotencyKey: item.id,
    });
  }, [syncPendingSends, gateway, options?.agentId, sendSlashCommand]);

  // -------------------------------------------------------------------------
  // Combined output
  // -------------------------------------------------------------------------

  // Strip artifact blocks from completed server messages so raw
  // :::artifact{...}::: directives don't show in chat history.
  // Uses the pure stripAssistantText callback (no side effects) so it's
  // safe to call inside useMemo during the render phase.
  const stripRef = useRef(options?.stripAssistantText);
  stripRef.current = options?.stripAssistantText;

  const transformedServer = useMemo(() => {
    // Prepend on-demand older pages; poll/stream still operate on serverMessages.
    const base = combineOlderServer(olderMessages, serverMessages);
    const strip = stripRef.current;
    if (!strip) return base;
    return base.map((msg) => {
      if (msg.role !== "assistant") return msg;
      // String content
      if (typeof msg.content === "string") {
        const transformed = strip(msg.content);
        return transformed === msg.content ? msg : { ...msg, content: transformed };
      }
      // Array content -- transform text blocks
      if (Array.isArray(msg.content)) {
        let changed = false;
        const blocks = msg.content.map((block) => {
          if (block.type === "text" && typeof block.text === "string") {
            const transformed = strip(block.text);
            if (transformed !== block.text) {
              changed = true;
              return { ...block, text: transformed };
            }
          }
          return block;
        });
        return changed ? { ...msg, content: blocks } : msg;
      }
      return msg;
    });
  }, [serverMessages, olderMessages]);

  // Merge server messages with the in-progress streaming message.
  //
  // Key insight: the gateway stores each API turn as a separate assistant
  // message, so mid-run the server already has earlier turns. The streaming
  // overlay contains the *current* turn's text + tools. Rather than appending
  // the overlay as a separate message (which creates duplicate bubbles), we
  // merge its content blocks into the last server assistant message. This
  // produces one cohesive assistant message with all turns' content.
  const mergedMessages = useMemo(() => {
    if (!streamingMessage) {
      chatDebug.log("state", "merge:no-overlay", undefined,
        `server=${transformedServer.length}`);
      return transformedServer;
    }

    // Extract info from streaming overlay
    const streamBlocks: ChatContentBlock[] = Array.isArray(streamingMessage.content)
      ? streamingMessage.content as ChatContentBlock[]
      : [];
    const streamText = streamBlocks
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text)
      .join("");
    const streamToolUseBlocks = streamBlocks.filter((b) => b.type === "tool_use");

    // If the overlay is empty (no text, no tools), skip it entirely
    if (!streamText && streamToolUseBlocks.length === 0) {
      chatDebug.log("state", "merge:empty-overlay", undefined,
        `server=${transformedServer.length} (overlay empty)`);
      return transformedServer;
    }

    // Find the last assistant message in server history (may not be the very
    // last message -- tool_result messages with role=user can follow it).
    // BUT: only merge if the assistant message belongs to the *current* turn.
    // If a real user message (not tool_result) follows it, the assistant is
    // from a previous turn and we must append the overlay as a new message.
    let lastAssistantIdx = -1;
    let lastRealUserIdx = -1;
    for (let i = transformedServer.length - 1; i >= 0; i--) {
      if (lastAssistantIdx < 0 && transformedServer[i].role === "assistant") {
        lastAssistantIdx = i;
      }
      if (lastRealUserIdx < 0 && transformedServer[i].role === "user") {
        const content = transformedServer[i].content;
        const contentBlocks: ChatContentBlock[] = Array.isArray(content)
          ? content as ChatContentBlock[]
          : [];
        const isToolResult = Array.isArray(content) &&
          contentBlocks.length > 0 &&
          contentBlocks.every((block) => block.type === "tool_result");
        if (!isToolResult) lastRealUserIdx = i;
      }
    }

    // Only merge if the last assistant is from the current turn (after last user msg)
    const canMerge = lastAssistantIdx >= 0 && lastAssistantIdx > lastRealUserIdx;
    const last = canMerge ? transformedServer[lastAssistantIdx] : null;

    // If we found a current-turn assistant message, merge the overlay into it.
    if (last) {
      const lastBlocks: ChatContentBlock[] = typeof last.content === "string"
        ? [{ type: "text", text: last.content }]
        : Array.isArray(last.content)
          ? last.content as ChatContentBlock[]
          : [];
      // Collect text from ALL server assistant messages (merged later by
      // convertToThreadMessages) to properly dedup the overlay.
      let allAssistantText = "";
      const allToolIds = new Set<string>();
      for (const msg of transformedServer) {
        if (msg.role !== "assistant") continue;
        const blocks: ChatContentBlock[] = typeof msg.content === "string"
          ? [{ type: "text", text: msg.content }]
          : Array.isArray(msg.content)
            ? msg.content as ChatContentBlock[]
            : [];
        for (const b of blocks) {
          if (b.type === "text" && b.text) allAssistantText += b.text;
          if ((b.type === "tool_use" || b.type === "toolCall") && b.id) allToolIds.add(b.id);
        }
      }

      // Check if the overlay is fully contained (text + tools already in server)
      const textContained = !streamText || (allAssistantText && allAssistantText.includes(streamText));
      const toolsContained = streamToolUseBlocks.every((b) => b.id && allToolIds.has(b.id));
      if (textContained && toolsContained) {
        chatDebug.log("state", "merge:dedup", undefined,
          `server=${transformedServer.length} (overlay fully contained)`);
        return transformedServer;
      }

      // Merge: append only NEW blocks from the overlay that aren't already
      // in the server message (dedup by tool_use id, skip text if contained).
      const newBlocks: ChatContentBlock[] = [];
      for (const block of streamBlocks) {
        if (block.type === "tool_use" && block.id && allToolIds.has(block.id)) {
          continue; // tool already in server
        }
        if (block.type === "tool_result") {
          const refId = block.tool_use_id;
          if (refId && allToolIds.has(refId)) continue;
        }
        if (block.type === "text") {
          if (block.text && allAssistantText && allAssistantText.includes(block.text)) continue;
        }
        newBlocks.push(block);
      }

      if (newBlocks.length === 0) {
        chatDebug.log("state", "merge:dedup-blocks", undefined,
          `server=${transformedServer.length} (all overlay blocks already in server)`);
        return transformedServer;
      }

      const merged: RawChatMessage = {
        ...last,
        content: [...lastBlocks, ...newBlocks],
        createdAt: streamingMessage.createdAt ?? last.createdAt,
      };

      chatDebug.log("state", "merge:into-last", undefined,
        `server=${transformedServer.length} +${newBlocks.length} blocks (text=${streamText.length} tools=${streamToolUseBlocks.length})`);
      return [
        ...transformedServer.slice(0, lastAssistantIdx),
        merged,
        ...transformedServer.slice(lastAssistantIdx + 1),
      ];
    }

    // No server assistant message to merge into -- append as new message
    chatDebug.log("state", "merge:append-overlay", undefined,
      `server=${transformedServer.length} +overlay(text=${streamText.length} tools=${streamToolUseBlocks.length})`);
    return [...transformedServer, streamingMessage];
  }, [transformedServer, streamingMessage]);

  const queuedMessages = useMemo<QueuedChatMessagePreview[]>(
    () => pendingSends
      .filter((pending) => Boolean(pending.preview))
      .map((pending) => ({ id: pending.id, preview: pending.preview!, status: pending.status })),
    [pendingSends],
  );
  const queuedCount = queuedMessages.length;

  // Server-backed load-older: fetch the page just before the oldest loaded seq
  // via chat.history.page and prepend it. No-op once seq 1 (start of history)
  // is loaded. Guarded against concurrent calls and mid-fetch session switches.
  const oldestLoadedSeq = useMemo(
    () => minTranscriptSeq(combineOlderServer(olderMessages, serverMessages)),
    [olderMessages, serverMessages],
  );
  const hasMoreOlder = oldestLoadedSeq != null && oldestLoadedSeq > 1;
  // Returns the number of older messages actually prepended, so the caller can
  // widen its render window by exactly that many (older messages land at the
  // front; the window slices from the end, so it must grow to reveal them).
  const loadOlder = useCallback(async (): Promise<number> => {
    const key = sessionKeyRef.current;
    if (!key || gateway.status !== "connected" || loadingOlderRef.current) return 0;
    const oldest = minTranscriptSeq([...olderMessagesRef.current, ...serverMessagesRef.current]);
    if (oldest == null || oldest <= 1) return 0; // already at the start of history
    loadingOlderRef.current = true;
    try {
      const res = await gateway.request("chat.history.page", {
        sessionKey: key,
        before: oldest,
        limit: OLDER_PAGE_SIZE,
      });
      if (!res.ok || !res.payload || !isMountedRef.current || sessionKeyRef.current !== key) return 0;
      const rawPage = (res.payload as { messages?: Record<string, unknown>[] }).messages ?? [];
      const mapped = mapRawChatMessages(rawPage);
      if (mapped.length === 0) {
        // An empty older page means the server found nothing renderable below
        // `oldest` (it walks past suppressed switch markers, so it never returns
        // a spuriously-empty page while real older content still exists). So we
        // are at the true start of history: cover every seq below the current
        // floor (1..oldest-1) — which subsumes any hidden/synthetic rows the
        // page did carry, e.g. the kickoff at seq 1 or suppressed session-open
        // model/effort markers — so minTranscriptSeq drops to 1, hasMoreOlder
        // goes false, and the spinner clears instead of re-requesting the same
        // all-suppressed prefix forever.
        const coveredSeqs = Array.from({ length: oldest - 1 }, (_, i) => i + 1);
        if (coveredSeqs.length > 0) {
          const foldOntoFirst = (list: RawChatMessage[]): RawChatMessage[] => {
            if (list.length === 0) return list;
            const [first, ...rest] = list;
            return [{ ...first, coveredSeqs: [...(first.coveredSeqs ?? []), ...coveredSeqs] }, ...rest];
          };
          if (olderMessagesRef.current.length > 0) {
            setOlderMessages((prev) => foldOntoFirst(prev));
          } else {
            setServerMessages((prev) => foldOntoFirst(prev));
          }
        }
        return 0;
      }
      const withAttachments = await injectPersistedAttachments(mapped, gateway);
      if (!isMountedRef.current || sessionKeyRef.current !== key) return 0;
      // De-dup against everything already loaded (older + polled tail).
      const have = new Set(
        [...olderMessagesRef.current, ...serverMessagesRef.current].map((m) => m.messageId).filter(Boolean),
      );
      const fresh = withAttachments.filter((m) => !m.messageId || !have.has(m.messageId));
      if (fresh.length > 0) setOlderMessages((prev) => [...fresh, ...prev]);
      return fresh.length;
    } catch {
      return 0; // best-effort; the user can retry by scrolling again
    } finally {
      loadingOlderRef.current = false;
    }
  }, [gateway]);

  const messages = mergedMessages;

  const cancelRun = useCallback(async () => {
    const key = sessionKeyRef.current;
    const hasQueued = pendingSendsRef.current.some((p) => p.sessionKey === key);
    // Stop must PAUSE the queue, not deliver or drop it. Do this SYNCHRONOUSLY
    // and BEFORE the abort: the server's "aborted" broadcast fires a queue pump,
    // and an unpaused idle pump drops the in-flight rows and sends the rest --
    // which wiped the whole queue on Stop. setQueuePaused flips the ref
    // immediately, so any racing pump early-returns and the queue survives.
    if (hasQueued) {
      // Revert any in-flight ("delivering") steer back to a normal queued row
      // and hold the whole queue. Nothing auto-restarts; the user resumes when
      // they want (Resume button, or by sending again). The gateway also
      // broadcasts "paused" for other clients viewing this session.
      syncPendingSends(
        pendingSendsRef.current.map((p) =>
          p.status === "delivering" ? { ...p, status: undefined } : p,
        ),
      );
      setQueuePaused(true);
    }
    await cancelRunCore();
    if (!isMountedRef.current) return;
    if (queuePumpTimerRef.current) {
      clearTimeout(queuePumpTimerRef.current);
      queuePumpTimerRef.current = null;
    }
    // No queue to hold: keep the old behaviour (a no-op pump).
    if (!hasQueued) {
      void pumpSendQueue();
    }
  }, [cancelRunCore, pumpSendQueue, syncPendingSends, setQueuePaused]);

  return {
    messages,
    queuedMessages,
    queuedCount,
    isRunning,
    isLoadingHistory,
    isQueuePaused,
    modelOverride,
    sessionThinkingLevel,
    sessionFastMode,
    sessionModelFallback,
    hasMoreOlder,
    loadOlder,
    sendMessage,
    removeQueuedMessage,
    updateQueuedMessage,
    moveQueuedMessage,
    clearQueuedMessages,
    editingQueuedId,
    startEditingQueued,
    stopEditingQueued,
    sendNowFromQueue,
    pauseQueue,
    resumeQueue,
    cancelRun,
  };
}
