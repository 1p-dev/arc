import type { InboxThreadSection } from "../../channels/operator/inbox-thread-section.js";
import type { SessionOverrides } from "../../gateway/protocol/schema/agent.js";
import type { AgentRunWorkKind } from "../../infra/agent-run-work.js";
import type { InboundFileReadGrantRef } from "../../sessions/inbound-read-grants.js";
import { isHostedOwnerInputProvenance, type InputProvenance } from "../../sessions/input-provenance.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import type { InputSystemEntry, SystemEntryType, SystemSeverity } from "../../sessions/system-entry.js";
import type { TeamChatRunContext } from "../../sessions/team-chat.js";
import type { ScheduledJobMakers } from "../../sessions/turn-scheduled-jobs.js";
import type { GatewayMessageChannel } from "../../utils/message-channel.js";

export type { SessionOverrides };

export type SessionInputOrigin = {
  provider?: string;
  accountId?: string;
  to?: string;
  threadId?: string | number;
};

export type SessionInputAttachmentReference = {
  workspaceId: string;
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
  /** A recording made with the voice recorder: the operator speaking, not an uploaded file. */
  origin?: "voice-recorder";
};

export type SessionUserInput = {
  kind: "user";
  text: string;
  /** Operator-visible text for composer queue display when distinct from `text`. */
  displayText?: string;
  /** Trusted pre-transformation inline byte count. Native attachment pipelines use this so derived attachment text does not consume the inline-input allowance. */
  inlineTextBytes?: number;
  /** Session settings applied atomically before this queued turn starts. */
  sessionOverrides?: SessionOverrides;
  /** Workspace-backed media prepared by the runtime before this turn starts. */
  attachments?: SessionInputAttachmentReference[];
  /** Server-checked workspace files this queued turn may read on an outside turn, for this turn only. */
  inboundReadGrants?: InboundFileReadGrantRef[];
  /** Inline/gateway attachments preserved for composer queue display and turn dispatch. */
  composerAttachments?: unknown[];
  /** Card press response payload for queued composer UI card presses. */
  uiResponse?: unknown;
  /** True when a queued composer item is a non-stop slash command barrier. */
  isSlashCommand?: boolean;
  /** Trusted per-run instructions preserved across durable preprocessing. */
  extraSystemPrompt?: string;
  /** An inbox reply's thread lines in `extraSystemPrompt`, read again before its turn. Only the runtime sets it. */
  inboxThread?: InboxThreadSection;
  inputProvenance?: InputProvenance;
  teamChat?: TeamChatRunContext;
};

export type SessionSystemInput = {
  kind: "system";
  type: SystemEntryType;
  text: string;
  /** An inbox reply's thread lines in `text`, read again before its turn. Only the runtime sets it. */
  inboxThread?: InboxThreadSection;
  /**
   * The origin of the turn this entry continues, for one an earlier turn
   * scheduled (a timer's callback): the turn it starts carries it
   * (`sessions/message-origin.ts`).
   */
  origin?: MessageOrigin;
  /**
   * The scheduled jobs the work this entry reports on descends from
   * (`sessions/turn-scheduled-jobs.ts`): the turn it starts carries them, as a
   * message's provenance carries them, and they only add jobs to judge.
   */
  scheduledJobs?: string[];
  /** And their maker stamps, which the runtime alone writes (`sessions/turn-scheduled-jobs.ts`). */
  scheduledJobMakers?: ScheduledJobMakers;
  /** Owner authority withheld on the turn that created this system input (`sessions/message-origin.ts`). */
  ownerAuthorityWithheld?: true;
  severity?: SystemSeverity;
  rollupKey?: string;
  modelContextLimit?: number;
  data?: Record<string, unknown>;
  /** Keep an internal continuation in model history without showing its assistant reply. */
  suppressAssistantDisplay?: boolean;
  /**
   * Routing context for the turn this input starts, the same three fields the
   * `agent` method takes: the surface the turn is on, whether it is a live
   * voice turn, and the run scope routing rules can target. A telephone
   * caller's turn arrives this way (surface "voice", scope "telephony"), so
   * the model router and the runner's voice defaults see it as the voice turn
   * it is rather than as a chat turn on the same session. Ignored when the
   * input joins an active run: that run keeps its own routing.
   */
  routing?: SessionInputRouting;
};

export type SessionInputRouting = {
  surface?: string;
  voiceMode?: boolean;
  scope?: string;
};

export type SessionInput = SessionUserInput | SessionSystemInput;

