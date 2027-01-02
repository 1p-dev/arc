/**
 * Operator channel -- unified registry for asking the human operator a question
 * (and waiting for a reply) or notifying them, across any configured channel
 * (Telegram, Slack, in-app bell, etc.).
 *
 * This module owns:
 *   - the operator_requests table
 *   - request identity and delivery correlation
 *   - the reply router (source.kind -> callback)
 *   - the outbound fan-out (delegates to an injected sender)
 *
 * The wiring -- the config reader, the outbound sender, the return adapters --
 * is still installed by `channels/operator/setup.ts` through the
 * `player-one/plugin-sdk/player-one-operator-channel` seam, because that file also drives
 * Flowdown's provider bus (chunk 17). This module stays pure and testable.
 *
 * Moved from the plugin in plugin-migration chunk 16 (`src/operatorChannel.ts`);
 * the bodies are the plugin's. `getDb` was the `player-one-orchestration-db` seam's
 * alias for `getOrchestrationDb`, kept as an alias here so the SQL below is
 * untouched.
 *
 * The one deliberate change is WHERE the injected state lives -- see
 * `operatorRegistryState` below.
 */

import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getAgentProfile } from "../../agents/registry/profiles.js";
import { emitArcChanged } from "../../arc-live/events.js";
import {
  getContact,
  getPrimaryContact,
  listContactCardChannelRows,
  MAIN_LIST_ID,
} from "../../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../../flowdown/runtime/operator-card.js";
import { getRun } from "../../flowdown/store/runs.js";
import type { InteractiveReply } from "../../interactive/payload.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  buildCurrentModeRouting,
  buildNotificationTags,
  defaultNotificationTargetAddress,
  extractFreeFormNotificationTags,
  extractNotificationKindFromTags,
  formatNotificationText,
  formatTextWithUrgentReason,
  getNotificationChannel,
  isOperatorVouchedCardRow,
  listNotificationChannelDeclarations,
  listNotificationChannels,
  listNotificationChannelsWithCapability,
  MAX_NOTIFICATION_TAG_FILTER_TERMS,
  normalizeModeChannelRef,
  normalizeNotificationAddress,
  normalizeNotificationChannelId,
  normalizeNotificationEscapes,
  normalizeNotificationLevel,
  notificationChannelCanUpdate,
  readNotificationChannelDeclaration,
  resolveNotificationTargetAddress,
  routeNotification,
  SELF_REGISTERED_CHANNEL_ADDRESS,
  selfRegisteredRowId,
  validateUrgentReason,
  WEB_UI_NOTIFICATION_CHANNEL_ID,
  type AcceptedNotificationLevel,
  type ContactChannelCardRow,
  type ExcludedNotificationTarget,
  type ModeLevelRule,
  type NotificationDeliveryResult,
  type NotificationKind,
  type NotificationLevel,
  type NotificationTagFilter,
  type RouteNotificationOptions,
  type RouteNotificationResult,
} from "../../notifications/index.js";
import {
  getOrchestrationDb as getDb,
  peekOrchestrationDb,
  sqlParams,
} from "../../player-one-db/orchestration-store.js";
import { isInstallationWideSource, projectIdForOperatorRequest } from "../../projects/notification-projects.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { deriveSessionChatType } from "../../sessions/session-key-utils.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import type { OperatorChannelReturnAdapter } from "./adapters/contract.js";
import {
  markOperatorEntriesUpdatedForCard,
  syncOperatorRequestCardIndex,
  unsupportedInboxBodyCardReason,
} from "./card-lifting.js";
import {
  normaliseOperatorOptionsWithEffects,
  normaliseOperatorRecommendation,
  numberedOperatorOptions,
  operatorChoiceAnswers,
  operatorOptionButtons,
  parseStoredOperatorOptions,
  resolveOperatorChoiceAnswer,
  serializeStoredOperatorOptions,
  type OperatorOptionInput,
  type OperatorOptionMeta,
} from "./choices.js";
import {
  computeOperatorConversationState,
  forgetOperatorReplyTurn,
  loadOpenOperatorReplyTurns,
  noteOperatorInboxRowHeld,
  noteOperatorReplyTurnStarted,
} from "./conversation-state.js";
import { createDeadlineTimer } from "./deadline-timer.js";
import {
  DEFAULT_DISMISS_UNDO_WINDOW_MS,
  extractInboxBodyUiIds,
  hydrateInboxEntryFields,
  INBOX_ENTRY_FIELD_SPECS,
  MAX_DISMISS_UNDO_WINDOW_MS,
  MAX_INBOX_ENTRY_REVISIONS,
  MAX_INBOX_OUTCOME_LENGTH,
  MAX_INBOX_THREAD_POINTERS,
  normalizeInboxBodyForWire,
  parseInboxEntryRevisions,
  parseInboxThreadPointers,
  serializeInboxEntryColumns,
  validateInboxEntryFields,
  type InboxEntryBody,
  type InboxEntryColumnsRow,
  type InboxEntryFields,
  type InboxEntryPriority,
  type InboxEntryRevision,
  type InboxOptionFromCard,
  type InboxThreadPointer,
} from "./entry-fields.js";
import { computeInitialHeldUntil } from "./held-questions.js";
import { channelCanAnswerAsOperator } from "./inbound-authority.js";
import type {
  InboxThreadMessage,
  OperatorInboxThreadResult,
  OperatorReplyAttachmentRef,
} from "./inbox-conversation-contract.js";
import { readRecentInboxThreadLines } from "./inbox-thread.js";
import {
  announceQuestionChange,
  asksForAnswer,
  isWithdrawnByAskingChatReason,
  quietReminderDelayMs,
} from "./question.js";
import {
  AGENT_ASK_DEFAULT_TTL_MS,
  deliverInboxReplyTurn,
  describeOperatorRequestSource,
  discardHeldInboxReplyViaBridge,
  editOperatorRequestMessages,
  getInboxBodyCard,
  inspectInboxReplyTarget,
  listHeldInboxRepliesByRequestIds,
  listHeldInboxRepliesForRequest,
  noteOperatorRequestSent,
  operatorChannelFormatting,
  operatorChannelHasButtons,
  operatorRequestAgentId,
  operatorRequestReplyTarget,
  operatorRequestSameAgentReplyTarget,
  operatorRequestSettledText,
  operatorRequestSourceChat,
  readInboxThreadTurn,
  recordInboxBodyCardResponse,
  requestOperatorExplanation,
  resolveInboxReplySession,
  retryHeldInboxReplyViaBridge,
  returnOperatorAnswerToChat,
  settleHeldInboxRepliesForEntry,
  settleOperatorRequestMessages,
  tellChatOperatorRequestClosed,
  tellChatOperatorRequestDismissed,
  tellChatOperatorRequestExpired,
  tellChatOperatorRequestWithdrawn,
} from "./request-entries.js";
import { readInboxHoldSettings } from "./store.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Urgency = NotificationLevel;

/** Canonical notification levels plus legacy aliases accepted for two releases (A10). */
export type UrgencyInput = AcceptedNotificationLevel;

export type OperatorRequestStatus = "pending" | "answered" | "dismissed" | "closed" | "timed_out" | "cancelled";

export type OperatorRequestSource =
  | { kind: "flow"; runId: string; dispatchId: string; stepName: string; ownerAgentId?: string }
  | { kind: "agent"; agentId: string; sessionKey?: string }
  | { kind: "job"; jobId: string; runId?: string }
  | { kind: "cron"; cronId: string }
  | { kind: "webhook"; webhookId: string }
  /**
   * A coding harness the operator connected over MCP (private-repo/1p/plans/easy-mcp/):
   * its contact in the directory and the name it goes by, both taken from the
   * API key the request arrived with and never from what it sent.
   */
  | { kind: "harness"; contactId: string; displayName: string }
  | { kind: "contact"; contactId: string; displayName?: string }
  /**
   * Arc itself. `projectId` is the project whose Inbox holds the entry; `installationWide` puts an entry with no
   * project in every real project's Inbox; with neither it shows under all projects only.
   */
  | { kind: "system"; id?: string; label?: string; projectId?: string; installationWide?: true };

export type OperatorRequestSenderKind = "agent" | "flow" | "harness" | "contact" | "system";

/**
 * Normalized sender identity exposed on API responses alongside the raw
 * `source` JSON for backwards compatibility (N-13).
 */
export type OperatorRequestSender = {
  kind: OperatorRequestSenderKind;
  id: string;
  label: string;
  runId?: string;
  stepName?: string;
  sessionKey?: string;
};

export function normalizeOperatorRequestSender(source: OperatorRequestSource): OperatorRequestSender {
  switch (source.kind) {
    case "agent": {
      const id = source.agentId?.trim() || "agent";
      const sessionKey = source.sessionKey?.trim() || undefined;
      if (id === "system" && !sessionKey) {
        return { kind: "system", id: "system", label: "System" };
      }
      return {
        kind: "agent",
        id,
        label: id,
        ...(sessionKey ? { sessionKey } : {}),
      };
    }
    case "flow": {
      const runId = source.runId?.trim() || "";
      const stepName = source.stepName?.trim() || "";
      const id = runId || source.dispatchId?.trim() || "flow";
      const label = stepName || (runId ? `Flow ${runId}` : "Flow");
      return {
        kind: "flow",
        id,
        label,
        ...(runId ? { runId } : {}),
        ...(stepName ? { stepName } : {}),
      };
    }
    case "harness": {
      const id = source.contactId?.trim() || "harness";
      const label = source.displayName?.trim() || id;
      return { kind: "harness", id, label };
    }
    case "contact": {
      const id = source.contactId?.trim() || "contact";
      const label = source.displayName?.trim() || id;
      return { kind: "contact", id, label };
    }
    case "system": {
      const id = source.id?.trim() || "system";
      const label = source.label?.trim() || (id === "system" ? "System" : id);
      return { kind: "system", id, label };
    }
    case "job": {
      const id = source.jobId?.trim() || "job";
      const runId = source.runId?.trim() || undefined;
      return {
        kind: "system",
        id,
        label: `Job ${id}`,
        ...(runId ? { runId } : {}),
      };
    }
    case "cron": {
      const id = source.cronId?.trim() || "cron";
      return { kind: "system", id, label: `Scheduled task ${id}` };
    }
    case "webhook": {
      const id = source.webhookId?.trim() || "webhook";
      return { kind: "system", id, label: `Webhook ${id}` };
    }
  }
}

export type OperatorAnswerPerson = {
  id: string;
  name: string;
};

/**
 * Who answered a request, when the channel knows: a conversation and sender on
 * an external channel, a harness's contact and name (`via: "mcp"`), or the
 * signed-in person (`person`) on multi-user installs.
 * `sessionKey` is the chat the reply itself landed in, when it came through a
 * channel conversation: an answer made in the asking chat is not delivered
 * back to it a second time.
 */
export type OperatorAnswerSender = {
  conversationId?: string;
  senderId?: string;
  displayName?: string;
  sessionKey?: string;
  person?: OperatorAnswerPerson;
};

/**
 * An optional click-action carried by a request so the in-app inbox can render
 * it as a one-click nudge rather than (or as well as) a reply prompt.
 *
 * `open_chat`: clicking opens a fresh chat with `agentId` (defaults to the main
 * agent when omitted) and auto-sends `prompt` as the operator's first message.
 * `site_assist`: clicking opens the Help panel and auto-sends `prompt` in its
 * continual session. `open_path` navigates to an authenticated Player One page.
 */
export type OperatorRequestAction =
  | {
      kind: "open_chat";
      agentId?: string;
      prompt: string;
      label?: string;
      /** Project assigned to the fresh chat before its first turn. */
      projectId?: string;
      /** Hide the synthetic kickoff from the visible transcript. */
      hidden?: boolean;
    }
  | {
      kind: "site_assist";
      prompt: string;
      label?: string;
    }
  | {
      kind: "open_path";
      path: string;
      label?: string;
    }
  | {
      /**
       * Puts the settings a boot swapped for a backup back (config.restoreSwappedSettings).
       * Carries no data: what is restored is found again when the operator clicks.
       */
      kind: "restore_settings";
      label?: string;
    };

export type OperatorVaultRequestRef = {
  kind: "access" | "capability";
  id: string;
};

export type OperatorRequest = {
  id: string;
  token: string;
  question: string;
  context?: string;
  source: OperatorRequestSource;
  urgency: Urgency;
  channels: string[];
  status: OperatorRequestStatus;
  /** Optional one-click action for the in-app inbox (e.g. open a chat). */
  action?: OperatorRequestAction;
  /** Vault request identity derived from a stored `vault-access:` or `vault-capability:` dedupe key (never exposes the key). */
  vaultRequest?: OperatorVaultRequestRef;
  /** The choices a question offers; the answer is one of them, or free text. */
  options?: string[];
  /** Optional per-option icon and colour metadata stored inside the `options` JSON column. */
  optionMeta?: Record<string, OperatorOptionMeta>;
  /**
   * The asker's recommended answer: one of `options` (its exact text) or a
   * short line of its own. Shown first and marked; choosing it answers with it.
   */
  recommendation?: string;
  /**
   * Whether anything waits for an answer: false for a notice or a bell. Absent
   * on rows from before the store recorded it.
   */
  expectReply?: boolean;
  /**
   * A notice the in-app bell still shows: true until the operator reads or
   * dismisses it. Absent on everything that is not an unread notice.
   */
  unread?: boolean;
  /** When the operator read or dismissed a notice in the bell. */
  readAt?: string;
  answer?: string;
  answeredAt?: string;
  answeredVia?: string;
  answeredFrom?: OperatorAnswerSender;
  createdAt: string;
  deadline?: string;
  timedOutAt?: string;
  cancelledAt?: string;
  cancelReason?: string;
  /**
   * For a question advancing under a mode's `one-after-another` strategy (or a
   * pre-upgrade quiet question): when the next step is due, when all steps
   * completed, and the 0-based index of the last delivered step (persisted so
   * restarts never reset or repeat steps).
   */
  remindAt?: string;
  escalatedAt?: string;
  escalationStep?: number;
  /**
   * When the operator last pressed "Explain more" on a question that waits
   * (`explainOperatorRequest`), so a card can say it was asked to explain. It
   * lasts until the asker next writes to the question: an update in place
   * (`updateOperatorQuestionText`) clears it, which also lets the next press
   * through at once for the new words. A replace is a new request, with none.
   */
  explainRequestedAt?: string;
  /**
   * Raised by a chat of a pretend project (D-1127), decided when it was made and kept: it was stored for the app
   * only, and the operator's own lists leave it out (`listOperatorRequests`, `includePretend`).
   */
  pretend?: true;
  /**
   * Fixed system tags (`source:*`, `kind:*`, `recipient:*`, `channel:*`, `project:*`)
   * plus validated free-form tags, so every UI list can filter from one inbox store.
   */
  tags?: readonly string[];
  /**
   * One-line reason explaining why an Urgent item needs the person now (D7, N-08).
   * Shown on inbox items and text-carrying channels; privacy-gated on phone push (N-04).
   */
  reason?: string;
  /** Contact id this request is addressed to (defaults to the primary operator contact). */
  recipientContactId?: string;
  /** Display name of the recipient (live from `contacts` when present, snapshot fallback if deleted). */
  recipientDisplayName?: string;
  /** Normalized sender identity derived from `source` (N-13). */
  sender?: OperatorRequestSender;
  /** Optional unified inbox entry fields. */
  tagline?: string;
  body?: InboxEntryBody;
  priority?: InboxEntryPriority;
  replyTo?: string;
  people?: string[];
  optionEffects?: Record<string, string>;
  /** Lifted body-card choice origins keyed by normalized option label. */
  optionFromCard?: Record<string, InboxOptionFromCard>;
  /** Set when the operator dismissed this entry (`operator.dismissRequest`). */
  dismissedAt?: string;
  dismissedVia?: string;
  dismissedFrom?: OperatorAnswerSender;
  /**
   * Set when an agent closed this entry with an outcome line (`questions` `close`). An answered entry of Arc's own
   * carries an `outcome` too: what Arc did with the answer.
   */
  closedAt?: string;
  outcome?: string;
  /** Monotonically increasing revision number (starts at 1; incremented on every update/replace). */
  revision: number;
  /** Earlier versions captured on update/replace (newest first, capped at 5). */
  revisions?: InboxEntryRevision[];
  /** Last revision or lifecycle timestamp (defaults to `createdAt`; indexed with `status`). */
  updatedAt: string;
  /** True when the entry was revised in place and the operator has not yet read it. */
  updated?: true;
  /** When the operator last wrote in the entry's reply field. */
  replyTurnAt?: string;
  /** Run id of the queued follow-up turn started by the operator's reply field. */
  replyTurnRunId?: string;
  /** When the agent's session first emitted visible assistant output for that reply turn. */
  agentRepliedAt?: string;
  replyRefusedAt?: string;
  /** Capped list of pointers to the entry's reply turns in the agent's transcript(s). */
  thread?: InboxThreadPointer[];
  /** While a dismissal is inside its Undo window, the ISO timestamp when it becomes final. */
  dismissUndoUntil?: string;
  /** While a live question is held in the chat, the ISO timestamp when it releases into the inbox. */
  heldUntil?: string;
};

/**
 * Per-target fields the operator has configured (e.g. `{chat_id: "123"}` for
 * Telegram, `{address: "me@example.com"}` for email). `label` is an optional
 * human tag shown in the UI so the operator can tell multiple targets apart.
 */
export type OperatorChannelTarget = Record<string, string>;

/**
 * Per-channel target list. Each channel id maps to one OR MORE targets.
 * e.g. `{ telegram: [{chat_id:"123", label:"personal"}, {chat_id:"456", label:"work"}] }`.
 *
 * Legacy single-object shape is accepted on read for back-compat and
 * normalised to a one-element array.
 */
export type OperatorChannelTargets = Record<string, OperatorChannelTarget[]>;

/**
 * The address Player One reaches a configured operator target at, which is also
 * the name the channel's inbound messages give that conversation. Delegates to
 * the registered notification channel's `resolveTargetAddress` hook when present
 * (e.g. plugins that rewrite bare user ids), then falls back to the target's
 * first address field.
 */
export function operatorTargetAddress(channel: string, target: OperatorChannelTarget): string | undefined {
  const fromChannel = resolveNotificationTargetAddress(channel, target);
  if (fromChannel) {
    return fromChannel;
  }
  return defaultNotificationTargetAddress(target);
}

export type OperatorRouting = Partial<Record<"default" | Urgency | "critical" | "fyi", string[]>>;

export type OperatorConfig = {
  channels: OperatorChannelTargets;
  routing: OperatorRouting;
};

/**
 * Normalise whatever shape the config file has on disk (legacy single-object
 * per channel, or new array) into the canonical array-per-channel form.
 */
export function normaliseChannelTargets(raw: unknown): OperatorChannelTargets {
  if (!raw || typeof raw !== "object") {
    return {};
  }
  const out: OperatorChannelTargets = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (Array.isArray(value)) {
      out[id] = value
        .filter((v): v is OperatorChannelTarget => v !== null && typeof v === "object")
        .map((v) => stringify(v));
    } else if (value && typeof value === "object") {
      out[id] = [stringify(value as Record<string, unknown>)];
    }
  }
  return out;
}

function stringify(obj: Record<string, unknown>): OperatorChannelTarget {
  const out: OperatorChannelTarget = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string") {
      out[k] = v;
    } else if (v != null) {
      out[k] = textFromUnknown(v);
    }
  }
  return out;
}

/**
 * The outbound sender is injected so this module doesn't depend on Player One's
 * gateway.send directly. plugin/index.ts wires it at init.
 */
export type OperatorOutboundSender = (params: {
  channel: string;
  target: OperatorChannelTarget;
  text: string;
  /** A question's choices as buttons, for a channel that renders them. */
  interactive?: InteractiveReply;
  request: OperatorRequest;
}) => Promise<{
  ok: boolean;
  error?: string;
  /** Provider-native delivery identity used for exact Reply correlation. */
  messageId?: string;
  accountId?: string;
  conversationId?: string;
  /** The channel conversation the send was copied into, as the session-aware outbound reports it. */
  sessionKey?: string;
}>;

/**
 * Called with every answer to a request of its source kind. `answeredInline`
 * is true when `operator_ask` was still waiting at the moment the answer was
 * recorded, so the asking tool call returns the answer itself.
 */
export type OperatorSourceCallback = (
  source: OperatorRequestSource,
  request: OperatorRequest,
  meta?: OperatorAnswerMeta,
) => Promise<{ handled: boolean; error?: string }>;

/**
 * What acting on an entry of Arc's own came to: the sentence the answered entry keeps, or why nothing was done, which
 * leaves the entry open to be answered again.
 */
export type OperatorOwnEntryResult = { ok: true; outcome: string } | { ok: false; error: string; message: string };

/** Does what the operator chose on an entry of Arc's own. Called with one of the entry's options, once at a time. */
export type OperatorOwnEntryHandler = (request: OperatorRequest, answer: string) => Promise<OperatorOwnEntryResult>;

/**
 * What a source callback is told about an answer beyond the request row. `answeredAsOperator`: the answer came over
 * the operator's own connection (`gateway/server-methods/operator-answer-origin.ts`), so the turn it starts carries
 * the operator's origin. Never stored: the delivery the callback makes carries it.
 */
export type OperatorAnswerMeta = {
  answeredInline: boolean;
  answeredAsOperator?: true;
  answerOrigin?: MessageOrigin;
};

// ---------------------------------------------------------------------------
// Injected state, held per PROCESS rather than per module
// ---------------------------------------------------------------------------
//
// Everything below is filled by one graph and read by another. The plugin
// loader aliases `player-one/plugin-sdk/*` onto `src/**` and compiles it with its own
// jiti instance, so outside a dist runtime this module is evaluated a second
// time in a registry of its own -- and the split runs straight through the
// operator channel: `channels/operator/setup.ts` installs the sender,
// the config reader and the return adapters in the PLUGIN's graph, while the
// `operator.*` core handlers read them in the runtime's.
//
// Two copies would not fail loudly. `askOperator` would find no sender and
// report `sender_not_wired` for every external channel while still succeeding
// on the in-app mirror, so the bell would keep working and Telegram would
// quietly stop; `readConfig` would fall back to `{channels:{}, routing:{}}` and
// every reply matcher would decide the operator's own chat is not a configured
// target. Proved in `plugin-graph-singleton.test.ts`, both directions.
type OperatorRegistryState = {
  sender: OperatorOutboundSender | null;
  configReader: (() => OperatorConfig) | null;
  configReaderIsCardBacked: boolean;
  sourceCallbacks: Map<string, OperatorSourceCallback>;
  /** Entries of Arc's own whose choices Arc acts on, by their `system` source id. */
  ownEntries: Map<string, OperatorOwnEntryHandler>;
  /** Entries of Arc's own being acted on now: neither a second answer nor a dismissal may land in between. */
  ownEntriesInHand: Set<string>;
  channelAdapters: Map<string, OperatorChannelReturnAdapter>;
  /** Test seam: overrides how notifyOpenChat checks a target agent's existence. */
  openChatAgentExists: ((agentId: string) => boolean) | null;
  /** Requests an `operator_ask` call still waits on and returns the answer of; true once `answeredAsOperator`. */
  inlineWaits: Map<string, boolean>;
  /** Request ids that already got one bounded retry after an escalation throw (P3-3). */
  escalationRetriedIds: Set<string>;
  /** How a request is told to be a pretend project's (`pretend-origin.ts`); none until setup wires it. */
  pretendOrigin?: ((source: OperatorRequestSource) => boolean) | null;
};

/**
 * An agent's answer goes back to the chat that asked, by default. A caller
 * may still register its own `agent` callback; it replaces this one.
 */
function defaultSourceCallbacks(): Map<string, OperatorSourceCallback> {
  return new Map<string, OperatorSourceCallback>([["agent", returnOperatorAnswerToChat]]);
}

const state = resolveGlobalSingleton<OperatorRegistryState>(Symbol.for("player-one.operator-channel.registry"), () => ({
  sender: null,
  configReader: null,
  configReaderIsCardBacked: false,
  sourceCallbacks: defaultSourceCallbacks(),
  ownEntries: new Map(),
  ownEntriesInHand: new Set(),
  channelAdapters: new Map(),
  openChatAgentExists: null,
  inlineWaits: new Map(),
  escalationRetriedIds: new Set(),
}));

/**
 * A pending request is waiting only while its deadline is ahead: every read of
 * what still waits adds this (with the time now as its parameter), so a
 * question past its deadline leaves the bell, Now and the channels at once,
 * even in the moment before it is stamped timed out (25 Nov 2026).
 */
const BEFORE_DEADLINE = "(deadline IS NULL OR deadline > ?)";
const R_BEFORE_DEADLINE = "(r.deadline IS NULL OR r.deadline > ?)";

function nowIsoString(): string {
  return new Date().toISOString();
}

/** Does this request still wait: pending, and its deadline not yet passed? */
function stillWaiting(request: Pick<OperatorRequest, "status" | "deadline">, nowMs = Date.now()): boolean {
  if (request.status !== "pending") {
    return false;
  }
  const deadline = request.deadline ? Date.parse(request.deadline) : Number.NaN;
  return !Number.isFinite(deadline) || deadline > nowMs;
}

/**
 * The timer that times requests out at their deadline and pushes a quiet
 * question that nobody answered (`deadline-timer.ts`); started with the
 * gateway's sweep. A question's deadline and its reminder are the two times a
 * pending request comes due.
 */
/**
 * SQL for `deadlineTimer.nextDue`'s pending-dismissal branch and
 * `finalizeDuePendingDismissals`. Unary `+status` keeps SQLite on the partial
 * index `idx_operator_requests_pending_dismiss` instead of scanning every
 * historical dismissed row via `idx_operator_requests_status_updatedAt`.
 */
export const PENDING_DISMISS_NEXT_DUE_SQL =
  "SELECT pendingDismissAt AS due FROM operator_requests WHERE +status = 'dismissed' AND pendingDismissAt IS NOT NULL";

export const PENDING_DISMISS_DUE_ROWS_SQL =
  "SELECT * FROM operator_requests WHERE +status = 'dismissed' AND pendingDismissAt IS NOT NULL AND pendingDismissAt <= ?";

/**
 * SQL for `deadlineTimer.nextDue`'s held-question branch, `releaseDueHeldRequests`,
 * `listOwnHeldOperatorRequests`, `releaseHeldOperatorRequestsForSession`, and
 * `extendHeldOperatorRequestsForSession`. Unary `+status` keeps SQLite on the
 * partial index `idx_operator_requests_held` (`WHERE heldUntil IS NOT NULL`).
 */
export const HELD_NEXT_DUE_SQL =
  "SELECT heldUntil AS due FROM operator_requests WHERE +status = 'pending' AND heldUntil IS NOT NULL";

export const HELD_DUE_ROWS_SQL =
  "SELECT * FROM operator_requests WHERE +status = 'pending' AND heldUntil IS NOT NULL AND heldUntil <= ?";

export const HELD_OWN_OPEN_SQL = "SELECT * FROM operator_requests WHERE +status = 'pending' AND heldUntil IS NOT NULL";

export const HELD_SESSION_ROWS_SQL =
  "SELECT * FROM operator_requests WHERE +status = 'pending' AND heldUntil IS NOT NULL AND (json_extract(source, '$.sessionKey') = ? OR replyTo = ?)";

export const HELD_EXTEND_SESSION_SQL = `UPDATE operator_requests
   SET heldUntil = MAX(
     heldUntil,
     MIN(
       ?,
       strftime('%Y-%m-%dT%H:%M:%fZ', julianday(createdAt) + (? / 86400000.0)),
       COALESCE(deadline, '9999-12-31T23:59:59.999Z')
     )
   )
 WHERE +status = 'pending'
   AND heldUntil IS NOT NULL
   AND heldUntil < MIN(
     ?,
     strftime('%Y-%m-%dT%H:%M:%fZ', julianday(createdAt) + (? / 86400000.0)),
     COALESCE(deadline, '9999-12-31T23:59:59.999Z')
   )
   AND (json_extract(source, '$.sessionKey') = ? OR replyTo = ?)`;

const deadlineTimer = resolveGlobalSingleton(Symbol.for("player-one.operator-channel.deadline-timer"), () =>
  createDeadlineTimer({
    nextDue: () =>
      (
        getDb()
          .prepare(
            `SELECT MIN(due) AS next FROM (
               SELECT deadline AS due FROM operator_requests WHERE status = 'pending' AND deadline IS NOT NULL
               UNION ALL
               SELECT remindAt AS due FROM operator_requests
                WHERE status = 'pending' AND remindAt IS NOT NULL AND escalatedAt IS NULL
               UNION ALL
               ${PENDING_DISMISS_NEXT_DUE_SQL}
               UNION ALL
               ${HELD_NEXT_DUE_SQL}
             )`,
          )
          .get() as { next: string | null } | undefined
      )?.next ?? null,
    runDue: async () => {
      // Finalise expired Undo windows, expire past-deadline asks, release due held live questions, then escalate reminders.
      await finalizeDuePendingDismissals();
      await timeoutPastDeadline();
      await releaseDueHeldRequests();
      await escalateDueReminders();
    },
  }),
);

const log = createSubsystemLogger("operator-channel");

