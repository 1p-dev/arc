import { resolveOwnAgentName } from "../../agents/agent-name.js";
import { appAnswerer, appIsTheOperator } from "../../apps/permissions/index.js";
import { isPretendProject } from "../../arc-live/pretend.js";
import { computeOperatorConversationState } from "../../channels/operator/conversation-state.js";
import {
  normalizeStoredInboxHoldSettings,
  validateInboxHoldSettingsUpdate,
} from "../../channels/operator/held-questions.js";
import type {
  InboxConversationState,
  InboxEntryOption,
  InboxHeldReply,
} from "../../channels/operator/inbox-conversation-contract.js";
import {
  classifyInboxItem,
  isInboxListPresetId,
  isInboxView,
  mergeNotificationTagFilters,
  queryInboxView,
  resolveInboxPresetTagFilter,
  type InboxItemKind,
} from "../../channels/operator/inbox-query.js";
import { formatOperatorNotifyOutcome } from "../../channels/operator/notify-outcome.js";
import {
  askOperator,
  cancelOperatorRequest,
  claimOperatorRequestAction,
  discardHeldOperatorReply,
  dismissOperatorRequest,
  explainOperatorRequest,
  finaliseOperatorRequestAction,
  getOperatorInboxThread,
  getOperatorRequest,
  isVaultDecisionCancelReason,
  listOperatorRequests,
  markOperatorNoticesRead,
  normaliseChannelTargets,
  normalizeOperatorRequestRecipientFilter,
  notifyOperator,
  operatorRequestExplainable,
  releaseOperatorRequestAction,
  replyToOperatorRequest,
  respondToOperatorRequest,
  retryHeldOperatorReply,
  undoDismissOperatorRequest,
  validateReplyAttachments,
  type OperatorAnswerSender,
  type OperatorRequest,
  type OperatorRequestAction,
  type OperatorRequestCursor,
  type OperatorRequestSource,
  type Urgency,
} from "../../channels/operator/registry.js";
import {
  listHeldInboxRepliesByRequestIds,
  listHeldInboxRepliesForRequest,
  operatorRequestSourceChat,
} from "../../channels/operator/request-entries.js";
import {
  listUnverifiedOperatorChannelRows,
  readOperatorChannelConfig,
  writeOperatorChannelConfig,
} from "../../channels/operator/store.js";
import { loadConfig } from "../../config/config.js";
import { agentVerifier, OPERATOR_VERIFIER } from "../../flowdown/runtime/contacts.js";
import {
  getNotificationChannel,
  isAcceptedNotificationLevel,
  isNotificationChannelTestable,
  mergeOperatorRouting,
  normalizeNotificationLevel,
  normalizeNotificationTagFilter,
  parseFreeFormNotificationTags,
  validateUrgentReason,
} from "../../notifications/index.js";
import { isInstallationWideSource, projectIdForOperatorRequest } from "../../projects/notification-projects.js";
import { DEFAULT_PROJECT_ID, getProject, getProjectLink } from "../../projects/store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { liftAttachmentManifest } from "../../sessions/chat-attachment-manifest-codec.js";
import { MCP_HARNESS_CHANNEL } from "../../sessions/remote-author.js";
/**
 * `operator.*` -- the operator inbox's whole API surface: the bell, the reply
 * box, the one-click nudges, and the Communication settings page.
 *
 * Fourteen methods over the request registry in `channels/operator/registry.ts`
 * and its contact-card-backed config store (`channels/operator/store.ts`):
 *
 *   ask / respondToRequest / cancelRequest       the two-way lifecycle
 *   explainRequest                               "Explain more": not an answer
 *   notify                                       one-way, for a harness (`/mcp`)
 *   claimAction / finaliseAction / releaseAction the in-app action lease
 *   listRequests / getRequest                    the inbox reads
 *   markNoticesRead                              the bell's read notices
 *   getConfig / setConfig                        the Communication page
 *   testChannel                                  its "send a test" button
 *
 * Moved from the plugin in plugin-migration chunk 16
 * (`src/setup-operator-channel.ts`, now `channels/operator/setup.ts`, which
 * keeps the config reader, the outbound
 * sender, the return adapters, the two hooks and the timeout sweep until chunk
 * 17 frees it from `flowProviderRuntime.ts`). The bodies are the plugin's,
 * including their envelope: each answers `respond(ok, payload)` with a
 * hand-shaped payload carrying its own `error` key, never the runtime's
 * `ErrorShape`, because the operator UI reads those keys. All fourteen are
 * WRITE-scoped (`method-scopes.ts`) and advertised (`server-methods-list.ts`);
 * `notify` shares the envelope, and a harness reaches it only through its
 * key's method allowlist.
 *
 * `projectId` is decorated onto every request the inbox reads, so the
 * project-scoped Activity view can filter without a second round trip, and
 * `explainable: true` onto each one "Explain more" can reach, so no page
 * restates the rule.
 */
import { textFromUnknown } from "../../shared/unknown-text.js";
import { shouldRecordQueuedPersonParticipation } from "../../sidebar/operator-participation.js";
import { getUiCardById, getUiCardsRuntime, type CardRecord } from "../../ui-cards/index.js";
import { resolveCardsForReader } from "../../ui-cards/media.js";
import { checkOperatorTextWorkspaceLinksAccess } from "../../workspaces/card-workspace-links.js";
import { resolveCallerIdentity } from "../api-key-caller.js";
import { isOperatorChatConnection } from "../operator-chat-connection.js";
import {
  assertReplyAttachmentsAllowedForClient,
  resolveReaderDeviceIdForClient,
  resolveScopedProjectIdForClient,
} from "../workspace-sign-url.js";
import {
  isInternalGatewayRuntimeCaller,
  isInternalLoopbackToolCaller,
  isOwnerOperatorCaller,
} from "./agent-config-writer.js";
import { recordChatGeneration } from "./chat-generation.js";
import { isOperatorDismissCaller, operatorAnswerOrigin, operatorDismissOrigin } from "./operator-answer-origin.js";
import { resolveRespondToRequestAnswerer } from "./operator-answerer.js";
import { readRequestParams } from "./request-params.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";

const EXPLAIN_REQUEST_PARAMS: ReadonlySet<string> = new Set(["requestId"]);
const MAX_DISMISS_VIA_CHARS = 64;
const MAX_DISMISS_FROM_FIELD_CHARS = 200;
const INBOX_LIST_VIEWS = new Set(["waiting", "history"]);

function safeIsPretendProject(projectId: string): boolean {
  try {
    return isPretendProject(projectId);
  } catch {
    return false;
  }
}

function safeProjectName(projectId: string | undefined, cache?: Map<string, string | undefined>): string | undefined {
  if (!projectId) {
    return undefined;
  }
  if (cache?.has(projectId)) {
    return cache.get(projectId);
  }
  let name: string | undefined;
  try {
    const found = getProject(projectId)?.name?.trim();
    if (found) {
      name = found;
    }
  } catch {
    name = undefined;
  }
  cache?.set(projectId, name);
  return name;
}