export type SessionInputRunDelivery = {
  deliver: boolean;
  channel?: GatewayMessageChannel;
  accountId?: string;
  to?: string;
  threadId?: string | number;
  groupId?: string;
  groupChannel?: string;
  groupSpace?: string;
};

export type SessionInputSteerMode = "allow" | "defer" | "interrupt";

/** Bounded in-process re-attempts of an `interrupt` steer. Never persisted. */
export type SessionInputSteerRetry = {
  /** Extra attempts after the first. 1..600. */
  attempts: number;
  /** Delay between attempts. 100..60_000 ms. */
  delayMs: number;
};
export type SessionInputRunAuthority = "owner";

export type EnsureSessionInputTargetParams = {
  sessionKey: string;
};

export type EnsureSessionInputTargetResult = {
  sessionKey: string;
  sessionId: string;
};

export type DeliverSessionInputParams = {
  sessionKey: string;
  /** Stable caller-owned identity. Required so callback retries remain harmless. */
  idempotencyKey: string;
  input: SessionInput;
  /** When supplied, an active run is steered only if its channel origin matches exactly. */
  origin?: SessionInputOrigin;
  /** Preserve the destination when an idle queued turn must deliver externally. */
  delivery?: SessionInputRunDelivery;
  /**
   * `defer` reserves a dedicated queued turn. `interrupt` lets a trusted
   * system signal cut through an occupied same-chat queue and join the active
   * run at its next safe steering boundary.
   */
  steerMode?: SessionInputSteerMode;
  /**
   * At-most-once delivery. The queue records a processed receipt and removes
   * the item in the same transaction that claims it, before adapter work starts.
   * It is queued ahead of whatever its chat already holds: the restart
   * continuation is its one producer, and it runs before an input the last
   * process left behind.
   */
  consumeOnClaim?: true;
  /**
   * `interrupt` only, and in-process only: this is never persisted, so a
   * restart simply loses the budget. Bounded re-attempts of the active-run
   * steer before the item falls back to a queued turn.
   *
   * A steer is declined when the run is not streaming at that exact instant --
   * which on an Engram sleep run is most of the time, because the request is
   * in flight or a tool is executing (old tracker #627). One attempt therefore
   * loses a race it could win a second later. Absent means one attempt, which
   * is every other interrupt caller's behaviour, byte for byte.
   */
  steerRetry?: SessionInputSteerRetry;
  /** In-process only. Opaque authority for a coordinator-owned Engram input. */
  engramAdmission?: object;
};

export type SessionInputReceiptStatus = "queued" | "duplicate" | "processed" | "dropped";

export type DeliverSessionInputResult = {
  deliveryId: string;
  status: SessionInputReceiptStatus;
};

export type SessionInputDeliveryStatusParams = {
  sessionKey: string;
  idempotencyKey: string;
};

export type SessionInputDeliveryState = "queued" | "processing" | "processed" | "dropped" | "missing";

export type SessionInputDeliveryStatusResult =
  | {
      status: Extract<SessionInputDeliveryState, "queued" | "processing">;
      deliveryId: string;
      attempts: number;
      lastError?: string;
    }
  | {
      status: Extract<SessionInputDeliveryState, "processed" | "dropped">;
      deliveryId: string;
    }
  | { status: Extract<SessionInputDeliveryState, "missing"> };

export type CancelSessionInputParams = SessionInputDeliveryStatusParams;

export type CancelSessionInputResult = {
  cancelled: boolean;
  deliveryId?: string;
  /**
   * Why it was not cancelled. `started`: its own turn has begun. `read`: it was
   * steered into a running turn, which has read it. `stopping`: it was steered
   * into a turn that is stopping, and it settles when that turn has stopped.
   */
  reason?: "missing" | "processed" | "dropped" | "started" | "read" | "stopping";
};

/**
 * Why a delivery had no target, as a token rather than as a sentence.
 *
 * One error class covers causes a caller has to tell apart, and a caller that
 * cannot tell them apart takes the most destructive reading of all three: the
 * A2A ingress recorded a conversation as permanently deleted whenever this was
 * raised, including when the chat was merely waiting for its agent's
 * registration to come back. Gating on the message text would be gating on
 * English, so the cause travels as a token.
 *
 *   session_missing        no session record, or one with no session id: the
 *                          chat does not exist, or no longer does
 *   agent_unavailable      the chat exists and its agent is not registered or
 *                          not authorized for it; the chat is not gone
 *   admission_unavailable  an Engram continuation whose admission capability
 *                          was not restored
 */