/** Start timing requests out at their own deadlines (the gateway's start, `setup.ts`). */
export function startOperatorDeadlineTimer(): void {
  loadOpenOperatorReplyTurns();
  deadlineTimer.start();
  // Finalise any pending dismissals whose Undo window elapsed across a gateway restart immediately on boot.
  void finalizeDuePendingDismissals().catch((err) => {
    log.warn("boot pending-dismiss finalisation failed", {
      evt: "operator-dismiss-boot-finalize-failed",
      error: err instanceof Error ? err.message : String(err),
    });
  });
  // Release any held live questions whose hold elapsed across a gateway restart immediately on boot.
  void releaseDueHeldRequests().catch((err) => {
    log.warn("boot held-question release failed", {
      evt: "operator-held-boot-release-failed",
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/** Stop the deadline timer (tests; nothing in the gateway stops the channel). */
export function stopOperatorDeadlineTimer(): void {
  deadlineTimer.stop();
}

/** When the deadline timer fires next, for tests. */
export function operatorDeadlineTimerFiresAtForTests(): number | null {
  return deadlineTimer.nextFireAt();
}

export function setOperatorOutboundSender(sender: OperatorOutboundSender | null): void {
  state.sender = sender;
}

export function setOperatorConfigReader(
  reader: (() => OperatorConfig) | null,
  options?: { readonly cardBacked?: boolean },
): void {
  state.configReader = reader;
  state.configReaderIsCardBacked = Boolean(reader && options?.cardBacked === true);
}

/**
 * How the registry tells a request raised by a chat of a pretend project (`pretend-origin.ts`, D-1127), asked once, when
 * the request is made: it is stored for the app only and stamped `pretend`, and the operator's own lists leave it out.
 * Without it nothing is pretend.
 */
export function setOperatorPretendOrigin(check: ((source: OperatorRequestSource) => boolean) | null): void {
  state.pretendOrigin = check;
}

function raisedInPretendProject(source: OperatorRequestSource): boolean {
  return state.pretendOrigin?.(source) === true;
}

export function registerOperatorSourceCallback(kind: OperatorRequestSource["kind"], cb: OperatorSourceCallback): void {
  state.sourceCallbacks.set(kind, cb);
}

/**
 * Act on the operator's answer to Arc's own entries of `source: { kind: "system", id }`. The handler runs before the
 * entry is settled, so a choice Arc could not carry out leaves the entry open. Only the operator settles such an
 * entry, from their own page or app: an answer, a dismissal, a cancel or a close from anywhere else, Arc's own code
 * included, is refused before anything is written.
 */
export function registerOperatorOwnEntry(id: string, handler: OperatorOwnEntryHandler): void {
  state.ownEntries.set(id, handler);
}

function ownEntryHandler(source: OperatorRequestSource): OperatorOwnEntryHandler | undefined {
  return source.kind === "system" && source.id ? state.ownEntries.get(source.id) : undefined;
}

const OWN_ENTRY_OPERATOR_ONLY = {
  ok: false,
  error: "operator_only",
  message: "Only the operator can settle this entry, in the Inbox.",
} as const;

const OWN_ENTRY_IN_HAND = {
  ok: false,
  error: "answer_in_progress",
  message: "This entry is being answered now.",
} as const;

/** Why this caller may not settle the entry now, when it is one of Arc's own. */
function ownEntryRefusal(
  request: Pick<OperatorRequest, "id" | "source">,
  asOperator: boolean,
): typeof OWN_ENTRY_OPERATOR_ONLY | typeof OWN_ENTRY_IN_HAND | undefined {
  if (!ownEntryHandler(request.source)) {
    return undefined;
  }
  if (!asOperator) {
    return OWN_ENTRY_OPERATOR_ONLY;
  }
  return state.ownEntriesInHand.has(request.id) ? OWN_ENTRY_IN_HAND : undefined;
}

// --- per-channel return adapters ---

/**
 * Register a return-path adapter for a specific channel. The adapter
 * owns provider-native Reply and conversation matching for its platform.
 * See `adapters/contract.ts` for the interface.
 *
 * Registering twice for the same channel id replaces the earlier
 * adapter -- last registration wins. That is what lets plugin/index.ts
 * re-register cleanly on every agent-level register() call without
 * accumulating stale adapters.
 */
export function registerOperatorChannelAdapter(adapter: OperatorChannelReturnAdapter): void {
  state.channelAdapters.set(adapter.id, adapter);
}

export function getOperatorChannelAdapter(channelId: string): OperatorChannelReturnAdapter | null {
  return state.channelAdapters.get(channelId) ?? null;
}

export function listOperatorChannelAdapters(): OperatorChannelReturnAdapter[] {
  return Array.from(state.channelAdapters.values());
}

/** Test helper -- drops all registered adapters. */
export function clearOperatorChannelAdapters(): void {
  state.channelAdapters.clear();
}

/**
 * Run adapter.onCancel on every channel the request was notified on.
 * Best-effort: each adapter's failure is isolated; the others still run.
 * Called from respondToOperatorRequest (answered), cancelOperatorRequest
 * (cancelled), and timeoutPastDeadline (timed_out).
 */
async function runCancelAdapters(
  request: OperatorRequest,
  reason: "answered" | "cancelled" | "timed_out",
): Promise<void> {
  for (const channelId of request.channels) {
    const adapter = state.channelAdapters.get(channelId);
    if (!adapter?.onCancel || !adapter.enabled()) {
      continue;
    }
    try {
      await adapter.onCancel({ request, reason });
    } catch {
      // Swallow -- cleanup is best-effort; don't let one bad adapter
      // block the others.
    }
  }
}

function readConfig(): OperatorConfig {
  const reader = state.configReader;
  if (reader) {
    return reader();
  }
  return { channels: {}, routing: {} };
}

/**
 * Read the active operator channel config through the same registered reader
 * used by `isConfiguredOperatorChannelTarget` (production reads the operator
 * contact card via `readOperatorChannelConfig`; tests may inject a reader via
 * `setOperatorConfigReader`).
 */
export function getOperatorChannelConfig(): OperatorConfig {
  return readConfig();
}

// ---------------------------------------------------------------------------
// Request identity helpers
// ---------------------------------------------------------------------------

/** Opaque request token retained for programmatic API compatibility. */
function generateToken(): string {
  return randomBytes(6)
    .toString("base64url")
    .replace(/[^A-Za-z0-9_-]/g, "")
    .slice(0, 8);
}

function generateRequestId(): string {
  // Prefix for quick grep / log inspection.
  return `op_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

// ---------------------------------------------------------------------------
// Per-channel formatting
// ---------------------------------------------------------------------------
//
// Callers (flow engine, agents, etc.) write prose with markdown + escaped
// newlines (the LLM emits JSON-escaped strings). Each destination channel
// needs its own treatment so the operator sees clean text on the other end.
//
// What a channel can show is what it declares, never a list of names kept
// here: markdown is kept where the channel's outbound says it sends markdown
// (`chunkerMode: "markdown"`), and a question carries the reply mark where
// the channel says a native reply works (`capabilities.reply`). The gateway
// reads both from the channel plugin (`operatorChannelFormatting`); in-app
// is the inbox, which renders markdown itself.
//
// The runtime puts no words of its own on a question: the operator reads it
// in whatever language they speak (operator ruling, 2026-09-16). The mark is
// a symbol, like the settled marks in `request-entries.ts`.

/**
 * Put on a question, on its own line, where the channel's own Reply reaches
 * the chat that asked. Left off where the question's choices are buttons,
 * which say the same thing, and on a notice, which waits for nothing. An
 * "Explain more" button alone keeps it: the answer is still written.
 */
export const OPERATOR_REPLY_MARK = "↩\uFE0E";

/**
 * A question's words as they are filed (its text, context and
 * recommendation): an escaped `\n` or `\t` becomes the character, so every
 * reader of the row gets real line breaks, not only a channel.
 */
function filedText<T extends string | null | undefined>(text: T): T {
  return (typeof text === "string" ? normalizeNotificationEscapes(text) : text) as T;
}

/**
 * What a question says on a channel, before it is formatted for one: its
 * Urgent reason line when urgent, its words, then its context after a blank
 * line when it has one.
 */
function operatorRequestChannelText(
  request: Pick<OperatorRequest, "question" | "context" | "urgency" | "reason">,
): string {
  const body = request.context?.trim() ? `${request.question}\n\n${request.context}` : request.question;
  return formatTextWithUrgentReason(body, normalizeNotificationLevel(request.urgency), request.reason);
}

/**
 * Format text for a specific channel. Always normalises escaped newlines;
 * strips markdown for channels that do not render it natively.
 *
 * Exported for tests and for callers that need to format the exact same
 * text the dispatcher would.
 */
export function formatForChannel(text: string, channelId: string): string {
  const declared = readNotificationChannelDeclaration(channelId);
  const supportsMarkdown = declared ? declared.payload.markdown : operatorChannelFormatting(channelId).markdown;
  return formatNotificationText(text, supportsMarkdown);
}

// ---------------------------------------------------------------------------
// Router integration helpers (N-07)
// ---------------------------------------------------------------------------

function buildSyntheticCardRowsFromConfig(
  config: OperatorConfig,
  explicitChannels?: readonly string[],
): ContactChannelCardRow[] {
  const declarations = listNotificationChannelDeclarations({ includeHidden: true });
  const declById = new Map(declarations.map((decl) => [decl.id.trim().toLowerCase(), decl]));
  const rows: ContactChannelCardRow[] = [];
  let position = 0;

  for (const [rawChannel, targets] of Object.entries(config.channels)) {
    const channelId = rawChannel.trim().toLowerCase();
    if (!channelId || !Array.isArray(targets)) {
      continue;
    }
    const capabilities = declById.get(channelId);
    const primaryKey =
      capabilities?.addressing.kind === "configured" ? capabilities.addressing.fields[0]?.key : undefined;
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i];
      const address =
        (primaryKey && typeof target[primaryKey] === "string" && target[primaryKey].trim()) ||
        defaultNotificationTargetAddress(target) ||
        "";
      const account = target.account?.trim() || target.accountId?.trim() || null;
      const label = target.label?.trim() || null;
      const meta: Record<string, string> = {};
      for (const [k, v] of Object.entries(target)) {
        if (k !== "account" && k !== "accountId" && k !== "label" && typeof v === "string" && v.trim()) {
          meta[k] = v;
        }
      }
      rows.push({
        id: `cfg:${channelId}:${i}`,
        contactId: "operator",
        channel: channelId,
        account,
        address,
        label,
        ...(Object.keys(meta).length > 0 ? { targetMetadata: meta } : {}),
        position: position++,
        selfRegistered: false,
        verified: true,
        verifiedBy: "operator",
        ...(capabilities ? { capabilities } : {}),
      });
    }
  }

  const seenSelf = new Set<string>();
  for (const decl of declarations) {
    if (decl.hidden || decl.addressing.kind !== "self-registered") {
      continue;
    }
    if (decl.addressing.unit !== "browser" && !decl.availability.ok) {
      continue;
    }
    const id = decl.id.trim().toLowerCase();
    if (!seenSelf.has(id)) {
      seenSelf.add(id);
      rows.push({
        id: selfRegisteredRowId(id),
        contactId: "operator",
        channel: id,
        account: null,
        address: SELF_REGISTERED_CHANNEL_ADDRESS,
        label: null,
        position: position++,
        selfRegistered: true,
        verified: true,
        capabilities: decl,
      });
    }
  }

  // Standalone unit tests without a booted web UI channel still expect `in-app`
  // when a rule or override names it.
  if (!getNotificationChannel(WEB_UI_NOTIFICATION_CHANNEL_ID) && !seenSelf.has(WEB_UI_NOTIFICATION_CHANNEL_ID)) {
    rows.push({
      id: selfRegisteredRowId(WEB_UI_NOTIFICATION_CHANNEL_ID),
      contactId: "operator",
      channel: WEB_UI_NOTIFICATION_CHANNEL_ID,
      account: null,
      address: SELF_REGISTERED_CHANNEL_ADDRESS,
      label: null,
      position: position++,
      selfRegistered: true,
      verified: true,
    });
  }

  // If explicit channels name an unregistered channel with targets already added
  // above, it is present; nothing extra is added for missing targets.
  void explicitChannels;
  return rows;
}

function createLegacyFallbackSender(params: {
  request: OperatorRequest;
  expectReply: boolean;
}): NonNullable<RouteNotificationOptions["fallbackSender"]> {
  const { request, expectReply } = params;
  const orderedOptions = operatorChoiceAnswers(request.options, request.recommendation);
  const hasChoices = orderedOptions.length > 0;
  const numbered = numberedOperatorOptions(request.options, request.recommendation);
  const explain = expectReply && operatorRequestExplainable(request);
  const text = operatorRequestChannelText(request);

  return async ({ channelId, targets, step }): Promise<NotificationDeliveryResult> => {
    const interactive = operatorOptionButtons(request.id, request.options, request.recommendation, {
      explain,
      ...(request.optionMeta ? { optionMeta: request.optionMeta } : {}),
      channel: channelId,
    });
    if (channelId === WEB_UI_NOTIFICATION_CHANNEL_ID && !getNotificationChannel(WEB_UI_NOTIFICATION_CHANNEL_ID)) {
      return { ok: true };
    }
    if (!targets || targets.length === 0) {
      return { ok: false, error: "no_target_configured" };
    }
    const sender = state.sender;
    if (!sender) {
      return { ok: false, error: "sender_not_wired" };
    }
    const deliveries: Array<{
      targetLabel?: string;
      accountId?: string;
      conversationId?: string;
      messageId?: string;
      sessionKey?: string;
    }> = [];
    const failedTargets: Array<{ target: string; error: string }> = [];
    let anyOk = false;

    for (let i = 0; i < targets.length; i += 1) {
      const rawTarget = targets[i];
      // When no NotificationChannel is registered, `contactRowToNotificationTarget`
      // synthesizes an `address` key even when `targetMetadata` already holds the
      // legacy key (e.g. `chat_id`); strip that duplicate so legacy outbound senders
      // see the exact configured target object.
      let target = rawTarget;
      if (
        !step.declaration &&
        typeof rawTarget.address === "string" &&
        (rawTarget.chat_id === rawTarget.address ||
          rawTarget.user_id === rawTarget.address ||
          rawTarget.jid === rawTarget.address ||
          rawTarget.phone === rawTarget.address ||
          rawTarget.to === rawTarget.address)
      ) {
        const rest = { ...rawTarget };
        delete rest.address;
        target = rest;
      }
      const tag = target.label
        ? `${channelId}[${target.label}]`
        : targets.length > 1
          ? `${channelId}[#${i}]`
          : channelId;
      const drawsButtons =
        (hasChoices || explain) && operatorChannelHasButtons(channelId, target.account ?? target.accountId);
      const choiceButtons = hasChoices && drawsButtons;
      const body = hasChoices && !choiceButtons ? `${text}\n\n${numbered}` : text;
      const marked =
        expectReply && !choiceButtons && operatorChannelFormatting(channelId).nativeReply
          ? `${body}\n\n${OPERATOR_REPLY_MARK}`
          : body;
      const channelText = formatForChannel(marked, channelId);
      try {
        const result = await sender({
          channel: channelId,
          target,
          text: channelText,
          ...(drawsButtons ? { interactive } : {}),
          request,
        });
        if (result.ok) {
          anyOk = true;
          const conversationId = result.conversationId ?? operatorTargetAddress(channelId, target);
          deliveries.push({
            ...(target.label ? { targetLabel: target.label } : {}),
            ...((result.accountId ?? target.account ?? target.accountId)
              ? { accountId: result.accountId ?? target.account ?? target.accountId }
              : {}),
            ...(conversationId ? { conversationId } : {}),
            ...(result.messageId ? { messageId: result.messageId } : {}),
            ...(result.sessionKey ? { sessionKey: result.sessionKey } : {}),
          });
        } else {
          failedTargets.push({ target: tag, error: result.error ?? "send_failed" });
        }
      } catch (err) {
        failedTargets.push({
          target: tag,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (anyOk) {
      return {
        ok: true,
        deliveries,
        ...(failedTargets.length > 0 ? { failedTargets } : {}),
      };
    }
    return {
      ok: false,
      error: failedTargets[0]?.error ?? "send_failed",
      ...(failedTargets.length > 0 ? { failedTargets } : {}),
    };
  };
}

function buildOperatorRouteOptions(params: {
  request: OperatorRequest;
  level: NotificationLevel;
  expectReply: boolean;
  isPrimaryOperator?: boolean;
  explicitChannels?: readonly string[];
  excludeChannels?: readonly string[];
  excludeTargets?: readonly ExcludedNotificationTarget[];
  strictAvailability?: boolean;
  startStepIndex?: number;
  now: Date;
  timeoutMs: number | undefined;
}): RouteNotificationOptions {
  const {
    request,
    level,
    expectReply,
    isPrimaryOperator = true,
    explicitChannels,
    excludeChannels,
    excludeTargets,
    strictAvailability,
    startStepIndex,
    now,
    timeoutMs,
  } = params;

  const onChannelDelivered: RouteNotificationOptions["onChannelDelivered"] = async ({ channelId, targets }) => {
    const adapter = state.channelAdapters.get(channelId);
    if (expectReply && adapter?.onOutbound && adapter.enabled() && targets[0]) {
      await adapter.onOutbound({ request, target: targets[0], ttlMs: timeoutMs });
    }
  };

  let ruleOverride: ModeLevelRule | undefined;
  let reportMissingExplicit = false;
  if (explicitChannels && explicitChannels.length > 0) {
    const normalized = explicitChannels
      .map((entry) => normalizeModeChannelRef(entry))
      .filter((entry, idx, arr): entry is string => Boolean(entry) && arr.indexOf(entry) === idx);
    ruleOverride = { channels: normalized, strategy: "all-at-once" };
    reportMissingExplicit = normalized.length > 0;
  }

  const sharedOptions: Omit<RouteNotificationOptions, "cardRows" | "ruleOverride" | "fallbackSender"> = {
    ...(strictAvailability ? { strictAvailability: true } : {}),
    ...(reportMissingExplicit ? { reportMissingExplicit: true } : {}),
    ...(excludeChannels && excludeChannels.length > 0 ? { excludeChannels } : {}),
    ...(excludeTargets && excludeTargets.length > 0 ? { excludeTargets } : {}),
    ...(startStepIndex !== undefined ? { startStepIndex } : {}),
    now: now.getTime(),
    onChannelDelivered,
  };

  // Non-operator recipients always route from their own contact card & mode in
  // `router.ts`, never from the operator's legacy config/in-app shims (N-13).
  if (!isPrimaryOperator) {
    return {
      ...sharedOptions,
      ...(ruleOverride ? { ruleOverride } : {}),
      ...(listNotificationChannels().length === 0 && state.sender
        ? { fallbackSender: createLegacyFallbackSender({ request, expectReply }) }
        : {}),
    };
  }

  const operatorCard = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");

  // Legacy unit tests install a custom (non-card-backed) `setOperatorConfigReader`
  // without seeding `contact_channels` or `contact_modes` in SQLite. Translate
  // that seam into synthetic card rows + Current-equivalent level rule so every
  // send still flows through `router.ts`.
  if (state.configReader && !state.configReaderIsCardBacked) {
    const config = readConfig();
    const cardRows = buildSyntheticCardRowsFromConfig(config, explicitChannels);
    const hasOperatorModes = operatorCard
      ? Boolean(
          getDb()
            .prepare("SELECT 1 FROM contact_active_modes WHERE contactId = ? LIMIT 1")
            .get(...sqlParams(operatorCard.id)),
        )
      : false;
    const effectiveRule =
      ruleOverride ?? (!hasOperatorModes ? buildCurrentModeRouting(config.routing)[level] : undefined);
    return {
      ...sharedOptions,
      cardRows,
      ...(effectiveRule ? { ruleOverride: effectiveRule } : {}),
      fallbackSender: createLegacyFallbackSender({ request, expectReply }),
    };
  }

  // If `setup.ts` installed the card-backed reader AND a test mocked `./store.js`
  // without populating SQLite rows/modes on the primary operator card, translate
  // that mocked config into synthetic card rows + Current rule so every send
  // still flows through `router.ts`. Scoped strictly to the operator card (P3-5).
  if (state.configReader && state.configReaderIsCardBacked) {
    const hasOperatorDbRows = operatorCard
      ? Boolean(
          getDb()
            .prepare("SELECT 1 FROM contact_channels WHERE contactId = ? LIMIT 1")
            .get(...sqlParams(operatorCard.id)),
        )
      : false;
    const hasOperatorDbModes = operatorCard
      ? Boolean(
          getDb()
            .prepare("SELECT 1 FROM contact_active_modes WHERE contactId = ? LIMIT 1")
            .get(...sqlParams(operatorCard.id)),
        )
      : false;
    if (!hasOperatorDbRows && !hasOperatorDbModes) {
      const config = readConfig();
      if (Object.keys(config.channels).length > 0 || Object.keys(config.routing).length > 0) {
        return {
          ...sharedOptions,
          cardRows: buildSyntheticCardRowsFromConfig(config, explicitChannels),
          ruleOverride: ruleOverride ?? buildCurrentModeRouting(config.routing)[level],
          fallbackSender: createLegacyFallbackSender({ request, expectReply }),
        };
      }
    }
  }

  // Standalone unit tests that have registered zero notification channels at all
  // (no `server.impl.ts` boot) include a synthetic `in-app` row and legacy
  // `fallbackSender` without ever appending `in-app` to rules that omit it.
  if (listNotificationChannels().length === 0) {
    let dbRows: ContactChannelCardRow[] = [];
    try {
      const card = operatorCard ?? ensureOperatorCard();
      dbRows = listContactCardChannelRows(card.id, { declarations: [] }).filter(isOperatorVouchedCardRow);
      if (!dbRows.some((row) => row.channel === WEB_UI_NOTIFICATION_CHANNEL_ID)) {
        dbRows.push({
          id: selfRegisteredRowId(WEB_UI_NOTIFICATION_CHANNEL_ID),
          contactId: card.id,
          channel: WEB_UI_NOTIFICATION_CHANNEL_ID,
          account: null,
          address: SELF_REGISTERED_CHANNEL_ADDRESS,
          label: null,
          position: dbRows.length,
          selfRegistered: true,
          verified: true,
        });
      }
    } catch {
      // Let `router.ts` handle DB/card errors via its D5 fail-open fallback.
      dbRows = [];
    }
    return {
      ...sharedOptions,
      ...(dbRows.length > 0 ? { cardRows: dbRows } : {}),
      ...(ruleOverride ? { ruleOverride } : {}),
      fallbackSender: createLegacyFallbackSender({ request, expectReply }),
    };
  }

  // Production path: `router.ts` reads the real operator contact card rows and
  // active mode directly from SQLite and delivers solely through registered
  // notification channels — no legacy `fallbackSender` when card-backed (P3-5).
  return {
    ...sharedOptions,
    ...(ruleOverride ? { ruleOverride } : {}),
    ...(!state.configReaderIsCardBacked && state.sender
      ? { fallbackSender: createLegacyFallbackSender({ request, expectReply }) }
      : {}),
  };
}

function persistRouteDeliveries(params: {
  request: OperatorRequest;
  routeResult: RouteNotificationResult;
  expectReply: boolean;
  deadline: string | null;
  now: Date;
}): void {
  const { request, routeResult, expectReply, deadline, now } = params;
  for (const { channelId, record } of routeResult.deliveries) {
    if (record.sessionKey) {
      noteOperatorRequestSent({ request, channelSessionKey: record.sessionKey, expectReply });
    }
    if (record.messageId && record.conversationId) {
      recordOperatorRequestDelivery({
        requestId: request.id,
        channel: channelId,
        accountId: record.accountId,
        conversationId: record.conversationId,
        messageId: record.messageId,
        sessionKey: record.sessionKey,
        expiresAt: deadline ?? new Date(now.getTime() + OPERATOR_NOTICE_REPLY_WINDOW_MS).toISOString(),
      });
    }
  }
}

// ---------------------------------------------------------------------------
// DB row mapping
// ---------------------------------------------------------------------------

type Row = {
  id: string;
  token: string;
  question: string;
  context: string | null;
  source: string;
  urgency: string;
  channels: string;
  status: string;
  action: string | null;
  dedupeKey: string | null;
  actionClaimToken: string | null;
  actionClaimedAt: string | null;
  actionClaimExpiresAt: string | null;
  answer: string | null;
  answeredAt: string | null;
  answeredVia: string | null;
  answeredFrom: string | null;
  createdAt: string;
  deadline: string | null;
  timedOutAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  options?: string | null;
  expectsReply?: number | null;
  noticeUnread?: number | null;
  readAt?: string | null;
  remindAt?: string | null;
  escalatedAt?: string | null;
  escalationStep?: number | null;
  recommendation?: string | null;
  explainRequestedAt?: string | null;
  pretend?: number | null;
  tags?: string | null;
  reason?: string | null;
  recipientContactId?: string | null;
  recipientDisplayName?: string | null;
  dismissedAt?: string | null;
  dismissedVia?: string | null;
  dismissedFrom?: string | null;
  closedAt?: string | null;
  outcome?: string | null;
  revision?: number | null;
  revisions?: string | null;
  updatedAt?: string | null;
  updatedMark?: number | null;
  replyTurnAt?: string | null;
  replyTurnRunId?: string | null;
  agentRepliedAt?: string | null;
  replyRefusedAt?: string | null;
  thread?: string | null;
  pendingDismissAt?: string | null;
  pendingDismissMeta?: string | null;
  heldUntil?: string | null;
} & InboxEntryColumnsRow;

type ResolvedRecipient = {
  recipientContactId: string | null;
  recipientDisplayName: string | null;
  isPrimaryOperator: boolean;
};

function resolveAskRecipient(params: {
  recipientContactId?: string;
  recipientDisplayName?: string;
}): ResolvedRecipient {
  const rawId = typeof params.recipientContactId === "string" ? params.recipientContactId.trim() : "";
  const explicitName = typeof params.recipientDisplayName === "string" ? params.recipientDisplayName.trim() : "";
  const primaryOperator = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");

  if (!rawId) {
    return {
      recipientContactId: primaryOperator?.id ?? null,
      recipientDisplayName: explicitName || primaryOperator?.displayName?.trim() || null,
      isPrimaryOperator: true,
    };
  }

  if (primaryOperator && (primaryOperator.id === rawId || primaryOperator.handle === rawId)) {
    return {
      recipientContactId: primaryOperator.id,
      recipientDisplayName: explicitName || primaryOperator.displayName?.trim() || null,
      isPrimaryOperator: true,
    };
  }

  const contact = getContact(rawId);
  if (contact) {
    const isPrimaryOperator = primaryOperator?.id === contact.id;
    return {
      recipientContactId: contact.id,
      recipientDisplayName: explicitName || contact.displayName?.trim() || null,
      isPrimaryOperator,
    };
  }

  return {
    recipientContactId: rawId,
    recipientDisplayName: explicitName || null,
    isPrimaryOperator: false,
  };
}

function lookupContactDisplayNames(db: DatabaseSync, contactIds: readonly string[]): Map<string, string> {
  const uniqueIds = [...new Set(contactIds.map((id) => id.trim()).filter(Boolean))];
  const names = new Map<string, string>();
  if (uniqueIds.length === 0) {
    return names;
  }
  const placeholders = uniqueIds.map(() => "?").join(", ");
  const rows = db
    .prepare(`SELECT id, displayName, mergedInto FROM contacts WHERE id IN (${placeholders})`)
    .all(...sqlParams(...uniqueIds)) as Array<{
    id: string;
    displayName: string | null;
    mergedInto: string | null;
  }>;
  const mergedTargets = new Map<string, string>();
  for (const row of rows) {
    if (row.mergedInto?.trim()) {
      mergedTargets.set(row.id, row.mergedInto.trim());
    }
    if (row.displayName?.trim()) {
      names.set(row.id, row.displayName.trim());
    }
  }
  if (mergedTargets.size > 0) {
    const targetIds = [...new Set(mergedTargets.values())];
    const targetPlaceholders = targetIds.map(() => "?").join(", ");
    const targetRows = db
      .prepare(`SELECT id, displayName FROM contacts WHERE id IN (${targetPlaceholders})`)
      .all(...sqlParams(...targetIds)) as Array<{ id: string; displayName: string | null }>;
    const targetNames = new Map<string, string>();
    for (const row of targetRows) {
      if (row.displayName?.trim()) {
        targetNames.set(row.id, row.displayName.trim());
      }
    }
    for (const [sourceId, targetId] of mergedTargets) {
      const targetName = targetNames.get(targetId);
      if (targetName) {
        names.set(sourceId, targetName);
      }
    }
  }
  return names;
}

function hydrateRows(db: DatabaseSync, rows: readonly Row[]): OperatorRequest[] {
  if (rows.length === 0) {
    return [];
  }
  const contactIds = rows
    .map((row) => row.recipientContactId)
    .filter((id): id is string => typeof id === "string" && id.trim().length > 0);
  const contactNames = lookupContactDisplayNames(db, contactIds);
  return rows.map((row) => rowToRequest(row, contactNames));
}

function hydrateRow(db: DatabaseSync, row: Row): OperatorRequest {
  return hydrateRows(db, [row])[0];
}

function deriveRequestProjectId(
  source: OperatorRequestSource,
  action: OperatorRequestAction | undefined,
): string | undefined {
  if (action?.kind === "open_chat" && action.projectId) {
    return action.projectId;
  }
  try {
    return projectIdForOperatorRequest(source);
  } catch {
    return undefined;
  }
}

function deriveRequestFlowName(
  source: OperatorRequestSource,
  explicitFlowName?: string,
  existingTags?: readonly string[],
): string | undefined {
  const explicit = explicitFlowName?.trim();
  if (explicit) {
    return explicit;
  }
  if (existingTags) {
    const fromTag = existingTags.find((tag) => typeof tag === "string" && tag.startsWith("flow:"));
    if (fromTag) {
      const value = fromTag.slice("flow:".length).trim();
      if (value) {
        return value;
      }
    }
  }
  if (source.kind === "flow") {
    const runId = source.runId?.trim();
    if (runId) {
      try {
        const flowName = getRun(runId)?.flowName?.trim();
        if (flowName) {
          return flowName;
        }
      } catch {
        // Advisory lookup only.
      }
    }
  }
  return undefined;
}

function deriveRequestNotificationKind(params: {
  expectReply?: boolean;
  action?: OperatorRequestAction;
  kind?: NotificationKind;
}): NotificationKind {
  if (params.kind) {
    return params.kind;
  }
  return params.expectReply === false || Boolean(params.action) ? "notice" : "question";
}

function parseStoredTags(raw: string | null | undefined): string[] | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((value): value is string => typeof value === "string");
    }
  } catch {
    // Fall back to derived fixed tags when legacy JSON is unreadable.
  }
  return undefined;
}

const VAULT_REQUEST_ID_RE = /^[A-Za-z0-9._:-]+$/;

function parseVaultRequestFromDedupeKey(dedupeKey: string | null | undefined): OperatorVaultRequestRef | undefined {
  if (typeof dedupeKey !== "string") {
    return undefined;
  }
  if (dedupeKey.startsWith("vault-access:")) {
    const id = dedupeKey.slice("vault-access:".length).trim();
    return id && VAULT_REQUEST_ID_RE.test(id) ? { kind: "access", id } : undefined;
  }
  if (dedupeKey.startsWith("vault-capability:")) {
    const id = dedupeKey.slice("vault-capability:".length).trim();
    return id && VAULT_REQUEST_ID_RE.test(id) ? { kind: "capability", id } : undefined;
  }
  return undefined;
}

function rowToRequest(row: Row, contactNames?: ReadonlyMap<string, string>): OperatorRequest {
  const source = JSON.parse(row.source) as OperatorRequestSource;
  const channels = JSON.parse(row.channels) as string[];
  const action = row.action ? (JSON.parse(row.action) as OperatorRequestAction) : undefined;
  const vaultRequest = parseVaultRequestFromDedupeKey(row.dedupeKey);
  const expectReply = row.expectsReply === 0 || row.expectsReply === 1 ? row.expectsReply === 1 : undefined;
  const recipientContactId = row.recipientContactId?.trim() || undefined;
  const liveDisplayName = recipientContactId ? contactNames?.get(recipientContactId) : undefined;
  const recipientDisplayName = liveDisplayName || row.recipientDisplayName?.trim() || undefined;
  const storedTags = parseStoredTags(row.tags);
  const parsedStoredOptions = parseStoredOperatorOptions(row.options);
  const tags =
    storedTags ??
    buildNotificationTags({
      sourceKind: source.kind,
      kind: deriveRequestNotificationKind({ expectReply, action }),
      recipientRole: "operator",
      channels,
      projectId: deriveRequestProjectId(source, action),
      installationWide: isInstallationWideSource(source),
    });
  return {
    id: row.id,
    token: row.token,
    question: row.question,
    context: row.context ?? undefined,
    source,
    sender: normalizeOperatorRequestSender(source),
    urgency: normalizeNotificationLevel(row.urgency),
    channels,
    status: row.status as OperatorRequestStatus,
    action,
    ...(vaultRequest ? { vaultRequest } : {}),
    ...(parsedStoredOptions.options ? { options: parsedStoredOptions.options } : {}),
    ...(parsedStoredOptions.optionMeta ? { optionMeta: parsedStoredOptions.optionMeta } : {}),
    ...(row.recommendation ? { recommendation: row.recommendation } : {}),
    ...(expectReply !== undefined ? { expectReply } : {}),
    ...(row.noticeUnread === 1 ? { unread: true } : {}),
    ...(row.readAt ? { readAt: row.readAt } : {}),
    answer: row.answer ?? undefined,
    answeredAt: row.answeredAt ?? undefined,
    answeredVia: row.answeredVia ?? undefined,
    answeredFrom: row.answeredFrom ? JSON.parse(row.answeredFrom) : undefined,
    createdAt: row.createdAt,
    deadline: row.deadline ?? undefined,
    timedOutAt: row.timedOutAt ?? undefined,
    cancelledAt: row.cancelledAt ?? undefined,
    cancelReason: row.cancelReason ?? undefined,
    ...(row.remindAt ? { remindAt: row.remindAt } : {}),
    ...(row.escalatedAt ? { escalatedAt: row.escalatedAt } : {}),
    ...(typeof row.escalationStep === "number" && Number.isFinite(row.escalationStep)
      ? { escalationStep: row.escalationStep }
      : {}),
    ...(row.explainRequestedAt ? { explainRequestedAt: row.explainRequestedAt } : {}),
    ...(row.pretend === 1 ? { pretend: true as const } : {}),
    tags,
    ...(row.reason ? { reason: row.reason } : {}),
    ...(recipientContactId ? { recipientContactId } : {}),
    ...(recipientDisplayName ? { recipientDisplayName } : {}),
    ...hydrateInboxEntryFields(row),
    ...(row.dismissedAt ? { dismissedAt: row.dismissedAt } : {}),
    ...(row.dismissedVia ? { dismissedVia: row.dismissedVia } : {}),
    ...(row.dismissedFrom ? { dismissedFrom: JSON.parse(row.dismissedFrom) as OperatorAnswerSender } : {}),
    ...(row.closedAt ? { closedAt: row.closedAt } : {}),
    ...(row.outcome ? { outcome: row.outcome } : {}),
    revision:
      typeof row.revision === "number" && Number.isInteger(row.revision) && row.revision >= 1 ? row.revision : 1,
    ...(parseInboxEntryRevisions(row.revisions) ? { revisions: parseInboxEntryRevisions(row.revisions) } : {}),
    updatedAt: typeof row.updatedAt === "string" && row.updatedAt ? row.updatedAt : row.createdAt,
    ...(row.updatedMark === 1 ? { updated: true as const } : {}),
    ...(row.replyTurnAt ? { replyTurnAt: row.replyTurnAt } : {}),
    ...(row.replyTurnRunId ? { replyTurnRunId: row.replyTurnRunId } : {}),
    ...(row.agentRepliedAt ? { agentRepliedAt: row.agentRepliedAt } : {}),
    ...(row.replyRefusedAt ? { replyRefusedAt: row.replyRefusedAt } : {}),
    ...(parseInboxThreadPointers(row.thread) ? { thread: parseInboxThreadPointers(row.thread) } : {}),
    ...(row.pendingDismissAt ? { dismissUndoUntil: row.pendingDismissAt } : {}),
    ...(row.heldUntil ? { heldUntil: row.heldUntil } : {}),
  };
}

export type OperatorRequestDelivery = {
  requestId: string;
  channel: string;
  accountId?: string;
  conversationId: string;
  messageId: string;
  /** The channel conversation the message was copied into. */
  sessionKey?: string;
  /** When a native reply to this message stops being routed to where it came from. */
  expiresAt?: string;
};

/**
 * How long a native reply to a message that waits for nothing (a notice, a
 * bell) is still routed to where it came from. A question's own deadline
 * bounds its records instead.
 */
export const OPERATOR_NOTICE_REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * One spelling for a provider message id, on the way in and on the way out.
 * Email is the case that needs it: the id a send reports is the bracketed
 * `<id@host>` Message-ID, and a reply's In-Reply-To may arrive either way.
 */
function normaliseProviderMessageId(messageId: string): string {
  const trimmed = messageId.trim();
  const bracketed = /^<([^<>]+)>$/.exec(trimmed);
  return bracketed ? bracketed[1].trim() : trimmed;
}

/** Persist provider addressing for native reply-to correlation. */
export function recordOperatorRequestDelivery(delivery: OperatorRequestDelivery): void {
  const channel = delivery.channel.trim().toLowerCase();
  const conversationId = normalizeNotificationAddress(channel, delivery.conversationId);
  const messageId = normaliseProviderMessageId(delivery.messageId);
  if (!delivery.requestId || !channel || !conversationId || !messageId) {
    return;
  }
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO operator_request_deliveries
        (requestId, channel, accountId, conversationId, messageId, createdAt, sessionKey, expiresAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ...sqlParams(
        delivery.requestId,
        channel,
        delivery.accountId?.trim().toLowerCase() ?? "",
        conversationId,
        messageId,
        new Date().toISOString(),
        delivery.sessionKey?.trim() || null,
        delivery.expiresAt ?? null,
      ),
    );
}

/** Every recorded delivery of a request, oldest first. */
export function listOperatorRequestDeliveries(requestId: string): Array<
  Required<Omit<OperatorRequestDelivery, "sessionKey" | "expiresAt">> & {
    sessionKey?: string;
    expiresAt?: string;
  }
> {
  const rows = getDb()
    .prepare(
      `SELECT requestId, channel, accountId, conversationId, messageId, sessionKey, expiresAt
       FROM operator_request_deliveries WHERE requestId = ? ORDER BY createdAt ASC`,
    )
    .all(...sqlParams(requestId)) as Array<{
    requestId: string;
    channel: string;
    accountId: string;
    conversationId: string;
    messageId: string;
    sessionKey: string | null;
    expiresAt: string | null;
  }>;
  return rows.map((row) => ({
    requestId: row.requestId,
    channel: row.channel,
    accountId: row.accountId,
    conversationId: row.conversationId,
    messageId: row.messageId,
    ...(row.sessionKey ? { sessionKey: row.sessionKey } : {}),
    ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
  }));
}

// ---------------------------------------------------------------------------
// askOperator
// ---------------------------------------------------------------------------

export type AskOperatorParams = {
  question: string;
  context?: string;
  source: OperatorRequestSource;
  urgency?: UrgencyInput;
  /** One-line reason why this item is Urgent (required when `urgency` is `"urgent"` / `"critical"`). */
  reason?: string;
  timeoutMs?: number;
  channels?: string[];
  /**
   * Deprecated (D9, A10): accepted for two releases as an ignored alias for
   * normal routing. Whether a Normal question waits or goes straight to
   * channels is decided by the active contact mode.
   */
  quiet?: { remindAfterMs?: number };
  /**
   * Whether this ask expects a reply. Default `true`. When `false`
   * (one-way notification), the reply mark is NOT added on
   * external channels -- there's nothing to reply to.
   */
  expectReply?: boolean;
  /**
   * Optional one-click action for the in-app inbox (e.g. open a chat with a
   * starting prompt). Persisted on the row and surfaced to the UI; ignored by
   * external channels. See `notifyOpenChat` for the high-level helper.
   */
  action?: OperatorRequestAction;
  /** Keep question, context, and tagline literal without expanding escaped `\n` or `\t`. */
  literalText?: boolean;
  /** At most one pending row may exist for this stable notification key. */
  dedupeKey?: string;
  /**
   * Choices for a question: buttons where the channel has them, a numbered
   * list elsewhere. Accepts plain labels or `{ label, effect?, icon?, colour? }` objects.
   * The answer is the chosen option's text, or the operator's own words if
   * they write something else. See `choices.ts`.
   */
  options?: OperatorOptionInput[];
  /** Optional pre-merged per-option icon/colour metadata (e.g. from lifted body cards). */
  optionMeta?: Record<string, OperatorOptionMeta>;
  /**
   * The asker's recommended answer: one of `options` or a short line of its
   * own (the caller refuses one too long). Filed as the option's own text when
   * it names one; shown first and marked. See `choices.ts`.
   */
  recommendation?: string;
  /**
   * The caller waits for the answer itself (`operator_ask`'s poll). While it
   * waits, an answer is not also delivered to the asking chat; the caller
   * must end the wait with `endOperatorInlineWait` and read the row once more.
   */
  inlineWait?: boolean;
  /** Optional notification class override (`question`, `approval`, `notice`, `test`). */
  kind?: NotificationKind;
  /** Optional free-form caller tags (colons refused; fixed system tags are added automatically). */
  tags?: readonly string[];
  /** Target contact id (defaults to the primary operator contact id when omitted). */
  recipientContactId?: string;
  /** Display name snapshot for the recipient (resolved from `contacts` when omitted). */
  recipientDisplayName?: string;
  /** Flow name for flow-sourced items; emits `flow:<name>` in tags and `operator_request_tags`. */
  flowName?: string;
  /** Optional subject line forwarded to channels that support one (e.g. email). */
  subject?: string;
  /**
   * Hold this live question hidden from the inbox and notifications until
   * answered in the chat or released on timeout / session end.
   */
  hold?: boolean;
} & InboxEntryFields;

/**
 * Stop waiting inline for a request's answer. From here on an answer goes to
 * the asking chat. Read the row AFTER calling this: an answer recorded while
 * the wait was open was not delivered, and that read is what returns it.
 * Returns whether the operator answered it as themselves (`answeredAsOperator`).
 */
export function endOperatorInlineWait(requestId: string): boolean {
  const answeredAsOperator = state.inlineWaits.get(requestId) === true;
  state.inlineWaits.delete(requestId);
  return answeredAsOperator;
}

export type AskOperatorResult = {
  requestId: string;
  token: string;
  notifiedChannels: string[];
  failedChannels: Array<{ channel: string; error: string }>;
  deduplicated: boolean;
  heldUntil?: string;
  /** Operator's active notification mode name when routed through it (for example "Sleep" or "Work"). */
  activeModeName?: string;
  /** True when the operator's active mode lists no outbound channels for this urgency (Inbox only). */
  modeQuietForLevel?: boolean;
};

export async function askOperator(params: AskOperatorParams): Promise<AskOperatorResult> {
  const urgency = normalizeNotificationLevel(params.urgency);
  const reasonCheck = validateUrgentReason(urgency, params.reason);
  if (!reasonCheck.ok) {
    throw new Error(`${reasonCheck.error}: ${reasonCheck.message}`);
  }
  const reason = reasonCheck.reason;
  const expectReply = params.expectReply !== false;
  // Legacy `quiet` is retired as a delivery choice (D9, A10): accepted for two
  // releases without failing, while the contact's active mode decides routing.
  void params.quiet;
  // A question raised by a chat of a pretend project stays in that project: no channel, whatever its urgency, and no
  // reminder to push it later (`pretend-origin.ts`).
  const pretend = raisedInPretendProject(params.source);
  const now = new Date();
  const createdAt = now.toISOString();
  // An agent's question gets a deadline even when it names none, so the
  // timeout sweep clears one nobody answered instead of it waiting forever.
  const timeoutMs =
    params.timeoutMs ?? (expectReply && params.source.kind === "agent" ? AGENT_ASK_DEFAULT_TTL_MS : undefined);
  const deadline = timeoutMs ? new Date(now.getTime() + timeoutMs).toISOString() : null;

  const id = generateRequestId();
  const token = generateToken();

  const parsedOptions = expectReply ? normaliseOperatorOptionsWithEffects(params.options) : { ok: true as const };
  if (!parsedOptions.ok) {
    throw new Error(`${parsedOptions.error}: ${parsedOptions.message}`);
  }
  // Lifted body-card choices may legitimately have a single final action (e.g. pick-one).
  let options = parsedOptions.options;
  if (
    expectReply &&
    !options &&
    params.optionFromCard &&
    Object.keys(params.optionFromCard).length > 0 &&
    Array.isArray(params.options) &&
    params.options.length === 1
  ) {
    const first = params.options[0];
    const label = typeof first === "string" ? first.trim() : typeof first?.label === "string" ? first.label.trim() : "";
    if (label) {
      options = [label.slice(0, 60)];
    }
  }
  const mergedOptionEffects =
    parsedOptions.optionEffects || params.optionEffects
      ? { ...parsedOptions.optionEffects, ...params.optionEffects }
      : undefined;
  let mergedOptionMeta: Record<string, OperatorOptionMeta> | undefined;
  if (expectReply && options && options.length > 0 && (parsedOptions.optionMeta || params.optionMeta)) {
    const combined: Record<string, OperatorOptionMeta> = {};
    for (const label of options) {
      const fromParsed = parsedOptions.optionMeta?.[label];
      const fromParam = params.optionMeta?.[label];
      const merged = fromParsed || fromParam ? { ...fromParsed, ...fromParam } : undefined;
      if (merged && (merged.icon || merged.colour)) {
        combined[label] = merged;
      }
    }
    if (Object.keys(combined).length > 0) {
      mergedOptionMeta = combined;
    }
  }
  const entryFieldsCheck = validateInboxEntryFields({
    tagline: params.tagline,
    literalTagline: params.literalText,
    body: params.body,
    priority: params.priority,
    replyTo: params.replyTo ?? operatorRequestSourceChat(params.source),
    people: params.people,
    optionEffects: expectReply ? mergedOptionEffects : undefined,
    optionFromCard: expectReply ? params.optionFromCard : undefined,
  });
  if (!entryFieldsCheck.ok) {
    throw new Error(`${entryFieldsCheck.error}: ${entryFieldsCheck.message}`);
  }
  const entryFields = entryFieldsCheck.value;
  const entryFieldColumns = INBOX_ENTRY_FIELD_SPECS.map((spec) => spec.column);
  const serializedEntryFields = serializeInboxEntryColumns(entryFields);
  const entryFieldValues = entryFieldColumns.map((col) => serializedEntryFields[col]);
  const question = params.literalText ? params.question : filedText(params.question);
  const context = params.literalText ? params.context : filedText(params.context);
  const recommendation = expectReply
    ? normaliseOperatorRecommendation(filedText(params.recommendation), options)
    : undefined;
  const notificationKind = deriveRequestNotificationKind({
    expectReply,
    action: params.action,
    kind: params.kind,
  });
  const initialHeldUntil =
    params.hold === true && expectReply
      ? computeInitialHeldUntil(now.getTime(), readInboxHoldSettings(), deadline)
      : null;
  const initialChannels = initialHeldUntil ? [] : pretend ? [WEB_UI_NOTIFICATION_CHANNEL_ID] : [];
  const projectId = deriveRequestProjectId(params.source, params.action);
  const flowName = deriveRequestFlowName(params.source, params.flowName);
  const subject = params.subject?.trim() || undefined;
  const recipient = resolveAskRecipient({
    recipientContactId: params.recipientContactId,
    recipientDisplayName: params.recipientDisplayName,
  });
  const recipientRole = recipient.isPrimaryOperator ? "operator" : "other";
  const initialTags = buildNotificationTags({
    sourceKind: params.source.kind,
    kind: notificationKind,
    recipientRole,
    ...(recipient.recipientContactId ? { recipientContactId: recipient.recipientContactId } : {}),
    channels: initialChannels,
    flowName,
    projectId,
    installationWide: isInstallationWideSource(params.source),
    customTags: params.tags,
  });

  const db = getDb();
  // A request past its deadline still holds its dedupe key until it is
  // stamped timed out: time it out first, so a new ask is not folded into a
  // question nobody can answer any more.
  if (params.dedupeKey) {
    await timeoutPastDeadline();
  }
  // Every new entry for the primary operator starts unread (questions included),
  // EXCEPT held live questions which stay hidden (unread = NULL) until released.
  // Entries for other contacts never set the primary operator's unread flag.
  // One-way notices (`expectReply === false`) set `noticeUnread` inside `notifyOperator`
  // after checking `showInBell`.
  const isVault = parseVaultRequestFromDedupeKey(params.dedupeKey) !== undefined;
  const initialUnread = !initialHeldUntil && (expectReply || isVault) && recipient.isPrimaryOperator ? 1 : null;
  // D5: always record the inbox item FIRST, before mode lookup or outbound
  // routing, so empty rules or corrupt config/mode lookups never lose an item.
  const insert = runInSavepoint(db, "op_req_insert_tags", () => {
    const res = db
      .prepare(
        `${params.dedupeKey ? "INSERT OR IGNORE" : "INSERT"} INTO operator_requests
      (id, token, question, context, source, urgency, channels, status, action, dedupeKey, createdAt, updatedAt, revision, deadline, heldUntil, expectsReply, noticeUnread, options, remindAt, escalationStep, recommendation, pretend, tags, reason, recipientContactId, recipientDisplayName, ${entryFieldColumns.join(", ")})
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ${entryFieldColumns.map(() => "?").join(", ")})`,
      )
      .run(
        ...sqlParams(
          id,
          token,
          question,
          context ?? null,
          JSON.stringify(params.source),
          urgency,
          JSON.stringify(initialChannels),
          params.action ? JSON.stringify(params.action) : null,
          params.dedupeKey ?? null,
          createdAt,
          createdAt,
          deadline,
          initialHeldUntil,
          expectReply ? 1 : 0,
          initialUnread,
          serializeStoredOperatorOptions(options, mergedOptionMeta),
          recommendation ?? null,
          pretend ? 1 : null,
          JSON.stringify(initialTags),
          reason ?? null,
          recipient.recipientContactId,
          recipient.recipientDisplayName,
          ...entryFieldValues,
        ),
      );
    if (Number(res.changes) > 0) {
      syncOperatorRequestTags(db, id, initialTags);
      syncOperatorRequestCardIndex(db, id, entryFields.body);
    }
    return res;
  });

  if (params.dedupeKey && insert.changes === 0) {
    const existing = db
      .prepare(
        `SELECT id, token FROM operator_requests
         WHERE dedupeKey = ? AND status = 'pending'
         LIMIT 1`,
      )
      .get(...sqlParams(params.dedupeKey)) as { id: string; token: string } | undefined;
    if (!existing) {
      throw new Error(`Failed to resolve pending operator notification: ${params.dedupeKey}`);
    }
    return {
      requestId: existing.id,
      token: existing.token, // secret-scan-ok: database value, not a literal secret
      notifiedChannels: [],
      failedChannels: [],
      deduplicated: true,
    };
  }
  if (initialHeldUntil) {
    deadlineTimer.arm();
    return {
      requestId: id,
      token,
      notifiedChannels: [],
      failedChannels: [],
      deduplicated: false,
      heldUntil: initialHeldUntil,
    };
  }
  if (params.inlineWait) {
    state.inlineWaits.set(id, false);
  }
  announceQuestionChange({ source: params.source, action: params.action, expectReply });

  if (pretend) {
    if (deadline) {
      deadlineTimer.arm();
    }
    return {
      requestId: id,
      token,
      notifiedChannels: [WEB_UI_NOTIFICATION_CHANNEL_ID],
      failedChannels: [],
      deduplicated: false,
    };
  }

  const request: OperatorRequest = {
    id,
    token,
    question,
    context,
    source: params.source,
    sender: normalizeOperatorRequestSender(params.source),
    urgency,
    channels: initialChannels,
    status: "pending",
    action: params.action,
    ...(options ? { options } : {}),
    ...(mergedOptionMeta ? { optionMeta: mergedOptionMeta } : {}),
    ...(recommendation ? { recommendation } : {}),
    ...(initialUnread === 1 ? { unread: true } : {}),
    createdAt,
    updatedAt: createdAt,
    revision: 1,
    deadline: deadline ?? undefined,
    tags: initialTags,
    ...(reason ? { reason } : {}),
    ...(recipient.recipientContactId ? { recipientContactId: recipient.recipientContactId } : {}),
    ...(recipient.recipientDisplayName ? { recipientDisplayName: recipient.recipientDisplayName } : {}),
    ...entryFields,
  };

  const senderName = describeOperatorRequestSource(request.source);
  const explain = expectReply && operatorRequestExplainable(request);
  const sourceChat = operatorRequestReplyTarget(request);

  // A fan-out that throws must not leave an inline wait behind: the caller
  // never learns the request id, so nothing would ever end it.
  let routeResult: RouteNotificationResult;
  try {
    const routeOptions = buildOperatorRouteOptions({
      request,
      level: urgency,
      expectReply,
      isPrimaryOperator: recipient.isPrimaryOperator,
      explicitChannels: params.channels,
      strictAvailability: notificationKind === "test",
      now,
      timeoutMs,
    });
    routeResult = await routeNotification(
      {
        itemId: request.id,
        kind: notificationKind,
        tags: initialTags,
        ...(reason ? { reason } : {}),
        senderName,
        ...(request.source.kind === "agent" ? { senderAgentId: request.source.agentId } : {}),
        text: entryFields.tagline ?? request.question,
        ...(subject ? { subject } : {}),
        ...(request.context ? { context: request.context } : {}),
        ...(sourceChat ? { chatId: sourceChat } : {}),
        expectReply,
        ...(request.options?.length ? { options: request.options } : {}),
        ...(request.optionMeta ? { optionMeta: request.optionMeta } : {}),
        ...(request.recommendation ? { recommendation: request.recommendation } : {}),
        ...(explain ? { explainable: true } : {}),
        ...(request.action ? { action: request.action } : {}),
        ...(deadline ? { deadline } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
      urgency,
      recipient.isPrimaryOperator ? undefined : (recipient.recipientContactId ?? undefined),
      routeOptions,
    );
  } catch (error) {
    state.inlineWaits.delete(id);
    throw error;
  }

  if (routeResult.plan.fallbackUsed && state.configReader) {
    // Also surface config read failures through setup.ts's installed logger seam.
    try {
      state.configReader();
    } catch {
      // Already logged loudly by `router.ts`.
    }
  }

  const notified = routeResult.notifiedChannels;
  const failed = routeResult.failedChannels;
  const finalTags = buildNotificationTags({
    sourceKind: params.source.kind,
    kind: notificationKind,
    recipientRole,
    ...(recipient.recipientContactId ? { recipientContactId: recipient.recipientContactId } : {}),
    channels: notified,
    flowName,
    projectId,
    installationWide: isInstallationWideSource(params.source),
    customTags: params.tags,
  });
  const escalationStep =
    routeResult.plan.rule.strategy === "one-after-another" && routeResult.deliveredStepIndex !== null
      ? routeResult.deliveredStepIndex
      : null;
  const remindAt =
    routeResult.nextStepIndex !== null && routeResult.nextStepWaitMs !== null
      ? new Date(now.getTime() + quietReminderDelayMs(routeResult.nextStepWaitMs, timeoutMs)).toISOString()
      : null;

  runInSavepoint(db, "op_req_route_tags", () => {
    db.prepare(
      "UPDATE operator_requests SET channels = ?, tags = ?, remindAt = ?, escalationStep = ? WHERE id = ?",
    ).run(...sqlParams(JSON.stringify(notified), JSON.stringify(finalTags), remindAt, escalationStep, id));
    syncOperatorRequestTags(db, id, finalTags);
  });

  const updatedRequest: OperatorRequest = {
    ...request,
    channels: notified,
    tags: finalTags,
    ...(remindAt ? { remindAt } : {}),
    ...(escalationStep !== null ? { escalationStep } : {}),
  };
  persistRouteDeliveries({
    request: updatedRequest,
    routeResult,
    expectReply,
    deadline,
    now,
  });

  if (deadline || remindAt) {
    deadlineTimer.arm();
  }

  const activeModeName = routeResult.plan.viaOperatorMode ? routeResult.plan.activeMode?.modeName : undefined;
  const modeQuietForLevel =
    routeResult.plan.viaOperatorMode === true && routeResult.plan.rule.channels.length === 0 ? true : undefined;

  return {
    requestId: id,
    token,
    notifiedChannels: notified,
    failedChannels: failed,
    deduplicated: false,
    ...(activeModeName ? { activeModeName } : {}),
    ...(modeQuietForLevel ? { modeQuietForLevel } : {}),
  };
}

// ---------------------------------------------------------------------------
// notifyOperator -- the one-way notification
// ---------------------------------------------------------------------------

export type NotifyOperatorParams = {
  message: string;
  context?: string;
  source: OperatorRequestSource;
  urgency?: UrgencyInput;
  /** Only these channels; the urgency's routing otherwise. */
  channels?: string[];
  /** One-line Urgent reason (required when `urgency` is `"urgent"` / `"critical"`). */
  reason?: string;
  /** Recorded on the closed row as `cancelReason`. Default `notify_only`. */
  cancelReason?: string;
  /**
   * Show the notice in the in-app bell as unread until the operator reads it
   * (#880). Default true whenever in-app is among the channels, which it
   * always is unless the caller named others; a test send to another channel
   * passes false.
   */
  showInBell?: boolean;
  /** Optional notification class override (e.g. `"test"` for settings test sends). */
  kind?: NotificationKind;
  /** Optional free-form caller tags (fixed system tags are added automatically). */
  tags?: readonly string[];
  /** Target contact id (defaults to the primary operator contact id when omitted). */
  recipientContactId?: string;
  /** Display name snapshot for the recipient (resolved from `contacts` when omitted). */
  recipientDisplayName?: string;
  /** Flow name for flow-sourced items; emits `flow:<name>` in tags and `operator_request_tags`. */
  flowName?: string;
  /** Optional subject line forwarded to channels that support one (e.g. email). */
  subject?: string;
  /**
   * Stable key kept on the entry, so a caller can find its still-unread entry
   * again with `findOpenOperatorEntryByDedupeKey` and update it in place.
   */
  dedupeKey?: string;
} & InboxEntryFields;

export type NotifyOperatorResult = {
  requestId: string;
  notifiedChannels: string[];
  failedChannels: Array<{ channel: string; error: string }>;
  /** True when the notice is recorded as an unread entry in the operator's Inbox. */
  recordedInInbox?: boolean;
  /** Operator's active notification mode name when routed through it (for example "Sleep" or "Work"). */
  activeModeName?: string;
  /** True when the operator's active mode lists no outbound channels for this urgency (Inbox only). */
  modeQuietForLevel?: boolean;
};

/**
 * Tell the operator something, on every channel the urgency routes to, and
 * wait for nothing.
 *
 * An ask with no reply expected (so no reply mark and no conversation
 * binding on the channel), closed at once so it never sits in the inbox as a
 * question. The row stays for the record. Three callers: the `operator_notify`
 * agent tool, the Communication page's test send, and `operator.notify` for a
 * harness.
 *
 * WHO IT IS FROM travels on the source, and a harness's name also goes on the
 * text, because an external channel carries the text and nothing else.
 */
export async function notifyOperator(params: NotifyOperatorParams): Promise<NotifyOperatorResult> {
  const question =
    params.source.kind === "harness" ? `${params.source.displayName} (MCP): ${params.message}` : params.message;
  const recipient = resolveAskRecipient({
    recipientContactId: params.recipientContactId,
    recipientDisplayName: params.recipientDisplayName,
  });
  const { requestId, notifiedChannels, failedChannels, deduplicated, activeModeName, modeQuietForLevel } =
    await askOperator({
      question,
      ...(params.context !== undefined ? { context: params.context } : {}),
      source: params.source,
      urgency: params.urgency ?? "normal",
      ...(params.reason !== undefined ? { reason: params.reason } : {}),
      ...(params.channels ? { channels: params.channels } : {}),
      ...(params.kind ? { kind: params.kind } : {}),
      ...(params.tags ? { tags: params.tags } : {}),
      ...(params.recipientContactId !== undefined ? { recipientContactId: params.recipientContactId } : {}),
      ...(params.recipientDisplayName !== undefined ? { recipientDisplayName: params.recipientDisplayName } : {}),
      ...(params.flowName !== undefined ? { flowName: params.flowName } : {}),
      ...(params.subject !== undefined ? { subject: params.subject } : {}),
      ...(params.tagline !== undefined ? { tagline: params.tagline } : {}),
      ...(params.body !== undefined ? { body: params.body } : {}),
      ...(params.priority !== undefined ? { priority: params.priority } : {}),
      ...(params.replyTo !== undefined ? { replyTo: params.replyTo } : {}),
      ...(params.people !== undefined ? { people: params.people } : {}),
      ...(params.dedupeKey !== undefined ? { dedupeKey: params.dedupeKey } : {}),
      expectReply: false,
    });
  if (deduplicated) {
    // The key already names a waiting entry: that entry is someone's open ask,
    // so it is left exactly as it is rather than closed as this notice.
    return {
      requestId,
      notifiedChannels,
      failedChannels,
      recordedInInbox: false,
      ...(activeModeName ? { activeModeName } : {}),
      ...(modeQuietForLevel ? { modeQuietForLevel } : {}),
    };
  }
  await cancelOperatorRequest({
    requestId,
    reason: params.cancelReason ?? "notify_only",
    notifyReplyTarget: false,
  });
  // Closed at once, because nothing waits on it; recording it as unread belongs
  // to the inbox itself (D5), so it stays unread even when no browser was
  // connected at the exact instant the notice arrived or when the active mode
  // leaves the browser alert off (e.g. Low in Work/Sleep). Callers that do not
  // want a bell badge (such as `operator.testChannel` for an external channel)
  // pass `showInBell: false`. Notices sent to another contact default to not
  // marking the operator's personal unread bell unless explicitly requested.
  const shouldMarkUnread = recipient.isPrimaryOperator ? params.showInBell !== false : params.showInBell === true;
  if (shouldMarkUnread) {
    getDb()
      .prepare("UPDATE operator_requests SET noticeUnread = 1 WHERE id = ?")
      .run(...sqlParams(requestId));
  }
  return {
    requestId,
    notifiedChannels,
    failedChannels,
    recordedInInbox: shouldMarkUnread,
    ...(activeModeName ? { activeModeName } : {}),
    ...(modeQuietForLevel ? { modeQuietForLevel } : {}),
  };
}

const ACTION_OPEN_SQL = "(status = 'pending' OR (status = 'cancelled' AND cancelReason = 'notice_read'))";
const STAY_NOTICE_PREFIXES = [
  "vault-access:",
  "vault-capability:",
  "job-alert:",
  "share-request:",
  "permission-request:",
];

function isActionOpenRow(row: { status: string; cancelReason?: string | null }): boolean {
  return row.status === "pending" || (row.status === "cancelled" && row.cancelReason === "notice_read");
}

function isShowOnceNoticeRow(row: Pick<Row, "status" | "expectsReply" | "dedupeKey" | "action">): boolean {
  if (row.status !== "pending" || row.expectsReply !== 0) {
    return false;
  }
  const key = row.dedupeKey ?? "";
  if (STAY_NOTICE_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return false;
  }
  if (row.action) {
    try {
      if ((JSON.parse(row.action) as { kind?: unknown }).kind === "restore_settings") {
        return false;
      }
    } catch {
      // Malformed action JSON: treat as a show-once notice.
    }
  }
  return true;
}

function recordNoticeCooldown(db: ReturnType<typeof getDb>, row: Row | undefined, atMs: number): void {
  const key = row?.dedupeKey;
  const byKey = key === "system:passthrough-missing-model" || Boolean(key?.startsWith("damaged-chat:"));
  if (!key || (!byKey && row.source !== '{"kind":"system","installationWide":true}')) {
    return;
  }
  const val = byKey ? String(atMs) : `${atMs}\n${row.question}`;
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(`notice_cooldown:${key}`, val);
}

/** True while a read, action-opened, or dismissed notice under `dedupeKey` is still within its 24-hour cooldown. */
export function isOperatorNoticeCoolingDown(dedupeKey: string, text?: string): boolean {
  const row = getDb().prepare("SELECT value FROM meta WHERE key = ?").get(`notice_cooldown:${dedupeKey}`);
  const raw = (row as { value?: string } | undefined)?.value ?? "";
  const nl = raw.indexOf("\n");
  const atMs = Number(nl < 0 ? raw : raw.slice(0, nl));
  if (!raw || !Number.isFinite(atMs) || Date.now() - atMs >= 24 * 60 * 60 * 1000) {
    return false;
  }
  return text === undefined || (nl >= 0 && raw.slice(nl + 1) === filedText(text));
}

/**
 * Mark inbox entries read (default) or unread (`options.unread === true`):
 * - Default (read): clears `noticeUnread` (stamping `readAt` on first read),
 *   clears `updatedMark`, settles pending show-once notices (`notice_read`) so
 *   they leave Waiting for History, and announces the change to open browsers.
 * - `unread: true`: sets `noticeUnread = 1` ONLY on primary-operator entries still
 *   in Waiting (pending entries, unread notices, or read show-once notices),
 *   leaving settled History rows and other contacts' entries untouched and
 *   reporting skipped ids in `skipped`.
 */
export function markOperatorNoticesRead(
  requestIds: readonly string[],
  options?: { unread?: boolean },
): { marked: number; skipped?: string[] } {
  const ids = [...new Set(requestIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean))];
  if (ids.length === 0) {
    return options?.unread ? { marked: 0, skipped: [] } : { marked: 0 };
  }
  const db = getDb();
  if (options?.unread === true) {
    const nowIso = new Date().toISOString();
    const selectStmt = db.prepare(
      `SELECT id, status, cancelReason, deadline, heldUntil, noticeUnread, pendingDismissAt,
              recipientContactId, recipientDisplayName
       FROM operator_requests
       WHERE id = ?`,
    );
    const markUnreadStmt = db.prepare(
      `UPDATE operator_requests SET noticeUnread = 1
       WHERE id = ? AND ${ACTION_OPEN_SQL}
         AND heldUntil IS NULL AND pendingDismissAt IS NULL AND COALESCE(noticeUnread, 0) != 1`,
    );
    let marked = 0;
    const skipped: string[] = [];
    for (const id of ids.slice(0, 200)) {
      const row = selectStmt.get(...sqlParams(id)) as Row | undefined;
      if (!row) {
        skipped.push(id);
        continue;
      }
      const recipient = resolveAskRecipient({
        recipientContactId: row.recipientContactId ?? undefined,
        recipientDisplayName: row.recipientDisplayName ?? undefined,
      });
      // Only primary-operator entries currently visible in Waiting (non-expired, non-held
      // pending entries, still-unread notices, or read show-once notices) may be marked
      // unread; held entries, settled History rows, and non-operator entries are skipped.
      const isActivePending = row.status === "pending" && (!row.deadline || row.deadline > nowIso);
      const isReadShowOnce = row.status === "cancelled" && row.cancelReason === "notice_read";
      const stillInWaiting =
        row.heldUntil == null &&
        row.pendingDismissAt == null &&
        (isActivePending || isReadShowOnce || row.noticeUnread === 1);
      if (!recipient.isPrimaryOperator || !stillInWaiting) {
        skipped.push(id);
        continue;
      }
      if (row.noticeUnread !== 1) {
        marked += Number(markUnreadStmt.run(...sqlParams(id)).changes);
      }
    }
    if (marked > 0) {
      emitArcChanged({ what: "inbox", reason: "question" });
    }
    return { marked, skipped };
  }
  const readAt = new Date().toISOString();
  const cappedIds = ids.slice(0, 200);
  const heldById = listHeldInboxRepliesByRequestIds(cappedIds);
  const hasUndeliveredReply = (id: string): boolean => (heldById.get(id)?.length ?? 0) > 0;
  const vaultDedupeSql = "(dedupeKey LIKE 'vault-access:%' OR dedupeKey LIKE 'vault-capability:%')";
  const legacyVaultSql = `(status = 'pending' AND heldUntil IS NULL AND noticeUnread IS NULL AND ${vaultDedupeSql})`;
  const showOnceStmt = db.prepare(
    `SELECT status, expectsReply, dedupeKey, action, heldUntil, question, source FROM operator_requests WHERE id = ?`,
  );
  const settleNoticeStmt = db.prepare(
    `UPDATE operator_requests
     SET status = 'cancelled', cancelledAt = ?, cancelReason = 'notice_read',
         noticeUnread = 0, readAt = COALESCE(readAt, ?), updatedAt = ?, updatedMark = 0
     WHERE id = ? AND status = 'pending' AND heldUntil IS NULL`,
  );
  const statement = db.prepare(
    `UPDATE operator_requests
     SET noticeUnread = CASE WHEN noticeUnread = 1 OR ${legacyVaultSql} THEN 0 ELSE noticeUnread END,
         readAt = CASE WHEN noticeUnread = 1 OR ${legacyVaultSql} THEN COALESCE(readAt, ?) ELSE readAt END,
         updatedMark = 0
     WHERE id = ? AND (noticeUnread = 1 OR updatedMark = 1 OR ${legacyVaultSql})`,
  );
  const statementPreserveUndeliveredUnread = db.prepare(
    `UPDATE operator_requests
     SET noticeUnread = CASE WHEN status = 'pending' AND (noticeUnread = 1 OR ${legacyVaultSql}) THEN 0 ELSE noticeUnread END,
         readAt = CASE WHEN noticeUnread = 1 OR ${legacyVaultSql} THEN COALESCE(readAt, ?) ELSE readAt END,
         updatedMark = 0
     WHERE id = ? AND (noticeUnread = 1 OR updatedMark = 1 OR ${legacyVaultSql})`,
  );
  let marked = 0;
  for (const id of cappedIds) {
    const undelivered = hasUndeliveredReply(id);
    const row = showOnceStmt.get(...sqlParams(id)) as Row | undefined;
    const changes =
      !undelivered && row && row.heldUntil == null && isShowOnceNoticeRow(row)
        ? Number(settleNoticeStmt.run(...sqlParams(readAt, readAt, readAt, id)).changes)
        : Number((undelivered ? statementPreserveUndeliveredUnread : statement).run(...sqlParams(readAt, id)).changes);
    marked += changes;
    if (changes > 0 && !undelivered) {
      recordNoticeCooldown(db, row, Date.parse(readAt));
    }
  }
  if (marked > 0) {
    emitArcChanged({ what: "inbox", reason: "question" });
  }
  return { marked };
}

// ---------------------------------------------------------------------------
// notifyOpenChat -- "click to open a chat and start a prompt" notification
// ---------------------------------------------------------------------------

export type NotifyOpenChatParams = {
  /** The message text shown in the bell. Defaults to `prompt` when omitted. */
  message?: string;
  /** The prompt auto-sent as the operator's first message in the opened chat. */
  prompt: string;
  /** Target agent. Omitted / "main" opens the default agent's bare /chat. */
  agentId?: string;
  /** Button label in the inbox. Default: "Open chat". */
  buttonLabel?: string;
  /** Who emitted this. Default: a system agent source. */
  source?: OperatorRequestSource;
  /** Routing hint; only affects the in-app row's styling. Default: "low". */
  urgency?: UrgencyInput;
  /** One-line Urgent reason (required when `urgency` is `"urgent"` / `"critical"`). */
  reason?: string;
  /** Optional stable key that permits only one pending copy of this nudge. */
  dedupeKey?: string;
  /** Project assigned to the fresh chat before its first turn. */
  projectId?: string;
  /** Hide the synthetic kickoff from the visible transcript. */
  hidden?: boolean;
};

type NotifyInAppActionParams = Omit<NotifyOpenChatParams, "agentId">;

export type NotifySiteAssistParams = NotifyInAppActionParams;

export type NotifyInAppActionResult = {
  requestId: string;
  token: string;
  deduplicated: boolean;
};

async function notifyInAppAction(
  params: NotifyInAppActionParams,
  action: OperatorRequestAction,
): Promise<NotifyInAppActionResult> {
  // Route one-click fresh-chat/action notices to whichever registered channel(s)
  // declare `navigation.openFreshChat` (N-03, D11), falling back to `in-app`
  // when no web UI channel has been registered (e.g. standalone unit tests).
  const freshChatChannels = listNotificationChannelsWithCapability((decl) => decl.navigation.openFreshChat).map(
    (decl) => decl.id,
  );
  const channels = freshChatChannels.length > 0 ? freshChatChannels : [WEB_UI_NOTIFICATION_CHANNEL_ID];
  const { requestId, token, deduplicated } = await askOperator({
    question: params.message ?? params.prompt,
    source: params.source ?? { kind: "agent", agentId: "system" },
    urgency: params.urgency ?? "low",
    ...(params.reason !== undefined ? { reason: params.reason } : {}),
    channels,
    expectReply: false,
    action,
    dedupeKey: params.dedupeKey,
  });
  if (!deduplicated) {
    markOperatorNoticesRead([requestId], { unread: true });
  }
  return { requestId, token, deduplicated };
}

/**
 * Create a one-click "open a chat" notification in the operator's in-app bell.
 *
 * Centralized helper usable from anywhere server-side (migrations, platform
 * events, agents via the `operator_open_chat` tool). The row starts unread and
 * settles to `notice_read` once read, leaving Waiting for History while its
 * unused button stays runnable there until opened or dismissed. In-app only --
 * no external channel fan-out -- because the click-action has no meaning on
 * Telegram/email/etc.
 *
 * Example:
 *   await notifyOpenChat({
 *     message: "Learn the new memory systems",
 *     prompt: "Explain the new memory systems layout and how I can use it?",
 *   });
 */
export function setOpenChatAgentExistsReaderForTests(reader: ((agentId: string) => boolean) | null): void {
  state.openChatAgentExists = reader;
}

function openChatAgentExists(agentId: string): boolean {
  const reader = state.openChatAgentExists;
  if (reader) {
    return reader(agentId);
  }
  return getAgentProfile(agentId) !== undefined;
}

export async function notifyOpenChat(params: NotifyOpenChatParams): Promise<NotifyInAppActionResult> {
  // Validate the target at mint time (#477). A notification pointing at an
  // unknown agent is a dead end for the operator: the click opens a chat
  // whose every send the runtime rejects. Refusing here surfaces the mistake
  // to the calling agent instead. Omitted / "main" is the runtime's implicit
  // default and is never roster-checked, so a transiently unreadable roster
  // cannot block default-agent nudges.
  const target = params.agentId?.trim();
  if (target && target !== "main" && !openChatAgentExists(target)) {
    throw new Error(
      `unknown agent id "${target}": the open-chat notification was not created. ` +
        `Use a registered agent id, or omit agentId to open the main agent.`,
    );
  }
  return notifyInAppAction(params, {
    kind: "open_chat",
    agentId: params.agentId,
    prompt: params.prompt,
    label: params.buttonLabel,
    projectId: params.projectId,
    hidden: params.hidden,
  });
}

export type NotifyRestoreSettingsParams = {
  message: string;
  buttonLabel?: string;
  dedupeKey?: string;
};

/** Create a one-click notification whose button restores the settings a boot swapped for a backup. */
export async function notifyRestoreSettings(params: NotifyRestoreSettingsParams): Promise<NotifyInAppActionResult> {
  return notifyInAppAction(
    {
      message: params.message,
      prompt: params.message,
      dedupeKey: params.dedupeKey,
      urgency: "normal",
    },
    { kind: "restore_settings", label: params.buttonLabel },
  );
}

/** Create a one-click notification that opens the Help panel with a prompt. */
export async function notifySiteAssist(params: NotifySiteAssistParams): Promise<NotifyInAppActionResult> {
  return notifyInAppAction(params, {
    kind: "site_assist",
    prompt: params.prompt,
    label: params.buttonLabel,
  });
}

// ---------------------------------------------------------------------------
// In-app action claim lease
// ---------------------------------------------------------------------------

/** Enough time for a browser to prepare a fresh chat before consuming a nudge. */
export const OPERATOR_ACTION_CLAIM_LEASE_MS = 2 * 60 * 1000;

export type OperatorActionClaim = {
  requestId: string;
  claimToken: string;
  claimedAt: string;
  leaseExpiresAt: string;
};

export type OperatorActionClaimResult =
  | { ok: true; claim: OperatorActionClaim }
  | {
      ok: false;
      error: "not_found" | "not_pending" | "not_actionable" | "action_already_claimed";
      leaseExpiresAt?: string;
    };

type ActionClaimStateRow = Pick<
  Row,
  "status" | "action" | "actionClaimToken" | "actionClaimedAt" | "actionClaimExpiresAt" | "cancelReason"
>;

function generateActionClaimToken(): string {
  return randomBytes(18).toString("base64url");
}

/**
 * Atomically lease one pending in-app action to one browser.
 *
 * A stale lease can be replaced after its server-owned expiry. The token is
 * returned only to the winning claimant and is never included in ordinary
 * request list/get responses.
 */
export function claimOperatorRequestAction(params: { requestId: string }): OperatorActionClaimResult {
  const requestId = params.requestId.trim();
  if (!requestId) {
    return { ok: false, error: "not_found" };
  }

  const now = new Date();
  const claimedAt = now.toISOString();
  const leaseExpiresAt = new Date(now.getTime() + OPERATOR_ACTION_CLAIM_LEASE_MS).toISOString();
  const claimToken = generateActionClaimToken(); // secret-scan-ok -- short-lived action lease
  const db = getDb();
  const changed = db
    .prepare(
      `UPDATE operator_requests
     SET actionClaimToken = ?, actionClaimedAt = ?, actionClaimExpiresAt = ?
     WHERE id = ?
       AND ${ACTION_OPEN_SQL}
       AND (deadline IS NULL OR deadline > ?)
       AND action IS NOT NULL
       AND (
         actionClaimToken IS NULL
         OR actionClaimExpiresAt IS NULL
         OR actionClaimExpiresAt <= ?
       )`,
    )
    .run(...sqlParams(claimToken, claimedAt, leaseExpiresAt, requestId, claimedAt, claimedAt)).changes;

  if (changed > 0) {
    return {
      ok: true,
      claim: { requestId, claimToken, claimedAt, leaseExpiresAt },
    };
  }

  const existing = db
    .prepare(
      `SELECT status, action, actionClaimToken, actionClaimedAt,
            actionClaimExpiresAt, cancelReason
     FROM operator_requests WHERE id = ?`,
    )
    .get(...sqlParams(requestId)) as ActionClaimStateRow | undefined;
  if (!existing) {
    return { ok: false, error: "not_found" };
  }
  if (!isActionOpenRow(existing)) {
    return { ok: false, error: "not_pending" };
  }
  if (!existing.action) {
    return { ok: false, error: "not_actionable" };
  }
  return {
    ok: false,
    error: "action_already_claimed",
    ...(existing.actionClaimExpiresAt ? { leaseExpiresAt: existing.actionClaimExpiresAt } : {}),
  };
}

export type OperatorActionClaimMutationResult =
  | { ok: true; idempotent?: boolean }
  | {
      ok: false;
      error: "not_found" | "not_pending" | "claim_lost" | "claim_expired";
    };

/** Consume a claimed action. A successful retry with the same token is safe. */
export async function finaliseOperatorRequestAction(params: {
  requestId: string;
  claimToken: string;
}): Promise<OperatorActionClaimMutationResult> {
  const requestId = params.requestId.trim();
  const claimToken = params.claimToken.trim(); // secret-scan-ok -- short-lived action lease
  if (!requestId) {
    return { ok: false, error: "not_found" };
  }
  if (!claimToken) {
    return { ok: false, error: "claim_lost" };
  }

  const db = getDb();
  const row = db.prepare("SELECT * FROM operator_requests WHERE id = ?").get(...sqlParams(requestId)) as
    | Row
    | undefined;
  if (!row) {
    return { ok: false, error: "not_found" };
  }
  if (row.status === "cancelled" && row.cancelReason === "action_opened" && row.actionClaimToken === claimToken) {
    return { ok: true, idempotent: true };
  }
  if (!isActionOpenRow(row)) {
    return { ok: false, error: "not_pending" };
  }
  if (row.actionClaimToken !== claimToken) {
    return { ok: false, error: "claim_lost" };
  }

  const now = new Date().toISOString();
  if (!row.actionClaimExpiresAt || row.actionClaimExpiresAt <= now) {
    return { ok: false, error: "claim_expired" };
  }
  const changed = db
    .prepare(
      `UPDATE operator_requests
     SET status = 'cancelled', cancelledAt = ?, cancelReason = 'action_opened', noticeUnread = 0
     WHERE id = ?
       AND ${ACTION_OPEN_SQL}
       AND actionClaimToken = ?
       AND actionClaimExpiresAt > ?`,
    )
    .run(...sqlParams(now, requestId, claimToken, now)).changes;
  if (changed === 0) {
    return { ok: false, error: "claim_lost" };
  }
  recordNoticeCooldown(db, row, Date.parse(now));

  const opened = rowToRequest(row);
  if (!row.heldUntil) {
    announceQuestionChange(opened);
  }
  await settleHeldInboxRepliesForEntry({ requestId: opened.id, includeAnswers: true });
  await runCancelAdapters(opened, "cancelled");
  return { ok: true };
}

/** Release a lease after setup fails so another click can retry immediately. */
export function releaseOperatorRequestAction(params: {
  requestId: string;
  claimToken: string;
}): OperatorActionClaimMutationResult {
  const requestId = params.requestId.trim();
  const claimToken = params.claimToken.trim(); // secret-scan-ok -- short-lived action lease
  if (!requestId) {
    return { ok: false, error: "not_found" };
  }
  if (!claimToken) {
    return { ok: false, error: "claim_lost" };
  }

  const db = getDb();
  const changed = db
    .prepare(
      `UPDATE operator_requests
     SET actionClaimToken = NULL,
         actionClaimedAt = NULL,
         actionClaimExpiresAt = NULL
     WHERE id = ? AND ${ACTION_OPEN_SQL} AND actionClaimToken = ?`,
    )
    .run(...sqlParams(requestId, claimToken)).changes;
  if (changed > 0) {
    return { ok: true };
  }

  const existing = db
    .prepare(
      `SELECT status, action, actionClaimToken, actionClaimedAt,
            actionClaimExpiresAt, cancelReason
     FROM operator_requests WHERE id = ?`,
    )
    .get(...sqlParams(requestId)) as ActionClaimStateRow | undefined;
  if (!existing) {
    return { ok: false, error: "not_found" };
  }
  if (!isActionOpenRow(existing)) {
    return { ok: false, error: "not_pending" };
  }
  if (existing.actionClaimToken === null) {
    return { ok: true, idempotent: true };
  }
  return { ok: false, error: "claim_lost" };
}

// ---------------------------------------------------------------------------
// respondToOperatorRequest
// ---------------------------------------------------------------------------

export type RespondParams = {
  requestId?: string;
  token?: string;
  answer: string;
  via: string;
  from?: OperatorAnswerSender;
  /**
   * Optional revision the decision buttons were drawn at (`OperatorRequest.revision`).
   * When provided and no longer current, the press is refused with `stale_revision`
   * and the current entry; when omitted, behaves as before for legacy callers/channels.
   */
  revision?: number;
  /**
   * Set only by `operator.respondToRequest`, from the connection the answer came over: the operator's own
   * (`operatorAnswerOrigin`). Every other caller leaves it off, and its answer carries no origin of its own.
   */
  answeredAsOperator?: true;
  /**
   * Set only by `operator.respondToRequest`, when the connection itself is the operator's own page or app. Narrower than
   * `answeredAsOperator`, which their own verified chat on a channel carries too: an entry of Arc's own needs this one
   * (`registerOperatorOwnEntry`), because anyone who can post in that chat can put a button under the operator's finger.
   */
  overOperatorConnection?: true;
  /**
   * Explicit non-operator origin for answers that did not come over the operator's own connection
   * (`operatorAnswerOrigin`). Never widens to `"operator"` without `answeredAsOperator: true`.
   */
  answerOrigin?: MessageOrigin;
};

export type RespondResult = {
  ok: boolean;
  sourceHandled: boolean;
  error?: string;
  message?: string;
  revision?: number;
  request?: OperatorRequest;
};

const STALE_REVISION_MESSAGE =
  "The question changed since these buttons were drawn. Check the updated question and answer again.";

export async function respondToOperatorRequest(params: RespondParams): Promise<RespondResult> {
  if (!params.requestId && !params.token) {
    return { ok: false, sourceHandled: false, error: "missing_identifier" };
  }
  if (
    params.revision !== undefined &&
    (typeof params.revision !== "number" || !Number.isInteger(params.revision) || params.revision < 1)
  ) {
    return {
      ok: false,
      sourceHandled: false,
      error: "invalid_revision",
      message: "revision must be a positive integer.",
    };
  }

  const db = getDb();
  const row = params.requestId
    ? (db.prepare("SELECT * FROM operator_requests WHERE id = ?").get(...sqlParams(params.requestId)) as
        | Row
        | undefined)
    : (db.prepare("SELECT * FROM operator_requests WHERE token = ?").get(...sqlParams(params.token!)) as
        | Row
        | undefined);

  if (!row) {
    return { ok: false, sourceHandled: false, error: "not_found" };
  }

  const existing = hydrateRow(db, row);
  // Past its deadline but not yet stamped: time it out now, so the asker is
  // told at the moment the operator finds it gone, not at the next sweep.
  if (existing.status === "pending" && !stillWaiting(existing)) {
    await timeoutPastDeadline();
    const expired = getOperatorRequest(existing.id) ?? {
      ...existing,
      status: "timed_out" as const,
    };
    return {
      ok: false,
      sourceHandled: false,
      error: `already_${expired.status}`,
      request: expired,
    };
  }
  if (existing.status !== "pending") {
    return {
      ok: false,
      sourceHandled: false,
      error: `already_${existing.status}`,
      request: existing,
    };
  }
  // A row that expects no reply (a bell such as a share join request, a
  // widening card's or a vault review's) is not a question: answering it would
  // mark it answered and wake its agent with an owner-authority turn saying it
  // was approved, though the real decision is made elsewhere. The channel
  // matchers already skip such rows; this refuses the RPC and MCP's
  // `decision_answer` the same way, before any write (sharing security review,
  // finding 12). A row stored before the column existed is a question.
  if (existing.expectReply === false) {
    return { ok: false, sourceHandled: false, error: "not_a_question" };
  }
  if (params.revision !== undefined && params.revision !== existing.revision) {
    return {
      ok: false,
      sourceHandled: false,
      error: "stale_revision",
      message: STALE_REVISION_MESSAGE,
      revision: existing.revision,
      request: existing,
    };
  }
  // If the pressed choice was lifted from a body card, verify that the card is
  // still open, at the revision from which the choice was lifted, and still
  // declares that final action (prevents acting on a choice a `ui_update` changed).
  const matchedCard = existing.optionFromCard?.[params.answer];
  if (matchedCard) {
    const liveCard = getInboxBodyCard(matchedCard.uiId);
    if (liveCard) {
      if (
        liveCard.state !== "open" ||
        (matchedCard.cardRevision !== undefined && liveCard.revision !== matchedCard.cardRevision) ||
        !liveCard.finalActions.includes(matchedCard.action)
      ) {
        return {
          ok: false,
          sourceHandled: false,
          error: "stale_card",
          message: "The card backing this choice changed; reload the entry and try again.",
          revision: existing.revision,
          request: existing,
        };
      }
      const unsupportedReason = unsupportedInboxBodyCardReason(liveCard);
      if (unsupportedReason) {
        return {
          ok: false,
          sourceHandled: false,
          error: "card_requires_form",
          message: unsupportedReason,
          revision: existing.revision,
          request: existing,
        };
      }
    }
  }

  // One of Arc's own entries: the choice is carried out first, so the entry is settled only with what came of it.
  const ownHandler = ownEntryHandler(existing.source);
  let outcome: string | undefined;
  if (ownHandler) {
    const refused = ownEntryRefusal(existing, params.overOperatorConnection === true);
    if (refused) {
      return { ...refused, sourceHandled: false, request: existing };
    }
    if (!existing.options?.includes(params.answer)) {
      return {
        ok: false,
        sourceHandled: false,
        error: "not_an_option",
        message: "This entry takes one of its choices.",
        request: existing,
      };
    }
    state.ownEntriesInHand.add(existing.id);
    let done: OperatorOwnEntryResult;
    try {
      done = await ownHandler(existing, params.answer);
    } finally {
      // Nothing is awaited from here to the write below, so nothing lands in between.
      state.ownEntriesInHand.delete(existing.id);
    }
    if (!done.ok) {
      return { ...done, sourceHandled: false, request: existing };
    }
    outcome = done.outcome;
  }

  const answeredAt = new Date().toISOString();
  const expectedRevision = params.revision ?? null;
  const written = db
    .prepare(
      `UPDATE operator_requests
     SET status = 'answered', answer = ?, answeredAt = ?, answeredVia = ?, answeredFrom = ?, updatedAt = ?, outcome = ?, noticeUnread = 0, heldUntil = NULL
     WHERE id = ? AND status = 'pending' AND pendingDismissAt IS NULL
       AND (? IS NULL OR COALESCE(revision, 1) = ?)`,
    )
    .run(
      ...sqlParams(
        params.answer,
        answeredAt,
        params.via,
        params.from ? JSON.stringify(params.from) : null,
        answeredAt,
        outcome ?? null,
        existing.id,
        expectedRevision,
        expectedRevision,
      ),
    ).changes;
  if (written === 0) {
    // Another answer, a revision, a cancel, a dismiss or a timeout landed since the read above.
    const current = getOperatorRequest(existing.id) ?? existing;
    if (current.status === "pending" && params.revision !== undefined && current.revision !== params.revision) {
      return {
        ok: false,
        sourceHandled: false,
        error: "stale_revision",
        message: STALE_REVISION_MESSAGE,
        revision: current.revision,
        request: current,
      };
    }
    return {
      ok: false,
      sourceHandled: false,
      error: `already_${current.status}`,
      request: current,
    };
  }
  forgetOperatorReplyTurn(existing.id);
  if (matchedCard) {
    recordInboxBodyCardResponse({
      uiId: matchedCard.uiId,
      action: matchedCard.action,
      requestId: existing.id,
      ...(matchedCard.cardRevision !== undefined ? { expectRevision: matchedCard.cardRevision } : {}),
    });
  }
  if (!existing.heldUntil) {
    announceQuestionChange(existing);
  }
  // Read in the same synchronous step as the write. An `operator_ask` still
  // waiting now is certain to read this answer (its next poll or its final
  // read after it stops waiting); one no longer waiting has already read the
  // row as pending, so the answer has to be delivered to its chat.
  const answeredInline = state.inlineWaits.has(existing.id);
  if (answeredInline) {
    state.inlineWaits.set(existing.id, params.answeredAsOperator === true);
  }

  const updated: OperatorRequest = {
    ...existing,
    status: "answered",
    unread: undefined,
    heldUntil: undefined,
    answer: params.answer,
    answeredAt,
    updatedAt: answeredAt,
    answeredVia: params.via,
    answeredFrom: params.from,
    ...(outcome ? { outcome } : {}),
  };

  // Preserve any earlier held reply words in a chat notice and clear the held
  // row before queuing the settling answer, so the settled entry never nags.
  await settleHeldInboxRepliesForEntry({ requestId: updated.id, includeAnswers: false });

  // Let adapters clean up their channel-native return plumbing
  // (binding, reply-to alias, etc.) now that the request is terminal.
  await runCancelAdapters(updated, "answered");
  // Answered anywhere, settled everywhere: every message it was delivered as
  // shows the answer, and loses its buttons, where the channel can edit.
  settleDeliveredMessages(updated, "answered");

  // Route to source-specific callback.
  const cb = state.sourceCallbacks.get(updated.source.kind);
  let sourceHandled = ownHandler !== undefined;
  if (cb) {
    try {
      const result = await cb(updated.source, updated, {
        answeredInline,
        ...(params.answeredAsOperator === true ? { answeredAsOperator: true as const } : {}),
        ...(params.answerOrigin ? { answerOrigin: params.answerOrigin } : {}),
      });
      sourceHandled = result.handled;
    } catch (err) {
      return {
        ok: true,
        sourceHandled: false,
        error: `callback_failed: ${err instanceof Error ? err.message : String(err)}`,
        request: updated,
      };
    }
  }
  // If a non-agent entry names an explicit `replyTo` session, also deliver the
  // answer turn to that reply target (`agent` sources already routed via
  // `returnOperatorAnswerToChat` above).
  if (updated.source.kind !== "agent" && updated.replyTo) {
    const delivered = await returnOperatorAnswerToChat(updated.source, updated, {
      answeredInline,
      ...(params.answeredAsOperator === true ? { answeredAsOperator: true as const } : {}),
      ...(params.answerOrigin ? { answerOrigin: params.answerOrigin } : {}),
    });
    sourceHandled = sourceHandled || delivered.handled;
  }

  return { ok: true, sourceHandled, request: updated };
}

// ---------------------------------------------------------------------------
// explainOperatorRequest
// ---------------------------------------------------------------------------

/** "Explain more" reaches the asking chat at most once in this long, per question. */
export const OPERATOR_EXPLAIN_INTERVAL_MS = 60_000;

/**
 * Can "Explain more" reach anyone: is this a question asked from a chat, which
 * is asked to explain it? The one rule for where the button is drawn: the
 * channels here, and the inbox's reads (`explainable`) for every page.
 */
export function operatorRequestExplainable(
  request: Pick<OperatorRequest, "expectReply" | "action" | "source" | "replyTo">,
): boolean {
  return asksForAnswer(request) && operatorRequestReplyTarget(request) !== undefined;
}

export type ExplainParams = {
  requestId: string;
  /** Where the press was made: a channel id, `in-app`, an app's own channel or `mcp`. */
  via: string;
  from?: OperatorAnswerSender;
  /** Explicit turn origin when the press did not come from an operator chat connection. */
  explainOrigin?: "api";
};

/** `explained` is false for a press within a minute of the last, which writes nothing. */
export type ExplainResult = { ok: true; explained: boolean } | { ok: false; error: string; request?: OperatorRequest };

/**
 * The operator pressed "Explain more" on a question (Frank, 26 Nov 2026). It
 * is not an answer: the question stays pending, and the chat that asked is
 * asked, as a turn, to explain it in plain words (`requestOperatorExplanation`).
 * At most once a minute per question: a press within a minute of the last is
 * accepted and writes nothing. Each accepted press is claimed in the row
 * before the turn is made, in one write (as a quiet question's push is), so
 * two presses at once write one; its time is `explainRequestedAt`, which the
 * cards read. Refused, as an answer is, for an unknown id, a request that is
 * not a question (a notice, a bell) or no longer waits, and one asked from no
 * chat, which nobody could explain.
 */
export async function explainOperatorRequest(params: ExplainParams): Promise<ExplainResult> {
  const existing = getOperatorRequest(params.requestId);
  if (!existing) {
    return { ok: false, error: "not_found" };
  }
  if (!asksForAnswer(existing)) {
    return { ok: false, error: "not_a_question" };
  }
  // Past its deadline but not yet stamped: time it out now, as an answer would.
  if (existing.status === "pending" && !stillWaiting(existing)) {
    await timeoutPastDeadline();
    const expired = getOperatorRequest(existing.id) ?? {
      ...existing,
      status: "timed_out" as const,
    };
    return { ok: false, error: `already_${expired.status}`, request: expired };
  }
  if (existing.status !== "pending") {
    return { ok: false, error: `already_${existing.status}`, request: existing };
  }
  if (!operatorRequestExplainable(existing)) {
    return { ok: false, error: "no_chat" };
  }

  const nowMs = Date.now();
  const explainRequestedAt = new Date(nowMs).toISOString();
  const lastAllowed = new Date(nowMs - OPERATOR_EXPLAIN_INTERVAL_MS).toISOString();
  const written = getDb()
    .prepare(
      `UPDATE operator_requests SET explainRequestedAt = ?
        WHERE id = ? AND status = 'pending' AND (explainRequestedAt IS NULL OR explainRequestedAt <= ?)`,
    )
    .run(...sqlParams(explainRequestedAt, existing.id, lastAllowed)).changes;
  if (written === 0) {
    // Pressed within the minute, or answered, cancelled or timed out since the read above.
    const current = getOperatorRequest(existing.id) ?? existing;
    return current.status === "pending"
      ? { ok: true, explained: false }
      : { ok: false, error: `already_${current.status}`, request: current };
  }
  const updated: OperatorRequest = { ...existing, explainRequestedAt };
  announceQuestionChange(updated);
  await requestOperatorExplanation({
    request: updated,
    requestedAt: explainRequestedAt,
    via: params.via,
    from: params.from,
    ...(params.explainOrigin ? { origin: params.explainOrigin } : {}),
  });
  return { ok: true, explained: true };
}

// ---------------------------------------------------------------------------
// cancelOperatorRequest
// ---------------------------------------------------------------------------

const INTERNAL_NON_WITHDRAWAL_CANCEL_REASONS: ReadonlySet<string> = new Set([
  "notify_only",
  "info_only",
  "notice_read",
  "test_send",
  "runtime_tool_probe",
  "action_opened",
]);

export const VAULT_DECISION_CANCEL_REASONS = Object.freeze({
  accessApprove: "access_request_approve",
  accessDeny: "access_request_deny",
  accessExpired: "access_request_expired",
  accessCancelled: "access_request_cancelled",
  accessItemDeleted: "access_request_item_deleted",
  accessGone: "access_request_gone",
  capabilityApprove: "capability_request_approve",
  capabilityDeny: "capability_request_deny",
  capabilityExpired: "capability_request_expired",
  capabilityCancelled: "capability_request_cancelled",
  capabilityGone: "capability_request_gone",
} as const);

export type VaultDecisionCancelReason =
  (typeof VAULT_DECISION_CANCEL_REASONS)[keyof typeof VAULT_DECISION_CANCEL_REASONS];

const VAULT_DECISION_CANCEL_REASON_SET: ReadonlySet<string> = new Set(Object.values(VAULT_DECISION_CANCEL_REASONS));

export function isVaultDecisionCancelReason(reason: unknown): boolean {
  return typeof reason === "string" && VAULT_DECISION_CANCEL_REASON_SET.has(reason.trim().toLowerCase());
}

export async function cancelOperatorRequest(params: {
  requestId: string;
  reason: string;
  via?: string;
  from?: OperatorAnswerSender;
  withdrawnBySessionKey?: string;
  notifyReplyTarget?: boolean;
  /** Explicit outside origin for non-operator RPC callers (e.g. CLI, non-owner app, API key). */
  cancelOrigin?: MessageOrigin;
  /** Set only by `operator.cancelRequest`, when the connection is the operator's own page or app. */
  cancelledAsOperator?: true;
}): Promise<{ ok: boolean; error?: string; message?: string }> {
  const db = getDb();
  const row = db.prepare("SELECT * FROM operator_requests WHERE id = ?").get(...sqlParams(params.requestId)) as
    | Row
    | undefined;
  if (!row) {
    return { ok: false, error: "not_found" };
  }
  if (row.status !== "pending") {
    return { ok: false, error: `already_${row.status}` };
  }
  const ownRefusal = ownEntryRefusal(rowToRequest(row), params.cancelledAsOperator === true);
  if (ownRefusal) {
    return ownRefusal;
  }

  const cancelledAt = new Date().toISOString();
  db.prepare(
    `UPDATE operator_requests
     SET status = 'cancelled', cancelledAt = ?, cancelReason = ?, updatedAt = ?, noticeUnread = 0, heldUntil = NULL
     WHERE id = ?`,
  ).run(...sqlParams(cancelledAt, params.reason, cancelledAt, params.requestId));

  forgetOperatorReplyTurn(params.requestId);
  const request = {
    ...rowToRequest(row),
    status: "cancelled" as const,
    unread: undefined,
    heldUntil: undefined,
    cancelledAt,
    updatedAt: cancelledAt,
    cancelReason: params.reason,
  };
  if (!row.heldUntil) {
    announceQuestionChange(request);
  }
  await settleHeldInboxRepliesForEntry({ requestId: request.id, includeAnswers: true });
  await runCancelAdapters(request, "cancelled");
  if (isWithdrawnByAskingChatReason(params.reason)) {
    settleDeliveredMessages(request, "expired");
  }
  const shouldNotify = params.notifyReplyTarget !== false && !INTERNAL_NON_WITHDRAWAL_CANCEL_REASONS.has(params.reason);
  if (shouldNotify) {
    await tellChatOperatorRequestWithdrawn({
      request,
      reason: params.reason,
      via: params.via,
      from: params.from,
      withdrawnBySessionKey: params.withdrawnBySessionKey,
      ...(params.cancelOrigin ? { cancelOrigin: params.cancelOrigin } : {}),
    });
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// dismissOperatorRequest / undoDismissOperatorRequest / finalizeDuePendingDismissals
// ---------------------------------------------------------------------------

export type DismissParams = {
  requestId: string;
  via: string;
  from?: OperatorAnswerSender;
  reason?: string;
  /**
   * Optional Undo window in milliseconds (default `10000`, maximum `30000`, `0`
   * for immediate finalisation). During the window the entry shows as dismissed
   * to the operator, nothing goes to the agent, and `undoDismissOperatorRequest`
   * restores it to waiting.
   */
  undoWindowMs?: number;
  /**
   * True only when the dismissal came over the operator's own chat connection
   * (`isOperatorChatConnection`), so the turn it starts in the asking chat
   * carries `"operator"`. Never true for CLI or other non-chat-UI callers.
   */
  dismissedAsOperator?: true;
};

export type DismissResult = {
  ok: boolean;
  error?: string;
  message?: string;
  request?: OperatorRequest;
};

type PendingDismissMeta = {
  via: string;
  from?: OperatorAnswerSender;
  reason?: string;
  dismissedAsOperator?: true;
  prevStatus: OperatorRequestStatus;
  prevNoticeUnread: number;
  prevReadAt: string | null;
  prevCancelReason: string | null;
  prevUpdatedAt: string;
};

function parsePendingDismissMeta(raw: string | null | undefined): PendingDismissMeta | null {
  if (typeof raw !== "string" || !raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<PendingDismissMeta>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.via !== "string") {
      return null;
    }
    return {
      via: parsed.via,
      ...(parsed.from ? { from: parsed.from } : {}),
      ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
      ...(parsed.dismissedAsOperator === true ? { dismissedAsOperator: true as const } : {}),
      prevStatus: parsed.prevStatus ?? "pending",
      prevNoticeUnread: parsed.prevNoticeUnread === 1 ? 1 : 0,
      prevReadAt: typeof parsed.prevReadAt === "string" ? parsed.prevReadAt : null,
      prevCancelReason: typeof parsed.prevCancelReason === "string" ? parsed.prevCancelReason : null,
      prevUpdatedAt: typeof parsed.prevUpdatedAt === "string" ? parsed.prevUpdatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

async function deliverFinalisedDismissal(
  request: OperatorRequest,
  meta: Pick<PendingDismissMeta, "via" | "from" | "reason" | "dismissedAsOperator">,
): Promise<void> {
  await settleHeldInboxRepliesForEntry({ requestId: request.id, includeAnswers: true });
  await runCancelAdapters(request, "cancelled");
  settleDeliveredMessages(request, "expired");
  await tellChatOperatorRequestDismissed({
    request,
    via: meta.via,
    from: meta.from,
    reason: meta.reason,
    ...(meta.dismissedAsOperator === true ? { dismissedAsOperator: true as const } : {}),
  });
}

/**
 * Dismiss an inbox entry (operator-only at the gateway boundary).
 * Works on any pending entry OR any unread info/notice entry (`noticeUnread = 1`).
 *
 * When `undoWindowMs > 0` (default 10 s, max 30 s):
 * - Marks `status = 'dismissed'`, clears `noticeUnread`, and records
 *   `pendingDismissAt` + `pendingDismissMeta` in SQLite (survives restarts).
 * - Sends nothing to channels or the agent during the window.
 * - While pending-dismissed, another dismiss or answer loses cleanly with
 *   `already_dismissed`.
 * - `undoDismissOperatorRequest` inside the window restores the prior state.
 * - `deadlineTimer` (and boot finalisation) finalise it when `pendingDismissAt`
 *   arrives and deliver the `dismissed` turn to `replyTo`.
 */
export async function dismissOperatorRequest(params: DismissParams): Promise<DismissResult> {
  const requestId = params.requestId.trim();
  if (!requestId) {
    return { ok: false, error: "missing_identifier" };
  }
  let undoWindowMs = DEFAULT_DISMISS_UNDO_WINDOW_MS;
  if (params.undoWindowMs !== undefined) {
    if (
      typeof params.undoWindowMs !== "number" ||
      !Number.isFinite(params.undoWindowMs) ||
      params.undoWindowMs < 0 ||
      params.undoWindowMs > MAX_DISMISS_UNDO_WINDOW_MS
    ) {
      return {
        ok: false,
        error: "invalid_undo_window",
        message: `undoWindowMs must be a number between 0 and ${MAX_DISMISS_UNDO_WINDOW_MS}.`,
      };
    }
    undoWindowMs = Math.floor(params.undoWindowMs);
  }
  const db = getDb();
  const row = db.prepare("SELECT * FROM operator_requests WHERE id = ?").get(...sqlParams(requestId)) as
    | Row
    | undefined;
  if (!row) {
    return { ok: false, error: "not_found" };
  }
  const existing = hydrateRow(db, row);
  if (existing.status === "pending" && !stillWaiting(existing)) {
    await timeoutPastDeadline();
    const expired = getOperatorRequest(existing.id) ?? {
      ...existing,
      status: "timed_out" as const,
    };
    return { ok: false, error: `already_${expired.status}`, request: expired };
  }
  const isUnreadInfoOrNotice = existing.unread === true;
  if (existing.status !== "pending" && !isUnreadInfoOrNotice) {
    return { ok: false, error: `already_${existing.status}`, request: existing };
  }

  const ownRefusal = ownEntryRefusal(existing, params.dismissedAsOperator === true);
  if (ownRefusal) {
    return { ...ownRefusal, request: existing };
  }

  const nowMs = Date.now();
  const dismissedAt = new Date(nowMs).toISOString();
  const reason = params.reason?.trim() || undefined;
  const pendingDismissAt = undoWindowMs > 0 ? new Date(nowMs + undoWindowMs).toISOString() : null;
  const wasHeld = Boolean(existing.heldUntil);
  const pendingDismissMeta: PendingDismissMeta | null =
    undoWindowMs > 0
      ? {
          via: params.via,
          ...(params.from ? { from: params.from } : {}),
          ...(reason ? { reason } : {}),
          ...(params.dismissedAsOperator === true ? { dismissedAsOperator: true as const } : {}),
          prevStatus: existing.status,
          // Dismissing a held entry clears its hold; if undone, restore it as a
          // normal visible unread entry with no notification (the operator has
          // just seen it).
          prevNoticeUnread: existing.unread || wasHeld ? 1 : 0,
          prevReadAt: wasHeld ? null : (existing.readAt ?? null),
          prevCancelReason: existing.cancelReason ?? null,
          prevUpdatedAt: existing.updatedAt,
        }
      : null;

  const written = db
    .prepare(
      `UPDATE operator_requests
       SET status = 'dismissed',
           dismissedAt = ?,
           dismissedVia = ?,
           dismissedFrom = ?,
           noticeUnread = 0,
           readAt = COALESCE(readAt, ?),
           cancelReason = COALESCE(?, cancelReason),
           updatedAt = ?,
           pendingDismissAt = ?,
           pendingDismissMeta = ?,
           heldUntil = NULL
       WHERE id = ? AND (status = 'pending' OR noticeUnread = 1) AND pendingDismissAt IS NULL`,
    )
    .run(
      ...sqlParams(
        dismissedAt,
        params.via,
        params.from ? JSON.stringify(params.from) : null,
        dismissedAt,
        reason ?? null,
        dismissedAt,
        pendingDismissAt,
        pendingDismissMeta ? JSON.stringify(pendingDismissMeta) : null,
        existing.id,
      ),
    ).changes;
  if (written === 0) {
    const current = getOperatorRequest(existing.id) ?? existing;
    return { ok: false, error: `already_${current.status}`, request: current };
  }
  recordNoticeCooldown(db, row, nowMs);

  forgetOperatorReplyTurn(existing.id);
  const updated: OperatorRequest = {
    ...existing,
    status: "dismissed",
    unread: undefined,
    readAt: existing.readAt ?? dismissedAt,
    dismissedAt,
    updatedAt: dismissedAt,
    dismissedVia: params.via,
    ...(params.from ? { dismissedFrom: params.from } : {}),
    ...(reason ? { cancelReason: reason } : {}),
    ...(pendingDismissAt ? { dismissUndoUntil: pendingDismissAt } : {}),
  };
  forgetOperatorReplyTurn(existing.id);
  announceQuestionChange(existing);
  if (pendingDismissAt) {
    deadlineTimer.arm();
  } else {
    await deliverFinalisedDismissal(updated, {
      via: params.via,
      from: params.from,
      reason,
      dismissedAsOperator: params.dismissedAsOperator,
    });
  }
  return { ok: true, request: updated };
}

/**
 * Undo a pending dismissal while its Undo window is still open. Restores the
 * entry to its previous waiting state (`pending`, or unread info entry) with
 * nothing ever sent to the agent.
 */
export async function undoDismissOperatorRequest(params: { requestId: string }): Promise<DismissResult> {
  const requestId = params.requestId.trim();
  if (!requestId) {
    return { ok: false, error: "missing_identifier" };
  }
  const db = getDb();
  const row = db.prepare("SELECT * FROM operator_requests WHERE id = ?").get(...sqlParams(requestId)) as
    | Row
    | undefined;
  if (!row) {
    return { ok: false, error: "not_found" };
  }
  const existing = hydrateRow(db, row);
  if (existing.status !== "dismissed" || !row.pendingDismissAt) {
    return {
      ok: false,
      error: "not_undoable",
      message: "This entry does not have an active dismissal Undo window.",
      request: existing,
    };
  }
  const nowIso = new Date().toISOString();
  if (row.pendingDismissAt <= nowIso) {
    await finalizeDuePendingDismissals();
    return {
      ok: false,
      error: "undo_window_expired",
      message: "The Undo window for this dismissal has already closed.",
      request: getOperatorRequest(existing.id) ?? existing,
    };
  }
  const meta = parsePendingDismissMeta(row.pendingDismissMeta);
  const prevStatus: OperatorRequestStatus = meta?.prevStatus ?? "pending";
  const prevNoticeUnread = meta?.prevNoticeUnread ?? 0;
  const prevReadAt = meta?.prevReadAt ?? null;
  const prevCancelReason = meta?.prevCancelReason ?? null;
  const prevUpdatedAt = meta?.prevUpdatedAt ?? existing.createdAt;

  const restored = db
    .prepare(
      `UPDATE operator_requests
       SET status = ?,
           noticeUnread = ?,
           readAt = ?,
           cancelReason = ?,
           updatedAt = ?,
           dismissedAt = NULL,
           dismissedVia = NULL,
           dismissedFrom = NULL,
           pendingDismissAt = NULL,
           pendingDismissMeta = NULL
       WHERE id = ? AND status = 'dismissed' AND pendingDismissAt IS NOT NULL AND pendingDismissAt > ?`,
    )
    .run(
      ...sqlParams(prevStatus, prevNoticeUnread, prevReadAt, prevCancelReason, prevUpdatedAt, existing.id, nowIso),
    ).changes;
  if (restored === 0) {
    await finalizeDuePendingDismissals();
    return {
      ok: false,
      error: "undo_window_expired",
      message: "The Undo window for this dismissal has already closed.",
      request: getOperatorRequest(existing.id) ?? existing,
    };
  }
  const current = getOperatorRequest(existing.id);
  if (current) {
    if (current.replyTurnAt && !current.agentRepliedAt) {
      const target = operatorRequestReplyTarget(current);
      if (target) {
        noteOperatorReplyTurnStarted({
          requestId: current.id,
          sessionKey: target,
          runId: current.replyTurnRunId,
        });
      }
    }
    announceQuestionChange(current);
  }
  deadlineTimer.arm();
  return { ok: true, ...(current ? { request: current } : {}) };
}

/**
 * Finalise every pending dismissal whose Undo deadline has passed.
 * Claims each row atomically (`pendingDismissAt = NULL`) before delivering the
 * `dismissed` turn to `replyTo`, so restarts or overlapping ticks never double-send.
 * Called by `deadlineTimer`, at gateway boot, and by the maintenance sweep backstop.
 */
export async function finalizeDuePendingDismissals(nowIso: string = new Date().toISOString()): Promise<{
  finalized: number;
}> {
  const db = getDb();
  const rows = db.prepare(PENDING_DISMISS_DUE_ROWS_SQL).all(...sqlParams(nowIso)) as Row[];
  let finalized = 0;
  for (const row of rows) {
    const claimed = db
      .prepare(
        `UPDATE operator_requests
         SET pendingDismissAt = NULL, pendingDismissMeta = NULL
         WHERE id = ? AND status = 'dismissed' AND pendingDismissAt IS NOT NULL AND pendingDismissAt <= ?`,
      )
      .run(...sqlParams(row.id, nowIso)).changes;
    if (claimed === 0) {
      continue;
    }
    finalized += 1;
    const meta = parsePendingDismissMeta(row.pendingDismissMeta);
    const request: OperatorRequest = {
      ...hydrateRow(db, row),
      dismissUndoUntil: undefined,
    };
    await deliverFinalisedDismissal(request, {
      via: meta?.via ?? request.dismissedVia ?? "in-app",
      from: meta?.from ?? request.dismissedFrom,
      reason: meta?.reason ?? request.cancelReason,
      dismissedAsOperator: meta?.dismissedAsOperator,
    });
  }
  if (finalized > 0) {
    deadlineTimer.arm();
  }
  return { finalized };
}

// ---------------------------------------------------------------------------
// replyToOperatorRequest & getOperatorInboxThread (in-entry conversation)
// ---------------------------------------------------------------------------

const MAX_REPLY_MESSAGE_CHARS = 4_000;
const MAX_REPLY_ATTACHMENTS = 10;
const MAX_REPLY_ATTACHMENT_PATH_CHARS = 512;

export type ReplyToRequestParams = {
  requestId: string;
  message?: string;
  attachments?: OperatorReplyAttachmentRef[];
  via: string;
  from?: OperatorAnswerSender;
  idempotencyKey?: string;
  /** True only for operator chat UI or owner-minted Arc app connections (`isOperatorChatConnection`). */
  repliedAsOperator?: true;
};

export type ReplyToRequestResult = {
  ok: boolean;
  error?: string;
  message?: string;
  requestId?: string;
  runId?: string;
  userMessageId?: string;
  sessionKey?: string;
  replyTurnAt?: string;
  request?: OperatorRequest;
};

/** Validate optional workspace attachment refs on `operator.replyToRequest`. */
export function validateReplyAttachments(
  raw: unknown,
): { ok: true; attachments?: OperatorReplyAttachmentRef[] } | { ok: false; error: string; message: string } {
  if (raw === undefined) {
    return { ok: true };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: "invalid_attachments", message: "attachments must be an array of workspace file refs." };
  }
  if (raw.length > MAX_REPLY_ATTACHMENTS) {
    return {
      ok: false,
      error: "too_many_attachments",
      message: `attachments accepts at most ${MAX_REPLY_ATTACHMENTS} files per reply.`,
    };
  }
  const out: OperatorReplyAttachmentRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: "invalid_attachments", message: "each attachment must be an object." };
    }
    const obj = item as Record<string, unknown>;
    const workspaceId = typeof obj.workspaceId === "string" ? obj.workspaceId.trim() : "";
    const filePath = typeof obj.path === "string" ? obj.path.trim() : "";
    const fileName = typeof obj.fileName === "string" ? obj.fileName.trim() : "";
    const mimeType = typeof obj.mimeType === "string" ? obj.mimeType.trim() : "";
    const size = typeof obj.size === "number" && Number.isFinite(obj.size) && obj.size >= 0 ? obj.size : -1;
    if (
      !workspaceId ||
      workspaceId.length > 128 ||
      workspaceId.includes("\0") ||
      /[\s\\/]/.test(workspaceId) ||
      !filePath ||
      filePath.length > MAX_REPLY_ATTACHMENT_PATH_CHARS ||
      filePath.startsWith("/") ||
      filePath.includes("\\") ||
      filePath.includes("\0") ||
      filePath.split("/").some((seg) => !seg || seg === "." || seg === "..") ||
      !fileName ||
      fileName.length > 255 ||
      fileName.includes("\0") ||
      /[\r\n]/.test(fileName) ||
      !mimeType ||
      mimeType.length > 128 ||
      size < 0
    ) {
      return {
        ok: false,
        error: "invalid_attachments",
        message:
          "each attachment requires valid workspaceId, relative path, fileName, mimeType, and non-negative size.",
      };
    }
    const origin = obj.origin === "voice-recorder" ? ("voice-recorder" as const) : undefined;
    out.push({
      workspaceId,
      path: filePath,
      fileName,
      mimeType,
      size,
      ...(origin ? { origin } : {}),
    });
  }
  return { ok: true, ...(out.length > 0 ? { attachments: out } : {}) };
}

/**
 * Deliver an operator reply written in an entry's reply field to the entry's
 * agent session without settling the entry:
 * - Always queues a follow-up turn (`steerMode: "defer"`), never a steer.
 * - Carries the entry (id, title, ask, options, deadline) and bounded recent
 *   thread messages, plus any workspace attachments.
 * - Same agent only: if the original session has ended, moves to another live
 *   session of that exact agent in the entry's project and asker's tree, or
 *   starts a fresh session of that same agent and records it as `replyTo`
 *   BEFORE delivering.
 * - Flow entries with an explicitly declared `ownerAgentId` start a fresh
 *   session of that owner agent on the first typed reply; flows without one,
 *   jobs, cron, webhooks, Arc notices and harness rows are refused (`no_chat`).
 */
export async function replyToOperatorRequest(params: ReplyToRequestParams): Promise<ReplyToRequestResult> {
  const requestId = params.requestId.trim();
  if (!requestId) {
    return { ok: false, error: "missing_identifier", message: "requestId is required." };
  }
  const text = (params.message ?? "").trim();
  const attachmentsCheck = validateReplyAttachments(params.attachments);
  if (!attachmentsCheck.ok) {
    return { ok: false, error: attachmentsCheck.error, message: attachmentsCheck.message };
  }
  const attachments = attachmentsCheck.attachments;
  if (!text && (!attachments || attachments.length === 0)) {
    return { ok: false, error: "missing_message", message: "message or attachments is required." };
  }
  if (text.length > MAX_REPLY_MESSAGE_CHARS) {
    return {
      ok: false,
      error: "message_too_long",
      message: `message must be at most ${MAX_REPLY_MESSAGE_CHARS} characters.`,
    };
  }

  const db = getDb();
  const row = db.prepare("SELECT * FROM operator_requests WHERE id = ?").get(...sqlParams(requestId)) as
    | Row
    | undefined;
  if (!row) {
    return { ok: false, error: "not_found" };
  }
  const existing = hydrateRow(db, row);
  if (existing.status === "pending" && !stillWaiting(existing)) {
    await timeoutPastDeadline();
    const expired = getOperatorRequest(existing.id) ?? { ...existing, status: "timed_out" as const };
    return { ok: false, error: `already_${expired.status}`, request: expired };
  }
  const isUnreadInfoOrNotice = existing.unread === true;
  if (existing.status !== "pending" && !isUnreadInfoOrNotice) {
    return { ok: false, error: `already_${existing.status}`, request: existing };
  }

  const ownerAgentId = operatorRequestAgentId(existing);
  if (!ownerAgentId) {
    return {
      ok: false,
      error: "no_chat",
      message: "This entry has no agent session to reply to.",
      request: existing,
    };
  }

  const preferredSessionKey = operatorRequestSameAgentReplyTarget(existing);
  const askingSessionKey = operatorRequestSourceChat(existing.source);
  const projectId = deriveRequestProjectId(existing.source, existing.action);
  const preferFresh = existing.source.kind === "flow" && !existing.replyTo?.trim();

  const resolved = await resolveInboxReplySession({
    agentId: ownerAgentId,
    ...(preferredSessionKey ? { preferredSessionKey } : {}),
    ...(askingSessionKey ? { askingSessionKey } : {}),
    ...(projectId ? { projectId } : {}),
    label: `Inbox: ${existing.question.slice(0, 60)}`,
    ...(preferFresh ? { preferFresh: true } : {}),
    operatorText: text,
    ...(attachments ? { attachments } : {}),
  });
  if (!resolved.ok) {
    return {
      ok: false,
      error: resolved.error,
      message: resolved.message,
      request: existing,
    };
  }

  // Record the new session as `replyTo` BEFORE delivering so outcomes and any
  // concurrent reads immediately see the target session, and so an entry settled
  // in the meantime stops before queueing. If delivery refuses on a reused
  // session (no fresh chat created), `replyTo` is rolled back below.
  let entryForDelivery = existing;
  let updatedReplyTo = false;
  if (resolved.changed || existing.replyTo?.trim() !== resolved.sessionKey) {
    const updatedTarget = db
      .prepare(
        `UPDATE operator_requests
         SET replyTo = ?
         WHERE id = ? AND (status = 'pending' OR noticeUnread = 1) AND pendingDismissAt IS NULL`,
      )
      .run(...sqlParams(resolved.sessionKey, existing.id)).changes;
    if (updatedTarget === 0) {
      const current = getOperatorRequest(existing.id) ?? existing;
      return { ok: false, error: `already_${current.status}`, request: current };
    }
    updatedReplyTo = true;
    entryForDelivery = { ...existing, replyTo: resolved.sessionKey };
  }

  // Collect bounded recent thread lines so a busy, compacted, or fresh session
  // always receives the entry and recent conversation in its queued turn.
  // The queue reads them again just before the turn runs (gateway/inbox-reply-thread-refresh.ts).
  const recentThreadLines = await readRecentInboxThreadLines(entryForDelivery.thread ?? []);

  const replyTurnAt = new Date().toISOString();
  const delivered = await deliverInboxReplyTurn({
    request: entryForDelivery,
    targetSessionKey: resolved.sessionKey,
    text,
    ...(attachments ? { attachments } : {}),
    ...(recentThreadLines.length > 0 ? { recentThreadLines } : {}),
    via: params.via,
    from: params.from,
    ...(params.idempotencyKey?.trim() ? { idempotencyKey: params.idempotencyKey.trim() } : {}),
    ...(params.repliedAsOperator === true ? { repliedAsOperator: true as const } : {}),
    explicitOutsideOrigin: true,
    ...(resolved.createdFresh ? { seededFreshSession: true } : {}),
  });
  if (delivered.refusal) {
    if (updatedReplyTo && !resolved.createdFresh) {
      db.prepare(
        `UPDATE operator_requests
         SET replyTo = ?
         WHERE id = ? AND replyTo = ? AND replyTurnAt IS ?`,
      ).run(...sqlParams(existing.replyTo ?? null, existing.id, resolved.sessionKey, existing.replyTurnAt ?? null));
    }
    return { ok: false, error: delivered.refusalError ?? "attachment_refused", message: delivered.refusal };
  }
  if (!delivered.delivered || !delivered.userMessageId) {
    return {
      ok: false,
      error: "reply_delivery_failed",
      message: "Could not deliver reply to the entry's agent session.",
    };
  }

  // Only a reply's first delivery adds its thread pointer. A repeat of the same message (the same idempotency key)
  // leaves the thread exactly as it was: the earlier pointer keeps its time and its place. Its time is the reader's
  // lower bound for finding the operator's row, so a pointer re-stamped with the repeat's time would read as empty,
  // and the exchange would drop out of the entry and of the next reply's "Recent inbox thread".
  // A delivered reply may have no run id (a repeat whose turn has already run has no dispatch left to read): it records
  // none, since no run would ever match a made-up one, and a new pointer names its rows by the message id instead.
  const existingThread = entryForDelivery.thread ?? [];
  const isRepeat = existingThread.some((p) => p.userMessageId === delivered.userMessageId);
  const pointer: InboxThreadPointer = {
    sessionKey: resolved.sessionKey,
    sessionId: delivered.sessionId || resolved.sessionId,
    runId: delivered.runId || delivered.userMessageId,
    userMessageId: delivered.userMessageId,
    at: replyTurnAt,
  };
  const nextThread = isRepeat ? existingThread : [...existingThread, pointer].slice(-MAX_INBOX_THREAD_POINTERS);

  const written = db
    .prepare(
      `UPDATE operator_requests
       SET replyTurnAt = ?, replyTurnRunId = ?, agentRepliedAt = NULL, replyRefusedAt = NULL, thread = ?
       WHERE id = ? AND (status = 'pending' OR noticeUnread = 1) AND pendingDismissAt IS NULL`,
    )
    .run(...sqlParams(replyTurnAt, delivered.runId, JSON.stringify(nextThread), existing.id)).changes;
  if (written === 0) {
    const current = getOperatorRequest(existing.id) ?? entryForDelivery;
    return { ok: false, error: `already_${current.status}`, request: current };
  }

  noteOperatorReplyTurnStarted({
    requestId: existing.id,
    sessionKey: resolved.sessionKey,
    ...(delivered.runId ? { runId: delivered.runId } : {}),
  });
  const updated: OperatorRequest = {
    ...entryForDelivery,
    replyTurnAt,
    replyTurnRunId: delivered.runId,
    agentRepliedAt: undefined,
    replyRefusedAt: undefined,
    thread: nextThread,
  };
  announceQuestionChange(updated);
  return {
    ok: true,
    requestId: existing.id,
    runId: delivered.runId,
    userMessageId: delivered.userMessageId,
    sessionKey: resolved.sessionKey,
    replyTurnAt,
    request: updated,
  };
}

/**
 * Read-only thread view for `operator.inboxThread({ id })`.
 * Never creates a session. Returns the entry's opening chat-message body,
 * only the messages pointed to by `entry.thread` (operator replies + each run's
 * filtered assistant output, no non-card tool steps), `conversationState`, and
 * read-only `replyTarget` (`{ agentId, agentName, live }`, absent when buttons-only).
 */
export async function getOperatorInboxThread(
  requestId: string,
): Promise<{ ok: true; request: OperatorRequest; thread: OperatorInboxThreadResult } | { ok: false; error: string }> {
  const id = requestId.trim();
  if (!id) {
    return { ok: false, error: "missing_identifier" };
  }
  const loaded = getOperatorRequest(id);
  if (!loaded) {
    return { ok: false, error: "not_found" };
  }
  let request: OperatorRequest = loaded;
  const messages: InboxThreadMessage[] = [];
  for (const pointer of request.thread ?? []) {
    const turnMessages = await readInboxThreadTurn(pointer);
    for (const { audioTranscript: _audioTranscript, ...personMessage } of turnMessages) {
      messages.push(personMessage);
    }
  }
  const heldReplies = listHeldInboxRepliesForRequest(request.id);
  const hasHeldReply = heldReplies.some((entry) => entry.state === "held");
  const hasWaitingReply = !hasHeldReply && heldReplies.some((entry) => entry.state === "waiting");
  const m = messages.find((x) => x.runId && x.runId === request.replyTurnRunId && x.role === "agent");
  const catchUp = Boolean(m?.system && !hasHeldReply && !hasWaitingReply && request.status === "pending");
  if (catchUp && !request.agentRepliedAt && !request.replyRefusedAt) {
    const at = m!.at >= (request.replyTurnAt ?? "") ? m!.at : request.replyTurnAt!;
    const sql = `UPDATE operator_requests SET replyRefusedAt=?
      WHERE id=? AND replyTurnRunId=? AND status='pending' AND agentRepliedAt IS NULL AND replyRefusedAt IS NULL`;
    if (
      Number(
        getDb()
          .prepare(sql)
          .run(...sqlParams(at, id, m!.runId)).changes,
      ) > 0
    ) {
      request = getOperatorRequest(id) ?? request;
      announceQuestionChange(request);
    }
  }
  const conversationState = computeOperatorConversationState(request, Date.now(), {
    hasHeldReply,
    hasWaitingReply,
  });
  const replyTarget = inspectInboxReplyTarget(request);
  const thread: OperatorInboxThreadResult = {
    id: request.id,
    revision: request.revision,
    unread: request.unread === true,
    body: normalizeInboxBodyForWire(request.body),
    messages,
    ...(conversationState ? { conversationState } : {}),
    ...(heldReplies.length > 0 ? { heldReplies } : {}),
    ...(replyTarget ? { replyTarget } : {}),
  };
  return { ok: true, request, thread };
}

export type RetryHeldReplyResult =
  | {
      ok: true;
      requestId: string;
      deliveryId: string;
      idempotencyKey: string;
      runId: string;
      request: OperatorRequest;
    }
  | { ok: false; error: string; message?: string; request?: OperatorRequest };

/**
 * Retry a held Inbox reply/answer (with a fresh `runDispatchId`) or pull
 * forward a waiting outage/cooldown row ("Run now").
 */
export async function retryHeldOperatorReply(params: {
  requestId: string;
  idempotencyKey?: string;
  deliveryId?: string;
}): Promise<RetryHeldReplyResult> {
  const requestId = params.requestId.trim();
  if (!requestId) {
    return { ok: false, error: "missing_identifier", message: "requestId is required." };
  }
  const existing = getOperatorRequest(requestId);
  if (!existing || existing.heldUntil) {
    return { ok: false, error: "not_found" };
  }
  const res = await retryHeldInboxReplyViaBridge({
    requestId: existing.id,
    ...(params.idempotencyKey?.trim() ? { idempotencyKey: params.idempotencyKey.trim() } : {}),
    ...(params.deliveryId?.trim() ? { deliveryId: params.deliveryId.trim() } : {}),
  });
  if (!res.retried) {
    return {
      ok: false,
      error: "not_held",
      message: "No held or waiting reply was found for this entry.",
      request: existing,
    };
  }
  let updated = existing;
  if (res.kind === "reply") {
    const db = getDb();
    const replyTurnAt = new Date().toISOString();
    const existingThread = existing.thread ?? [];
    let matchedPointer = false;
    const nextThread = existingThread.map((pointer) => {
      if (pointer.userMessageId === res.idempotencyKey) {
        matchedPointer = true;
        return { ...pointer, runId: res.runDispatchId, at: replyTurnAt };
      }
      return pointer;
    });
    if (!matchedPointer) {
      nextThread.push({
        sessionKey: res.sessionKey,
        sessionId: "",
        runId: res.runDispatchId,
        userMessageId: res.idempotencyKey,
        at: replyTurnAt,
      });
    }
    const boundedThread = nextThread.slice(-MAX_INBOX_THREAD_POINTERS);
    db.prepare(
      `UPDATE operator_requests
       SET replyTurnAt = ?, replyTurnRunId = ?, agentRepliedAt = NULL, replyRefusedAt = NULL, thread = ?
       WHERE id = ?`,
    ).run(...sqlParams(replyTurnAt, res.runDispatchId, JSON.stringify(boundedThread), existing.id));
    noteOperatorReplyTurnStarted({
      requestId: existing.id,
      sessionKey: res.sessionKey,
      runId: res.runDispatchId,
    });
    updated = getOperatorRequest(existing.id) ?? {
      ...existing,
      replyTurnAt,
      replyTurnRunId: res.runDispatchId,
      agentRepliedAt: undefined,
      thread: boundedThread,
    };
  }
  announceQuestionChange(updated);
  return {
    ok: true,
    requestId: existing.id,
    deliveryId: res.deliveryId,
    idempotencyKey: res.idempotencyKey,
    runId: res.runDispatchId,
    request: updated,
  };
}

export type DiscardHeldReplyResult =
  | {
      ok: true;
      requestId: string;
      deliveryId: string;
      idempotencyKey: string;
      request: OperatorRequest;
    }
  | { ok: false; error: string; message?: string; request?: OperatorRequest };

/**
 * Discard a held or waiting Inbox reply/answer via `sessionInputService.cancel`,
 * remove its undelivered thread pointer, and clear unread on an answered entry
 * when no more held rows remain.
 */
export async function discardHeldOperatorReply(params: {
  requestId: string;
  idempotencyKey?: string;
  deliveryId?: string;
}): Promise<DiscardHeldReplyResult> {
  const requestId = params.requestId.trim();
  if (!requestId) {
    return { ok: false, error: "missing_identifier", message: "requestId is required." };
  }
  const existing = getOperatorRequest(requestId);
  if (!existing || existing.heldUntil) {
    return { ok: false, error: "not_found" };
  }
  const res = await discardHeldInboxReplyViaBridge({
    requestId: existing.id,
    ...(params.idempotencyKey?.trim() ? { idempotencyKey: params.idempotencyKey.trim() } : {}),
    ...(params.deliveryId?.trim() ? { deliveryId: params.deliveryId.trim() } : {}),
  });
  if (!res.discarded) {
    return {
      ok: false,
      error: "not_held",
      message: "No held or waiting reply was found for this entry.",
      request: existing,
    };
  }
  const db = getDb();
  if (res.kind === "reply") {
    const existingThread = existing.thread ?? [];
    const removed = existingThread.find((pointer) => pointer.userMessageId === res.idempotencyKey);
    const nextThread = existingThread.filter((pointer) => pointer.userMessageId !== res.idempotencyKey);
    const clearsOpenTurn =
      nextThread.length === 0 || (removed !== undefined && existing.replyTurnRunId === removed.runId);
    if (clearsOpenTurn) {
      forgetOperatorReplyTurn(existing.id);
      db.prepare(
        `UPDATE operator_requests
         SET replyTurnAt = NULL, replyTurnRunId = NULL, replyRefusedAt = NULL, thread = ?
         WHERE id = ?`,
      ).run(...sqlParams(nextThread.length > 0 ? JSON.stringify(nextThread) : null, existing.id));
    } else if (nextThread.length !== existingThread.length) {
      db.prepare(`UPDATE operator_requests SET thread = ? WHERE id = ?`).run(
        ...sqlParams(nextThread.length > 0 ? JSON.stringify(nextThread) : null, existing.id),
      );
    }
  } else if (res.kind === "answer" && existing.status === "answered" && !res.hasMoreHeld) {
    db.prepare(`UPDATE operator_requests SET noticeUnread = 0 WHERE id = ? AND status = 'answered'`).run(
      ...sqlParams(existing.id),
    );
  }
  const updated = getOperatorRequest(existing.id) ?? existing;
  announceQuestionChange(updated);
  return {
    ok: true,
    requestId: existing.id,
    deliveryId: res.deliveryId,
    idempotencyKey: res.idempotencyKey,
    request: updated,
  };
}

/**
 * Called when `ui_update` updates a card in `ui_instances`: marks any open
 * inbox entry referencing that `uiId` with `updatedMark = 1` WITHOUT bumping
 * `updatedAt` (no re-sort), and notifies open inbox views.
 */
export function noteOperatorBodyCardUpdated(uiId: string): string[] {
  return markOperatorEntriesUpdatedForCard(uiId, (requestId) => {
    const req = getOperatorRequest(requestId);
    if (req) {
      announceQuestionChange(req);
    }
  });
}

// ---------------------------------------------------------------------------
// closeOperatorRequest (agent closes its own entry with an outcome line)
// ---------------------------------------------------------------------------

export type CloseParams = {
  requestId: string;
  outcome: string;
  via?: string;
  from?: OperatorAnswerSender;
  closedBySessionKey?: string;
};

export type CloseResult = {
  ok: boolean;
  error?: string;
  request?: OperatorRequest;
};

/**
 * Close an inbox entry with an outcome line (called by the `questions` tool's
 * `close` action). Works on a pending entry or an unread info entry. Delivers
 * a `closed` `operator-request` turn to `replyTo` unless the closing session
 * IS `replyTo` (no self-echo).
 */
export async function closeOperatorRequest(params: CloseParams): Promise<CloseResult> {
  const requestId = params.requestId.trim();
  if (!requestId) {
    return { ok: false, error: "missing_identifier" };
  }
  const outcome = params.outcome.trim();
  if (!outcome) {
    return { ok: false, error: "missing_outcome" };
  }
  if (outcome.length > MAX_INBOX_OUTCOME_LENGTH) {
    return { ok: false, error: "outcome_too_long" };
  }

  const db = getDb();
  const row = db.prepare("SELECT * FROM operator_requests WHERE id = ?").get(...sqlParams(requestId)) as
    | Row
    | undefined;
  if (!row) {
    return { ok: false, error: "not_found" };
  }
  const existing = hydrateRow(db, row);
  if (existing.status === "pending" && !stillWaiting(existing)) {
    await timeoutPastDeadline();
    const expired = getOperatorRequest(existing.id) ?? {
      ...existing,
      status: "timed_out" as const,
    };
    return { ok: false, error: `already_${expired.status}`, request: expired };
  }
  const isUnreadInfoOrNotice = existing.unread === true;
  if (existing.status !== "pending" && !isUnreadInfoOrNotice) {
    return { ok: false, error: `already_${existing.status}`, request: existing };
  }

  // Only the asking chat's agent closes an entry, and one of Arc's own has no such chat.
  const ownRefusal = ownEntryRefusal(existing, false);
  if (ownRefusal) {
    return { ok: false, error: ownRefusal.error, request: existing };
  }

  const closedAt = new Date().toISOString();
  const written = db
    .prepare(
      `UPDATE operator_requests
       SET status = 'closed',
           closedAt = ?,
           outcome = ?,
           noticeUnread = 0,
           readAt = COALESCE(readAt, ?),
           updatedAt = ?,
           heldUntil = NULL
       WHERE id = ? AND (status = 'pending' OR noticeUnread = 1) AND pendingDismissAt IS NULL`,
    )
    .run(...sqlParams(closedAt, outcome, closedAt, closedAt, existing.id)).changes;
  if (written === 0) {
    const current = getOperatorRequest(existing.id) ?? existing;
    return { ok: false, error: `already_${current.status}`, request: current };
  }

  forgetOperatorReplyTurn(existing.id);
  const updated: OperatorRequest = {
    ...existing,
    status: "closed",
    unread: undefined,
    readAt: existing.readAt ?? closedAt,
    closedAt,
    updatedAt: closedAt,
    outcome,
  };
  announceQuestionChange(existing);
  await settleHeldInboxRepliesForEntry({ requestId: updated.id, includeAnswers: true });
  await runCancelAdapters(updated, "cancelled");
  settleDeliveredMessages(updated, "expired");
  await tellChatOperatorRequestClosed({
    request: updated,
    outcome,
    via: params.via ?? "chat",
    from: params.from,
    closedBySessionKey: params.closedBySessionKey,
  });
  return { ok: true, request: updated };
}

/**
 * Revise a still-pending entry in place (used by both `questions` `update` and
 * `replace`), keeping the same entry id:
 * - Snapshots the prior wording, options, tagline, body, priority and deadline
 *   into `revisions` (JSON, newest first, capped at `MAX_INBOX_ENTRY_REVISIONS`).
 * - Increments `revision`, bumps `updatedAt` when the ask itself changes,
 *   sets `updatedMark = 1`, and clears `explainRequestedAt`.
 * - Edits delivered channel copies where the channel `canUpdate`, leaving
 *   non-editable copies untouched.
 * - Refused for anything no longer pending.
 */
export function updateOperatorQuestionText(params: {
  requestId: string;
  question?: string;
  context?: string | null;
  options?: string[] | null;
  /** Matched against the options it is filed with: the new ones when they change too. */
  recommendation?: string | null;
  tagline?: string | null;
  body?: InboxEntryBody | null;
  priority?: InboxEntryPriority | null;
  replyTo?: string | null;
  people?: string[] | null;
  optionEffects?: Record<string, string> | null;
  optionMeta?: Record<string, OperatorOptionMeta> | null;
  optionFromCard?: Record<string, InboxOptionFromCard> | null;
  /** Optional updated notification urgency (`replace` or `update`). */
  urgency?: Urgency;
  /** Optional updated Urgent reason (`null` clears). */
  reason?: string | null;
  /** Optional updated deadline ISO timestamp (`null` clears). */
  deadline?: string | null;
  /** Optional replacement free-form tags (fixed system tags are preserved). */
  tags?: readonly string[];
  /**
   * Opt-in: also update an information entry the operator has not read yet
   * (closed at once, `noticeUnread = 1`). Off by default, so every other
   * caller still gets `already_<status>` for anything not pending.
   */
  allowUnreadInfo?: boolean;
}): { ok: boolean; error?: string; message?: string; revision?: number; request?: OperatorRequest } {
  const db = getDb();
  const row = db.prepare("SELECT * FROM operator_requests WHERE id = ?").get(...sqlParams(params.requestId)) as
    | Row
    | undefined;
  if (!row) {
    return { ok: false, error: "not_found" };
  }
  const unreadInfo =
    params.allowUnreadInfo === true &&
    row.status !== "pending" &&
    row.noticeUnread === 1 &&
    row.expectsReply === 0 &&
    row.pendingDismissAt == null;
  if (row.status !== "pending" && !unreadInfo) {
    return { ok: false, error: `already_${row.status}` };
  }
  const existing = hydrateRow(db, row);
  const sets: string[] = [];
  const values: unknown[] = [];
  if (params.question !== undefined) {
    sets.push("question = ?");
    values.push(filedText(params.question));
  }
  if (params.context !== undefined) {
    sets.push("context = ?");
    values.push(filedText(params.context));
  }
  const nextOptionsForStorage =
    params.options !== undefined
      ? params.options && params.options.length > 0
        ? params.options
        : undefined
      : existing.options;
  const nextOptionMetaForStorage = (() => {
    if (params.optionMeta === null) {
      return undefined;
    }
    const candidate = params.optionMeta !== undefined ? params.optionMeta : existing.optionMeta;
    if (!candidate || !nextOptionsForStorage || nextOptionsForStorage.length === 0) {
      return undefined;
    }
    const filtered: Record<string, OperatorOptionMeta> = {};
    for (const label of nextOptionsForStorage) {
      const meta = candidate[label];
      if (meta && (meta.icon || meta.colour)) {
        filtered[label] = meta;
      }
    }
    return Object.keys(filtered).length > 0 ? filtered : undefined;
  })();
  if (params.options !== undefined || params.optionMeta !== undefined) {
    sets.push("options = ?");
    values.push(serializeStoredOperatorOptions(nextOptionsForStorage, nextOptionMetaForStorage));
  }
  if (params.recommendation !== undefined) {
    const options = params.options === undefined ? existing.options : (params.options ?? undefined);
    sets.push("recommendation = ?");
    values.push(normaliseOperatorRecommendation(filedText(params.recommendation ?? undefined), options) ?? null);
  }
  if (params.urgency !== undefined) {
    sets.push("urgency = ?");
    values.push(params.urgency);
  }
  if (params.reason !== undefined) {
    sets.push("reason = ?");
    values.push(params.reason ? filedText(params.reason) : null);
  }
  if (params.deadline !== undefined) {
    sets.push("deadline = ?");
    values.push(params.deadline);
  }
  // Validate any supplied entry fields through the single canonical validator.
  const toValidate: Record<string, unknown> = {};
  for (const spec of INBOX_ENTRY_FIELD_SPECS) {
    const raw = params[spec.key];
    if (raw !== undefined && raw !== null) {
      toValidate[spec.key] = raw;
    }
  }
  let validatedFields: InboxEntryFields | undefined;
  if (Object.keys(toValidate).length > 0) {
    const check = validateInboxEntryFields(toValidate);
    if (!check.ok) {
      return { ok: false, error: check.error, message: check.message };
    }
    validatedFields = check.value;
    const serialized = serializeInboxEntryColumns(check.value);
    for (const spec of INBOX_ENTRY_FIELD_SPECS) {
      if (params[spec.key] !== undefined && params[spec.key] !== null) {
        sets.push(`${spec.column} = ?`);
        values.push(serialized[spec.key]);
      }
    }
  }
  for (const spec of INBOX_ENTRY_FIELD_SPECS) {
    if (params[spec.key] === null) {
      sets.push(`${spec.column} = NULL`);
    }
  }
  let nextTags: string[] | undefined;
  if (params.tags !== undefined) {
    const recipient = resolveAskRecipient({
      recipientContactId: existing.recipientContactId,
      recipientDisplayName: existing.recipientDisplayName,
    });
    const notificationKind =
      extractNotificationKindFromTags(existing.tags) ??
      deriveRequestNotificationKind({ expectReply: existing.expectReply, action: existing.action });
    nextTags = buildNotificationTags({
      sourceKind: existing.source.kind,
      kind: notificationKind,
      recipientRole: recipient.isPrimaryOperator ? "operator" : "other",
      ...(recipient.recipientContactId ? { recipientContactId: recipient.recipientContactId } : {}),
      channels: existing.channels,
      flowName: deriveRequestFlowName(existing.source, undefined, existing.tags),
      projectId: deriveRequestProjectId(existing.source, existing.action),
      installationWide: isInstallationWideSource(existing.source),
      customTags: params.tags,
    });
    sets.push("tags = ?");
    values.push(JSON.stringify(nextTags));
  }
  if (sets.length === 0) {
    return { ok: true, revision: existing.revision, request: existing };
  }

  // An edit shows as an edit (never a silent rewrite). A change to the
  // ask or to its body bumps `updatedAt`, which the list orders and dates by; a
  // change to the ask also makes the entry unread again, and a body edit leaves
  // unread alone (plans/unified-inbox step 2c: a facts-only update is quiet). A
  // tags-only update sets the "updated" mark without moving the entry, and an
  // update that changes nothing is a no-op.
  const nextQuestion = params.question !== undefined ? filedText(params.question) : existing.question;
  const nextContext = params.context !== undefined ? (filedText(params.context) ?? undefined) : existing.context;
  const nextOptions =
    params.options !== undefined
      ? params.options && params.options.length > 0
        ? params.options
        : undefined
      : existing.options;
  const nextRecommendation =
    params.recommendation !== undefined
      ? (normaliseOperatorRecommendation(filedText(params.recommendation ?? undefined), nextOptions) ?? undefined)
      : existing.recommendation;
  const nextUrgency = params.urgency !== undefined ? params.urgency : existing.urgency;
  const nextReason =
    params.reason !== undefined ? (params.reason ? filedText(params.reason) : undefined) : existing.reason;
  const nextDeadline = params.deadline !== undefined ? (params.deadline ?? undefined) : existing.deadline;
  const nextTagline =
    params.tagline === null ? undefined : params.tagline !== undefined ? validatedFields?.tagline : existing.tagline;
  const nextPriority =
    params.priority === null
      ? undefined
      : params.priority !== undefined
        ? validatedFields?.priority
        : existing.priority;
  const nextOptionEffects =
    params.optionEffects === null
      ? undefined
      : params.optionEffects !== undefined
        ? validatedFields?.optionEffects
        : existing.optionEffects;
  const nextOptionMeta = nextOptionMetaForStorage;
  const nextOptionFromCard =
    params.optionFromCard === null
      ? undefined
      : params.optionFromCard !== undefined
        ? validatedFields?.optionFromCard
        : existing.optionFromCard;
  const nextBody = params.body === null ? undefined : params.body !== undefined ? validatedFields?.body : existing.body;

  const askChanged =
    nextQuestion !== existing.question ||
    nextContext !== existing.context ||
    nextTagline !== existing.tagline ||
    nextRecommendation !== existing.recommendation ||
    nextPriority !== existing.priority ||
    nextUrgency !== existing.urgency ||
    nextReason !== existing.reason ||
    nextDeadline !== existing.deadline ||
    JSON.stringify(nextOptions ?? null) !== JSON.stringify(existing.options ?? null) ||
    JSON.stringify(nextOptionEffects ?? null) !== JSON.stringify(existing.optionEffects ?? null) ||
    JSON.stringify(nextOptionMeta ?? null) !== JSON.stringify(existing.optionMeta ?? null) ||
    JSON.stringify(nextOptionFromCard ?? null) !== JSON.stringify(existing.optionFromCard ?? null);
  const bodyChanged = JSON.stringify(nextBody ?? null) !== JSON.stringify(existing.body ?? null);
  const tagsChanged = nextTags !== undefined && JSON.stringify(nextTags) !== JSON.stringify(existing.tags ?? []);
  if (!askChanged && !bodyChanged && !tagsChanged) {
    return { ok: true, revision: existing.revision, request: existing };
  }

  const existingCardUiIds = extractInboxBodyUiIds(existing.body);
  const cardRevisions: Record<string, number> = {};
  for (const uiId of existingCardUiIds) {
    const card = getInboxBodyCard(uiId);
    if (card && Number.isInteger(card.revision) && card.revision >= 1) {
      cardRevisions[uiId] = card.revision;
    }
  }

  const nowIso = new Date().toISOString();
  const snapshot: InboxEntryRevision = {
    revision: existing.revision,
    updatedAt: existing.updatedAt,
    question: existing.question,
    ...(existing.tagline ? { tagline: existing.tagline } : {}),
    ...(existing.context ? { context: existing.context } : {}),
    ...(existing.options && existing.options.length > 0 ? { options: existing.options } : {}),
    ...(existing.optionEffects ? { optionEffects: existing.optionEffects } : {}),
    ...(existing.optionMeta ? { optionMeta: existing.optionMeta } : {}),
    ...(existing.optionFromCard ? { optionFromCard: existing.optionFromCard } : {}),
    ...(existing.recommendation ? { recommendation: existing.recommendation } : {}),
    ...(existing.body !== undefined ? { body: existing.body } : {}),
    ...(Object.keys(cardRevisions).length > 0 ? { cardRevisions } : {}),
    ...(existing.priority ? { priority: existing.priority } : {}),
    ...(existing.deadline ? { deadline: existing.deadline } : {}),
  };
  const nextRevisions = [snapshot, ...(existing.revisions ?? [])].slice(0, MAX_INBOX_ENTRY_REVISIONS);
  const nextRevision = existing.revision + 1;
  const isHeld = Boolean(existing.heldUntil);
  if (askChanged || bodyChanged) {
    const recipientForUnread = resolveAskRecipient({
      recipientContactId: existing.recipientContactId,
      recipientDisplayName: existing.recipientDisplayName,
    });
    sets.push(
      "revision = ?",
      "revisions = ?",
      "updatedAt = ?",
      ...(!isHeld ? ["updatedMark = 1"] : []),
      ...(askChanged && !isHeld && recipientForUnread.isPrimaryOperator ? ["noticeUnread = 1"] : []),
      "explainRequestedAt = NULL",
    );
    values.push(nextRevision, JSON.stringify(nextRevisions), nowIso);
  } else {
    sets.push("revision = ?", "revisions = ?", ...(!isHeld ? ["updatedMark = 1"] : []), "explainRequestedAt = NULL");
    values.push(nextRevision, JSON.stringify(nextRevisions));
  }

  const changed = runInSavepoint(db, "op_req_update_fields", () => {
    const count = db
      .prepare(
        `UPDATE operator_requests SET ${sets.join(", ")} WHERE id = ? AND ${
          unreadInfo ? "status = ? AND noticeUnread = 1 AND expectsReply = 0" : "status = 'pending'"
        } AND pendingDismissAt IS NULL`,
      )
      .run(...sqlParams(...values, params.requestId, ...(unreadInfo ? [row.status] : []))).changes;
    if (Number(count) > 0) {
      if (nextTags) {
        syncOperatorRequestTags(db, params.requestId, nextTags);
      }
      if (params.body !== undefined) {
        syncOperatorRequestCardIndex(db, params.requestId, nextBody);
      }
    }
    return count;
  });
  if (changed === 0) {
    return { ok: false, error: "not_pending" };
  }
  if (params.deadline !== undefined) {
    deadlineTimer.arm();
  }
  const updated = getOperatorRequest(params.requestId) ?? existing;
  if (!isHeld) {
    announceQuestionChange(updated);
    updateDeliveredMessages(updated);
  }
  return { ok: true, revision: nextRevision, request: updated };
}

/**
 * Move a quiet question's reminder to another time. A reminder is only moved,
 * never taken away: it must still be waiting (set, and not yet pushed), and
 * the new time is the caller's to bound (`question.ts`, `quietReminderDelayMs`).
 */
export function moveOperatorReminder(params: { requestId: string; remindAt: string }): {
  ok: boolean;
  error?: string;
} {
  const changed = getDb()
    .prepare(
      `UPDATE operator_requests SET remindAt = ?
        WHERE id = ? AND status = 'pending' AND remindAt IS NOT NULL AND escalatedAt IS NULL`,
    )
    .run(...sqlParams(params.remindAt, params.requestId)).changes;
  if (changed === 0) {
    return { ok: false, error: "no_reminder_waiting" };
  }
  deadlineTimer.arm();
  return { ok: true };
}

/**
 * The entry still open for this dedupe key: a waiting entry first (unique per
 * key), else an information entry the operator has not read yet. Read entries
 * are left alone, so the next alert after he has read one is a new entry.
 * Both reads use partial indexes (pending dedupe keys, unread notices), so
 * neither walks the table.
 */
export function findOpenOperatorEntryByDedupeKey(
  dedupeKey: string,
): { id: string; kind: "waiting" | "unread_info" } | undefined {
  const key = dedupeKey.trim();
  if (!key) {
    return undefined;
  }
  const db = getDb();
  const pending = db
    .prepare(`SELECT id FROM operator_requests WHERE dedupeKey = ? AND status = 'pending' LIMIT 1`)
    .get(...sqlParams(key)) as { id: string } | undefined;
  if (pending) {
    return { id: pending.id, kind: "waiting" };
  }
  const info = db
    .prepare(
      `SELECT id FROM operator_requests
       WHERE noticeUnread = 1 AND dedupeKey = ? AND status != 'pending' AND expectsReply = 0 AND pendingDismissAt IS NULL
       ORDER BY createdAt DESC LIMIT 1`,
    )
    .get(...sqlParams(key)) as { id: string } | undefined;
  return info ? { id: info.id, kind: "unread_info" } : undefined;
}

/**
 * The first entry ever raised under this dedupe key, whatever became of it. For an entry that is raised once and never
 * again: the entry is its own record, so nothing can settle it before it is remembered. No index covers settled rows, so
 * ask it only when about to raise one, or about one entry, never on a path a chat or a page waits for.
 */
export function findOperatorEntryEverRaised(dedupeKey: string): string | undefined {
  const row = getDb()
    .prepare(`SELECT id FROM operator_requests WHERE dedupeKey = ? ORDER BY createdAt, id LIMIT 1`)
    .get(...sqlParams(dedupeKey)) as { id: string } | undefined;
  return row?.id;
}

/**
 * Cancel the pending request carrying this dedupe key.
 *
 * A notification raised for something that is now settled has to leave the
 * bell, or the operator is asked again to decide what they have already
 * decided. The decider usually knows the domain identity (a Vault access
 * request id) rather than the notification's own id, and the dedupe key is
 * exactly that bridge -- it is what deduplicated the notification in the first
 * place. Returns `not_found` when nothing pending matches, which is the normal
 * case for a decision made before this existed, or one taken twice.
 */
export async function cancelOperatorRequestByDedupeKey(params: {
  dedupeKey: string;
  reason: string;
  notifyReplyTarget?: boolean;
}): Promise<{ ok: boolean; error?: string }> {
  const db = getDb();
  const existing = db
    .prepare(
      `SELECT id FROM operator_requests
       WHERE dedupeKey = ? AND status = 'pending'
       LIMIT 1`,
    )
    .get(...sqlParams(params.dedupeKey)) as { id: string } | undefined;
  if (!existing) {
    return { ok: false, error: "not_found" };
  }
  return await cancelOperatorRequest({
    requestId: existing.id,
    reason: params.reason,
    ...(params.notifyReplyTarget !== undefined ? { notifyReplyTarget: params.notifyReplyTarget } : {}),
  });
}

/**
 * Cancel every pending request whose source is `{kind: "flow", runId}`. Used
 * when a flow run is cancelled or its operator wait is satisfied via a
 * different path (e.g. reply arrived in-app, close the mirrored Telegram ask).
 */
export async function cancelPromptsForFlowRun(runId: string, reason: string): Promise<{ cancelled: number }> {
  const db = getDb();
  // Pull full rows so we can hand them to adapter.onCancel below.
  const rows = db.prepare("SELECT * FROM operator_requests WHERE status = 'pending'").all() as Row[];
  let count = 0;
  const cancelledAt = new Date().toISOString();
  const toNotify: OperatorRequest[] = [];
  for (const row of rows) {
    let source: OperatorRequestSource;
    try {
      source = JSON.parse(row.source) as OperatorRequestSource;
    } catch {
      continue;
    }
    if (source.kind !== "flow" || source.runId !== runId) {
      continue;
    }
    db.prepare(
      `UPDATE operator_requests
       SET status = 'cancelled', cancelledAt = ?, cancelReason = ?, noticeUnread = 0
       WHERE id = ? AND status = 'pending'`,
    ).run(...sqlParams(cancelledAt, reason, row.id));
    count++;
    toNotify.push(rowToRequest(row));
  }
  for (const req of toNotify) {
    if (!req.heldUntil) {
      announceQuestionChange(req);
    }
    await settleHeldInboxRepliesForEntry({ requestId: req.id, includeAnswers: true });
    await runCancelAdapters(req, "cancelled");
  }
  return { cancelled: count };
}

/**
 * Restore Waiting visibility (`noticeUnread = 1`) at gateway boot for any
 * already-held Inbox answer whose `orchestration.db` unread mark was lost in a
 * crash after `1p.db` committed `holdInboxItem`. Never cancels or settles any
 * live, waiting, or held reply.
 */
export function reconcileHeldInboxRepliesOnBoot(): { restoredUnread: number } {
  const heldByRequestId = listHeldInboxRepliesByRequestIds();
  if (heldByRequestId.size === 0) {
    return { restoredUnread: 0 };
  }
  const db = getDb();
  const readRow = db.prepare(
    `SELECT status, pendingDismissAt, heldUntil, noticeUnread FROM operator_requests WHERE id = ?`,
  );
  let restoredUnread = 0;
  for (const [requestId, rows] of heldByRequestId) {
    const heldAnswer = rows.find((row) => row.kind === "answer" && row.state === "held");
    if (!heldAnswer) {
      continue;
    }
    const entry = readRow.get(...sqlParams(requestId)) as
      | {
          status?: string;
          pendingDismissAt?: string | null;
          heldUntil?: string | null;
          noticeUnread?: number | null;
        }
      | undefined;
    if (entry?.status === "answered" && entry.noticeUnread !== 1 && !entry.heldUntil && !entry.pendingDismissAt) {
      void noteOperatorInboxRowHeld({
        requestId,
        sessionKey: heldAnswer.sessionKey,
        kind: "answer",
      });
      restoredUnread += 1;
    }
  }
  return { restoredUnread };
}

/** Settle leftover held Inbox replies on already-settled entries in the background at boot. */
export async function settleHeldInboxRepliesOnBoot(signal?: AbortSignal): Promise<number> {
  const yieldTurn = (): Promise<boolean> =>
    signal?.aborted
      ? Promise.resolve(false)
      : new Promise((resolve) => {
          const done = (ok: boolean) => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            resolve(ok);
          };
          const onAbort = () => done(false);
          const timer = setTimeout(() => done(true), 0);
          timer.unref?.();
          signal?.addEventListener("abort", onAbort, { once: true });
        });
  if (!(await yieldTurn())) {
    return 0;
  }
  const heldByRequestId = listHeldInboxRepliesByRequestIds();
  if (heldByRequestId.size === 0) {
    return 0;
  }
  const stillAsks = getDb().prepare(
    `SELECT 1 FROM operator_requests
     WHERE id = ?
       AND (heldUntil IS NOT NULL OR pendingDismissAt IS NOT NULL OR noticeUnread = 1
            OR (status = 'pending' AND (deadline IS NULL OR deadline > ?)))`,
  );
  const nowIso = new Date().toISOString();
  const started: Promise<number>[] = [];
  for (const [requestId, rows] of heldByRequestId) {
    if (
      rows.some((row) => row.kind === "reply" && row.state === "held") &&
      !stillAsks.get(...sqlParams(requestId, nowIso))
    ) {
      if (!(await yieldTurn())) {
        break;
      }
      started.push(settleHeldInboxRepliesForEntry({ requestId, includeAnswers: false }));
    }
  }
  const results = await Promise.allSettled(started);
  return results.reduce((sum, res) => sum + (res.status === "fulfilled" ? res.value : 0), 0);
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/** Where a reader left off in the request list: the last request it saw. */
export type OperatorRequestCursor = { createdAt: string; id: string };

/**
 * The inbox, newest first; or, given `after`, the requests after that one in
 * the order they were made, so a reader that polls sees each new request once.
 * The two orders differ on purpose: the bell and the Activity view read the
 * newest, and a harness catching up reads forward from its cursor
 * (private-repo/1p/plans/easy-mcp/PLAN.md, `decisions_list`).
 */
/**
 * Run a short SQLite write sequence inside a named SAVEPOINT so mutations
 * across `operator_requests` and `operator_request_tags` stay atomic even when
 * called inside an outer transaction.
 */
function runInSavepoint<T>(db: DatabaseSync, name: string, fn: () => T): T {
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
      db.exec(`RELEASE SAVEPOINT ${name}`);
    } catch {
      // Preserve the original failure when rollback itself fails.
    }
    throw err;
  }
}

/**
 * Replace the indexed tag rows for one `operator_requests` item.
 * Always invoke inside the same transaction/savepoint as the `operator_requests`
 * INSERT or UPDATE so `operator_requests.tags` and `operator_request_tags` never diverge.
 */
export function syncOperatorRequestTags(db: DatabaseSync, requestId: string, tags: readonly string[]): void {
  db.prepare("DELETE FROM operator_request_tags WHERE requestId = ?").run(...sqlParams(requestId));
  if (tags.length === 0) {
    return;
  }
  const insert = db.prepare("INSERT OR IGNORE INTO operator_request_tags (requestId, tag) VALUES (?, ?)");
  for (const tag of tags) {
    if (typeof tag === "string" && tag.length > 0) {
      insert.run(...sqlParams(requestId, tag));
    }
  }
}

/**
 * Build indexed SQL filter clauses against `operator_request_tags` (never `LIKE`
 * or `json_each` full-table scans).
 *
 * Leading `all` / `any` predicates use `id IN (SELECT requestId FROM operator_request_tags WHERE tag ...)`
 * so SQLite drives the query from `PRIMARY KEY (tag, requestId)` via `SEARCH operator_request_tags`.
 */
export function buildOperatorRequestTagFilterSql(
  filter: NotificationTagFilter | undefined,
  tableAlias = "operator_requests",
  /** True when another clause already leads with a tag lookup: every term here then only checks the rows it found. */
  afterLeadingTagIn = false,
): { clause: string; params: string[] } {
  if (!filter) {
    return { clause: "", params: [] };
  }
  const totalTerms = (filter.all?.length ?? 0) + (filter.any?.length ?? 0) + (filter.exclude?.length ?? 0);
  if (totalTerms > MAX_NOTIFICATION_TAG_FILTER_TERMS) {
    throw new RangeError(
      `Notification tag filter exceeds maximum of ${MAX_NOTIFICATION_TAG_FILTER_TERMS} terms (got ${totalTerms}).`,
    );
  }
  const parts: string[] = [];
  const params: string[] = [];
  let usedLeadingIn = afterLeadingTagIn;

  if (filter.all && filter.all.length > 0) {
    let rest = filter.all;
    if (!usedLeadingIn) {
      parts.push(`${tableAlias}.id IN (SELECT requestId FROM operator_request_tags WHERE tag = ?)`);
      params.push(rest[0]);
      rest = rest.slice(1);
      usedLeadingIn = true;
    }
    for (const tag of rest) {
      parts.push(`EXISTS (SELECT 1 FROM operator_request_tags t WHERE t.tag = ? AND t.requestId = ${tableAlias}.id)`);
      params.push(tag);
    }
  }
  if (filter.any && filter.any.length > 0) {
    const placeholders = filter.any.map(() => "?").join(", ");
    if (!usedLeadingIn) {
      parts.push(`${tableAlias}.id IN (SELECT requestId FROM operator_request_tags WHERE tag IN (${placeholders}))`);
      usedLeadingIn = true;
    } else {
      parts.push(
        `EXISTS (SELECT 1 FROM operator_request_tags t WHERE t.requestId = ${tableAlias}.id AND t.tag IN (${placeholders}))`,
      );
    }
    params.push(...filter.any);
  }
  if (filter.exclude && filter.exclude.length > 0) {
    const placeholders = filter.exclude.map(() => "?").join(", ");
    parts.push(
      `NOT EXISTS (SELECT 1 FROM operator_request_tags t WHERE t.requestId = ${tableAlias}.id AND t.tag IN (${placeholders}))`,
    );
    params.push(...filter.exclude);
  }
  if (parts.length === 0) {
    return { clause: "", params: [] };
  }
  return {
    clause: ` AND ${parts.join(" AND ")} AND ${tableAlias}.tags IS NOT NULL AND json_valid(${tableAlias}.tags)`,
    params,
  };
}

export type OperatorRequestRecipientFilter = "mine" | "others" | "all" | (string & {});

/**
 * Validate and normalize the `recipient` filter accepted by `listOperatorRequests`
 * and `operator.listRequests` (N-13). Defaults to `"mine"` when omitted.
 */
export function normalizeOperatorRequestRecipientFilter(
  raw: unknown,
): { ok: true; recipient: OperatorRequestRecipientFilter } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, recipient: "mine" };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "invalid_recipient" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "invalid_recipient" };
  }
  const lower = trimmed.toLowerCase();
  if (lower === "mine" || lower === "others" || lower === "all") {
    return { ok: true, recipient: lower };
  }
  return { ok: true, recipient: trimmed };
}

