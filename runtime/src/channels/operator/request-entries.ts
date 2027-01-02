/**
 * `operator-request` transcript entries: what links an operator request to the
 * chats it touches.
 *
 * An agent that asked the operator something from a chat used to hear back
 * only inside `operator_ask`'s sixty-second wait. A later answer was saved on
 * the request row and nobody was told, while the reply itself landed in the
 * channel's own conversation (Telegram's is usually `agent:main:main`), whose
 * copy of the question named neither the chat nor the request (mai,
 * 2026-09-26). Three entries close that loop:
 *
 * - `sent`, appended to the channel's own conversation beside the copy of the
 *   outbound message, names the chat and request it came from.
 * - `answered`, delivered to the asking chat as a turn, carries the question
 *   and the answer, whenever and wherever the operator answered.
 * - `routed`, appended to the channel's own conversation when the operator's
 *   reply there was passed on, tells that conversation not to redo the work.
 * - `explain`, delivered to the asking chat as a turn when the operator pressed
 *   "Explain more" on its question: not an answer, a request to explain it.
 *
 * The routing is by the request's source, so it is the same for every channel
 * that can carry a reply: the per-channel adapters only decide WHICH request a
 * reply answers, and `respondToOperatorRequest` hands every answer, from any
 * channel, the in-app bell or a harness, to the source callback below.
 *
 * Follows `vault/approval-entries.ts`: one entry type with an `event`, a
 * `rollupKey` per request with `modelContextLimit: 1`, and the session writers
 * injected at gateway boot (`installOperatorChatBridge`) rather than imported,
 * because the registry is reached from the plugin graph and must not pull the
 * session-input stack into it. Nothing installed is a no-op by design.
 */

import { randomUUID } from "node:crypto";
import type { SessionSystemInput } from "../../agents/session-input/types.js";
import { ARC_APP_SOURCE_CHANNEL } from "../../apps/permissions/index.js";
import { MCP_CHANNEL_ID } from "../../canon/channel-ids.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import type { SystemSeverity } from "../../sessions/system-entry.js";
import type { ScheduledJobMakers } from "../../sessions/turn-scheduled-jobs.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { quoteAnswerPersonForModel, sanitizeAnswerPersonForModel } from "./answer-person.js";
import type { InboxBodyCardSnapshot } from "./card-lifting.js";
import type {
  InboxHeldReply,
  InboxOptionFromCard,
  InboxThreadMessage,
  InboxThreadPointer,
  InboxThreadReplyTarget,
  OperatorReplyAttachmentRef,
} from "./inbox-conversation-contract.js";
import { renderInboxThreadSection, type InboxThreadSection } from "./inbox-thread-section.js";
import type { OperatorAnswerMeta, OperatorAnswerSender, OperatorRequest, OperatorRequestSource } from "./registry.js";

export const OPERATOR_REQUEST_ENTRY_TYPE = "operator-request";

/** How long an agent's question waits for an answer when it names no deadline. */
export const AGENT_ASK_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

const MAX_EXCERPT = 280;
const MAX_QUESTION = 2000;
const MAX_ANSWER = 4000;

export type OperatorRequestEntryEvent =
  | "sent"
  | "answered"
  | "dismissed"
  | "closed"
  | "withdrawn"
  | "reply"
  | "routed"
  | "expired"
  | "explain";

export type OperatorRequestEntryData = {
  source: "operator-request";
  event: OperatorRequestEntryEvent;
  requestId: string;
  /** `ask` when something waits for the answer, `notice` for a one-way message. */
  kind: "ask" | "notice";
  /** Who the request is from, in words: an agent's chat, a flow, a harness. */
  fromLabel: string;
  /** The asking chat, for an agent request made from one. */
  fromSessionKey?: string;
  /** Where the answer or the press came from (`answered`, `routed`, `explain`): a channel id, `in-app` or `mcp`. */
  via?: string;
  /** What the UI shows; the model reads the entry text instead. */
  uiMessage: string;
  /** Entry deadline carried on reply turns so the agent sees time remaining. */
  deadline?: string;
  /** Bounded question excerpt carried on `answered` turns so a delivery-failure notice can name the question. */
  questionText?: string;
  /** Operator's answer (pressed choice or typed text) carried on `answered` turns. */
  answerText?: string;
  /** Operator's message text on `reply` turns so `operator.inboxThread` can read it back cleanly. */
  replyText?: string;
  /** Workspace attachment refs carried on `reply` turns. */
  attachments?: OperatorReplyAttachmentRef[];
  /** Lifted body-card choice that was pressed alongside answering this entry. */
  fromCard?: InboxOptionFromCard;
};

export type OperatorReplyTurnDeliveryParams = {
  sessionKey: string;
  idempotencyKey: string;
  /** Always `"defer"`: follow-up turn only, never steered into an active run. */
  steerMode: "defer";
  /** Clean operator message text (may be empty if attachments are present). */
  operatorText: string;
  /** Structured entry + recent thread context carried so busy/compacted/restarted agents stay in context. */
  entryContextText: string;
  /** Where `entryContextText` holds the recent thread, so the queue can bring it up to date before the turn runs. */
  threadSection?: InboxThreadSection;
  /** Optional workspace attachment references prepared by the session-input queue. */
  attachments?: OperatorReplyAttachmentRef[];
  /** Explicit origin (`"operator"` for direct operator/own-app to asking chat, `"api"` otherwise). */
  origin?: MessageOrigin;
  /** Whether the reply target is the same chat that created the Inbox entry. */
  sameAsAsker?: boolean;
  /** Metadata stamped onto the entry record when written as a system entry. */
  data: OperatorRequestEntryData;
};

export type OperatorReplyTurnDeliveryResult = {
  delivered: boolean;
  /** Why the reply was refused, in words for the person. */
  refusal?: string;
  /** Machine error code for `refusal` (defaults to `"attachment_refused"` for file refusals). */
  refusalError?: string;
  /** The agent run's dispatch/run id (matches `chat` events and `onChatReplyFinal.runId`). */
  runId?: string;
  /** The session's active transcript `sessionId` at dispatch time. */
  sessionId?: string;
  /** The `clientMessageId` / `idempotencyKey` written onto the operator turn in the transcript. */
  userMessageId?: string;
};

export type OperatorReplySessionResolution =
  | {
      ok: true;
      sessionKey: string;
      sessionId: string;
      /** True when a fallback session (another live one or a newly created one) replaced the prior target. */
      changed: boolean;
      /** True when a fresh session was created and must be seeded with the entry + thread. */
      createdFresh: boolean;
    }
  | { ok: false; error: string; message: string };