export const SESSION_INPUT_TARGET_MISSING_REASONS = [
  "session_missing",
  "agent_unavailable",
  "admission_unavailable",
] as const;

export type SessionInputTargetMissingReason = (typeof SESSION_INPUT_TARGET_MISSING_REASONS)[number];

/** The row can't run as it was sent, and trying again changes nothing: it is held with this reason, not retried. */
export class SessionInputRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionInputRefusedError";
  }
}

/**
 * The card refused the answer this row carries: it was closed, changed or answered while the row waited. Trying again
 * changes nothing, and nothing behind it has to wait: the row is dropped, and the person is told why.
 */
export class SessionInputCardPressRefusedError extends Error {
  constructor(
    message: string,
    /** What the person is told, and what they had answered (`ui-cards/undelivered-press.ts`). */
    readonly undelivered: { text: string; answer: string },
  ) {
    super(message);
    this.name = "SessionInputCardPressRefusedError";
  }
}

/** Permanent delivery failure: the target no longer has a session record. */
export class SessionInputTargetNotFoundError extends Error {
  readonly reason: SessionInputTargetMissingReason;

  constructor(message = "target chat does not exist", reason: SessionInputTargetMissingReason = "session_missing") {
    super(message);
    this.name = "SessionInputTargetNotFoundError";
    this.reason = reason;
  }
}

export type StoredSessionInputPayload = {
  version: 1;
  input: SessionInput;
  /** Store-generated agent-run identity. Never accepted from or returned to callers. */
  runDispatchId?: string;
  origin?: SessionInputOrigin;
  delivery?: SessionInputRunDelivery;
  steerMode?: SessionInputSteerMode;
  consumeOnClaim?: true;
  /** Gateway-stamped authority for a trusted deferred run. Never caller supplied. */
  runAuthority?: SessionInputRunAuthority;
  /** Gateway-stamped proof that this row's session model override was authorised. */
  modelOverrideAuthorized?: true;
  /**
   * Gateway-stamped proof that this row's account pool override (`sessionOverrides.poolId` / `poolCoversChildren`)
   * was queued on an owner connection (`chat.queue.enqueue`, the `composerSteerProvenance` bar): the dispatch may
   * then apply it as the `agent` RPC applies an owner's pick. Never caller supplied; an edit by any other connection
   * clears it (`editComposerItem`).
   */
  poolOverrideAuthorized?: true;
  /**
   * Gateway-stamped proof that the owner wrote this message, privately in a
   * chat another instance opened, on an owner-bearing connection: the turn it
   * starts is the owner's, for that turn only (`agents/session-owner-authority.ts`,
   * `owner-turn`). Never caller supplied, never stamped on the session.
   */
  ownerTurnAuthorized?: true;
  /**
   * Gateway-stamped provenance a steer of this row carries into a running turn: the one `chat.send` gives the same
   * person's message steered live (`auto-reply/reply/steer-origin.ts`), stamped at `chat.queue.enqueue` from the
   * connection's owner authority. Read by the steer, by the turn the row's recordings are transcribed in
   * (`recording-turn.ts`) and by the turn of a queued command (`gateway/server-methods/chat-queue-executors.ts`), only
   * for a person's message with no provenance of its own; any other row's turn runs on `input`. Never caller supplied.
   */
  steerProvenance?: InputProvenance;
  /**
   * Gateway-stamped proof that the operator's own connection wrote this row's text (`isOwnerConnectionForPoolPick`,
   * stricter than the steer stamp it stands beside: no runtime backend client). The turn the row starts then has the
   * operator's origin (`isOperatorQueuedMessage`). No owner authority. Never caller supplied; every edit sets it anew
   * from the editing connection.
   */
  operatorConnection?: true;
  /** Server-only mark set when the primary operator's own connection queued or edited this row. */
  primaryOperatorQueued?: true;
  /**
   * Gateway-recorded client scopes captured from the direct operator connection when the row was
   * queued or edited. Never caller supplied; cleared on any non-operator edit.
   */
  gatewayClientScopes?: string[];
  /** Gateway-recorded operator device id captured alongside `gatewayClientScopes`. Never caller supplied. */
  gatewayClientDeviceId?: string;
  /**
   * Gateway-stamped proof that the card's door accepted this row's `uiResponse` from the connection that queued it
   * (`acceptUiResponseAtDoor`). The queue sends the row on through the runtime's own client, which the door would
   * refuse as not the operator's chat. Never caller supplied, and such a row is never edited.
   */
  cardPressAccepted?: true;
  /**
   * Gateway-recorded author of a session-settings row (`ComposerRowAuthor`), judged from the queuing connection at
   * `chat.queue.enqueue`: who may remove it, and whose settings rows a later patch may merge into. Never caller supplied.
   */
  settingsAuthor?: ComposerRowAuthor;
  /** Its sender knows that the row waits for a paired computer to connect (`computer-wait.ts`). Never caller supplied. */
  computerWaitTold?: true;
  /**
   * Gateway-recorded author of a composer message row (`ComposerRowAuthor`), judged from the queuing connection at
   * `chat.queue.enqueue`: carries server-verified `ownerAuthority` without relying on provenance origin strings.
   */
  composerAuthor?: ComposerRowAuthor;
  /** The row's delivery issue lies in its attached file (`isAttachmentAtFault`). Written with the issue, never caller supplied. */
  attachmentAtFault?: true;
  /** Durable proof that a turn started work that must not be repeated automatically (`agent-run-work.ts`). Never caller supplied. */
  workStarted?: AgentRunWorkKind;
};