export type ListOperatorRequestsParams = {
  status?: OperatorRequestStatus;
  limit?: number;
  after?: OperatorRequestCursor;
  /** Only the notices the bell still shows, newest first (#880). */
  unreadNotices?: boolean;
  /**
   * Also the requests raised by chats of a pretend project. Left out unless asked for: every list is the
   * operator's own (Alerts, the bell, Activity, a harness's decisions), and only the pretend arc's Now and a
   * chat's own questions ask for them (`pretend-origin.ts`).
   */
  includePretend?: boolean;
  /** Also include held live questions (`heldUntil IS NOT NULL`); hidden from all inbox reads by default. */
  includeHeld?: boolean;
  /** Filter by fixed system tags (`source:*`, `kind:*`, `recipient:*`, `channel:*`, `project:*`) or free-form tags. */
  tags?: NotificationTagFilter;
  /**
   * Recipient scope filter (N-13):
   * - `"mine"` (default): operator's own items (preserving zero change for single-person installs)
   * - `"others"`: items addressed to non-operator contacts (visible to the owner)
   * - `"all"`: every recipient
   * - `<contactId>`: items addressed to a specific contact id
   */
  recipient?: OperatorRequestRecipientFilter;
};

export function buildOperatorRequestRecipientFilterSql(
  rawRecipient: OperatorRequestRecipientFilter | undefined,
  options: {
    tableAlias?: string;
    hasLeadingTagIn?: boolean;
    primaryOperatorContactId?: string | null;
  } = {},
): { clause: string; params: unknown[] } {
  const parsedRecipient = normalizeOperatorRequestRecipientFilter(rawRecipient);
  const recipient = parsedRecipient.ok ? parsedRecipient.recipient : "mine";
  const prefix = options.tableAlias ? `${options.tableAlias}.` : "";
  const idColumn = options.tableAlias ? `${options.tableAlias}.id` : "operator_requests.id";

  if (recipient === "all") {
    return { clause: "", params: [] };
  }
  if (recipient === "others") {
    if (options.hasLeadingTagIn) {
      return {
        clause: ` AND EXISTS (SELECT 1 FROM operator_request_tags rt WHERE rt.tag = ? AND rt.requestId = ${idColumn})`,
        params: ["recipient:other"],
      };
    }
    return {
      clause: ` AND ${idColumn} IN (SELECT requestId FROM operator_request_tags WHERE tag = ?)`,
      params: ["recipient:other"],
    };
  }
  // When a leading positive tag (`project:<id>`, etc.) drives the read, unary
  // `+` keeps SQLite from picking `idx_operator_requests_recipient_*` as the
  // outer loop and scanning every operator row instead of the tag's subset.
  const recipientCol = options.hasLeadingTagIn ? `+${prefix}recipientContactId` : `${prefix}recipientContactId`;
  if (recipient === "mine") {
    const resolvedPrimaryId =
      options.primaryOperatorContactId !== undefined
        ? options.primaryOperatorContactId
        : (() => {
            try {
              return getPrimaryContact({ listId: MAIN_LIST_ID }, "operator")?.id ?? null;
            } catch {
              return null;
            }
          })();
    if (resolvedPrimaryId) {
      return {
        clause: ` AND (${recipientCol} = ? OR ${recipientCol} IS NULL)`,
        params: [resolvedPrimaryId],
      };
    }
    return {
      clause: ` AND ${recipientCol} IS NULL`,
      params: [],
    };
  }
  return {
    clause: ` AND ${recipientCol} = ?`,
    params: [recipient],
  };
}