export type OperatorChatBridge = {
  appendPassive: (params: {
    sessionKey: string;
    type: string;
    text: string;
    severity: SystemSeverity;
    rollupKey: string;
    modelContextLimit: number;
    data: Record<string, unknown>;
    idempotencyKey: string;
  }) => Promise<unknown>;
  deliverTurn: (params: {
    sessionKey: string;
    idempotencyKey: string;
    steerMode: "interrupt" | "defer";
    input: {
      kind: "system";
      type: string;
      text: string;
      severity: SystemSeverity;
      rollupKey: string;
      modelContextLimit: number;
      data: Record<string, unknown>;
      /**
       * The turn's explicit origin (`sessions/message-origin.ts`): `"operator"`
       * when answered or dismissed directly over the operator's own connection
       * for the asking chat itself, a runtime-narrowed notice origin for
       * same-session withdrawal notices, or an explicit outside origin (`"api"`,
       * `"contact"`, etc.) for non-operator callers, cross-session `replyTo`
       * turns, and agent-initiated `closed`/`withdrawn` notices so they never
       * inherit the target chat's last turn.
       */
      origin?: MessageOrigin;
      scheduledJobs?: string[];
      scheduledJobMakers?: ScheduledJobMakers;
    };
  }) => Promise<unknown>;
  /**
   * Resolve the origin and scheduled-job lineage for a runtime-authored
   * operator-request notice (such as `withdrawn`) using
   * `runtimeNoticeOriginForSession` (narrowed by both session ceiling and
   * latest verified turn stamp). Absent or throwing fails closed.
   */
  resolveNoticeOrigin?: (params: { sessionKey: string; sourceSessionKeys?: readonly string[] }) => {
    origin?: MessageOrigin;
    scheduledJobs?: string[];
    scheduledJobMakers?: ScheduledJobMakers;
  };
  /**
   * Dedicated follow-up-only (`steerMode: "defer"`) reply delivery for
   * `operator.replyToRequest`, supporting workspace attachments and returning
   * the queued run's real `runId` + `sessionId` + `userMessageId`.
   */
  deliverReplyTurn?: (params: OperatorReplyTurnDeliveryParams) => Promise<OperatorReplyTurnDeliveryResult>;
  /**
   * Resolve a live target session for an inbox reply, strictly enforcing same-agent:
   * - If `preferredSessionKey` is live (and belongs to `agentId`), reuse it.
   * - Else (unless `preferFresh` is true for a flow owner's first reply), find
   *   another live session of the exact same `agentId` in `projectId` and in
   *   `askingSessionKey`'s tree.
   * - Else create a fresh session of that exact `agentId` filed in `projectId`.
   * Never returns a session belonging to a different agent.
   */
  resolveReplySession?: (params: {
    agentId: string;
    preferredSessionKey?: string;
    askingSessionKey?: string;
    projectId?: string;
    label?: string;
    preferFresh?: boolean;
    operatorText?: string;
    attachments?: OperatorReplyAttachmentRef[];
  }) => Promise<OperatorReplySessionResolution>;
  /** Read-only inspection of the entry's reply target for `operator.inboxThread` (never creates a session). */
  inspectReplyTarget?: (params: { agentId: string; sessionKey?: string }) => InboxThreadReplyTarget | null;
  /** Read one pointed turn from `(sessionKey, sessionId)` transcript, stripping non-card tool steps. */
  readThreadTurn?: (pointer: InboxThreadPointer) => Promise<InboxThreadMessage[]>;
  /** Read held and outage-waiting Inbox replies/answers from `session_input_queue`, grouped by `requestId`. */
  listHeldReplies?: (requestIds?: readonly string[]) => ReadonlyMap<string, InboxHeldReply[]>;
  /** Retry a held Inbox reply/answer (new `runDispatchId`) or pull forward a waiting row ("Run now"). */
  retryHeldReply?: (params: { requestId: string; idempotencyKey?: string; deliveryId?: string }) => Promise<
    | {
        retried: true;
        previousState: "held" | "waiting";
        deliveryId: string;
        sessionKey: string;
        idempotencyKey: string;
        runDispatchId: string;
        kind: "reply" | "answer";
      }
    | { retried: false }
  >;
  /** Discard a held or waiting Inbox reply/answer via `sessionInputService.cancel`. */
  discardHeldReply?: (params: { requestId: string; idempotencyKey?: string; deliveryId?: string }) => Promise<
    | {
        discarded: true;
        deliveryId: string;
        sessionKey: string;
        idempotencyKey: string;
        kind: "reply" | "answer";
        hasMoreHeld: boolean;
      }
    | { discarded: false }
  >;
  /** Preserve held reply words in a chat notice and drop held queue rows when an entry settles. */
  settleHeldRepliesForEntry?: (params: { requestId: string; includeAnswers?: boolean }) => Promise<number>;
  /** Read a `ui_show` card snapshot from `ui_instances` for body-card choice lifting and revision capture. */
  getBodyCard?: (uiId: string) => InboxBodyCardSnapshot | null;
  /** Record a lifted body-card choice press in `ui_instances` (`open -> answered`). */
  recordCardResponse?: (params: {
    uiId: string;
    action: string;
    requestId: string;
    expectRevision?: number;
  }) => boolean;
  /** The chat's title, when it has one. Synchronous, so a caller can enqueue without yielding. */
  chatTitle: (sessionKey: string) => string | undefined;
  /**
   * Whether `askingSessionKey` may set `replyTo` to `replyToSessionKey`: true
   * only when `replyToSessionKey` sits on `askingSessionKey`'s lead chain or is
   * one of its own descendants (`isSessionAncestor` over the stored session
   * rows) AND belongs to the same agent. Absent or throwing fails closed.
   */
  canReplyToSession?: (askingSessionKey: string, replyToSessionKey: string) => boolean;
  /** Whether a channel (and account) renders buttons. Absent: none do. */
  channelHasButtons?: (channel: string, accountId?: string) => boolean;
  /**
   * What a channel declares it can show: markdown (its outbound sends
   * markdown) and a native reply that reaches the message it answers.
   * Undefined for a channel the gateway does not know.
   */
  channelFormatting?: (channel: string) => { markdown: boolean; nativeReply: boolean } | undefined;
  editMessage?: (params: {
    channel: string;
    accountId?: string;
    conversationId: string;
    messageId: string;
    text: string;
  }) => Promise<boolean>;
  warn?: (message: string) => void;
};

/**
 * Pure. The queued system input a bridge's `deliverTurn` hands the session-input queue (`gateway/server.impl.ts`):
 * the entry's own fields, and the operator's origin only when the entry carries it (`returnOperatorAnswerToChat`). One
 * place, so the stamp is never dropped on the way (T-7c41d2e9a8b3). The type is the queue's, imported as a type only:
 * nothing of the session-input stack is loaded here.
 */
export function operatorRequestTurnInput(
  input: Parameters<OperatorChatBridge["deliverTurn"]>[0]["input"],
): SessionSystemInput {
  return {
    kind: "system",
    type: OPERATOR_REQUEST_ENTRY_TYPE,
    text: input.text,
    severity: input.severity,
    rollupKey: input.rollupKey,
    modelContextLimit: input.modelContextLimit,
    data: input.data,
    ...(input.origin ? { origin: input.origin } : {}),
    ...(input.scheduledJobs?.length ? { scheduledJobs: input.scheduledJobs } : {}),
    ...(input.scheduledJobMakers ? { scheduledJobMakers: input.scheduledJobMakers } : {}),
  };
}

/**
 * On `globalThis`: the plugin loader compiles this module a second time in its
 * own registry, and the bridge the gateway installs must be the one the plugin
 * graph's copy of the registry reads. Same reason as the registry's own state.
 */
const bridgeSlot = resolveGlobalSingleton<{ current?: OperatorChatBridge }>(
  Symbol.for("player-one.operator-channel.chat-bridge"),
  () => ({}),
);

/** Whether choices can go out as buttons on this channel and account. */
export function operatorChannelHasButtons(channel: string, accountId?: string): boolean {
  try {
    return bridgeSlot.current?.channelHasButtons?.(channel, accountId) === true;
  } catch {
    return false;
  }
}

/**
 * How to format text for a channel, from what the channel declares. The
 * in-app inbox renders markdown and has its own reply box. A channel nothing
 * is known about gets plain text and no reply mark, the safe reading.
 */
export function operatorChannelFormatting(channel: string): {
  markdown: boolean;
  nativeReply: boolean;
} {
  const id = channel.trim().toLowerCase();
  if (id === "in-app") {
    return { markdown: true, nativeReply: false };
  }
  try {
    return bridgeSlot.current?.channelFormatting?.(id) ?? { markdown: false, nativeReply: false };
  } catch {
    return { markdown: false, nativeReply: false };
  }
}

/** Install the gateway's session writers. Returns an uninstall function. */
export function installOperatorChatBridge(bridge: OperatorChatBridge): () => void {
  bridgeSlot.current = bridge;
  return () => {
    if (bridgeSlot.current === bridge) {
      bridgeSlot.current = undefined;
    }
  };
}

function bounded(value: string | undefined, limit: number): string {
  const trimmed = (value ?? "").trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
}

function sameChat(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
}

function rollupKey(requestId: string): string {
  return `${OPERATOR_REQUEST_ENTRY_TYPE}:${requestId}`;
}

/** Non-conversational / internal agent ids that can never receive an inbox reply. */
const DISALLOWED_REPLY_AGENT_IDS = new Set(["passthrough", "engram", "system", "ui"]);