/**
 * Exact durable shape that may carry `steerProvenance`: a person's message whose input states no provenance of its
 * own, stamped with an external user's provenance and an origin.
 */
export function hasTrustedSteerProvenance(payload: { input?: unknown; steerProvenance?: unknown }): boolean {
  const input = payload.input as { kind?: unknown; inputProvenance?: unknown } | null | undefined;
  const stamp = payload.steerProvenance as { kind?: unknown; origin?: unknown } | null | undefined;
  return (
    Boolean(input && typeof input === "object" && input.kind === "user") &&
    input?.inputProvenance === undefined &&
    Boolean(stamp && typeof stamp === "object" && !Array.isArray(stamp)) &&
    stamp?.kind === "external_user" &&
    typeof stamp.origin === "string"
  );
}

/**
 * Whether the operator's own connection wrote this queued message: a composer row with that connection's stamp and a
 * trusted steer stamp that names the operator. The turn the row starts is then the operator's by origin, as the same
 * message sent to an idle chat is. It says nothing of owner authority, which the turn takes from its session as before.
 */
export function isOperatorQueuedMessage(item: {
  composerItem?: boolean;
  payload: { input?: unknown; steerProvenance?: { origin?: unknown }; operatorConnection?: unknown };
}): boolean {
  return (
    item.composerItem === true &&
    item.payload.operatorConnection === true &&
    hasTrustedSteerProvenance(item.payload) &&
    item.payload.steerProvenance?.origin === "operator"
  );
}

/** Whether the primary operator's own connection queued or last edited this composer message. */
export function isPrimaryOperatorQueuedMessage(
  item: Parameters<typeof isOperatorQueuedMessage>[0] & { payload: { primaryOperatorQueued?: unknown } },
): boolean {
  return item.payload.primaryOperatorQueued === true && isOperatorQueuedMessage(item);
}

/** The card a queued row's accepted answer is for (`cardPressAccepted`), or undefined for any other row. */
export function acceptedCardPressUiId(payload: { input?: unknown; cardPressAccepted?: unknown }): string | undefined {
  const input = payload.input as { kind?: unknown; uiResponse?: unknown } | null | undefined;
  const uiId = (input?.uiResponse as { uiId?: unknown } | null | undefined)?.uiId;
  return payload.cardPressAccepted === true && input?.kind === "user" && typeof uiId === "string" && uiId
    ? uiId
    : undefined;
}

/**
 * Who is editing a queued composer row, as the gateway judged the editing connection at `chat.queue.edit`. Never
 * caller supplied: both fields come from the connection's server-side facts.
 */
export type ComposerRowEditor = {
  /**
   * The connection itself carries the owner's authority: the same arm that stamps a row's `steerProvenance`
   * (`composerSteerProvenance`, `gateway/server-methods/chat-queue.ts`).
   */
  ownerAuthority: boolean;
  /**
   * The provenance a row this connection queued now would state on its input (a hosted chat's owner, an app, a
   * software caller), or undefined where it would state none.
   */
  statedProvenance?: InputProvenance;
};

/** Order-independent comparison of two stated provenances, as stored (JSON) or built. */
function sameStatedProvenance(a: unknown, b: unknown): boolean {
  const canonical = (value: unknown): string =>
    JSON.stringify(value, (_key, inner: unknown) =>
      inner && typeof inner === "object" && !Array.isArray(inner)
        ? Object.fromEntries(Object.entries(inner).toSorted(([x], [y]) => x.localeCompare(y)))
        : inner,
    ) ?? "undefined";
  return canonical(a) === canonical(b);
}