/**
 * Build the exact SQL and bound parameters executed by `listOperatorRequests`.
 * Exported so EXPLAIN QUERY PLAN tests verify the real production query shape.
 */
export function buildListOperatorRequestsQuery(
  params: ListOperatorRequestsParams = {},
  nowIso: string = nowIsoString(),
  primaryOperatorContactId?: string | null,
): { sql: string; params: unknown[] } {
  const limit = params.limit ?? 100;
  // The pretend ones were stamped when they were made, so the operator's lists leave them out in the query itself: a
  // page is still a page, and no project or config is read here.
  const own = params.includePretend ? "" : " AND pretend IS NULL";
  const held = params.includeHeld ? "" : " AND heldUntil IS NULL";
  const tagFilter = buildOperatorRequestTagFilterSql(params.tags);
  const hasLeadingTagIn = Boolean(
    (params.tags?.all && params.tags.all.length > 0) || (params.tags?.any && params.tags.any.length > 0),
  );

  const recipientFilter = buildOperatorRequestRecipientFilterSql(params.recipient, {
    hasLeadingTagIn: hasLeadingTagIn || Boolean(params.unreadNotices),
    primaryOperatorContactId,
  });
  const recipientClause = recipientFilter.clause;
  const recipientParams = recipientFilter.params;

  if (params.unreadNotices) {
    return {
      sql: `SELECT * FROM operator_requests WHERE noticeUnread = 1 AND status != 'pending'${own}${held}${recipientClause}${tagFilter.clause} ORDER BY createdAt DESC, +id DESC LIMIT ?`,
      params: [...recipientParams, ...tagFilter.params, limit],
    };
  }
  if (params.after) {
    const { createdAt, id } = params.after;
    return {
      sql: `SELECT * FROM operator_requests
          WHERE (createdAt > ? OR (createdAt = ? AND id > ?))${params.status ? " AND status = ?" : ""}${own}${held}${recipientClause}${tagFilter.clause}
          ORDER BY createdAt ASC, id ASC
          LIMIT ?`,
      params: [
        createdAt,
        createdAt,
        id,
        ...(params.status ? [params.status] : []),
        ...recipientParams,
        ...tagFilter.params,
        limit,
      ],
    };
  }
  if (params.status) {
    const orderCol = params.status === "pending" ? "updatedAt" : "createdAt";
    return {
      sql: `SELECT * FROM operator_requests WHERE status = ?${params.status === "pending" ? ` AND ${BEFORE_DEADLINE}` : ""}${own}${held}${recipientClause}${tagFilter.clause} ORDER BY ${orderCol} DESC, id DESC LIMIT ?`,
      params: [
        params.status,
        ...(params.status === "pending" ? [nowIso] : []),
        ...recipientParams,
        ...tagFilter.params,
        limit,
      ],
    };
  }
  return {
    sql: `SELECT * FROM operator_requests WHERE 1 = 1${own}${held}${recipientClause}${tagFilter.clause} ORDER BY createdAt DESC, id DESC LIMIT ?`,
    params: [...recipientParams, ...tagFilter.params, limit],
  };
}