function normalizeReplyAgentId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed || DISALLOWED_REPLY_AGENT_IDS.has(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/** The asking chat, when the request came from an agent working in one. */
export function operatorRequestSourceChat(source: OperatorRequestSource): string | undefined {
  return source.kind === "agent" && source.sessionKey?.trim() ? source.sessionKey.trim() : undefined;
}

/**
 * The declared owner agent of a flow entry, when `askHuman` explicitly recorded
 * `ownerAgentId` on the source. Never falls back to `flow_runs.agentId` or `"main"`,
 * and excludes passthrough/engram.
 */
export function operatorRequestFlowOwnerAgent(source: OperatorRequestSource): string | undefined {
  if (source.kind !== "flow") {
    return undefined;
  }
  return normalizeReplyAgentId(source.ownerAgentId);
}

/**
 * The single agent that owns replies for this entry, or undefined when the entry
 * is buttons-only (flows with no declared owner agent, jobs, cron, webhooks,
 * Arc notices, harness rows, or agent requests with no chat).
 */
export function operatorRequestAgentId(request: Pick<OperatorRequest, "source" | "replyTo">): string | undefined {
  if (request.source.kind === "agent") {
    // Always derive the owning agent from the entry's asker (`source.sessionKey`
    // or `source.agentId`), never from a legacy step-1 cross-agent `replyTo`.
    const askerChat = operatorRequestSourceChat(request.source);
    const fromAsker = askerChat ? parseAgentSessionKey(askerChat)?.agentId : undefined;
    return normalizeReplyAgentId(fromAsker ?? request.source.agentId);
  }
  if (request.source.kind === "flow") {
    return operatorRequestFlowOwnerAgent(request.source);
  }
  return undefined;
}

/** True when the entry supports conversational replies (agent chat or flow with declared owner agent). */
export function operatorRequestCanReply(request: Pick<OperatorRequest, "source" | "replyTo">): boolean {
  return operatorRequestAgentId(request) !== undefined;
}

/**
 * The session key an entry's outcomes route to: explicit `replyTo` when set,
 * otherwise the creating agent chat (`source.sessionKey`).
 */
export function operatorRequestReplyTarget(request: Pick<OperatorRequest, "source" | "replyTo">): string | undefined {
  const explicit = request.replyTo?.trim();
  return explicit || operatorRequestSourceChat(request.source);
}

/**
 * The preferred session key for conversational inbox replies (`operator.replyToRequest`
 * / `operator.inboxThread`). Enforces same-agent-only even on legacy step-1 rows that
 * recorded a cross-agent `replyTo`: if `replyTo` belongs to a different agent than
 * `operatorRequestAgentId(request)`, it is ignored so replies fall back to the asker's
 * own agent (same session, another live same-agent session, or a fresh session).
 */
export function operatorRequestSameAgentReplyTarget(
  request: Pick<OperatorRequest, "source" | "replyTo">,
): string | undefined {
  const ownerAgentId = operatorRequestAgentId(request);
  if (!ownerAgentId) {
    return undefined;
  }
  const explicit = request.replyTo?.trim();
  if (explicit) {
    const parsedReplyAgent = parseAgentSessionKey(explicit)?.agentId;
    if (parsedReplyAgent === ownerAgentId) {
      return explicit;
    }
    // Legacy cross-agent replyTo: treat as ended so fallback routes to `ownerAgentId`.
    return undefined;
  }
  const askerChat = operatorRequestSourceChat(request.source);
  if (askerChat) {
    const parsedAskerAgent = parseAgentSessionKey(askerChat)?.agentId;
    if (!parsedAskerAgent || parsedAskerAgent === ownerAgentId) {
      return askerChat;
    }
  }
  return undefined;
}

/**
 * True when two session keys belong to the exact same agent (`agent:<id>:...`).
 * Fails closed if either key does not name an agent.
 */
export function isSameAgentSessionKey(a: string, b: string): boolean {
  const agentA = parseAgentSessionKey(a)?.agentId;
  const agentB = parseAgentSessionKey(b)?.agentId;
  return Boolean(agentA && agentB && agentA === agentB);
}

/**
 * Whether `creatingChat` may route an inbox entry's outcomes (`replyTo`) to
 * `replyTo`:
 * - the creating chat itself is always allowed;
 * - any other session is allowed ONLY when it belongs to the EXACT SAME AGENT
 *   as `creatingChat` AND the gateway bridge's tree checker (`canReplyToSession`,
 *   backed by `isSessionAncestor` over the stored session rows) proves `replyTo`
 *   sits on `creatingChat`'s lead chain or is one of its own descendants.
 *   Never allows routing to a different agent, even under the same lead.
 *   Fails closed when no checker is installed or it throws.
 */
export function isAllowedInboxReplyTo(
  creatingChat: string,
  replyTo: string,
  checker?: (askingSessionKey: string, replyToSessionKey: string) => boolean,
): boolean {
  const creator = creatingChat.trim();
  const target = replyTo.trim();
  if (!creator || !target) {
    return false;
  }
  if (sameChat(creator, target)) {
    return true;
  }
  if (!isSameAgentSessionKey(creator, target)) {
    return false;
  }
  const check = checker ?? bridgeSlot.current?.canReplyToSession;
  if (!check) {
    return false;
  }
  try {
    return check(creator, target) === true;
  } catch {
    return false;
  }
}

/** Read one `ui_show` card snapshot through the installed gateway bridge, or null. */
export function getInboxBodyCard(uiId: string): InboxBodyCardSnapshot | null {
  try {
    return bridgeSlot.current?.getBodyCard?.(uiId) ?? null;
  } catch {
    return null;
  }
}

/** Record a lifted body-card choice press through the installed gateway bridge. */
export function recordInboxBodyCardResponse(params: {
  uiId: string;
  action: string;
  requestId: string;
  expectRevision?: number;
}): boolean {
  try {
    return bridgeSlot.current?.recordCardResponse?.(params) === true;
  } catch {
    return false;
  }
}

/** Read-only inspection of the entry's reply target for `operator.inboxThread` (never creates a session). */
export function inspectInboxReplyTarget(
  request: Pick<OperatorRequest, "source" | "replyTo">,
): InboxThreadReplyTarget | undefined {
  const agentId = operatorRequestAgentId(request);
  if (!agentId) {
    return undefined;
  }
  const sessionKey = operatorRequestSameAgentReplyTarget(request);
  const bridge = bridgeSlot.current;
  if (bridge?.inspectReplyTarget) {
    try {
      const inspected = bridge.inspectReplyTarget({ agentId, ...(sessionKey ? { sessionKey } : {}) });
      if (inspected) {
        return inspected;
      }
    } catch {
      // Fall through to safe default below.
    }
  }
  return {
    agentId,
    agentName: agentId,
    live: Boolean(sessionKey),
  };
}

/** Read one pointed turn's filtered messages via the installed gateway bridge. */
export async function readInboxThreadTurn(pointer: InboxThreadPointer): Promise<InboxThreadMessage[]> {
  const bridge = bridgeSlot.current;
  if (!bridge?.readThreadTurn) {
    return [];
  }
  try {
    return await bridge.readThreadTurn(pointer);
  } catch (err) {
    bridge.warn?.(`inbox thread read failed for ${pointer.runId}: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/** Read held and waiting Inbox replies/answers grouped by `requestId` (empty map when no bridge is installed). */
export function listHeldInboxRepliesByRequestIds(
  requestIds?: readonly string[],
): ReadonlyMap<string, InboxHeldReply[]> {
  const bridge = bridgeSlot.current;
  if (!bridge?.listHeldReplies) {
    return new Map();
  }
  try {
    return bridge.listHeldReplies(requestIds);
  } catch {
    return new Map();
  }
}

/** Read held and waiting Inbox replies/answers for one entry (oldest first). */
export function listHeldInboxRepliesForRequest(requestId: string): InboxHeldReply[] {
  const id = requestId.trim();
  if (!id) {
    return [];
  }
  return listHeldInboxRepliesByRequestIds([id]).get(id) ?? [];
}

/** Retry a held Inbox reply/answer or pull forward a waiting row via the installed gateway bridge. */
export async function retryHeldInboxReplyViaBridge(params: {
  requestId: string;
  idempotencyKey?: string;
  deliveryId?: string;
}): Promise<
  | {
      retried: true;
      previousState: "held" | "waiting";
      deliveryId: string;
      sessionKey: string;
      idempotencyKey: string;
      runDispatchId: string;
      kind: "reply" | "answer";
    }
  | { retried: false }
> {
  const bridge = bridgeSlot.current;
  if (!bridge?.retryHeldReply) {
    return { retried: false };
  }
  return await bridge.retryHeldReply(params);
}

/** Discard a held or waiting Inbox reply/answer via the installed gateway bridge. */
export async function discardHeldInboxReplyViaBridge(params: {
  requestId: string;
  idempotencyKey?: string;
  deliveryId?: string;
}): Promise<
  | {
      discarded: true;
      deliveryId: string;
      sessionKey: string;
      idempotencyKey: string;
      kind: "reply" | "answer";
      hasMoreHeld: boolean;
    }
  | { discarded: false }
> {
  const bridge = bridgeSlot.current;
  if (!bridge?.discardHeldReply) {
    return { discarded: false };
  }
  return await bridge.discardHeldReply(params);
}

/** Preserve held reply words in a chat notice and drop held queue rows when an entry settles. */
export async function settleHeldInboxRepliesForEntry(params: {
  requestId: string;
  includeAnswers?: boolean;
}): Promise<number> {
  const bridge = bridgeSlot.current;
  if (!bridge?.settleHeldRepliesForEntry) {
    return 0;
  }
  try {
    return await bridge.settleHeldRepliesForEntry(params);
  } catch (err) {
    bridge.warn?.(
      `held inbox settlement failed for ${params.requestId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 0;
  }
}

/** Resolve (or create on fallback) the live target session for an operator reply. */
export async function resolveInboxReplySession(params: {
  agentId: string;
  preferredSessionKey?: string;
  askingSessionKey?: string;
  projectId?: string;
  label?: string;
  preferFresh?: boolean;
  operatorText?: string;
  attachments?: OperatorReplyAttachmentRef[];
}): Promise<OperatorReplySessionResolution> {
  const bridge = bridgeSlot.current;
  if (bridge?.resolveReplySession) {
    return await bridge.resolveReplySession(params);
  }
  // When no resolver is installed (e.g., isolated unit tests with minimal bridge),
  // accept the existing preferred session only if it belongs to the same agent.
  const preferred = params.preferredSessionKey?.trim();
  if (preferred && !params.preferFresh) {
    const parsedAgent = parseAgentSessionKey(preferred)?.agentId;
    if (!parsedAgent || parsedAgent === params.agentId.toLowerCase()) {
      return {
        ok: true,
        sessionKey: preferred,
        sessionId: "",
        changed: false,
        createdFresh: false,
      };
    }
  }
  return {
    ok: false,
    error: "session_resolver_unavailable",
    message: "Could not resolve or start a session for this agent.",
  };
}

/** Who a request is from, as the entries name it. */
function describeSource(source: OperatorRequestSource, bridge: OperatorChatBridge): string {
  switch (source.kind) {
    case "agent": {
      const chat = operatorRequestSourceChat(source);
      if (!chat) {
        return `agent ${source.agentId}`;
      }
      const title = bridge.chatTitle(chat)?.trim();
      return title
        ? `agent ${source.agentId}'s chat "${bounded(title, 120)}"`
        : `agent ${source.agentId}'s chat ${chat}`;
    }
    case "flow":
      return `flow step "${source.stepName}" (run ${source.runId})`;
    case "job":
      return `job ${source.jobId}`;
    case "cron":
      return `scheduled task ${source.cronId}`;
    case "webhook":
      return `webhook ${source.webhookId}`;
    case "harness":
      return `${source.displayName} (MCP)`;
    case "contact":
      return source.displayName?.trim() || source.contactId;
    case "system":
      return source.label?.trim() || source.id?.trim() || "System";
  }
}

/** Who a request is from, in words, for text outside these entries. */
export function describeOperatorRequestSource(source: OperatorRequestSource): string {
  const bridge = bridgeSlot.current;
  if (bridge) {
    return describeSource(source, bridge);
  }
  const chat = operatorRequestSourceChat(source);
  return source.kind === "agent" ? `agent ${source.agentId}${chat ? `'s chat ${chat}` : ""}` : source.kind;
}

function chatLabelForUi(source: OperatorRequestSource, bridge: OperatorChatBridge): string {
  const chat = operatorRequestSourceChat(source);
  const title = chat ? bridge.chatTitle(chat)?.trim() : undefined;
  return title ? `“${bounded(title, 80)}”` : describeSource(source, bridge);
}

/** Who answered: the operator, a named signed-in person, or a harness answering on their behalf over MCP. */
function answerer(request: OperatorRequest): { model: string; ui: string } {
  if (request.answeredVia === MCP_CHANNEL_ID) {
    const name = request.answeredFrom?.displayName?.trim() || "A connected coding tool";
    return {
      model: `${name} (a coding tool connected over MCP, answering for the operator)`,
      ui: name,
    };
  }
  const person = quoteAnswerPersonForModel(request.answeredFrom?.person?.name);
  if (person) {
    return {
      model: person,
      ui: sanitizeAnswerPersonForModel(request.answeredFrom?.person?.name) || "The operator",
    };
  }
  return { model: "The operator", ui: "The operator" };
}

function viaLabel(via: string | undefined, from?: OperatorAnswerSender): string {
  if (!via || via === "in-app") {
    return "in the Arc app";
  }
  if (via === ARC_APP_SOURCE_CHANNEL) {
    return `from the ${from?.displayName?.trim() || "Arc"} app`;
  }
  if (via === MCP_CHANNEL_ID) {
    return "over MCP";
  }
  if (via === "chat") {
    return "in chat";
  }
  return `on ${via}`;
}

function entryData(params: {
  event: OperatorRequestEntryEvent;
  request: OperatorRequest;
  kind: "ask" | "notice";
  bridge: OperatorChatBridge;
  uiMessage: string;
  via?: string;
}): OperatorRequestEntryData {
  const fromSessionKey = operatorRequestSourceChat(params.request.source);
  return {
    source: "operator-request",
    event: params.event,
    requestId: params.request.id,
    kind: params.kind,
    fromLabel: describeSource(params.request.source, params.bridge),
    ...(fromSessionKey ? { fromSessionKey } : {}),
    ...(params.via ? { via: params.via } : {}),
    uiMessage: params.uiMessage,
  };
}

async function guarded(bridge: OperatorChatBridge, what: string, run: () => Promise<unknown>): Promise<boolean> {
  try {
    await run();
    return true;
  } catch (error) {
    bridge.warn?.(`[operator-channel] ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * Name the chat and request an outbound message came from, in the channel
 * conversation it was copied into. Passive: the copy is not news for that
 * conversation's agent, only context for whatever the operator says next.
 * Fire-and-forget: a missing line must never fail the send it describes.
 */
export function noteOperatorRequestSent(params: {
  request: OperatorRequest;
  channelSessionKey: string;
  expectReply: boolean;
}): void {
  const bridge = bridgeSlot.current;
  const channelSessionKey = params.channelSessionKey.trim();
  if (!bridge || !channelSessionKey) {
    return;
  }
  const { request } = params;
  const kind = params.expectReply ? "ask" : "notice";
  const from = describeSource(request.source, bridge);
  const excerpt = bounded(request.question, MAX_EXCERPT);
  const text = params.expectReply
    ? [
        `Operator request ${request.id} was sent to the operator from ${from}, as a question: "${excerpt}".`,
        "When the operator answers it, here or anywhere else, the answer goes back to where it came from, which does the work that was waiting for it.",
      ].join("\n")
    : `Operator request ${request.id} was sent to the operator from ${from}, as a one-way notice: "${excerpt}". Nothing is waiting for a reply to it.`;
  const uiLabel = chatLabelForUi(request.source, bridge);
  void guarded(bridge, `sent entry for ${request.id}`, () =>
    bridge.appendPassive({
      sessionKey: channelSessionKey,
      type: OPERATOR_REQUEST_ENTRY_TYPE,
      text,
      severity: "info",
      rollupKey: rollupKey(request.id),
      modelContextLimit: 1,
      data: entryData({
        event: "sent",
        request,
        kind,
        bridge,
        uiMessage: params.expectReply ? `Question from ${uiLabel}` : `Notice from ${uiLabel}`,
      }),
      idempotencyKey: `${OPERATOR_REQUEST_ENTRY_TYPE}:${request.id}:sent:${channelSessionKey}`,
    }),
  );
}

/**
 * The `agent` source callback: hand the answer to the chat that asked.
 *
 * Nothing is delivered when `operator_ask` was still waiting at the moment the
 * answer was recorded (it returns the answer itself), or when the reply was
 * made in the asking chat itself (the chat already has it as the operator's
 * own message). A delivery that fails leaves the request answered: the
 * operator's decision is durable either way, and the bell still shows it.
 *
 * `interrupt`: the chat asked this question and is waiting on it, so an answer
 * that arrives while the chat is working joins that run at its next safe
 * boundary instead of queueing behind it. Idle, it starts a turn.
 *
 * An answer that came over the operator's own connection (`answeredAsOperator`: the dashboard, or an app that acts as
 * the owner, such as Live arc) carries the operator's origin, so the turn it starts is the operator's, as a reply typed
 * in the chat would be (T-7c41d2e9a8b3). Joining a running turn, it never widens that run's origin. Any other answer
 * carries none and continues the chat's last turn, as before.
 */
function nonOperatorAnswerOrigin(via: string | undefined): MessageOrigin {
  const normalized = via?.trim().toLowerCase();
  if (
    !normalized ||
    normalized === "mcp" ||
    normalized === "in-app" ||
    normalized === "arc-app" ||
    normalized === "chat"
  ) {
    return "api";
  }
  return "contact";
}

export async function returnOperatorAnswerToChat(
  source: OperatorRequestSource,
  request: OperatorRequest,
  meta?: Partial<OperatorAnswerMeta>,
): Promise<{ handled: boolean; error?: string }> {
  const chat = operatorRequestReplyTarget({ source, replyTo: request.replyTo });
  if (!chat) {
    return { handled: false };
  }
  if (meta?.answeredInline || sameChat(request.answeredFrom?.sessionKey, chat)) {
    return { handled: true };
  }
  const bridge = bridgeSlot.current;
  if (!bridge) {
    return { handled: false };
  }
  const who = answerer(request);
  const matchedCard = request.answer && request.optionFromCard ? request.optionFromCard[request.answer] : undefined;
  const text = [
    `${who.model} answered your question (operator request ${request.id}) ${viaLabel(request.answeredVia, request.answeredFrom)}.`,
    `Question: ${bounded(request.question, MAX_QUESTION)}`,
    `Answer: ${bounded(request.answer, MAX_ANSWER)}`,
    ...(matchedCard ? [`Card response recorded: uiId=${matchedCard.uiId} action=${matchedCard.action}.`] : []),
    "Carry on with the work that was waiting for this answer, then tell the operator the outcome. This answer settles request " +
      `${request.id}; do not ask it again.`,
  ].join("\n");
  const sameAsAsker = sameChat(chat, operatorRequestSourceChat(source));
  // Never stamp `"operator"` onto a different session than the one that asked;
  // non-operator answers and cross-session `replyTo` deliveries always carry an
  // explicit outside origin so they never elevate or inherit the target chat's last turn.
  const answerOrigin: MessageOrigin =
    sameAsAsker && meta?.answeredAsOperator === true
      ? "operator"
      : meta?.answerOrigin && meta.answerOrigin !== "operator"
        ? meta.answerOrigin
        : nonOperatorAnswerOrigin(request.answeredVia);
  const questionText = bounded(request.question, MAX_EXCERPT);
  const answerText = bounded(request.answer, MAX_ANSWER);
  const delivered = await guarded(bridge, `answer delivery for ${request.id}`, () =>
    bridge.deliverTurn({
      sessionKey: chat,
      idempotencyKey: `${OPERATOR_REQUEST_ENTRY_TYPE}:${request.id}:answered:${chat}`,
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: OPERATOR_REQUEST_ENTRY_TYPE,
        text,
        severity: "info",
        rollupKey: rollupKey(request.id),
        modelContextLimit: 1,
        origin: answerOrigin,
        data: {
          ...entryData({
            event: "answered",
            request,
            kind: "ask",
            bridge,
            via: request.answeredVia,
            uiMessage: `${who.ui} answered ${viaLabel(request.answeredVia, request.answeredFrom)}`,
          }),
          ...(questionText ? { questionText } : {}),
          ...(answerText ? { answerText } : {}),
        },
      },
    }),
  );
  return delivered ? { handled: true } : { handled: false, error: "answer_delivery_failed" };
}

/**
 * The operator pressed "Explain more" on a question (Frank, 26 Nov 2026): ask
 * the chat that asked to explain it. It is not an answer, and the question
 * stays open. Delivered as `returnOperatorAnswerToChat` delivers an answer, and
 * always, even to a chat the press was made in, because a press is not a turn
 * there. Each accepted press is its own turn, keyed on its time; the registry
 * lets at most one a minute through (`explainOperatorRequest`). A delivery
 * that fails is logged and leaves the press recorded.
 */
export async function requestOperatorExplanation(params: {
  request: OperatorRequest;
  /** When the press was recorded (`explainRequestedAt`). */
  requestedAt: string;
  via: string;
  from?: OperatorAnswerSender;
  /** Explicit turn origin when the press did not come from an operator chat connection. */
  origin?: "api";
}): Promise<boolean> {
  const { request } = params;
  const chat = operatorRequestReplyTarget(request);
  const bridge = bridgeSlot.current;
  if (!chat || !bridge) {
    return false;
  }
  const where = viaLabel(params.via, params.from);
  // What the agent is told to do is the guidance lane's (A-1126-29, 99a68dcb's plan for Frank): keep it in step.
  const text = [
    `The operator pressed "Explain more" on your question (operator request ${request.id}) ${where}.`,
    `Question: ${bounded(request.question, MAX_QUESTION)}`,
    '"Explain more" is not an answer and settles nothing: leave the entry open.',
    "Give the fuller picture by rewriting the entry with the full information through `update`, using proper markdown in the body (headings, lists, links).",
    "Answer in a line or two in this chat as well, since what you write here shows in the entry's conversation.",
  ].join("\n");
  const crossSession = !sameChat(chat, operatorRequestSourceChat(request.source));
  return await guarded(bridge, `explain request for ${request.id}`, () =>
    bridge.deliverTurn({
      sessionKey: chat,
      idempotencyKey: `${OPERATOR_REQUEST_ENTRY_TYPE}:${request.id}:explain:${chat}:${params.requestedAt}`,
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: OPERATOR_REQUEST_ENTRY_TYPE,
        text,
        severity: "info",
        // Its own key, so the model keeps the newest press in view and the
        // answer that settles the question later does not hide it.
        rollupKey: `${rollupKey(request.id)}:explain`,
        modelContextLimit: 1,
        ...(crossSession || params.origin === "api" ? { origin: "api" as const } : {}),
        data: entryData({
          event: "explain",
          request,
          kind: "ask",
          bridge,
          via: params.via,
          uiMessage: `The operator asked for an explanation ${where}`,
        }),
      },
    }),
  );
}

/**
 * Tell the channel conversation that the operator's reply it is about to see
 * (or has just seen) answered another chat's request, and has gone there.
 *
 * The reply still reaches this conversation's agent as an ordinary turn -- the
 * operator channel observes, it never swallows -- so without this line the
 * agent would take the reply as addressed to it and redo the work. Passive and
 * written in the conversation's session lane, synchronously up to the enqueue,
 * so it lands ahead of the turn the reply starts when the conversation is idle.
 */
export function markOperatorReplyRouted(params: {
  request: OperatorRequest;
  replySessionKey: string | undefined;
  /** The inbound message, so each of several replies to one notice gets its own line. */
  replyMessageId?: string;
}): void {
  const bridge = bridgeSlot.current;
  const replySessionKey = params.replySessionKey?.trim();
  const chat = operatorRequestReplyTarget(params.request);
  if (!bridge || !replySessionKey || !chat || sameChat(replySessionKey, chat)) {
    return;
  }
  const { request } = params;
  const from = describeSource(request.source, bridge);
  // The acknowledgement is the agent's to say, in the operator's language:
  // the runtime states where the reply went, never the words to say it in.
  const text = [
    `The operator's reply to operator request ${request.id} ("${bounded(request.question, MAX_EXCERPT)}") was passed to ${from}, which carries on the work there.`,
    `Tell the operator in one short line that their reply went to ${from}. Do not redo that work in this conversation.`,
  ].join("\n");
  void guarded(bridge, `routed entry for ${request.id}`, () =>
    bridge.appendPassive({
      sessionKey: replySessionKey,
      type: OPERATOR_REQUEST_ENTRY_TYPE,
      text,
      severity: "info",
      rollupKey: rollupKey(request.id),
      modelContextLimit: 1,
      data: entryData({
        event: "routed",
        request,
        kind: "ask",
        bridge,
        via: request.answeredVia,
        uiMessage: `Reply passed to ${chatLabelForUi(request.source, bridge)}`,
      }),
      idempotencyKey: `${OPERATOR_REQUEST_ENTRY_TYPE}:${request.id}:routed:${replySessionKey}${
        params.replyMessageId ? `:${params.replyMessageId}` : ""
      }`,
    }),
  );
}

/**
 * Deliver an in-entry conversational reply (`operator.replyToRequest`) as a
 * dedicated queued follow-up turn (`steerMode: "defer"`, NEVER a steer), carrying
 * the bounded entry context (id, title, ask, options, deadline, recent thread)
 * and optional workspace attachments. Does NOT settle the entry.
 */
export async function deliverInboxReplyTurn(params: {
  request: OperatorRequest;
  targetSessionKey: string;
  text: string;
  attachments?: OperatorReplyAttachmentRef[];
  recentThreadLines?: readonly string[];
  via: string;
  from?: OperatorAnswerSender;
  idempotencyKey?: string;
  /** True only for operator chat UI or owner-minted Arc app connections (`isOperatorChatConnection`). */
  repliedAsOperator?: true;
  /** Force explicit `"api"` when `repliedAsOperator` is absent (for RPC callers like CLI). */
  explicitOutsideOrigin?: true;
  /** True when the reply started a fresh session (ended-session or flow-owner fallback). */
  seededFreshSession?: boolean;
}): Promise<OperatorReplyTurnDeliveryResult> {
  const { request } = params;
  const chat = params.targetSessionKey.trim();
  const bridge = bridgeSlot.current;
  const text = params.text.trim();
  const attachments = params.attachments && params.attachments.length > 0 ? params.attachments : undefined;
  if (!chat || !bridge || (!text && !attachments)) {
    return { delivered: false };
  }
  const where = viaLabel(params.via, params.from);
  const contextLines: string[] = [
    `[Inbox Entry ${request.id}]`,
    `Title: ${bounded(request.question, MAX_EXCERPT)}`,
    ...(request.tagline ? [`Summary: ${bounded(request.tagline, MAX_EXCERPT)}`] : []),
    ...(request.context ? [`Ask: ${bounded(request.context, 600)}`] : []),
    ...(request.options && request.options.length > 0 ? [`Options: ${request.options.join(" | ")}`] : []),
    ...(request.deadline ? [`Deadline: ${request.deadline}`] : []),
  ];
  const entryLines = contextLines.join("\n");
  const threadLines = renderInboxThreadSection(params.recentThreadLines ?? []);
  const threadSection: InboxThreadSection = {
    requestId: request.id,
    start: entryLines.length,
    end: entryLines.length + threadLines.length,
  };
  const closingLine = params.seededFreshSession
    ? "This is a fresh session opened for the operator's reply to this inbox entry. Answer directly about this entry; do not assume earlier session context exists."
    : `The operator replied ${where} inside inbox entry ${request.id} (not settling it). Answer directly about this entry.`;
  const entryContextText = `${entryLines}${threadLines}\n${closingLine}`;
  const replyKey = params.idempotencyKey?.trim() || randomUUID();
  const userMessageId =
    params.idempotencyKey?.trim() || `${OPERATOR_REQUEST_ENTRY_TYPE}:${request.id}:reply:${chat}:${replyKey}`;
  const sameAsAsker = sameChat(chat, operatorRequestSourceChat(request.source));
  const origin: MessageOrigin | undefined =
    params.repliedAsOperator === true
      ? sameAsAsker
        ? "operator"
        : "api"
      : params.explicitOutsideOrigin === true || !sameAsAsker
        ? "api"
        : undefined;

  const data: OperatorRequestEntryData = {
    ...entryData({
      event: "reply",
      request,
      kind: request.expectReply === false ? "notice" : "ask",
      bridge,
      via: params.via,
      uiMessage: text
        ? `The operator replied ${where}: “${bounded(text, 160)}”`
        : `The operator sent ${attachments?.length ?? 1} attachment(s) ${where}`,
    }),
    ...(text ? { replyText: bounded(text, MAX_ANSWER) } : {}),
    ...(attachments ? { attachments } : {}),
    ...(request.deadline ? { deadline: request.deadline } : {}),
  };

  if (bridge.deliverReplyTurn) {
    try {
      const res = await bridge.deliverReplyTurn({
        sessionKey: chat,
        idempotencyKey: userMessageId,
        steerMode: "defer",
        operatorText: bounded(text, MAX_ANSWER),
        entryContextText,
        threadSection,
        ...(attachments ? { attachments } : {}),
        ...(origin ? { origin } : {}),
        sameAsAsker,
        data,
      });
      if (!res.delivered) {
        return {
          delivered: false,
          ...(res.refusal ? { refusal: res.refusal } : {}),
          ...(res.refusalError ? { refusalError: res.refusalError } : {}),
        };
      }
      return {
        delivered: true,
        // No run id when the bridge found no dispatch for this reply (a repeat of a reply whose turn has already
        // run). The reply's own message id is not a run id: no run event or reply final ever carries it.
        ...(res.runId ? { runId: res.runId } : {}),
        ...(res.sessionId ? { sessionId: res.sessionId } : {}),
        userMessageId: res.userMessageId || userMessageId,
      };
    } catch (err) {
      bridge.warn?.(
        `operator-request reply delivery for ${request.id} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { delivered: false };
    }
  }

  // Fallback for minimal bridges (e.g. unit tests) that only implement `deliverTurn`:
  // still forces `steerMode: "defer"` (never steers) and carries the full entry context.
  const modelText = [entryContextText, ...(text ? [`Operator reply: ${bounded(text, MAX_ANSWER)}`] : [])].join("\n");
  let capturedRunId: string | undefined;
  let capturedSessionId: string | undefined;
  const delivered = await guarded(bridge, `reply delivery for ${request.id}`, async () => {
    const res = await bridge.deliverTurn({
      sessionKey: chat,
      idempotencyKey: userMessageId,
      steerMode: "defer",
      input: {
        kind: "system",
        type: OPERATOR_REQUEST_ENTRY_TYPE,
        text: modelText,
        severity: "info",
        rollupKey: `${rollupKey(request.id)}:reply:${replyKey}`,
        modelContextLimit: 1,
        ...(origin ? { origin } : {}),
        data,
      },
    });
    if (res && typeof res === "object") {
      const obj = res as { runId?: unknown; deliveryId?: unknown; sessionId?: unknown };
      if (typeof obj.runId === "string" && obj.runId.trim()) {
        capturedRunId = obj.runId.trim();
      } else if (typeof obj.deliveryId === "string" && obj.deliveryId.trim()) {
        capturedRunId = obj.deliveryId.trim();
      }
      if (typeof obj.sessionId === "string" && obj.sessionId.trim()) {
        capturedSessionId = obj.sessionId.trim();
      }
    }
    return res;
  });
  return delivered
    ? {
        delivered: true,
        runId: capturedRunId ?? userMessageId,
        ...(capturedSessionId ? { sessionId: capturedSessionId } : {}),
        userMessageId,
      }
    : { delivered: false };
}

/**
 * Pass a native reply to where its message came from, when the message was
 * not an open question: a notice, a bell, or a question already answered or
 * closed. Nothing is answered; the chat that sent the message hears what the
 * operator said about it, as it would if the operator had said it there.
 *
 * Returns whether it was delivered, so the caller marks the channel
 * conversation only for a reply that actually went somewhere.
 */
export async function relayOperatorReplyToChat(params: {
  request: OperatorRequest;
  text: string;
  via: string;
  replySessionKey: string | undefined;
  replyMessageId?: string;
}): Promise<boolean> {
  const { request } = params;
  if (request.tags?.includes("recipient:other")) {
    return false;
  }
  const chat = operatorRequestReplyTarget(request);
  const bridge = bridgeSlot.current;
  const text = params.text.trim();
  if (!chat || !bridge || !text || sameChat(params.replySessionKey, chat)) {
    return false;
  }
  const modelText = [
    `The operator replied ${viaLabel(params.via)} to operator request ${request.id}, which was sent from this chat: "${bounded(request.question, MAX_EXCERPT)}".`,
    `Their reply: ${bounded(text, MAX_ANSWER)}`,
    "Take it as the operator talking to you here, and carry on in this chat.",
  ].join("\n");
  const replyKey = params.replyMessageId?.trim() || `${Date.now()}`;
  const crossSession = !sameChat(chat, operatorRequestSourceChat(request.source));
  return await guarded(bridge, `reply relay for ${request.id}`, () =>
    bridge.deliverTurn({
      sessionKey: chat,
      idempotencyKey: `${OPERATOR_REQUEST_ENTRY_TYPE}:${request.id}:reply:${chat}:${replyKey}`,
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: OPERATOR_REQUEST_ENTRY_TYPE,
        text: modelText,
        severity: "info",
        rollupKey: `${rollupKey(request.id)}:reply:${replyKey}`,
        modelContextLimit: 1,
        ...(crossSession ? { origin: "api" as const } : {}),
        data: {
          ...entryData({
            event: "reply",
            request,
            kind: request.deadline || request.answeredAt ? "ask" : "notice",
            bridge,
            via: params.via,
            uiMessage: `The operator replied ${viaLabel(params.via)}: “${bounded(text, 160)}”`,
          }),
          replyText: bounded(text, MAX_ANSWER),
        },
      },
    }),
  );
}

/**
 * Tell the chat that asked that nobody answered in time. Its ask stopped
 * taking answers when the sweep closed it, so without this the chat would
 * wait on an answer that can no longer come. Nothing is sent while
 * `operator_ask` is still waiting inline: it reports the timeout itself.
 */
export async function tellChatOperatorRequestExpired(params: {
  request: OperatorRequest;
  answeredInline?: boolean;
}): Promise<boolean> {
  const { request } = params;
  const chat = operatorRequestReplyTarget(request);
  const bridge = bridgeSlot.current;
  if (!chat || !bridge || params.answeredInline) {
    return false;
  }
  const text = [
    `Nobody answered your inbox entry (operator request ${request.id}) in the inbox before it expired: "${bounded(request.question, MAX_EXCERPT)}".`,
    "It no longer takes answers. Carry on without the answer if you can; if you still need it, ask again, and tell the operator what is waiting on it.",
  ].join("\n");
  const crossSession = !sameChat(chat, operatorRequestSourceChat(request.source));
  return await guarded(bridge, `expiry notice for ${request.id}`, () =>
    bridge.deliverTurn({
      sessionKey: chat,
      idempotencyKey: `${OPERATOR_REQUEST_ENTRY_TYPE}:${request.id}:expired:${chat}`,
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: OPERATOR_REQUEST_ENTRY_TYPE,
        text,
        severity: "warn",
        rollupKey: rollupKey(request.id),
        modelContextLimit: 1,
        ...(crossSession ? { origin: "api" as const } : {}),
        data: entryData({
          event: "expired",
          request,
          kind: request.expectReply === false ? "notice" : "ask",
          bridge,
          via: "in-app",
          uiMessage: "Your inbox entry expired unanswered in the inbox",
        }),
      },
    }),
  );
}

/**
 * Tell the reply target that the operator dismissed this inbox entry.
 * Delivered as an `operator-request` turn stating plainly it was dismissed and
 * where it happened. Carries `"operator"` only when dismissed over the
 * operator's own chat connection (`isOperatorChatConnection`) AND delivered to
 * the asking chat itself; otherwise carries explicit `"api"` so it never
 * inherits the target chat's last turn or elevates across sessions.
 */
export async function tellChatOperatorRequestDismissed(params: {
  request: OperatorRequest;
  via: string;
  from?: OperatorAnswerSender;
  reason?: string;
  dismissedAsOperator?: true;
}): Promise<boolean> {
  const { request } = params;
  const chat = operatorRequestReplyTarget(request);
  const bridge = bridgeSlot.current;
  if (!chat || !bridge) {
    return false;
  }
  const where = viaLabel(params.via, params.from);
  const trimmedReason = params.reason?.trim();
  const lines = [
    `The operator dismissed your inbox entry (operator request ${request.id}) ${where}.`,
    `Entry: ${bounded(request.question, MAX_QUESTION)}`,
    ...(trimmedReason ? [`Reason: ${bounded(trimmedReason, MAX_EXCERPT)}`] : []),
    `This entry was dismissed and is now closed; do not re-ask request ${request.id}.`,
  ];
  const sameAsAsker = sameChat(chat, operatorRequestSourceChat(request.source));
  const origin: MessageOrigin = params.dismissedAsOperator === true && sameAsAsker ? "operator" : "api";
  return await guarded(bridge, `dismissal notice for ${request.id}`, () =>
    bridge.deliverTurn({
      sessionKey: chat,
      idempotencyKey: `${OPERATOR_REQUEST_ENTRY_TYPE}:${request.id}:dismissed:${chat}`,
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: OPERATOR_REQUEST_ENTRY_TYPE,
        text: lines.join("\n"),
        severity: "info",
        rollupKey: rollupKey(request.id),
        modelContextLimit: 1,
        origin,
        data: entryData({
          event: "dismissed",
          request,
          kind: request.expectReply === false ? "notice" : "ask",
          bridge,
          via: params.via,
          uiMessage: `The operator dismissed this entry ${where}`,
        }),
      },
    }),
  );
}

/**
 * Tell the reply target that this inbox entry was closed by an agent with an
 * outcome line. Skipped when the chat closing the entry is the reply target
 * itself (no self-echo), matching `answered_here`. Always carries an explicit
 * outside origin (`"api"`) so it never inherits the target chat's last turn.
 */
export async function tellChatOperatorRequestClosed(params: {
  request: OperatorRequest;
  outcome: string;
  via?: string;
  from?: OperatorAnswerSender;
  closedBySessionKey?: string;
}): Promise<boolean> {
  const { request } = params;
  const chat = operatorRequestReplyTarget(request);
  const bridge = bridgeSlot.current;
  if (!chat || !bridge || sameChat(params.closedBySessionKey, chat)) {
    return false;
  }
  const where = viaLabel(params.via ?? "chat", params.from);
  const text = [
    `Inbox entry ${request.id} was closed ${where}.`,
    `Entry: ${bounded(request.question, MAX_QUESTION)}`,
    `Outcome: ${bounded(params.outcome, MAX_ANSWER)}`,
    `This entry is now closed; no operator answer is pending for request ${request.id}.`,
  ].join("\n");
  return await guarded(bridge, `closed notice for ${request.id}`, () =>
    bridge.deliverTurn({
      sessionKey: chat,
      idempotencyKey: `${OPERATOR_REQUEST_ENTRY_TYPE}:${request.id}:closed:${chat}`,
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: OPERATOR_REQUEST_ENTRY_TYPE,
        text,
        severity: "info",
        rollupKey: rollupKey(request.id),
        modelContextLimit: 1,
        origin: "api",
        data: entryData({
          event: "closed",
          request,
          kind: request.expectReply === false ? "notice" : "ask",
          bridge,
          via: params.via ?? "chat",
          uiMessage: `Inbox entry closed ${where}`,
        }),
      },
    }),
  );
}

/**
 * Tell the reply target that this inbox entry was withdrawn/cancelled. Skipped
 * when the chat withdrawing the entry is the reply target itself (no self-echo).
 * Explicit non-operator RPC cancellations and cross-session withdrawals carry
 * explicit `"api"`; same-session runtime/operator cancellations resolve their
 * origin through `bridge.resolveNoticeOrigin` (narrowed by both session ceiling
 * and latest verified turn stamp) and mark `data.originRecorded: true` so a
 * stampless/outside target fails closed instead of inheriting `lastTurnOrigin`.
 */
export async function tellChatOperatorRequestWithdrawn(params: {
  request: OperatorRequest;
  reason?: string;
  via?: string;
  from?: OperatorAnswerSender;
  withdrawnBySessionKey?: string;
  cancelOrigin?: MessageOrigin;
}): Promise<boolean> {
  const { request } = params;
  const chat = operatorRequestReplyTarget(request);
  const bridge = bridgeSlot.current;
  if (!chat || !bridge || sameChat(params.withdrawnBySessionKey, chat)) {
    return false;
  }
  const where = params.via ? viaLabel(params.via, params.from) : "in the Arc app";
  const trimmedReason = params.reason?.trim();
  const lines = [
    `Inbox entry ${request.id} was withdrawn ${where}.`,
    `Entry: ${bounded(request.question, MAX_QUESTION)}`,
    ...(trimmedReason ? [`Reason: ${bounded(trimmedReason, MAX_EXCERPT)}`] : []),
    `This entry is no longer waiting for an answer.`,
  ];
  const sourceChat = operatorRequestSourceChat(request.source);
  // Defense-in-depth: any agent-session withdrawer that passed the self-echo
  // check above is cross-session even if a future caller supplies one directly.
  const crossSession = !sameChat(chat, sourceChat) || Boolean(params.withdrawnBySessionKey);
  let origin: MessageOrigin | undefined;
  let scheduledJobs: string[] | undefined;
  let scheduledJobMakers: ScheduledJobMakers | undefined;
  if (params.cancelOrigin) {
    origin = params.cancelOrigin;
  } else if (crossSession) {
    origin = "api";
  } else if (bridge.resolveNoticeOrigin) {
    try {
      const resolved = bridge.resolveNoticeOrigin({ sessionKey: chat });
      origin = resolved.origin;
      scheduledJobs = resolved.scheduledJobs;
      scheduledJobMakers = resolved.scheduledJobMakers;
    } catch {
      // Fail closed: origin stays undefined with originRecorded: true (outside).
    }
  } else {
    // No origin resolver installed (e.g. minimal unit-test bridge): fail closed.
    origin = "api";
  }
  return await guarded(bridge, `withdrawn notice for ${request.id}`, () =>
    bridge.deliverTurn({
      sessionKey: chat,
      idempotencyKey: `${OPERATOR_REQUEST_ENTRY_TYPE}:${request.id}:withdrawn:${chat}`,
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: OPERATOR_REQUEST_ENTRY_TYPE,
        text: lines.join("\n"),
        severity: "info",
        rollupKey: rollupKey(request.id),
        modelContextLimit: 1,
        ...(origin ? { origin } : {}),
        ...(scheduledJobs?.length ? { scheduledJobs } : {}),
        ...(scheduledJobMakers ? { scheduledJobMakers } : {}),
        data: {
          ...entryData({
            event: "withdrawn",
            request,
            kind: request.expectReply === false ? "notice" : "ask",
            bridge,
            via: params.via ?? "in-app",
            uiMessage: `Inbox entry withdrawn ${where}`,
          }),
          originRecorded: true,
        },
      },
    }),
  );
}

const EXPIRED_MARK = "⌛";

/**
 * How a question that is no longer open ended, in symbols rather than words so
 * it reads the same in every language: `✅` and its answer, or `⌛` for one
 * that expired, was withdrawn, or is gone. What a settled message shows, and
 * what a press on a closed question's button is told.
 */
export function operatorRequestClosedMark(request: OperatorRequest | null, answerLimit = MAX_EXCERPT): string {
  return request?.status === "answered" ? `✅ ${bounded(request.answer, answerLimit)}` : EXPIRED_MARK;
}

/**
 * Rewrite the messages a settled question was delivered as, where the channel
 * can edit: the question stays, its buttons go, and a mark says how it ended.
 * The marks are symbols rather than words so they read the same in every
 * language: `✅` and the answer, or `⌛` for a question that expired.
 * Fire-and-forget: an edit that fails leaves an out-of-date message, never a
 * failed answer.
 */
export function settleOperatorRequestMessages(params: {
  request: OperatorRequest;
  outcome: "answered" | "expired";
  deliveries: Array<{
    channel: string;
    accountId?: string;
    conversationId: string;
    messageId: string;
  }>;
  /** The question as it was sent on a channel, without the reply mark. */
  textFor: (channel: string) => string;
}): void {
  const bridge = bridgeSlot.current;
  const edit = bridge?.editMessage;
  if (!bridge || !edit) {
    return;
  }
  const mark = settledMark(bridge, params.request, params.outcome);
  for (const delivery of params.deliveries) {
    const text = `${params.textFor(delivery.channel)}\n\n${mark}`;
    void guarded(bridge, `edit of ${delivery.channel} message ${delivery.messageId}`, () =>
      edit({
        channel: delivery.channel,
        ...(delivery.accountId ? { accountId: delivery.accountId } : {}),
        conversationId: delivery.conversationId,
        messageId: delivery.messageId,
        text,
      }),
    );
  }
}

/**
 * Edit previously delivered channel messages after an in-place entry update or
 * replace. Fire-and-forget: an edit failure is logged and never fails the update.
 */
export function editOperatorRequestMessages(params: {
  request: OperatorRequest;
  deliveries: Array<{
    channel: string;
    accountId?: string;
    conversationId: string;
    messageId: string;
  }>;
  textFor: (channel: string) => string;
}): void {
  const bridge = bridgeSlot.current;
  const edit = bridge?.editMessage;
  if (!bridge || !edit) {
    return;
  }
  for (const delivery of params.deliveries) {
    const text = params.textFor(delivery.channel);
    void guarded(bridge, `update edit of ${delivery.channel} message ${delivery.messageId}`, () =>
      edit({
        channel: delivery.channel,
        ...(delivery.accountId ? { accountId: delivery.accountId } : {}),
        conversationId: delivery.conversationId,
        messageId: delivery.messageId,
        text,
      }),
    );
  }
}

/**
 * A settled question's message, as `settleOperatorRequestMessages` writes it:
 * the question as it was sent on the channel, then how it ended. For a channel
 * whose edit keeps the buttons, so that a press can rewrite its own message.
 */
export function operatorRequestSettledText(params: {
  request: OperatorRequest;
  outcome: "answered" | "expired";
  /** The question as it was sent on the channel, without the reply mark. */
  text: string;
}): string {
  return `${params.text}\n\n${settledMark(bridgeSlot.current, params.request, params.outcome)}`;
}

function settledMark(
  bridge: OperatorChatBridge | undefined,
  request: OperatorRequest,
  outcome: "answered" | "expired",
): string {
  if (outcome !== "answered") {
    return EXPIRED_MARK;
  }
  // Where an answer went, when it went to a chat: the channel's own
  // acknowledgement, in symbols and the chat's title rather than in words.
  const chat = operatorRequestReplyTarget(request);
  const title = chat ? bridge?.chatTitle(chat)?.trim() : undefined;
  const destination = title ? `\n↪ “${bounded(title, 80)}”` : "";
  return `${operatorRequestClosedMark(request)}${destination}`;
}