/**
 * May this editor change this queued row's text? Words carry the authority of whoever wrote them, and an edited row's
 * own turn runs exactly as it was queued (for the operator's row, under the session's owner stamp). So only a
 * connection carrying owner authority (the operator's own tabs and devices) edits any row; anyone else edits only a row
 * of its own kind: one with no owner stamp (neither the steer stamp nor a hosted chat's owner-turn stamp), stating the
 * same provenance a row it queued would state.
 */
export function composerRowEditableBy(
  payload: { input?: unknown; steerProvenance?: unknown; ownerTurnAuthorized?: unknown },
  editor: ComposerRowEditor,
): boolean {
  if (editor.ownerAuthority) {
    return true;
  }
  if (payload.steerProvenance !== undefined || payload.ownerTurnAuthorized !== undefined) {
    return false;
  }
  const input = payload.input as { inputProvenance?: unknown } | null | undefined;
  return sameStatedProvenance(input?.inputProvenance, editor.statedProvenance);
}

/**
 * Who queued a session-settings row (`StoredSessionInputPayload.settingsAuthor`), recorded by the gateway at
 * `chat.queue.enqueue` exactly as it judges an editor. A settings row has no text and no input provenance of its own, so
 * this is what tells its author. Never caller supplied.
 */
export type ComposerRowAuthor = ComposerRowEditor;

/** The same author, as recorded (JSON) or built. */
export function sameComposerRowAuthor(a: ComposerRowAuthor | undefined, b: ComposerRowAuthor | undefined): boolean {
  if (!a || !b) {
    return false;
  }
  return a.ownerAuthority === b.ownerAuthority && sameStatedProvenance(a.statedProvenance, b.statedProvenance);
}

/**
 * May this connection remove, reorder or clear this queued row? The edit's rule for every row kind: owner authority
 * touches any row; anyone else only a row of its own kind. A message row's kind is its stated provenance and owner
 * stamp (`composerRowEditableBy`); a session-settings row's is its recorded author (`settingsAuthor`). A settings row
 * queued before authors were recorded says nothing, so only owner authority touches it.
 */
export function composerRowTouchableBy(
  row: {
    itemKind: ComposerQueueItemKind;
    payload: { input?: unknown; steerProvenance?: unknown; ownerTurnAuthorized?: unknown; settingsAuthor?: unknown };
  },
  editor: ComposerRowEditor,
): boolean {
  if (editor.ownerAuthority) {
    return true;
  }
  if (row.itemKind !== "session-settings") {
    return composerRowEditableBy(row.payload, editor);
  }
  const author = row.payload.settingsAuthor as ComposerRowAuthor | undefined;
  if (!author || typeof author !== "object" || author.ownerAuthority !== false) {
    return false;
  }
  return sameStatedProvenance(author.statedProvenance, editor.statedProvenance);
}

export type ComposerQueuePauseReason = "user" | "error";

export type ComposerQueueItemKind = "message" | "session-settings";

export type ComposerQueueItemState =
  | "queued"
  | "preprocessing"
  | "delivering"
  | "steered"
  | "next_turn"
  | "read"
  | "paused"
  | "failed"
  | "applying";

export type ComposerQueueWaitReason = "other_chat" | "after_reply";

export type ComposerQueueLiveState = {
  /**
   * `entered`: a row run as its own turn whose user message is now in the transcript. The turn still holds the row
   * until it ends, but the queue no longer lists it: the message is in the thread (D-3a7025f60c59).
   */
  state: "queued" | "preprocessing" | "delivering" | "steered" | "read" | "applying" | "entered";
  processingKind?: "audio";
  agentRead?: boolean;
  /** Beside `delivering`: no reply took the message, so it is on its way to a turn of its own. */
  ownTurn?: true;
  /** Beside `delivering` and `ownTurn`: this message's own reply has started, so the running reply is its own. */
  ownTurnStarted?: true;
  /**
   * Why a message waits instead of joining or stopping the running CLI turn:
   * - `other_chat`: another chat currently holds the shared CLI backend queue.
   * - `after_reply`: this chat's running CLI turn cannot be stopped safely, so this goes after it finishes.
   */
  waitReason?: ComposerQueueWaitReason;
};