/** Map raw SQLite `operator_requests` rows into canonical `OperatorRequest` records. */
export function mapOperatorRequestRows(rows: readonly unknown[]): OperatorRequest[] {
  return hydrateRows(getDb(), rows as Row[]);
}

export function listOperatorRequests(params: ListOperatorRequestsParams = {}): OperatorRequest[] {
  const db = getDb();
  const built = buildListOperatorRequestsQuery(params);
  const rows = db.prepare(built.sql).all(...sqlParams(...built.params)) as Row[];
  const requests = hydrateRows(db, rows);
  return params.after ? waitingOnly(requests, params.status) : requests;
}

/**
 * A list read for what still waits leaves out what passed its deadline. A
 * cursor read (a harness catching up) keeps its rows in order and only drops
 * those, so it never skips one it has not seen.
 */
function waitingOnly(requests: OperatorRequest[], status: OperatorRequestStatus | undefined): OperatorRequest[] {
  if (status !== "pending") {
    return requests;
  }
  const nowMs = Date.now();
  return requests.filter((request) => stillWaiting(request, nowMs));
}

export function getOperatorRequest(requestId: string): OperatorRequest | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM operator_requests WHERE id = ?").get(...sqlParams(requestId)) as
    | Row
    | undefined;
  return row ? hydrateRow(db, row) : null;
}