async function handleInboxList(params: {
  raw: unknown;
  respond: GatewayRequestHandlerOptions["respond"];
  client: GatewayRequestHandlerOptions["client"];
  scope: "project" | "all";
}): Promise<void> {
  const { raw, respond, client, scope } = params;
  if (!isOperatorDismissCaller(client)) {
    return respond(false, {
      error: "operator_only",
      message: "Only the operator or an owner-minted Arc app may read the inbox.",
    });
  }
  const input = readParams(raw);
  const projectId =
    scope === "project" ? (typeof input?.projectId === "string" ? input.projectId.trim() : "") : undefined;
  if (scope === "project" && !projectId) {
    return respond(false, { error: "missing_param", message: "projectId is required" });
  }
  const rawView = input?.view === undefined ? "waiting" : input.view;
  if (typeof rawView !== "string" || !INBOX_LIST_VIEWS.has(rawView)) {
    return respond(false, {
      error: "invalid_view",
      message: "view must be 'waiting' or 'history'.",
    });
  }
  const before = readRequestCursor(input?.before);
  if (before === null) {
    return respond(false, {
      error: "invalid_before",
      message: "before must be { createdAt, id } or { updatedAt, id } from a request this method returned.",
    });
  }
  if (input?.preset !== undefined && !isInboxListPresetId(input.preset)) {
    return respond(false, {
      error: "invalid_preset",
      message: "preset must be one of 'all', 'questions', 'notices', 'flows', or 'agents'.",
    });
  }
  const parsedTagFilter = normalizeNotificationTagFilter(input?.tags ?? input?.tag);
  if (!parsedTagFilter.ok) {
    return respond(false, {
      error: "invalid_tags",
      message: "tags must be a tag string or { all?, any?, exclude? }.",
    });
  }
  const parsedRecipient = normalizeOperatorRequestRecipientFilter(input?.recipient);
  if (!parsedRecipient.ok) {
    return respond(false, {
      error: "invalid_recipient",
      message: "recipient must be 'mine', 'others', 'all', or a contact id.",
    });
  }
  try {
    const result = queryInboxView({
      view: rawView as "waiting" | "history",
      ...(projectId ? { projectId } : {}),
      preset: input.preset,
      ...(parsedTagFilter.filter ? { tags: parsedTagFilter.filter } : {}),
      recipient: parsedRecipient.recipient,
      limit: typeof input?.limit === "number" ? input.limit : undefined,
      ...(before ? { before } : {}),
      includePretend: scope === "project" && projectId ? safeIsPretendProject(projectId) : false,
      includeCounts: input?.includeCounts === true,
    });
    const nameCache = new Map<string, string | undefined>();
    // Owner callers only (gated above, as `handleInboxThread`), so a row names no more than its entry's header does.
    const agentNames = new Map<string, string>();
    const heldByRequestId = listHeldInboxRepliesByRequestIds(result.requests.map((req) => req.id));
    const requests = result.requests.map((req) => {
      const decorated = forTheInbox(req, agentNames, heldByRequestId);
      const taggedProjectId = req.tags?.find((tag) => tag.startsWith("project:"))?.slice("project:".length);
      const rowProjectId =
        decorated.projectId && decorated.projectId !== DEFAULT_PROJECT_ID
          ? decorated.projectId
          : (taggedProjectId ?? decorated.projectId);
      const projectName = safeProjectName(rowProjectId, nameCache);
      return {
        ...decorated,
        ...(rowProjectId ? { projectId: rowProjectId } : {}),
        ...(projectName ? { projectName } : {}),
      };
    });
    respond(true, {
      requests,
      hasMore: result.hasMore,
      nextCursor: result.nextCursor,
      ...(result.counts ? { counts: result.counts } : {}),
    });
  } catch (e: unknown) {
    respond(false, {
      error: "inbox_list_failed",
      message: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * Collect `ui_show` card ids referenced in an entry thread's validated `body.uiIds` or `ui_show` tool_result
 * outputs (never model-written toolCall arguments) and resolve only cards belonging to the entry's own chats.
 */
async function resolveThreadCardsForClient(
  thread: {
    body: { uiIds?: string[] } | null;
    messages: ReadonlyArray<{ parts: ReadonlyArray<Record<string, unknown>> }>;
  },
  request: Pick<OperatorRequest, "source" | "replyTo">,
  client: GatewayRequestHandlerOptions["client"],
): Promise<Record<string, Record<string, unknown>> | undefined> {
  const allowedSessions = new Set<string>();
  const askingChat = operatorRequestSourceChat(request.source)?.trim();
  if (askingChat) {
    allowedSessions.add(askingChat);
  }
  const replyChat = request.replyTo?.trim();
  if (replyChat) {
    allowedSessions.add(replyChat);
  }
  if (allowedSessions.size === 0) {
    return undefined;
  }

  const ids = new Set<string>();
  if (Array.isArray(thread.body?.uiIds)) {
    for (const id of thread.body.uiIds) {
      if (typeof id === "string" && id.trim()) {
        ids.add(id.trim());
      }
    }
  }
  const uiShowCallIds = new Set<string>();
  for (const msg of thread.messages) {
    for (const part of msg.parts) {
      if (part.type === "toolCall" && part.name === "ui_show" && typeof part.id === "string" && part.id.trim()) {
        uiShowCallIds.add(part.id.trim());
      }
    }
  }
  for (const msg of thread.messages) {
    for (const part of msg.parts) {
      if (part.type !== "tool_result" || typeof part.content !== "string") {
        continue;
      }
      const partName =
        typeof part.name === "string" ? part.name : typeof part.toolName === "string" ? part.toolName : "";
      const callId =
        typeof part.tool_use_id === "string"
          ? part.tool_use_id.trim()
          : typeof part.toolCallId === "string"
            ? part.toolCallId.trim()
            : "";
      const isUiShowResult =
        partName === "ui_show" || (callId !== "" && uiShowCallIds.has(callId)) || (partName === "" && callId === "");
      if (!isUiShowResult) {
        continue;
      }
      try {
        const parsed = JSON.parse(part.content) as { uiId?: unknown };
        if (typeof parsed?.uiId === "string" && parsed.uiId.trim()) {
          ids.add(parsed.uiId.trim());
        }
      } catch {
        /* ignore non-JSON tool result */
      }
    }
  }
  if (ids.size === 0) {
    return undefined;
  }
  const found: CardRecord[] = [];
  for (const id of ids) {
    const card = getUiCardById(id);
    if (card && allowedSessions.has(card.sessionKey)) {
      found.push(card);
    }
  }
  if (found.length === 0) {
    return undefined;
  }
  const deviceId = resolveReaderDeviceIdForClient(client);
  const resolved = await resolveCardsForReader(found, { deviceId });
  const uiRuntime = getUiCardsRuntime();
  const out: Record<string, Record<string, unknown>> = {};
  for (const card of resolved) {
    let filesWorkspaceId: string | null = null;
    if (uiRuntime?.filesWorkspace) {
      try {
        filesWorkspaceId = (await uiRuntime.filesWorkspace(card)) ?? null;
      } catch {
        filesWorkspaceId = null;
      }
    }
    out[card.uiId] = {
      ...card,
      ...(filesWorkspaceId ? { filesWorkspaceId } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

async function handleInboxThread(params: {
  raw: unknown;
  respond: GatewayRequestHandlerOptions["respond"];
  client: GatewayRequestHandlerOptions["client"];
  scope: "project" | "all";
}): Promise<void> {
  const { raw, respond, client, scope } = params;
  if (!isOperatorDismissCaller(client)) {
    return respond(false, {
      error: "operator_only",
      message: "Only the operator or an owner-minted Arc app may read an inbox thread.",
    });
  }
  const input = readParams(raw);
  const id =
    typeof input?.id === "string" && input.id.trim()
      ? input.id.trim()
      : typeof input?.requestId === "string" && input.requestId.trim()
        ? input.requestId.trim()
        : "";
  if (!id) {
    return respond(false, { error: "missing_param", message: "id is required" });
  }
  let projectId: string | undefined;
  if (scope === "project") {
    const scoped = resolveScopedProjectIdForClient(
      client,
      typeof input?.projectId === "string" ? input.projectId : undefined,
    );
    projectId = scoped.projectId;
    if (scoped.isApp && !projectId) {
      return respond(false, { error: "missing_param", message: "projectId is required" });
    }
  }
  try {
    const result = await getOperatorInboxThread(id);
    if (!result.ok) {
      return respond(false, { error: result.error });
    }
    if (result.request.heldUntil) {
      return respond(false, { error: "not_found" });
    }
    const heldByRequestId = new Map<string, InboxHeldReply[]>([[result.request.id, result.thread.heldReplies ?? []]]);
    const decorated = forTheInbox(result.request, new Map(), heldByRequestId);
    const taggedProjectId = result.request.tags?.find((tag) => tag.startsWith("project:"))?.slice("project:".length);
    const installationWide = isInstallationWideSource(result.request.source);
    // An installation-wide entry names no project, as its list row does, so its action files nothing in one.
    const entryProjectId =
      decorated.projectId && decorated.projectId !== DEFAULT_PROJECT_ID
        ? decorated.projectId
        : (taggedProjectId ?? decorated.projectId ?? (installationWide ? undefined : DEFAULT_PROJECT_ID));
    const entryIsPretend = result.request.pretend === true;

    if (scope === "all") {
      // All-projects read never returns pretend rows.
      if (entryIsPretend) {
        return respond(false, { error: "not_found" });
      }
    } else if (projectId) {
      const callerIsPretend = safeIsPretendProject(projectId);
      // An installation-wide entry is in every real project's list, so it opens from each of them.
      const inThisList = entryProjectId === projectId || (!callerIsPretend && installationWide);
      if (!inThisList || callerIsPretend !== entryIsPretend) {
        return respond(false, { error: "not_found" });
      }
    }
    const projectName = safeProjectName(entryProjectId);
    const cardsById = await resolveThreadCardsForClient(result.thread, result.request, client);
    respond(true, {
      ...result.thread,
      request: {
        ...decorated,
        ...(entryProjectId ? { projectId: entryProjectId } : {}),
        ...(projectName ? { projectName } : {}),
      },
      ...(cardsById ? { cardsById } : {}),
    });
  } catch (e: unknown) {
    respond(false, {
      error: "inbox_thread_failed",
      message: e instanceof Error ? e.message : String(e),
    });
  }
}

function sanitizeDismissFrom(raw: unknown): OperatorAnswerSender | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const senderId =
    typeof obj.senderId === "string" && obj.senderId.trim()
      ? obj.senderId.trim().slice(0, MAX_DISMISS_FROM_FIELD_CHARS)
      : undefined;
  const displayName =
    typeof obj.displayName === "string" && obj.displayName.trim()
      ? obj.displayName.trim().slice(0, MAX_DISMISS_FROM_FIELD_CHARS)
      : undefined;
  const conversationId =
    typeof obj.conversationId === "string" && obj.conversationId.trim()
      ? obj.conversationId.trim().slice(0, MAX_DISMISS_FROM_FIELD_CHARS)
      : undefined;
  if (!senderId && !displayName && !conversationId) {
    return undefined;
  }
  return {
    ...(senderId ? { senderId } : {}),
    ...(displayName ? { displayName } : {}),
    ...(conversationId ? { conversationId } : {}),
  };
}

/** Absent is `undefined`; present but not a cursor is `null`, a refusal. */
function readRequestCursor(value: unknown): (OperatorRequestCursor & { updatedAt?: string }) | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const { createdAt, updatedAt, id } = value as Record<string, unknown>;
  const ts =
    typeof updatedAt === "string" && updatedAt
      ? updatedAt
      : typeof createdAt === "string" && createdAt
        ? createdAt
        : "";
  if (!ts || typeof id !== "string" || !id) {
    return null;
  }
  return {
    createdAt: typeof createdAt === "string" && createdAt ? createdAt : ts,
    ...(typeof updatedAt === "string" && updatedAt ? { updatedAt } : {}),
    id,
  };
}

function withProjectId<
  T extends {
    source: OperatorRequestSource;
    action?: OperatorRequestAction;
  },
>(request: T): T & { projectId?: string } {
  const actionProjectId = request.action?.kind === "open_chat" ? request.action.projectId : undefined;
  return {
    ...request,
    projectId: actionProjectId ?? projectIdForOperatorRequest(request.source),
  };
}

function buildOptionDetails(request: OperatorRequest): InboxEntryOption[] | undefined {
  if (!request.options || request.options.length === 0) {
    return undefined;
  }
  if (!request.optionEffects && !request.optionFromCard && !request.optionMeta) {
    return undefined;
  }
  return request.options.map((label) => {
    const meta = request.optionMeta?.[label];
    return {
      label,
      ...(request.optionEffects?.[label] ? { effect: request.optionEffects[label] } : {}),
      ...(meta?.icon ? { icon: meta.icon } : {}),
      ...(meta?.colour ? { colour: meta.colour } : {}),
      ...(request.optionFromCard?.[label] ? { fromCard: request.optionFromCard[label] } : {}),
    };
  });
}

function workspaceBelongsToProject(workspaceId: string, projectId: string): boolean {
  try {
    const project = getProject(projectId);
    if (!project) {
      return false;
    }
    if (project.defaultWorkspaceId === workspaceId) {
      return true;
    }
    return getProjectLink(projectId, "workspace", workspaceId) !== null;
  } catch {
    return false;
  }
}

/**
 * A request as the inbox reads it: its canonical `inboxKind`, its project,
 * `explainable: true` when "Explain more" can reach a chat (`operatorRequestExplainable`),
 * `conversationState` when an operator reply turn has been sent, and structured
 * `optionDetails` when options carry effects or lifted card origins.
 */
/**
 * The asking agent's own name, as the entry's header names it (`inspectReplyTarget` in `inbox-reply-bridge.ts`), so a
 * list row and its entry agree; the id when the agent has no name or the read fails. A list reads each agent once.
 */
function inboxAgentName(agentId: string, names: Map<string, string>): string {
  const cached = names.get(agentId);
  if (cached !== undefined) {
    return cached;
  }
  let name = agentId;
  try {
    name = resolveOwnAgentName(loadConfig(), agentId) ?? agentId;
  } catch {
    name = agentId;
  }
  names.set(agentId, name);
  return name;
}

/**
 * An agent's request carries its agent's name on `source.agentName`, so the Inbox list names the agent, not the chat.
 * Only for the callers the entry's header answers (`isOperatorDismissCaller`, as `operator.inboxThread`): they pass a
 * name map, and every other caller passes none and gets the row as stored.
 */
function withAgentName<T extends { source: OperatorRequestSource }>(request: T, names?: Map<string, string>): T {
  const { source } = request;
  if (!names || source.kind !== "agent" || typeof source.agentId !== "string" || !source.agentId.trim()) {
    return request;
  }
  return { ...request, source: { ...source, agentName: inboxAgentName(source.agentId.trim(), names) } };
}

function earliestWaitingAttemptIso(heldReplies: readonly InboxHeldReply[]): string | undefined {
  let earliestMs: number | undefined;
  let earliestIso: string | undefined;
  for (const item of heldReplies) {
    if (item.state !== "waiting" || !item.nextAttemptAt) {
      continue;
    }
    const ms = Date.parse(item.nextAttemptAt);
    if (Number.isFinite(ms) && (earliestMs === undefined || ms < earliestMs)) {
      earliestMs = ms;
      earliestIso = item.nextAttemptAt;
    }
  }
  return earliestIso;
}

function forTheInbox(
  request: OperatorRequest,
  names?: Map<string, string>,
  heldByRequestId?: ReadonlyMap<string, InboxHeldReply[]>,
): OperatorRequest & {
  inboxKind: InboxItemKind;
  unread: boolean;
  projectId?: string;
  explainable?: true;
  conversationState?: InboxConversationState;
  nextAttemptAt?: string;
  optionDetails?: InboxEntryOption[];
} {
  const heldReplies = heldByRequestId
    ? (heldByRequestId.get(request.id) ?? [])
    : listHeldInboxRepliesForRequest(request.id);
  const hasHeldReply = heldReplies.some((entry) => entry.state === "held");
  const nextAttemptAt = hasHeldReply ? undefined : earliestWaitingAttemptIso(heldReplies);
  const hasWaitingReply = !hasHeldReply && heldReplies.some((entry) => entry.state === "waiting");
  const conversationState = computeOperatorConversationState(request, Date.now(), {
    hasHeldReply,
    hasWaitingReply,
  });
  const optionDetails = buildOptionDetails(request);
  return {
    ...withAgentName(withProjectId(request), names),
    unread: request.unread === true,
    inboxKind: classifyInboxItem(request),
    ...(operatorRequestExplainable(request) ? { explainable: true as const } : {}),
    ...(conversationState ? { conversationState } : {}),
    ...(nextAttemptAt ? { nextAttemptAt } : {}),
    ...(optionDetails ? { optionDetails } : {}),
  };
}

function coerceTarget(obj: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string") {
      out[k] = v;
    } else if (v != null) {
      out[k] = textFromUnknown(v);
    }
  }
  return out;
}

/** The plugin handed each handler an untyped `params`; keep that reading. */
function readParams(raw: unknown): Record<string, any> {
  return (raw ?? {}) as Record<string, any>;
}

/**
 * Who answered, as the request records it. A harness is its key's contact and
 * name, on `via: "mcp"`, whatever the params say: the answer is its word, not
 * the operator's, and the params are the harness's to write. An Arc app is the
 * operator answering from that app, on `via: "arc-app"` with the app's key and
 * title, whatever the params say. Every other caller answers as before, the
 * channel it names or `in-app`. The same rule
 * exec approvals follow (`exec-approval.ts`): the resolver is the client.
 */
function resolveAnswerer(
  client: GatewayRequestHandlerOptions["client"],
  params: Record<string, any>,
): { via: string; from?: OperatorAnswerSender } {
  // An app's answer is the operator's, from that app: the gateway marks it from the connection (`appAnswerer`).
  const answeredInApp = appAnswerer(client);
  if (answeredInApp) {
    return answeredInApp;
  }
  const identity = resolveCallerIdentity(client);
  if (identity.kind === "api-key") {
    return {
      via: MCP_HARNESS_CHANNEL,
      from: { senderId: identity.caller.contactId, displayName: identity.caller.displayName },
    };
  }
  return { via: params?.via ?? "in-app", from: params?.from };
}

function safeListUnverifiedOperatorChannelRows() {
  try {
    return listUnverifiedOperatorChannelRows();
  } catch {
    return [];
  }
}

/**
 * Who vouches for channel targets saved through `operator.setConfig`.
 * Only an operator-authenticated UI connection (`isOperatorChatConnection`)
 * stamps `"operator"`; every other caller adds the row without vouching for it.
 */
function resolveConfigVerifier(client: GatewayRequestHandlerOptions["client"]): string {
  if (isOperatorChatConnection(client)) {
    return OPERATOR_VERIFIER;
  }
  const identity = resolveCallerIdentity(client);
  if (identity.kind === "api-key") {
    return `api-key:${identity.caller.keyId}`;
  }
  return agentVerifier(client?.connect?.client?.id);
}

/** The source a caller names for its request. `installationWide` is Arc's own mark, so it is never taken from a caller. */
function callerRequestSource(raw: unknown): OperatorRequestSource {
  if (!raw || typeof raw !== "object") {
    return (raw as OperatorRequestSource | null | undefined) ?? { kind: "agent", agentId: "ui" };
  }
  const source = { ...(raw as OperatorRequestSource) };
  if ("installationWide" in source) {
    delete source.installationWide;
  }
  return source;
}

export const operatorHandlers: GatewayRequestHandlers = {
  "operator.ask": async ({ params: raw, respond, client }) => {
    if (client && !isOperatorDismissCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      return respond(false, {
        error: "operator_only",
        message: "Only an owner connection or internal runtime caller may create operator requests.",
      });
    }
    const params = readParams(raw);
    if (params?.urgency !== undefined && !isAcceptedNotificationLevel(params.urgency)) {
      return respond(false, {
        error: "bad_urgency",
        message:
          "urgency must be 'urgent', 'normal', or 'low' (legacy aliases 'critical', 'quiet', 'fyi' are also accepted).",
      });
    }
    const urgency: Urgency = normalizeNotificationLevel(
      typeof params?.urgency === "string" ? params.urgency : undefined,
    );
    const reasonCheck = validateUrgentReason(urgency, params?.reason);
    if (!reasonCheck.ok) {
      return respond(false, { error: reasonCheck.error, message: reasonCheck.message });
    }
    const parsedTags =
      params?.tags === undefined
        ? { ok: true as const, tags: undefined }
        : Array.isArray(params.tags)
          ? parseFreeFormNotificationTags(params.tags)
          : { ok: false as const, error: "invalid_tag_type" };
    if (!parsedTags.ok) {
      return respond(false, {
        error: "invalid_tags",
        message: `Invalid tags: ${parsedTags.error}`,
      });
    }
    try {
      const result = await askOperator({
        question: String(params?.question ?? ""),
        context: params?.context,
        source: callerRequestSource(params?.source),
        urgency,
        ...(reasonCheck.reason ? { reason: reasonCheck.reason } : {}),
        timeoutMs: typeof params?.timeoutMs === "number" ? params.timeoutMs : undefined,
        channels: Array.isArray(params?.channels) ? params.channels : undefined,
        ...(Array.isArray(params?.options) ? { options: params.options } : {}),
        ...(parsedTags.tags && parsedTags.tags.length > 0 ? { tags: parsedTags.tags } : {}),
      });
      respond(true, result);
    } catch (e: any) {
      respond(false, { error: "ask_failed", message: e?.message ?? String(e) });
    }
  },

  "operator.respondToRequest": async ({ params: raw, respond, client }) => {
    if (
      client &&
      !isOperatorDismissCaller(client) &&
      !isInternalLoopbackToolCaller(client) &&
      !client.internal?.apiKeyCaller
    ) {
      return respond(false, {
        ok: false,
        error: "operator_only",
        message: "Only an owner connection may answer operator requests.",
      });
    }
    const params = readParams(raw);
    let revision: number | undefined;
    if (params?.revision !== undefined) {
      if (typeof params.revision !== "number" || !Number.isInteger(params.revision) || params.revision < 1) {
        return respond(false, {
          ok: false,
          sourceHandled: false,
          error: "invalid_revision",
          message: "revision must be a positive integer.",
        });
      }
      revision = params.revision;
    }
    try {
      const result = await respondToOperatorRequest({
        requestId: params?.requestId,
        token: params?.token,
        answer: String(params?.answer ?? ""),
        ...(revision !== undefined ? { revision } : {}),
        ...resolveRespondToRequestAnswerer(client, params),
        // The operator's own answer carries the operator's origin into the asking chat; read from the connection only.
        ...operatorAnswerOrigin(client),
        ...(isOperatorChatConnection(client) ? { overOperatorConnection: true as const } : {}),
      });
      respond(result.ok, {
        ...result,
        ...(result.request ? { request: forTheInbox(result.request) } : {}),
      });
    } catch (e: any) {
      respond(false, { error: "respond_failed", message: e?.message ?? String(e) });
    }
  },

  // "Explain more" on a question (Frank, 26 Nov 2026): not an answer. The
  // asking chat is asked to explain it, at most once a minute; a press within
  // the minute answers `explained: false`. Where it was pressed is the
  // connection's, as for an answer: an app's press is marked as from that app.
  "operator.explainRequest": async ({ params: raw, respond, client }) => {
    if (client && !isOperatorDismissCaller(client)) {
      return respond(false, {
        ok: false,
        error: "operator_only",
        message: "Only an owner connection may request an explanation.",
      });
    }
    const params = readRequestParams(raw, EXPLAIN_REQUEST_PARAMS, "operator.explainRequest");
    if (!params.ok) {
      return respond(false, { error: "invalid_params", message: params.message });
    }
    const id = typeof params.value.requestId === "string" ? params.value.requestId.trim() : "";
    if (!id) {
      return respond(false, { error: "missing_param", message: "requestId is required" });
    }
    try {
      const result = await explainOperatorRequest({
        requestId: id,
        ...resolveAnswerer(client, {}),
        ...(isOperatorChatConnection(client) ? {} : { explainOrigin: "api" as const }),
      });
      respond(result.ok, result.ok ? { ok: true, explained: result.explained } : { ok: false, error: result.error });
    } catch (e: unknown) {
      respond(false, {
        error: "explain_failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  },

  "operator.dismissRequest": async ({ params: raw, respond, client }) => {
    if (!isOperatorDismissCaller(client)) {
      return respond(false, {
        error: "operator_only",
        message: "Only the operator or an Arc app may dismiss an inbox entry.",
      });
    }
    const params = readParams(raw);
    const requestId = typeof params?.requestId === "string" ? params.requestId.trim() : "";
    if (!requestId) {
      return respond(false, { error: "missing_param", message: "requestId is required" });
    }
    if (params?.undoWindowMs !== undefined && typeof params.undoWindowMs !== "number") {
      return respond(false, {
        error: "invalid_undo_window",
        message: "undoWindowMs must be a number between 0 and 30000.",
      });
    }
    const reason = typeof params?.reason === "string" ? params.reason.trim().slice(0, 500) : undefined;
    const sanitizedVia =
      typeof params?.via === "string" && params.via.trim()
        ? params.via.trim().slice(0, MAX_DISMISS_VIA_CHARS)
        : "in-app";
    const sanitizedFrom = sanitizeDismissFrom(params?.from);
    try {
      const result = await dismissOperatorRequest({
        requestId,
        ...resolveAnswerer(client, { via: sanitizedVia, from: sanitizedFrom }),
        ...operatorDismissOrigin(client),
        ...(reason ? { reason } : {}),
        ...(typeof params?.undoWindowMs === "number" ? { undoWindowMs: params.undoWindowMs } : {}),
      });
      respond(result.ok, result.ok && result.request ? { ok: true, request: forTheInbox(result.request) } : result);
    } catch (e: unknown) {
      respond(false, {
        error: "dismiss_failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  },

  "operator.undoDismiss": async ({ params: raw, respond, client }) => {
    if (!isOperatorDismissCaller(client)) {
      return respond(false, {
        error: "operator_only",
        message: "Only the operator or an Arc app may undo a dismissal.",
      });
    }
    const params = readParams(raw);
    const requestId = typeof params?.requestId === "string" ? params.requestId.trim() : "";
    if (!requestId) {
      return respond(false, { error: "missing_param", message: "requestId is required" });
    }
    try {
      const result = await undoDismissOperatorRequest({ requestId });
      const heldByRequestId = result.request ? listHeldInboxRepliesByRequestIds([result.request.id]) : undefined;
      respond(
        result.ok,
        result.ok && result.request
          ? { ok: true, request: forTheInbox(result.request, new Map(), heldByRequestId) }
          : {
              ...result,
              ...(result.request ? { request: forTheInbox(result.request, new Map(), heldByRequestId) } : {}),
            },
      );
    } catch (e: unknown) {
      respond(false, {
        error: "undo_dismiss_failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  },

  // In-entry conversational reply: queues a follow-up turn (never a steer) to
  // the entry's same-agent reply target without settling the entry. Operator
  // and this installation's owner-minted Arc apps only (`isOperatorDismissCaller`).
  "operator.replyToRequest": async ({ params: raw, respond, client }) => {
    if (!isOperatorDismissCaller(client)) {
      return respond(false, {
        error: "operator_only",
        message: "Only the operator or an Arc app may reply to an inbox entry.",
      });
    }
    const params = readParams(raw);
    const requestId = typeof params?.requestId === "string" ? params.requestId.trim() : "";
    if (!requestId) {
      return respond(false, { error: "missing_param", message: "requestId is required" });
    }
    const beside = validateReplyAttachments(params?.attachments);
    if (!beside.ok) {
      return respond(false, { error: beside.error, message: beside.message });
    }
    // Files named in the words count as attached, as in a chat, and are held to the same checks.
    const lifted = liftAttachmentManifest(
      typeof params?.message === "string" ? params.message : "",
      beside.attachments,
    );
    const message = lifted.text;
    const attachmentsCheck = validateReplyAttachments(lifted.attachments);
    if (!attachmentsCheck.ok) {
      return respond(false, { error: attachmentsCheck.error, message: attachmentsCheck.message });
    }
    const attachments = attachmentsCheck.attachments;
    if (!message.trim() && (!attachments || attachments.length === 0)) {
      return respond(false, { error: "missing_param", message: "message or attachments is required" });
    }
    if (attachments && attachments.length > 0 && !isOwnerOperatorCaller(client)) {
      return respond(false, {
        error: "operator_only",
        message: "Only the operator or an owner-minted Arc app may attach files to an inbox reply.",
      });
    }
    const attachmentScope = assertReplyAttachmentsAllowedForClient(client, attachments, workspaceBelongsToProject);
    if (!attachmentScope.ok) {
      return respond(false, {
        error: attachmentScope.error,
        message: attachmentScope.message,
      });
    }
    const sanitizedVia =
      typeof params?.via === "string" && params.via.trim()
        ? params.via.trim().slice(0, MAX_DISMISS_VIA_CHARS)
        : "in-app";
    const sanitizedFrom = sanitizeDismissFrom(params?.from);
    const idempotencyKey =
      typeof params?.idempotencyKey === "string" && params.idempotencyKey.trim()
        ? params.idempotencyKey.trim().slice(0, 128)
        : undefined;
    const origin = operatorDismissOrigin(client);
    try {
      const result = await replyToOperatorRequest({
        requestId,
        message,
        ...(attachments ? { attachments } : {}),
        ...resolveAnswerer(client, { via: sanitizedVia, from: sanitizedFrom }),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(origin.dismissedAsOperator ? { repliedAsOperator: true as const } : {}),
      });
      if (
        result.ok &&
        result.sessionKey &&
        shouldRecordQueuedPersonParticipation({ client, appIsOwner: appIsTheOperator(client) })
      ) {
        const replyAgentId = resolveAgentIdFromSessionKey(result.sessionKey);
        recordChatGeneration({ sessionKey: result.sessionKey, agentId: replyAgentId, warn: () => {} });
      }
      respond(
        result.ok,
        result.ok && result.request
          ? {
              ok: true,
              requestId: result.requestId,
              runId: result.runId,
              userMessageId: result.userMessageId,
              sessionKey: result.sessionKey,
              replyTurnAt: result.replyTurnAt,
              request: forTheInbox(result.request),
            }
          : {
              ...result,
              ...(result.request ? { request: forTheInbox(result.request) } : {}),
            },
      );
    } catch (e: unknown) {
      respond(false, {
        error: "reply_failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  },

  "operator.retryHeldReply": async ({ params: raw, respond, client }) => {
    if (!isOperatorDismissCaller(client)) {
      return respond(false, {
        error: "operator_only",
        message: "Only the operator or an Arc app may retry a held inbox reply.",
      });
    }
    const params = readParams(raw);
    const requestId = typeof params?.requestId === "string" ? params.requestId.trim() : "";
    if (!requestId) {
      return respond(false, { error: "missing_param", message: "requestId is required" });
    }
    const idempotencyKey =
      typeof params?.idempotencyKey === "string" && params.idempotencyKey.trim()
        ? params.idempotencyKey.trim().slice(0, 256)
        : undefined;
    const deliveryId =
      typeof params?.deliveryId === "string" && params.deliveryId.trim()
        ? params.deliveryId.trim().slice(0, 128)
        : undefined;
    try {
      const result = await retryHeldOperatorReply({
        requestId,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(deliveryId ? { deliveryId } : {}),
      });
      const heldByRequestId = result.request ? listHeldInboxRepliesByRequestIds([result.request.id]) : undefined;
      respond(
        result.ok,
        result.ok
          ? {
              ok: true,
              requestId: result.requestId,
              deliveryId: result.deliveryId,
              idempotencyKey: result.idempotencyKey,
              runId: result.runId,
              request: forTheInbox(result.request, new Map(), heldByRequestId),
            }
          : {
              ...result,
              ...(result.request ? { request: forTheInbox(result.request, new Map(), heldByRequestId) } : {}),
            },
      );
    } catch (e: unknown) {
      respond(false, {
        error: "retry_held_reply_failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  },

  "operator.discardHeldReply": async ({ params: raw, respond, client }) => {
    if (!isOperatorDismissCaller(client)) {
      return respond(false, {
        error: "operator_only",
        message: "Only the operator or an Arc app may discard a held inbox reply.",
      });
    }
    const params = readParams(raw);
    const requestId = typeof params?.requestId === "string" ? params.requestId.trim() : "";
    if (!requestId) {
      return respond(false, { error: "missing_param", message: "requestId is required" });
    }
    const idempotencyKey =
      typeof params?.idempotencyKey === "string" && params.idempotencyKey.trim()
        ? params.idempotencyKey.trim().slice(0, 256)
        : undefined;
    const deliveryId =
      typeof params?.deliveryId === "string" && params.deliveryId.trim()
        ? params.deliveryId.trim().slice(0, 128)
        : undefined;
    try {
      const result = await discardHeldOperatorReply({
        requestId,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(deliveryId ? { deliveryId } : {}),
      });
      const heldByRequestId = result.request ? listHeldInboxRepliesByRequestIds([result.request.id]) : undefined;
      respond(
        result.ok,
        result.ok
          ? {
              ok: true,
              requestId: result.requestId,
              deliveryId: result.deliveryId,
              idempotencyKey: result.idempotencyKey,
              request: forTheInbox(result.request, new Map(), heldByRequestId),
            }
          : {
              ...result,
              ...(result.request ? { request: forTheInbox(result.request, new Map(), heldByRequestId) } : {}),
            },
      );
    } catch (e: unknown) {
      respond(false, {
        error: "discard_held_reply_failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  },

  "operator.cancelRequest": async ({ params: raw, respond, client }) => {
    if (client && !isOperatorDismissCaller(client)) {
      return respond(false, {
        ok: false,
        error: "operator_only",
        message: "Only an owner connection may cancel an operator request.",
      });
    }
    const params = readParams(raw);
    // An app's cancel is the operator's from that app, its reason the gateway's own, never what the app sent.
    const cancelledInApp = appAnswerer(client);
    if (!cancelledInApp && isVaultDecisionCancelReason(params?.reason)) {
      return respond(false, {
        error: "reserved_cancel_reason",
        message: "Vault decision reasons are recorded by the Vault only.",
      });
    }
    try {
      const result = await cancelOperatorRequest({
        requestId: params?.requestId,
        reason: cancelledInApp
          ? `cancelled by the operator from the ${cancelledInApp.from.displayName} app`
          : (params?.reason ?? "cancelled_by_operator"),
        ...resolveAnswerer(client, {}),
        ...(isOperatorChatConnection(client)
          ? { cancelledAsOperator: true as const }
          : { cancelOrigin: "api" as const }),
      });
      respond(result.ok, result);
    } catch (e: any) {
      respond(false, { error: "cancel_failed", message: e?.message ?? String(e) });
    }
  },

  "operator.claimAction": async ({ params: raw, respond, client }) => {
    if (client && !isOperatorDismissCaller(client)) {
      return respond(false, {
        ok: false,
        error: "operator_only",
        message: "Only an owner connection may claim an operator action.",
      });
    }
    const params = readParams(raw);
    try {
      const result = claimOperatorRequestAction({
        requestId: typeof params?.requestId === "string" ? params.requestId : "",
      });
      respond(result.ok, result);
    } catch (e: any) {
      respond(false, { error: "claim_action_failed", message: e?.message ?? String(e) });
    }
  },

  "operator.finaliseAction": async ({ params: raw, respond, client }) => {
    if (client && !isOperatorDismissCaller(client)) {
      return respond(false, {
        ok: false,
        error: "operator_only",
        message: "Only an owner connection may finalise an operator action.",
      });
    }
    const params = readParams(raw);
    try {
      const result = await finaliseOperatorRequestAction({
        requestId: typeof params?.requestId === "string" ? params.requestId : "",
        claimToken: typeof params?.claimToken === "string" ? params.claimToken : "",
      });
      respond(result.ok, result);
    } catch (e: any) {
      respond(false, { error: "finalise_action_failed", message: e?.message ?? String(e) });
    }
  },

  "operator.releaseAction": async ({ params: raw, respond, client }) => {
    if (client && !isOperatorDismissCaller(client)) {
      return respond(false, {
        ok: false,
        error: "operator_only",
        message: "Only an owner connection may release an operator action.",
      });
    }
    const params = readParams(raw);
    try {
      const result = releaseOperatorRequestAction({
        requestId: typeof params?.requestId === "string" ? params.requestId : "",
        claimToken: typeof params?.claimToken === "string" ? params.claimToken : "",
      });
      respond(result.ok, result);
    } catch (e: any) {
      respond(false, { error: "release_action_failed", message: e?.message ?? String(e) });
    }
  },

  "operator.listRequests": async ({ params: raw, respond, client }) => {
    if (
      client &&
      !isOperatorDismissCaller(client) &&
      !isInternalLoopbackToolCaller(client) &&
      !client.internal?.apiKeyCaller
    ) {
      return respond(false, {
        ok: false,
        error: "operator_only",
        message: "Only an owner connection may read operator requests.",
      });
    }
    const params = readParams(raw);
    // `after` is the last request the reader saw (`createdAt` and `id`, both
    // from a row it was given); with it the list reads forward, oldest first.
    const after = readRequestCursor(params?.after);
    if (after === null) {
      return respond(false, {
        error: "invalid_after",
        message: "after must be { createdAt, id } from a request this method returned.",
      });
    }
    const before = readRequestCursor(params?.before);
    if (before === null) {
      return respond(false, {
        error: "invalid_before",
        message: "before must be { createdAt, id } from a request this method returned.",
      });
    }
    if (params?.view !== undefined && !isInboxView(params.view)) {
      return respond(false, {
        error: "invalid_view",
        message: "view must be one of 'bell', 'needs-you', 'org-popup', 'alerts-history', 'waiting', or 'history'.",
      });
    }
    if (params?.preset !== undefined && !isInboxListPresetId(params.preset)) {
      return respond(false, {
        error: "invalid_preset",
        message: "preset must be one of 'all', 'questions', 'notices', 'flows', or 'agents'.",
      });
    }
    const projectId =
      typeof params?.projectId === "string" && params.projectId.trim() ? params.projectId.trim() : undefined;
    const parsedTagFilter = normalizeNotificationTagFilter(params?.tags ?? params?.tag);
    if (!parsedTagFilter.ok) {
      return respond(false, {
        error: "invalid_tags",
        message: "tags must be a tag string or { all?, any?, exclude? }.",
      });
    }
    const parsedRecipient = normalizeOperatorRequestRecipientFilter(params?.recipient);
    if (!parsedRecipient.ok) {
      return respond(false, {
        error: "invalid_recipient",
        message: "recipient must be 'mine', 'others', 'all', or a contact id.",
      });
    }
    try {
      if (params?.view !== undefined) {
        const result = queryInboxView({
          view: params.view,
          preset: params.preset,
          ...(projectId ? { projectId } : {}),
          ...(parsedTagFilter.filter ? { tags: parsedTagFilter.filter } : {}),
          recipient: parsedRecipient.recipient,
          limit: typeof params?.limit === "number" ? params.limit : undefined,
          ...(before ? { before } : {}),
          includeCounts: params?.includeCounts === true,
        });
        const heldByRequestId = listHeldInboxRepliesByRequestIds(result.requests.map((request) => request.id));
        return respond(true, {
          requests: result.requests.map((request) => forTheInbox(request, undefined, heldByRequestId)),
          hasMore: result.hasMore,
          nextCursor: result.nextCursor,
          ...(result.counts ? { counts: result.counts } : {}),
        });
      }
      const combinedTags = mergeNotificationTagFilters(
        resolveInboxPresetTagFilter(params?.preset),
        parsedTagFilter.filter,
      );
      const rawRequests = listOperatorRequests({
        status: params?.status,
        limit: typeof params?.limit === "number" ? params.limit : undefined,
        ...(after ? { after } : {}),
        ...(combinedTags ? { tags: combinedTags } : {}),
        recipient: parsedRecipient.recipient,
        // The notices the bell still shows (#880); they are closed rows, so no
        // status finds them.
        ...(params?.unreadNotices === true ? { unreadNotices: true } : {}),
      });
      const heldByRequestId = listHeldInboxRepliesByRequestIds(rawRequests.map((request) => request.id));
      const requests = rawRequests.map((request) => forTheInbox(request, undefined, heldByRequestId));
      respond(true, { requests });
    } catch (e: any) {
      respond(false, { error: "list_failed", message: e?.message ?? String(e) });
    }
  },

  // Project-scoped inbox list for Live arc and the operator UI: waiting or
  // history, filtered to one project's own entries (indexed `project:<id>` tag)
  // and the installation-wide ones (`scope:installation`).
  // Pretend rows appear only when querying a pretend project, never in a real
  // project's list. Downloaded apps are refused at the app method fence.
  "operator.inboxList": async ({ params: raw, respond, client }) => {
    await handleInboxList({ raw, respond, client, scope: "project" });
  },

  // Instance-wide all-projects inbox list for the operator UI and this
  // installation's own apps (outside pretend projects). Returns every project's
  // rows with `projectId` and `projectName`, and never returns pretend rows.
  // Downloaded apps and pretend-project apps are refused by the existing fences.
  "operator.inboxListAll": async ({ params: raw, respond, client }) => {
    await handleInboxList({ raw, respond, client, scope: "all" });
  },

  // Project-scoped thread read for an inbox entry: returns only this entry's
  // opening body, pointed operator replies, and each pointed run's filtered
  // assistant output (text, cards, images, files; no tool steps). Read-only:
  // never creates a session.
  "operator.inboxThread": async ({ params: raw, respond, client }) => {
    await handleInboxThread({ raw, respond, client, scope: "project" });
  },

  // Instance-wide all-projects thread read for Arc's own apps when the host says
  // `allProjects: true`. Refused to downloaded apps and pretend-project apps by
  // the existing fences; never returns pretend rows.
  "operator.inboxThreadAll": async ({ params: raw, respond, client }) => {
    await handleInboxThread({ raw, respond, client, scope: "all" });
  },

  // The operator read notices in the bell (#880), opened a revised inbox entry
  // (clearing `updatedMark`), or marked a waiting entry unread (`unread: true`).
  // Operator-only caller gate (same as dismiss).
  "operator.markNoticesRead": async ({ params: raw, respond, client }) => {
    if (!isOperatorDismissCaller(client)) {
      return respond(false, {
        error: "operator_only",
        message: "Only the operator or an Arc app may mark inbox entries read.",
      });
    }
    const params = readParams(raw);
    if (params?.unread !== undefined && typeof params.unread !== "boolean") {
      return respond(false, { error: "invalid_params", message: "unread must be a boolean" });
    }
    const requestIds = Array.isArray(params?.requestIds)
      ? params.requestIds.filter((id: unknown): id is string => typeof id === "string" && id.trim().length > 0)
      : typeof params?.requestId === "string" && params.requestId.trim()
        ? [params.requestId.trim()]
        : [];
    if (requestIds.length === 0) {
      return respond(false, { error: "missing_param", message: "requestIds is required" });
    }
    try {
      respond(true, markOperatorNoticesRead(requestIds, params?.unread === true ? { unread: true } : undefined));
    } catch (e: any) {
      respond(false, { error: "mark_read_failed", message: e?.message ?? String(e) });
    }
  },

  "operator.getRequest": async ({ params: raw, respond, client }) => {
    if (
      client &&
      !isOperatorDismissCaller(client) &&
      !isInternalLoopbackToolCaller(client) &&
      !client.internal?.apiKeyCaller
    ) {
      return respond(false, {
        ok: false,
        error: "operator_only",
        message: "Only an owner connection may read operator requests.",
      });
    }
    const params = readParams(raw);
    try {
      const request = getOperatorRequest(params?.requestId);
      if (!request) {
        return respond(false, {
          error: "not_found",
          message: `Operator request ${String(params?.requestId ?? "")} not found.`,
        });
      }
      respond(true, { request: forTheInbox(request) });
    } catch (e: any) {
      respond(false, { error: "get_failed", message: e?.message ?? String(e) });
    }
  },

  "operator.getConfig": async ({ respond, client }) => {
    if (client && (!isOwnerOperatorCaller(client) || client.internal?.apiKeyCaller)) {
      return respond(false, {
        error: "owner_only",
        message: "Only the owner's own connection can read operator notification config.",
      });
    }
    try {
      const parsed = readOperatorChannelConfig();
      const hold = normalizeStoredInboxHoldSettings(parsed);
      const unverifiedChannels = safeListUnverifiedOperatorChannelRows();
      respond(true, {
        channels: normaliseChannelTargets(parsed.channels),
        routing: parsed.routing ?? {},
        inboxHoldMinutes: hold.inboxHoldMinutes,
        inboxHoldMaxMinutes: hold.inboxHoldMaxMinutes,
        ...(unverifiedChannels.length > 0 ? { unverifiedChannels } : {}),
      });
    } catch (e: any) {
      respond(false, { error: "get_config_failed", message: e?.message ?? String(e) });
    }
  },

  // setConfig replaces wholesale per channel id. Clients send either:
  //   - an array of targets (canonical: `[{chat_id, label}, {chat_id}]`)
  //   - a single target object (legacy shortcut; wrapped to a one-element array)
  //   - `null` to disable the channel entirely
  // Routing is merged per urgency tier.
  // Hold timings (`inboxHoldMinutes`, `inboxHoldMaxMinutes`) are validated and
  // merged against existing values when omitted.
  "operator.setConfig": async ({ params: raw, respond, client }) => {
    // Where the operator's alerts go is the owner's to set: a write-only device or an app no owner minted would
    // otherwise drop or redirect the operator-verified rows.
    if (!isOwnerOperatorCaller(client)) {
      return respond(false, {
        error: "owner_only",
        message: "Only the owner's own connection can change where operator alerts go",
      });
    }
    const params = readParams(raw);
    try {
      const existing = readOperatorChannelConfig();
      const existingHold = normalizeStoredInboxHoldSettings(existing);
      const holdCheck = validateInboxHoldSettingsUpdate(
        {
          inboxHoldMinutes: params?.inboxHoldMinutes,
          inboxHoldMaxMinutes: params?.inboxHoldMaxMinutes,
        },
        existingHold,
      );
      if (!holdCheck.ok) {
        return respond(false, { error: holdCheck.error, message: holdCheck.message });
      }
      const mergedChannels = normaliseChannelTargets(existing.channels);

      if (params?.channels && typeof params.channels === "object") {
        for (const [id, value] of Object.entries(params.channels)) {
          if (value === null) {
            delete mergedChannels[id];
          } else if (Array.isArray(value)) {
            const arr = value.filter((v): v is Record<string, unknown> => v !== null && typeof v === "object");
            if (arr.length === 0) {
              delete mergedChannels[id];
            } else {
              mergedChannels[id] = arr.map((v) => coerceTarget(v));
            }
          } else if (value && typeof value === "object") {
            mergedChannels[id] = [coerceTarget(value as Record<string, unknown>)];
          }
        }
      }

      const mergedRouting = mergeOperatorRouting(
        existing.routing,
        params?.routing && typeof params.routing === "object" ? (params.routing as Record<string, unknown>) : undefined,
      );

      const next = {
        channels: mergedChannels,
        routing: mergedRouting,
        inboxHoldMinutes: holdCheck.value.inboxHoldMinutes,
        inboxHoldMaxMinutes: holdCheck.value.inboxHoldMaxMinutes,
      };
      await writeOperatorChannelConfig(next, undefined, { verifiedBy: resolveConfigVerifier(client) });
      const unverifiedChannels = safeListUnverifiedOperatorChannelRows();
      respond(true, {
        ...next,
        ...(unverifiedChannels.length > 0 ? { unverifiedChannels } : {}),
      });
    } catch (e: any) {
      respond(false, { error: "set_config_failed", message: e?.message ?? String(e) });
    }
  },

  // testChannel sends a throwaway ask to every target on a single channel and
  // returns per-target results. The UI can render one pass/fail per target
  // (tagged `channel[label]` or `channel[#index]`).
  "operator.testChannel": async ({ params: raw, respond, client }) => {
    if (client && (!isOwnerOperatorCaller(client) || client.internal?.apiKeyCaller)) {
      return respond(false, {
        error: "owner_only",
        message: "Only the owner's own connection can send test operator notifications.",
      });
    }
    const params = readParams(raw);
    try {
      const channel = String(params?.channel ?? "");
      if (!channel) {
        return respond(false, { error: "missing_param", message: "channel is required" });
      }
      if (getNotificationChannel(channel) && !isNotificationChannelTestable(channel)) {
        return respond(true, {
          ok: false,
          notified: [],
          failed: [{ channel, error: "not_testable" }],
          error: "not_testable",
        });
      }

      const ts = new Date().toISOString();
      const { notifiedChannels, failedChannels } = await notifyOperator({
        message: `Test notification from Communication page at ${ts}`,
        source: { kind: "agent", agentId: "ui" },
        urgency: "low",
        channels: [channel],
        cancelReason: "test_send",
        kind: "test",
        // Testing another channel mirrors to in-app as every send does, and
        // that copy is no news for the bell; testing in-app, the bell is the
        // thing being tested.
        showInBell: channel === "in-app",
      });
      const ok_ = notifiedChannels.includes(channel);
      respond(true, {
        ok: ok_,
        notified: notifiedChannels,
        failed: failedChannels,
        error: ok_ ? undefined : (failedChannels.find((f) => f.channel.startsWith(channel))?.error ?? "send_failed"),
      });
    } catch (e: any) {
      respond(false, { error: "test_failed", message: e?.message ?? String(e) });
    }
  },

  // notify tells the operator something on the channels the urgency routes
  // to, one-way. Who it is from is the caller: a harness's key names it (its
  // contact and name, and the text says so on every channel); any other
  // connection is the UI, as `operator.ask` defaults.
  "operator.notify": async ({ params: raw, respond, client }) => {
    if (
      client &&
      !isOperatorDismissCaller(client) &&
      !isInternalGatewayRuntimeCaller(client) &&
      !client.internal?.apiKeyCaller
    ) {
      return respond(false, {
        error: "operator_only",
        message:
          "Only an owner connection, internal runtime caller, or authorized harness key may notify the operator.",
      });
    }
    const params = readParams(raw);
    try {
      const message = typeof params?.message === "string" ? params.message.trim() : "";
      if (!message) {
        return respond(false, { error: "missing_param", message: "message is required" });
      }
      const urgency: Urgency = normalizeNotificationLevel(
        typeof params?.urgency === "string" ? params.urgency : undefined,
      );
      const reasonCheck = validateUrgentReason(urgency, params?.reason);
      if (!reasonCheck.ok) {
        return respond(false, { error: reasonCheck.error, message: reasonCheck.message });
      }
      const identity = resolveCallerIdentity(client);
      if (identity.kind === "api-key") {
        // Check workspace:// links against the API-key caller's own access (no agent/project principal).
        const wsCheck = await checkOperatorTextWorkspaceLinksAccess([message, reasonCheck.reason], {});
        if (!wsCheck.ok) {
          return respond(false, { error: "workspace_access_denied", message: wsCheck.message });
        }
      }
      const source: OperatorRequestSource =
        identity.kind === "api-key"
          ? {
              kind: "harness",
              contactId: identity.caller.contactId,
              displayName: identity.caller.displayName,
            }
          : { kind: "agent", agentId: "ui" };
      const result = await notifyOperator({
        message,
        source,
        urgency,
        ...(reasonCheck.reason ? { reason: reasonCheck.reason } : {}),
      });
      respond(true, {
        requestId: result.requestId,
        ...formatOperatorNotifyOutcome(result, urgency),
      });
    } catch (e: unknown) {
      respond(false, {
        error: "notify_failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  },
};