export type ServerComposerQueueItem = {
  deliveryId: string;
  idempotencyKey: string;
  kind: ComposerQueueItemKind;
  state: ComposerQueueItemState;
  text?: string;
  displayText?: string;
  attachments?: unknown[];
  patch?: Record<string, unknown>;
  processingKind?: "audio";
  steerRejectReason?: string;
  /**
   * The message goes as a turn of its own rather than joining the running reply: it always does (a command, inline file
   * data, picks, a pressed button), or no reply took it.
   */
  ownTurn?: true;
  /** Beside `ownTurn`: this message's own reply has started, so the running reply is its own. */
  ownTurnStarted?: true;
  /** Why this message waits on a command-line backend (`other_chat` or `after_reply`). */
  waitReason?: ComposerQueueWaitReason;
  deliveryIssue?: string;
  /** Set beside `deliveryIssue` when the attached file is the problem, so another file can help. */
  attachmentAtFault?: true;
  cancellable: boolean;
  editable: boolean;
  agentRead: boolean;
  createdAt: number;
  updatedAt: number;
};

export type QueueSnapshot = {
  sessionKey: string;
  paused: boolean;
  pauseReason: ComposerQueuePauseReason | null;
  revision: number;
  /** Present when this chat is waiting on a command-line backend (`other_chat` or `after_reply`). */
  cliWaitReason?: ComposerQueueWaitReason;
  items: ServerComposerQueueItem[];
};

export type HeldFailedComposerQueueRow = {
  sessionKey: string;
  heldCount: number;
  deliveryIssue: string;
  hasAttachments: boolean;
  updatedAt: number;
};

export type ComposerQueueStateRow = {
  sessionKey: string;
  paused: boolean;
  pauseReason: ComposerQueuePauseReason | null;
  revision: number;
  updatedAt: number;
};

export function requestsSessionModelOverride(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }
  const user = input as { kind?: unknown; sessionOverrides?: unknown };
  if (
    user.kind !== "user" ||
    !user.sessionOverrides ||
    typeof user.sessionOverrides !== "object" ||
    Array.isArray(user.sessionOverrides)
  ) {
    return false;
  }
  // Auto is held to the model's rule: it picks the model too.
  const overrides = user.sessionOverrides as { model?: unknown; autoModel?: unknown };
  return overrides.model !== undefined || overrides.autoModel === true;
}

export function requestsSessionPoolOverride(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }
  const user = input as { kind?: unknown; sessionOverrides?: unknown };
  if (
    user.kind !== "user" ||
    !user.sessionOverrides ||
    typeof user.sessionOverrides !== "object" ||
    Array.isArray(user.sessionOverrides)
  ) {
    return false;
  }
  const overrides = user.sessionOverrides as { poolId?: unknown; poolCoversChildren?: unknown };
  return overrides.poolId !== undefined || overrides.poolCoversChildren !== undefined;
}

/**
 * Exact durable shape that may restore an owner's account pool pick: a deferred person's message that asks for a pool,
 * with the store's own run identity and the owner connection's steer stamp (which only that kind of connection
 * writes, at enqueue and at edit).
 */
export function hasTrustedPoolOverrideAuthorization(payload: {
  input?: unknown;
  runDispatchId?: unknown;
  steerMode?: unknown;
  poolOverrideAuthorized?: unknown;
  steerProvenance?: unknown;
}): boolean {
  return (
    payload.poolOverrideAuthorized === true &&
    typeof payload.runDispatchId === "string" &&
    payload.runDispatchId.trim().length > 0 &&
    payload.steerMode === "defer" &&
    requestsSessionPoolOverride(payload.input) &&
    hasTrustedSteerProvenance(payload)
  );
}

/** Exact durable shape that may restore a previously authorised model override. */
export function hasTrustedModelOverrideAuthorization(payload: {
  input?: unknown;
  runDispatchId?: unknown;
  steerMode?: unknown;
  modelOverrideAuthorized?: unknown;
}): boolean {
  return (
    payload.modelOverrideAuthorized === true &&
    typeof payload.runDispatchId === "string" &&
    payload.runDispatchId.trim().length > 0 &&
    payload.steerMode === "defer" &&
    requestsSessionModelOverride(payload.input)
  );
}

/** Exact durable shape that may restore an owner-authorised queued turn. */
export function hasTrustedOwnerRunAuthority(payload: {
  input?: unknown;
  runDispatchId?: unknown;
  steerMode?: unknown;
  runAuthority?: unknown;
}): boolean {
  const input = payload.input;
  return (
    payload.runAuthority === "owner" &&
    typeof payload.runDispatchId === "string" &&
    payload.runDispatchId.trim().length > 0 &&
    payload.steerMode === "defer" &&
    Boolean(input && typeof input === "object" && (input as { kind?: unknown }).kind === "system")
  );
}