export function getOperatorRequestByToken(token: string): OperatorRequest | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM operator_requests WHERE token = ?").get(...sqlParams(token)) as Row | undefined;
  return row ? hydrateRow(db, row) : null;
}

/** Resolve a provider-native Reply to the exact pending operator request. */
export function findPendingOperatorRequestForReply(params: {
  channel: string;
  accountId?: string;
  conversationId: string;
  replyToMessageId: string;
}): OperatorRequest | null {
  const channel = params.channel.trim().toLowerCase();
  const conversationId = normalizeNotificationAddress(channel, params.conversationId);
  const db = getDb();
  const row = db
    .prepare(
      `SELECT r.*
       FROM operator_request_deliveries d
       JOIN operator_requests r ON r.id = d.requestId
       WHERE d.channel = ?
         AND d.accountId = ?
         AND d.conversationId = ?
         AND d.messageId = ?
         AND r.status = 'pending'
         AND ${R_BEFORE_DEADLINE}
         AND COALESCE(r.expectsReply, 1) = 1
       ORDER BY d.createdAt DESC
       LIMIT 1`,
    )
    .get(
      ...sqlParams(
        channel,
        params.accountId?.trim().toLowerCase() ?? "",
        conversationId,
        normaliseProviderMessageId(params.replyToMessageId),
        nowIsoString(),
      ),
    ) as Row | undefined;
  return row ? hydrateRow(db, row) : null;
}