/**
 * Exact durable shape that may restore the owner's per-turn authority: a
 * person's message carrying the hosted-chat owner's block, with the store's own
 * run identity. Its steer mode is the door's (`interrupt`, the operator's ruling
 * that the owner's message joins a running turn) or `defer`; the authority
 * applies only to a turn the row STARTS, never to one it joins.
 */
export function hasTrustedOwnerTurnAuthorization(payload: {
  input?: unknown;
  runDispatchId?: unknown;
  steerMode?: unknown;
  ownerTurnAuthorized?: unknown;
}): boolean {
  const input = payload.input as { kind?: unknown; inputProvenance?: unknown } | null | undefined;
  return (
    payload.ownerTurnAuthorized === true &&
    typeof payload.runDispatchId === "string" &&
    payload.runDispatchId.trim().length > 0 &&
    (payload.steerMode === "interrupt" || payload.steerMode === "defer") &&
    Boolean(input && typeof input === "object" && input.kind === "user") &&
    isHostedOwnerInputProvenance(input?.inputProvenance)
  );
}

export type QueuedSessionInput = {
  deliveryId: string;
  sessionKey: string;
  idempotencyKey: string;
  inputKind: SessionInput["kind"];
  payload: StoredSessionInputPayload;
  attempts: number;
  availableAt: number;
  leaseOwner?: string;
  leaseExpiresAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  /** The store committed the consume-on-claim receipt before returning this item. */
  consumedOnClaim?: true;
  /** True when this row belongs to the operator's server-held composer queue (T-1214). */
  composerItem?: boolean;
  /** Kind of composer queue row (`message` or `session-settings`). */
  itemKind?: ComposerQueueItemKind;
  /** Explicit per-session sort order for composer items; NULL falls back to SQLite rowid. */
  orderKey?: number;
  /** Persisted steer mode column for SQL-level barrier checks. */
  steerModeColumn?: SessionInputSteerMode;
  /** Display text for composer queue rendering. */
  displayText?: string;
  /** Parsed composer attachments JSON for display and dispatch. */
  attachmentsJson?: unknown[];
  /** Parsed session-settings patch object. */
  patch?: Record<string, unknown>;
  /** Cleared field keys for session-settings items. */
  unsetFields?: string[];
  /** Reason a mid-turn steer was refused (`next_turn` state). */
  steerRejectReason?: string;
  /** Human-readable delivery or preprocessing issue. */
  deliveryIssue?: string;
  /** Set beside `deliveryIssue` when the attached file is the problem, so another file can help. */
  attachmentAtFault?: true;
  /** Epoch ms while parked for an account cooldown wait (> 0); null/absent otherwise. */
  cooldownUntil?: number | null;
};

/**
 * Advisory system nudges that are regenerable and safe for Stop to drop when
 * clearing a parked cooldown wait. Messages from people or agents (and durable
 * callbacks like locks, timers, or run results) are never in this set.
 */
export const REGENERABLE_SYSTEM_NUDGE_TYPES: ReadonlySet<SystemEntryType> = new Set([
  "worker-overload",
  "open-wait",
  "context-notice",
  "compaction-warning",
]);

export function isRegenerableSystemNudge(input: SessionInput): boolean {
  return input.kind === "system" && REGENERABLE_SYSTEM_NUDGE_TYPES.has(input.type);
}

/**
 * Whether a queued input carries server-set operator/owner authorization and
 * may bypass an earlier cooldown-parked row. Trusts only gateway-stamped
 * `ownerTurnAuthorized` (`hasTrustedOwnerTurnAuthorization`), `runAuthority: "owner"`
 * (`hasTrustedOwnerRunAuthority`), or composer rows whose server-recorded
 * author carries `ownerAuthority: true` (`settingsAuthor` / `composerAuthor`).
 * Never trusts provenance `origin` strings alone.
 */
export function isOperatorCooldownBypassItem(
  item: Pick<QueuedSessionInput, "composerItem" | "itemKind" | "payload">,
): boolean {
  if (hasTrustedOwnerTurnAuthorization(item.payload)) {
    return true;
  }
  if (hasTrustedOwnerRunAuthority(item.payload)) {
    return true;
  }
  if (item.composerItem) {
    if (item.itemKind === "session-settings") {
      return item.payload.settingsAuthor?.ownerAuthority === true;
    }
    return item.payload.composerAuthor?.ownerAuthority === true;
  }
  return false;
}