/**
 * The request a provider-native Reply points at, whatever its state: a notice,
 * a bell, or a question already answered or closed. `null` once the delivery's
 * reply window has passed. A pending question is answered by the reply; any
 * other request only has the reply passed to where it came from.
 */
export function findOperatorRequestForNativeReply(params: {
  channel: string;
  accountId?: string;
  conversationId: string;
  replyToMessageId: string;
}): { request: OperatorRequest; answers: boolean } | null {
  const channel = params.channel.trim().toLowerCase();
  const conversationId = normalizeNotificationAddress(channel, params.conversationId);
  const db = getDb();
  const row = db
    .prepare(
      `SELECT r.*
       FROM operator_request_deliveries d
       JOIN operator_requests r ON r.id = d.requestId
       WHERE d.channel = ?
         AND d.accountId = ?
         AND d.conversationId = ?
         AND d.messageId = ?
         AND (d.expiresAt IS NULL OR d.expiresAt > ?)
       ORDER BY d.createdAt DESC
       LIMIT 1`,
    )
    .get(
      ...sqlParams(
        channel,
        params.accountId?.trim().toLowerCase() ?? "",
        conversationId,
        normaliseProviderMessageId(params.replyToMessageId),
        new Date().toISOString(),
      ),
    ) as (Row & { expectsReply: number | null }) | undefined;
  if (!row) {
    return null;
  }
  const request = hydrateRow(db, row);
  return {
    request,
    answers: stillWaiting(request) && (row.expectsReply ?? 1) === 1,
  };
}

/**
 * The questions still waiting for an answer that were delivered into one
 * channel conversation, oldest first. What that conversation is told is open,
 * so it can ask the operator which one they mean instead of guessing.
 */