/**
 * The one re-queue a consume-on-claim input gets when its turn could not start
 * before reaching the transcript: a session write lock timeout (#816) or
 * Sidekick's per-connection stream cap (`SIDEKICK_STREAM_LIMIT`, T-e55a19c7a89a).
 * The suffix marks the copy, so it is never re-queued again, and the
 * restart-recovery owner can still recognise it.
 */
const SESSION_INPUT_LOCK_RETRY_SUFFIX = ":lock-retry";
const SESSION_INPUT_STREAM_LIMIT_RETRY_SUFFIX = ":stream-limit-retry";

export function sessionInputLockRetryKey(idempotencyKey: string): string {
  return `${idempotencyKey}${SESSION_INPUT_LOCK_RETRY_SUFFIX}`;
}

export function isSessionInputLockRetryKey(idempotencyKey: string): boolean {
  return idempotencyKey.endsWith(SESSION_INPUT_LOCK_RETRY_SUFFIX);
}

export function sessionInputStreamLimitRetryKey(idempotencyKey: string): string {
  return `${idempotencyKey}${SESSION_INPUT_STREAM_LIMIT_RETRY_SUFFIX}`;
}

export function isSessionInputStreamLimitRetryKey(idempotencyKey: string): boolean {
  return idempotencyKey.endsWith(SESSION_INPUT_STREAM_LIMIT_RETRY_SUFFIX);
}

/** Whether `idempotencyKey` is already a once-only consume-on-claim retry copy. */
export function isSessionInputOnceRetryKey(idempotencyKey: string): boolean {
  return isSessionInputLockRetryKey(idempotencyKey) || isSessionInputStreamLimitRetryKey(idempotencyKey);
}

/** The key of the input a once-only retry was re-queued from, or the key itself. */
export function sessionInputKeyBeforeLockRetry(idempotencyKey: string): string {
  if (isSessionInputLockRetryKey(idempotencyKey)) {
    return idempotencyKey.slice(0, -SESSION_INPUT_LOCK_RETRY_SUFFIX.length);
  }
  if (isSessionInputStreamLimitRetryKey(idempotencyKey)) {
    return idempotencyKey.slice(0, -SESSION_INPUT_STREAM_LIMIT_RETRY_SUFFIX.length);
  }
  return idempotencyKey;
}

/** Stable internal agent-run identity, with a rolling-upgrade fallback for old rows. */
export function resolveSessionInputRunDispatchId(item: Pick<QueuedSessionInput, "idempotencyKey" | "payload">): string {
  return item.payload.runDispatchId?.trim() || item.idempotencyKey;
}

export function toInputSystemEntry(input: SessionSystemInput, idempotencyKey: string): InputSystemEntry {
  return {
    type: input.type,
    text: input.text,
    idempotencyKey,
    ...(input.severity ? { severity: input.severity } : {}),
    ...(input.rollupKey ? { rollupKey: input.rollupKey } : {}),
    ...(input.modelContextLimit !== undefined ? { modelContextLimit: input.modelContextLimit } : {}),
    ...(input.data ? { data: input.data } : {}),
  };
}

/** The paired computer a session's first row waits for, and which rows behind it have waited long enough. */
export type SessionInputComputerWait = {
  name: string;
  /** Why `item` is given up on now, or undefined while it may still wait. */
  overdue: (item: QueuedSessionInput) => Error | undefined;
};

export type SessionInputStreamGateWaitOutcome =
  | { outcome: "granted"; release?: () => void }
  | { outcome: "aborted" }
  | { outcome: "timeout" | "disconnected"; error: Error };

/**
 * Pre-claim gate consulted before `claimReadyHeads` claims a session's head row.
 * When a paired computer is not connected, or its process-stream cap is full, returning `{ kind: "wait" }`
 * keeps the row (including `consumeOnClaim` rows) unconsumed in SQLite while
 * waiting (for a stream slot, in per-computer FIFO order) so waking messages survive a gateway restart.
 */
export type SessionInputStreamGateDecision =
  | { kind: "proceed" }
  | {
      kind: "wait";
      wait: (signal: AbortSignal) => Promise<SessionInputStreamGateWaitOutcome>;
      /** Set while the wait is for the computer to connect. */
      computer?: SessionInputComputerWait;
    };

export type SessionInputStreamGate = {
  /** `readHead` reads the head row whole; only a gate that needs it pays for the read. */
  check: (sessionKey: string, readHead: () => QueuedSessionInput | undefined) => SessionInputStreamGateDecision;
};