export function listOpenOperatorQuestionsDeliveredTo(sessionKey: string): OperatorRequest[] {
  const key = sessionKey.trim();
  if (!key) {
    return [];
  }
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT DISTINCT r.*, d.channel AS deliveryChannel
       FROM operator_request_deliveries d
       JOIN operator_requests r ON r.id = d.requestId
       WHERE d.sessionKey = ?
         AND r.status = 'pending'
         AND ${R_BEFORE_DEADLINE}
         AND COALESCE(r.expectsReply, 1) = 1
         AND (d.expiresAt IS NULL OR d.expiresAt > ?)
       ORDER BY r.createdAt ASC`,
    )
    .all(...sqlParams(key, nowIsoString(), nowIsoString())) as Array<Row & { deliveryChannel?: unknown }>;
  const seen = new Set<string>();
  const allowed: Row[] = [];
  for (const row of rows) {
    if (!channelCanAnswerAsOperator(typeof row.deliveryChannel === "string" ? row.deliveryChannel : "")) {
      continue;
    }
    const id = String(row.id ?? "");
    if (id && seen.has(id)) {
      continue;
    }
    if (id) {
      seen.add(id);
    }
    allowed.push(row);
    if (allowed.length >= 20) {
      break;
    }
  }
  return hydrateRows(db, allowed);
}

/**
 * Answer a question on the operator's behalf, from the channel conversation it
 * was delivered into: the operator said something there that answers it, and
 * that conversation's agent passes it on. Refused for any other chat, so no
 * agent can answer a question the operator was never shown there.
 */
export async function answerOperatorRequestFromConversation(params: {
  requestId: string;
  answer: string;
  sessionKey: string;
  /**
   * Set only by callers (`operator_answer` tool) that have already verified
   * the current sender satisfies `isChannelOperatorIdentity`. Required whenever
   * the session is a group/channel conversation so direct callers cannot bypass
   * owner verification in a shared session (T-1207).
   */
  operatorVerified?: boolean;
}): Promise<RespondResult> {
  const sessionKey = params.sessionKey.trim();
  const chatType = sessionKey ? deriveSessionChatType(sessionKey) : "unknown";
  if ((chatType === "group" || chatType === "channel") && params.operatorVerified !== true) {
    return { ok: false, sourceHandled: false, error: "owner_only" };
  }
  const delivery = sessionKey
    ? listOperatorRequestDeliveries(params.requestId).find(
        (row) => row.sessionKey === sessionKey && (!row.expiresAt || row.expiresAt > new Date().toISOString()),
      )
    : undefined;
  if (!delivery) {
    return { ok: false, sourceHandled: false, error: "not_delivered_here" };
  }
  // Channels that cannot carry operator authority (D-1211) cannot answer an
  // operator question on the operator's behalf from a conversation.
  if (!channelCanAnswerAsOperator(delivery.channel)) {
    return { ok: false, sourceHandled: false, error: "email_not_operator_channel" };
  }
  const request = getOperatorRequest(params.requestId);
  return await respondToOperatorRequest({
    requestId: params.requestId,
    answer: resolveOperatorChoiceAnswer(request?.options, params.answer, request?.recommendation),
    via: delivery.channel,
    from: { conversationId: delivery.conversationId, sessionKey },
  });
}

export function isConfiguredOperatorChannelTarget(params: {
  channel: string;
  accountId?: string;
  conversationId: string;
}): boolean {
  // Non-operator inbound channels (D-1211) still receive outbound alerts when
  // verified on the primary operator contact card, but never authorize inbound
  // operator answers, choices, or explanations.
  if (!channelCanAnswerAsOperator(params.channel)) {
    return false;
  }
  const configuredTargets = readConfig().channels[params.channel];
  if (!configuredTargets || configuredTargets.length === 0) {
    return false;
  }
  const inboundAccount = params.accountId?.trim().toLowerCase();
  const normalizedInbound = normalizeNotificationAddress(params.channel, params.conversationId);
  return configuredTargets.some((target) => {
    const candidates = [
      target.chat_id,
      target.user_id,
      target.address,
      target.jid,
      target.phone,
      target.to,
      operatorTargetAddress(params.channel, target),
    ]
      .filter((value): value is string => typeof value === "string")
      .map((value) => normalizeNotificationAddress(params.channel, value));
    if (!candidates.includes(normalizedInbound)) {
      return false;
    }
    const configuredAccount = (target.account ?? target.accountId)?.trim().toLowerCase();
    return !configuredAccount || !inboundAccount || configuredAccount === inboundAccount;
  });
}

/**
 * Plain replies are safe only while one recent request is pending for the
 * configured conversation. Multiple asks require a native Reply.
 */
export function findSolePendingForChannelTarget(params: {
  channel: string;
  accountId?: string;
  conversationId: string;
  maxAgeMs?: number;
}): OperatorRequest | null {
  const channel = params.channel.trim().toLowerCase();
  const conversationId = normalizeNotificationAddress(channel, params.conversationId);
  if (!channel || !conversationId) {
    return null;
  }
  const isOperatorTarget = isConfiguredOperatorChannelTarget({ ...params, channel, conversationId });

  const ageCutoff = Date.now() - (params.maxAgeMs ?? 60 * 60 * 1000);
  const accountId = params.accountId?.trim().toLowerCase() ?? "";
  const db = getDb();
  // Non-operator senders may only match non-operator (`recipient:other`) items
  // explicitly delivered to their `(channel, accountId, conversationId)` row;
  // operator-addressed items still require `isConfiguredOperatorChannelTarget`.
  const recipientGuard = isOperatorTarget
    ? ""
    : "AND EXISTS (SELECT 1 FROM operator_request_tags t WHERE t.requestId = r.id AND t.tag = 'recipient:other')";
  const rows = db
    .prepare(
      `SELECT DISTINCT r.*
       FROM operator_request_deliveries d
       JOIN operator_requests r ON r.id = d.requestId
       WHERE d.channel = ?
         AND d.accountId = ?
         AND d.conversationId = ?
         AND r.status = 'pending'
         AND ${R_BEFORE_DEADLINE}
         AND COALESCE(r.expectsReply, 1) = 1
         AND r.createdAt >= ?
         ${recipientGuard}
       ORDER BY r.createdAt DESC
       LIMIT 50`,
    )
    .all(...sqlParams(channel, accountId, conversationId, nowIsoString(), new Date(ageCutoff).toISOString())) as Row[];
  const matches = hydrateRows(db, rows);
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Fallback reply matcher for channels where a "reply" is just a plain
 * follow-up message (not a Telegram quote-reply, not an email threaded
 * reply).
 *
 * The last prompt sent to a given (channel, conversationId) is normally the
 * one the operator is looking at. This legacy helper treats a plain follow-up
 * as its answer after applying the guards below. New conversational adapters
 * use findSolePendingForChannelTarget instead so concurrent asks are never
 * guessed.
 *
 * Guards:
 *   - Channel must be configured by the operator
 *   - `conversationId` must match one of the configured targets on that
 *     channel (so a message from a stranger can't claim a request)
 *   - Request must still be pending
 *   - Request must be within `maxAgeMs` (default 24h) -- a plain message
 *     two weeks later isn't a reply
 */
export function findLatestPendingForChannelTarget(params: {
  channel: string;
  conversationId: string;
  maxAgeMs?: number;
}): OperatorRequest | null {
  if (!params.channel || !params.conversationId) {
    return null;
  }

  if (!isConfiguredOperatorChannelTarget(params)) {
    return null;
  }

  const db = getDb();
  const ageCutoff = Date.now() - (params.maxAgeMs ?? 24 * 60 * 60 * 1000);
  const rows = db
    .prepare(
      `SELECT * FROM operator_requests WHERE status = 'pending' AND heldUntil IS NULL AND ${BEFORE_DEADLINE} ORDER BY createdAt DESC LIMIT 50`,
    )
    .all(...sqlParams(nowIsoString())) as Row[];

  for (const row of rows) {
    const req = rowToRequest(row);
    const createdMs = Date.parse(req.createdAt);
    if (Number.isFinite(createdMs) && createdMs < ageCutoff) {
      continue;
    }
    if (!req.channels.includes(params.channel)) {
      continue;
    }
    return req; // first match is the most recent (rows are ORDER BY createdAt DESC)
  }

  return null;
}

// ---------------------------------------------------------------------------
// Timeout sweep
// ---------------------------------------------------------------------------

/**
 * Moves any pending request past its deadline to status='timed_out'. Safe to
 * call repeatedly; intended to be fired on a timer. Flow-sourced requests use
 * the Flowdown engine's own timer as the source of truth, but this sweep
 * handles non-flow sources (agent, cron, job, webhook) and catches any flow
 * requests whose engine timer missed.
 */
export async function timeoutPastDeadline(): Promise<{ timedOut: number }> {
  const db = getDb();
  const now = new Date().toISOString();
  const rows = db
    .prepare("SELECT * FROM operator_requests WHERE status = 'pending' AND deadline IS NOT NULL AND deadline <= ?")
    .all(...sqlParams(now)) as Row[];

  let count = 0;
  const timedOut: OperatorRequest[] = [];
  for (const row of rows) {
    const changes = db
      .prepare(
        "UPDATE operator_requests SET status = 'timed_out', timedOutAt = ?, updatedAt = ?, noticeUnread = 0, heldUntil = NULL WHERE id = ? AND status = 'pending'",
      )
      .run(...sqlParams(now, now, row.id)).changes;
    if (changes > 0) {
      count++;
      forgetOperatorReplyTurn(row.id);
      const expiredReq = {
        ...rowToRequest(row),
        status: "timed_out" as const,
        unread: undefined,
        heldUntil: undefined,
        timedOutAt: now,
        updatedAt: now,
      };
      timedOut.push(expiredReq);
      if (!row.heldUntil) {
        announceQuestionChange(expiredReq);
      }
    }
  }
  for (const req of timedOut) {
    await settleHeldInboxRepliesForEntry({ requestId: req.id, includeAnswers: true });
    await runCancelAdapters(req, "timed_out");
    settleDeliveredMessages(req, "expired");
    await tellChatOperatorRequestExpired({
      request: req,
      answeredInline: state.inlineWaits.has(req.id),
    });
  }
  pruneExpiredOperatorDeliveries(now);
  deadlineTimer.arm();
  return { timedOut: count };
}

// ---------------------------------------------------------------------------
// Held live questions: release, extend on participation, list for reminder
// ---------------------------------------------------------------------------

async function releaseHeldRow(db: DatabaseSync, row: Row, nowDate: Date): Promise<boolean> {
  const nowIso = nowDate.toISOString();
  if (row.deadline && row.deadline <= nowIso) {
    return false;
  }
  const existing = hydrateRow(db, row);
  const recipient = resolveAskRecipient({
    recipientContactId: existing.recipientContactId,
    recipientDisplayName: existing.recipientDisplayName,
  });
  const pretend = existing.pretend === true;
  const initialUnread = recipient.isPrimaryOperator ? 1 : null;
  const claimedChannels = pretend ? [WEB_UI_NOTIFICATION_CHANNEL_ID] : [];

  const claimed = db
    .prepare(
      `UPDATE operator_requests
          SET heldUntil = NULL,
              noticeUnread = ?,
              updatedAt = ?,
              channels = ?
        WHERE id = ? AND status = 'pending' AND heldUntil IS NOT NULL`,
    )
    .run(...sqlParams(initialUnread, nowIso, JSON.stringify(claimedChannels), existing.id)).changes;
  if (claimed === 0) {
    return false;
  }

  const level = normalizeNotificationLevel(existing.urgency);
  const notificationKind =
    extractNotificationKindFromTags(existing.tags) ??
    deriveRequestNotificationKind({ expectReply: true, action: existing.action });
  const recipientRole = recipient.isPrimaryOperator ? "operator" : "other";
  const flowName = deriveRequestFlowName(existing.source, undefined, existing.tags);
  const projectId = deriveRequestProjectId(existing.source, existing.action);
  const customTags = extractFreeFormNotificationTags(existing.tags);

  const releasedBase: OperatorRequest = {
    ...existing,
    heldUntil: undefined,
    updatedAt: nowIso,
    channels: claimedChannels,
    ...(initialUnread === 1 ? { unread: true as const } : { unread: undefined }),
  };

  if (pretend) {
    const pretendTags = buildNotificationTags({
      sourceKind: existing.source.kind,
      kind: notificationKind,
      recipientRole,
      ...(recipient.recipientContactId ? { recipientContactId: recipient.recipientContactId } : {}),
      channels: claimedChannels,
      flowName,
      projectId,
      installationWide: isInstallationWideSource(existing.source),
      customTags,
    });
    runInSavepoint(db, "op_req_release_pretend_tags", () => {
      db.prepare("UPDATE operator_requests SET tags = ? WHERE id = ?").run(
        ...sqlParams(JSON.stringify(pretendTags), existing.id),
      );
      syncOperatorRequestTags(db, existing.id, pretendTags);
    });
    announceQuestionChange(releasedBase);
    return true;
  }

  announceQuestionChange(releasedBase);

  const timeoutMs = existing.deadline ? Math.max(0, Date.parse(existing.deadline) - nowDate.getTime()) : undefined;
  const senderName = describeOperatorRequestSource(existing.source);
  const explain = operatorRequestExplainable(existing);
  const sourceChat = operatorRequestReplyTarget(existing);

  try {
    const routeOptions = buildOperatorRouteOptions({
      request: releasedBase,
      level,
      expectReply: true,
      isPrimaryOperator: recipient.isPrimaryOperator,
      now: nowDate,
      timeoutMs,
    });
    const routeResult = await routeNotification(
      {
        itemId: releasedBase.id,
        kind: notificationKind,
        tags: releasedBase.tags ?? [],
        ...(releasedBase.reason ? { reason: releasedBase.reason } : {}),
        senderName,
        ...(releasedBase.source.kind === "agent" ? { senderAgentId: releasedBase.source.agentId } : {}),
        text: releasedBase.tagline ?? releasedBase.question,
        ...(releasedBase.context ? { context: releasedBase.context } : {}),
        ...(sourceChat ? { chatId: sourceChat } : {}),
        expectReply: true,
        ...(releasedBase.options?.length ? { options: releasedBase.options } : {}),
        ...(releasedBase.optionMeta ? { optionMeta: releasedBase.optionMeta } : {}),
        ...(releasedBase.recommendation ? { recommendation: releasedBase.recommendation } : {}),
        ...(explain ? { explainable: true } : {}),
        ...(releasedBase.action ? { action: releasedBase.action } : {}),
        ...(releasedBase.deadline ? { deadline: releasedBase.deadline } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
      level,
      recipient.isPrimaryOperator ? undefined : (recipient.recipientContactId ?? undefined),
      routeOptions,
    );
    const notified = routeResult.notifiedChannels;
    const finalTags = buildNotificationTags({
      sourceKind: existing.source.kind,
      kind: notificationKind,
      recipientRole,
      ...(recipient.recipientContactId ? { recipientContactId: recipient.recipientContactId } : {}),
      channels: notified,
      flowName,
      projectId,
      installationWide: isInstallationWideSource(existing.source),
      customTags,
    });
    const escalationStep =
      routeResult.plan.rule.strategy === "one-after-another" && routeResult.deliveredStepIndex !== null
        ? routeResult.deliveredStepIndex
        : null;
    const remindAt =
      routeResult.nextStepIndex !== null && routeResult.nextStepWaitMs !== null
        ? new Date(nowDate.getTime() + quietReminderDelayMs(routeResult.nextStepWaitMs, timeoutMs)).toISOString()
        : null;

    runInSavepoint(db, "op_req_release_route_tags", () => {
      db.prepare(
        "UPDATE operator_requests SET channels = ?, tags = ?, remindAt = ?, escalationStep = ? WHERE id = ?",
      ).run(...sqlParams(JSON.stringify(notified), JSON.stringify(finalTags), remindAt, escalationStep, existing.id));
      syncOperatorRequestTags(db, existing.id, finalTags);
    });

    persistRouteDeliveries({
      request: {
        ...releasedBase,
        channels: notified,
        tags: finalTags,
        ...(remindAt ? { remindAt } : {}),
        ...(escalationStep !== null ? { escalationStep } : {}),
      },
      routeResult,
      expectReply: true,
      deadline: releasedBase.deadline ?? null,
      now: nowDate,
    });
  } catch (err) {
    log.warn("failed to route notification after releasing held question", {
      evt: "operator-held-release-route-failed",
      requestId: existing.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return true;
}

/**
 * Release every held live question whose `heldUntil` has arrived into the
 * inbox as a normal unread entry and route its notification by urgency.
 * Called by `deadlineTimer`, at gateway boot, and by the 60s maintenance sweep.
 */
export async function releaseDueHeldRequests(nowIso: string = new Date().toISOString()): Promise<{
  released: number;
}> {
  const db = getDb();
  const parsedNow = Date.parse(nowIso);
  const nowDate = Number.isFinite(parsedNow) ? new Date(parsedNow) : new Date();
  const effectiveNowIso = nowDate.toISOString();
  const rows = db.prepare(HELD_DUE_ROWS_SQL).all(...sqlParams(effectiveNowIso)) as Row[];
  let released = 0;
  for (const row of rows) {
    if (await releaseHeldRow(db, row, nowDate)) {
      released += 1;
    }
  }
  if (released > 0) {
    deadlineTimer.arm();
  }
  return { released };
}

/**
 * Release all currently held live questions belonging to `sessionKey` into the
 * inbox immediately (called when that chat's session ends).
 */
export async function releaseHeldOperatorRequestsForSession(
  sessionKey: string,
  nowIso: string = new Date().toISOString(),
  options?: { readonly onlyIfStoreOpen?: boolean },
): Promise<{ released: number }> {
  const cleanKey = sessionKey.trim();
  if (!cleanKey) {
    return { released: 0 };
  }
  const db = options?.onlyIfStoreOpen ? peekOrchestrationDb() : getDb();
  if (!db) {
    return { released: 0 };
  }
  const parsedNow = Date.parse(nowIso);
  const nowDate = Number.isFinite(parsedNow) ? new Date(parsedNow) : new Date();
  const rows = db.prepare(HELD_SESSION_ROWS_SQL).all(...sqlParams(cleanKey, cleanKey)) as Row[];
  let released = 0;
  for (const row of rows) {
    if (await releaseHeldRow(db, row, nowDate)) {
      released += 1;
    }
  }
  if (released > 0) {
    deadlineTimer.arm();
  }
  return { released };
}

/**
 * Extend `heldUntil` for any held live questions in `sessionKey` when the
 * operator writes in that chat. Runs a single indexed UPDATE on
 * `idx_operator_requests_held` with no pre-read and caps release at
 * `createdAt + inboxHoldMaxMinutes` (and any earlier deadline).
 */
export function extendHeldOperatorRequestsForSession(
  sessionKey: string,
  nowMs: number = Date.now(),
): { extended: number } {
  const cleanKey = sessionKey.trim();
  if (!cleanKey || !Number.isFinite(nowMs)) {
    return { extended: 0 };
  }
  const db = getDb();
  const settings = readInboxHoldSettings();
  const nextHeldIso = new Date(nowMs + settings.inboxHoldMinutes * 60_000).toISOString();
  const maxMs = settings.inboxHoldMaxMinutes * 60_000;
  const changes = Number(
    db.prepare(HELD_EXTEND_SESSION_SQL).run(...sqlParams(nextHeldIso, maxMs, nextHeldIso, maxMs, cleanKey, cleanKey))
      .changes ?? 0,
  );
  if (changes > 0) {
    deadlineTimer.arm();
  }
  return { extended: changes };
}

/**
 * List currently held live questions owned by `sessionKey` (created by it or
 * routed to it via `replyTo`). Uses partial index `idx_operator_requests_held`
 * so ordinary turns with no held questions scan zero rows.
 */
export function listOwnHeldOperatorRequests(sessionKey: string): OperatorRequest[] {
  const cleanKey = sessionKey.trim();
  if (!cleanKey) {
    return [];
  }
  const db = getDb();
  const rows = db.prepare(HELD_OWN_OPEN_SQL).all() as Row[];
  if (rows.length === 0) {
    return [];
  }
  return hydrateRows(db, rows)
    .filter(
      (req) =>
        req.expectReply !== false &&
        (operatorRequestSourceChat(req.source) === cleanKey || req.replyTo?.trim() === cleanKey),
    )
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

const ESCALATION_RETRY_DELAY_MS = 60_000;

/**
 * Advance every pending question whose `one-after-another` step wait (or legacy
 * pre-upgrade quiet reminder) is due. Persists `escalationStep` so restarts
 * never reset or repeat steps; marks `escalatedAt` once all steps finish.
 *
 * At-most-once claim semantics (P2-2):
 * - Claims each due row atomically BEFORE sending by writing the step being
 *   sent (`escalationStep = startStepIndex`) and clearing `remindAt = NULL` in
 *   the same conditional `UPDATE`.
 *   - A process crash after the send (before the final `UPDATE`) never re-sends
 *     that step on restart (Probe E3).
 *   - A slow send taking longer than a sweep interval (>60 s) cannot be
 *     re-claimed by a concurrent or subsequent sweep while in flight (Probe E4).
 * - If a throw occurs BEFORE `routeNotification` starts (e.g. a transient
 *   config/DB read error), the previous `escalationStep` is restored and the
 *   step retries once after `ESCALATION_RETRY_DELAY_MS` (60 s). A throw AFTER
 *   delivery starts never re-sends; escalation closes cleanly (the inbox always
 *   retains the item, D5).
 *
 * Safe to call repeatedly; `deadline-timer.ts` fires it and the minute's sweep
 * backs it up.
 */
export async function escalateDueReminders(): Promise<{ escalated: number }> {
  const db = getDb();
  const nowDate = new Date();
  const now = nowDate.toISOString();
  const rows = db
    .prepare(
      `SELECT * FROM operator_requests
        WHERE status = 'pending' AND remindAt IS NOT NULL AND remindAt <= ? AND escalatedAt IS NULL AND ${BEFORE_DEADLINE}`,
    )
    .all(...sqlParams(now, now)) as Row[];

  let escalated = 0;
  let rearmNeeded = false;
  for (const row of rows) {
    const previousStep =
      typeof row.escalationStep === "number" && Number.isFinite(row.escalationStep)
        ? Math.max(0, Math.floor(row.escalationStep))
        : null;
    const startStepIndex = previousStep !== null ? previousStep + 1 : 0;

    // Claim the step atomically BEFORE sending: write `escalationStep = startStepIndex`
    // and clear `remindAt = NULL` so neither a restart after delivery (Probe E3)
    // nor a slow send exceeding a sweep interval (Probe E4) can ever double-send.
    const claimed = db
      .prepare(
        `UPDATE operator_requests
            SET remindAt = NULL, escalationStep = ?
          WHERE id = ? AND status = 'pending' AND remindAt = ? AND escalatedAt IS NULL`,
      )
      .run(...sqlParams(startStepIndex, row.id, row.remindAt)).changes;
    if (claimed === 0) {
      continue;
    }
    escalated++;
    const existing = hydrateRow(db, row);
    const primaryOp = getPrimaryContact({ listId: MAIN_LIST_ID }, "operator");
    const existingIsPrimaryOperator =
      !existing.recipientContactId ||
      (primaryOp ? existing.recipientContactId === primaryOp.id : !existing.tags?.includes("recipient:other"));
    const level = normalizeNotificationLevel(existing.urgency);
    const itemKind =
      extractNotificationKindFromTags(existing.tags) ??
      deriveRequestNotificationKind({ expectReply: true, action: existing.action });
    const timeoutMs = existing.deadline ? Date.parse(existing.deadline) - nowDate.getTime() : undefined;
    const senderName = describeOperatorRequestSource(existing.source);
    const explain = operatorRequestExplainable(existing);
    const sourceChat = operatorRequestSourceChat(existing.source);

    let sendStarted = false;
    try {
      const priorDeliveries = listOperatorRequestDeliveries(existing.id);
      const channelsWithTargetDeliveries = new Set(
        priorDeliveries.map((entry) => normalizeNotificationChannelId(entry.channel)).filter(Boolean),
      );
      const excludeTargets: ExcludedNotificationTarget[] = priorDeliveries.map((entry) => ({
        channel: entry.channel,
        accountId: entry.accountId || null,
        address: entry.conversationId,
      }));
      // Exclude channels with per-target delivery rows by target rather than by
      // whole channel id so later steps on the same channel with a different row
      // (e.g. `row:<email 2>` after `row:<email 1>`) still deliver. Channels
      // without per-target delivery rows (e.g. self-registered `in-app`/`push`)
      // stay excluded by channel id so Work -> Current skips duplicate `in-app`.
      const excludeChannels = existing.channels.filter(
        (ch) => !channelsWithTargetDeliveries.has(normalizeNotificationChannelId(ch)),
      );
      const routeOptions = buildOperatorRouteOptions({
        request: existing,
        level,
        expectReply: true,
        isPrimaryOperator: existingIsPrimaryOperator,
        excludeChannels,
        excludeTargets,
        startStepIndex,
        now: nowDate,
        timeoutMs,
      });
      sendStarted = true;
      const routeResult = await routeNotification(
        {
          itemId: existing.id,
          kind: itemKind,
          tags: existing.tags ?? [],
          ...(existing.reason ? { reason: existing.reason } : {}),
          senderName,
          ...(existing.source.kind === "agent" ? { senderAgentId: existing.source.agentId } : {}),
          text: existing.tagline ?? existing.question,
          ...(existing.context ? { context: existing.context } : {}),
          ...(sourceChat ? { chatId: sourceChat } : {}),
          expectReply: true,
          ...(existing.options?.length ? { options: existing.options } : {}),
          ...(existing.recommendation ? { recommendation: existing.recommendation } : {}),
          ...(explain ? { explainable: true } : {}),
          ...(existing.action ? { action: existing.action } : {}),
          ...(existing.deadline ? { deadline: existing.deadline } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        },
        level,
        existingIsPrimaryOperator ? undefined : existing.recipientContactId,
        routeOptions,
      );

      state.escalationRetriedIds.delete(row.id);

      const mergedChannels = [...existing.channels];
      for (const ch of routeResult.notifiedChannels) {
        if (!mergedChannels.includes(ch)) {
          mergedChannels.push(ch);
        }
      }
      const updatedTags = buildNotificationTags({
        sourceKind: existing.source.kind,
        kind: itemKind,
        recipientRole: existingIsPrimaryOperator ? "operator" : "other",
        ...(existing.recipientContactId ? { recipientContactId: existing.recipientContactId } : {}),
        channels: mergedChannels,
        flowName: deriveRequestFlowName(existing.source, undefined, existing.tags),
        projectId: deriveRequestProjectId(existing.source, existing.action),
        installationWide: isInstallationWideSource(existing.source),
        customTags: extractFreeFormNotificationTags(existing.tags),
      });

      const nextStepIndex =
        routeResult.deliveredStepIndex !== null
          ? routeResult.deliveredStepIndex
          : Math.max(startStepIndex, routeResult.plan.steps.length - 1);
      const nextRemindAt =
        routeResult.nextStepIndex !== null && routeResult.nextStepWaitMs !== null
          ? new Date(nowDate.getTime() + quietReminderDelayMs(routeResult.nextStepWaitMs, timeoutMs)).toISOString()
          : null;
      const finalEscalatedAt = nextRemindAt ? null : now;
      if (nextRemindAt) {
        rearmNeeded = true;
      }

      runInSavepoint(db, "op_req_escalate_tags", () => {
        db.prepare(
          "UPDATE operator_requests SET channels = ?, tags = ?, escalationStep = ?, remindAt = ?, escalatedAt = ? WHERE id = ?",
        ).run(
          ...sqlParams(
            JSON.stringify(mergedChannels),
            JSON.stringify(updatedTags),
            nextStepIndex,
            nextRemindAt,
            finalEscalatedAt,
            row.id,
          ),
        );
        syncOperatorRequestTags(db, row.id, updatedTags);
      });

      const updatedRequest: OperatorRequest = {
        ...existing,
        channels: mergedChannels,
        tags: updatedTags,
        escalationStep: nextStepIndex,
        ...(nextRemindAt ? { remindAt: nextRemindAt } : {}),
        ...(finalEscalatedAt ? { escalatedAt: finalEscalatedAt } : {}),
      };
      persistRouteDeliveries({
        request: updatedRequest,
        routeResult,
        expectReply: true,
        deadline: existing.deadline ?? null,
        now: nowDate,
      });

      log.info("operator question advanced to next mode step", {
        evt: "notification-step-escalated",
        requestId: existing.id,
        urgency: existing.urgency,
        step: nextStepIndex,
        notified: routeResult.notifiedChannels,
        failed: routeResult.failedChannels.map((entry) => entry.channel),
        nextRemindAt,
      });
    } catch (err) {
      const alreadyRetried = state.escalationRetriedIds.has(row.id);
      if (!sendStarted && !alreadyRetried) {
        if (state.escalationRetriedIds.size >= 1000) {
          state.escalationRetriedIds.clear();
        }
        state.escalationRetriedIds.add(row.id);
        const retryAt = new Date(nowDate.getTime() + ESCALATION_RETRY_DELAY_MS).toISOString();
        db.prepare(
          `UPDATE operator_requests
              SET remindAt = ?, escalationStep = ?
            WHERE id = ? AND status = 'pending' AND escalatedAt IS NULL`,
        ).run(...sqlParams(retryAt, previousStep, row.id));
        rearmNeeded = true;
      } else {
        state.escalationRetriedIds.delete(row.id);
        db.prepare(
          "UPDATE operator_requests SET remindAt = NULL, escalatedAt = ? WHERE id = ? AND status = 'pending'",
        ).run(...sqlParams(now, row.id));
      }
      log.warn("operator question could not advance to next mode step", {
        evt: "notification-step-escalation-failed",
        requestId: existing.id,
        willRetry: !sendStarted && !alreadyRetried,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (rearmNeeded) {
    deadlineTimer.arm();
  }
  return { escalated };
}

/**
 * Edit previously delivered copies of a revised entry on channels that support
 * in-place updates (`canUpdate === true`). Channels without `canUpdate` are left
 * untouched. Fire-and-forget: edit failures are logged and never fail the update.
 */
export function updateDeliveredMessages(request: OperatorRequest): void {
  const deliveries = listOperatorRequestDeliveries(request.id);
  if (deliveries.length === 0) {
    return;
  }
  const legacyDeliveries: Array<{
    channel: string;
    accountId?: string;
    conversationId: string;
    messageId: string;
  }> = [];
  for (const delivery of deliveries) {
    const registered = getNotificationChannel(delivery.channel);
    if (registered) {
      if (notificationChannelCanUpdate(delivery.channel) && registered.update) {
        const text = formatForChannel(operatorRequestChannelText(request), delivery.channel);
        void registered
          .update({
            itemId: request.id,
            outcome: "updated",
            text,
            delivery: {
              ...(delivery.accountId ? { accountId: delivery.accountId } : {}),
              conversationId: delivery.conversationId,
              messageId: delivery.messageId,
              ...(delivery.sessionKey ? { sessionKey: delivery.sessionKey } : {}),
            },
          })
          .catch((err) => {
            log.warn("notification channel revision update failed", {
              evt: "notification-update-failed",
              channel: delivery.channel,
              requestId: request.id,
              error: err instanceof Error ? err.message : String(err),
            });
          });
      }
      continue;
    }
    const declared = readNotificationChannelDeclaration(delivery.channel);
    if (declared && !declared.canUpdate) {
      continue;
    }
    legacyDeliveries.push({
      channel: delivery.channel,
      ...(delivery.accountId ? { accountId: delivery.accountId } : {}),
      conversationId: delivery.conversationId,
      messageId: delivery.messageId,
    });
  }
  if (legacyDeliveries.length > 0) {
    editOperatorRequestMessages({
      request,
      deliveries: legacyDeliveries,
      textFor: (channel) => formatForChannel(operatorRequestChannelText(request), channel),
    });
  }
}

/** Rewrite a settled request's delivered messages; see `settleOperatorRequestMessages`. */
export function settleDeliveredMessages(request: OperatorRequest, outcome: "answered" | "expired"): void {
  const deliveries = listOperatorRequestDeliveries(request.id);
  if (deliveries.length === 0) {
    return;
  }
  const legacyDeliveries: Array<{
    channel: string;
    accountId?: string;
    conversationId: string;
    messageId: string;
  }> = [];
  for (const delivery of deliveries) {
    const registered = getNotificationChannel(delivery.channel);
    if (registered) {
      if (notificationChannelCanUpdate(delivery.channel) && registered.update) {
        const text = settledOperatorRequestMessage(request, delivery.channel);
        void registered
          .update({
            itemId: request.id,
            outcome,
            text,
            delivery: {
              ...(delivery.accountId ? { accountId: delivery.accountId } : {}),
              conversationId: delivery.conversationId,
              messageId: delivery.messageId,
              ...(delivery.sessionKey ? { sessionKey: delivery.sessionKey } : {}),
            },
          })
          .catch((err) => {
            log.warn("notification channel settle update failed", {
              evt: "notification-settle-failed",
              channel: delivery.channel,
              requestId: request.id,
              error: err instanceof Error ? err.message : String(err),
            });
          });
      }
      continue;
    }
    legacyDeliveries.push({
      channel: delivery.channel,
      ...(delivery.accountId ? { accountId: delivery.accountId } : {}),
      conversationId: delivery.conversationId,
      messageId: delivery.messageId,
    });
  }
  if (legacyDeliveries.length > 0) {
    settleOperatorRequestMessages({
      request,
      outcome,
      deliveries: legacyDeliveries,
      textFor: (channel) => formatForChannel(operatorRequestChannelText(request), channel),
    });
  }
}

/**
 * A closed request's message on one channel, as `settleDeliveredMessages`
 * writes it there: for a press that rewrites its own message, where the
 * channel's edit cannot take the buttons away.
 */
export function settledOperatorRequestMessage(request: OperatorRequest, channel: string): string {
  return operatorRequestSettledText({
    request,
    outcome: request.status === "answered" ? "answered" : "expired",
    text: formatForChannel(operatorRequestChannelText(request), channel),
  });
}

/**
 * Drop delivery records past their reply window, so a native reply to one is
 * ordinary chat from then on. Records from before the window existed carry no
 * expiry: they are kept while their question is pending and dropped once it
 * has been closed for a day. Runs with the timeout sweep.
 */
export function pruneExpiredOperatorDeliveries(nowIso = new Date().toISOString()): {
  pruned: number;
} {
  const db = getDb();
  const legacyCutoff = new Date(Date.parse(nowIso) - OPERATOR_NOTICE_REPLY_WINDOW_MS).toISOString();
  const expired = db
    .prepare("DELETE FROM operator_request_deliveries WHERE expiresAt IS NOT NULL AND expiresAt <= ?")
    .run(...sqlParams(nowIso)).changes;
  const legacy = db
    .prepare(
      `DELETE FROM operator_request_deliveries
       WHERE expiresAt IS NULL
         AND createdAt <= ?
         AND requestId NOT IN (SELECT id FROM operator_requests WHERE status = 'pending')`,
    )
    .run(...sqlParams(legacyCutoff)).changes;
  return { pruned: Number(expired) + Number(legacy) };
}
