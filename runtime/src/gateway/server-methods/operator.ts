import { appAnswerer } from "../../apps/permissions/index.js";
import {
  classifyInboxItem,
  isInboxListPresetId,
  isInboxView,
  mergeNotificationTagFilters,
  queryInboxView,
  resolveInboxPresetTagFilter,
  type InboxItemKind,
} from "../../channels/operator/inbox-query.js";
import {
  askOperator,
  cancelOperatorRequest,
  claimOperatorRequestAction,
  dismissOperatorRequest,
  explainOperatorRequest,
  finaliseOperatorRequestAction,
  getOperatorRequest,
  listOperatorRequests,
  markOperatorNoticesRead,
  normaliseChannelTargets,
  normalizeOperatorRequestRecipientFilter,
  notifyOperator,
  operatorRequestExplainable,
  releaseOperatorRequestAction,
  respondToOperatorRequest,
  type OperatorAnswerSender,
  type OperatorRequest,
  type OperatorRequestAction,
  type OperatorRequestCursor,
  type OperatorRequestSource,
  type Urgency,
} from "../../channels/operator/registry.js";
import {
  listUnverifiedOperatorChannelRows,
  readOperatorChannelConfig,
  writeOperatorChannelConfig,
} from "../../channels/operator/store.js";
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
import { projectIdForOperatorRequest } from "../../projects/notification-projects.js";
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
import { checkOperatorTextWorkspaceLinksAccess } from "../../workspaces/card-workspace-links.js";
import { resolveCallerIdentity } from "../api-key-caller.js";
import { isOperatorChatConnection } from "../operator-chat-connection.js";
import { isOperatorDismissCaller, operatorAnswerOrigin, operatorDismissOrigin } from "./operator-answer-origin.js";
import { readRequestParams } from "./request-params.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";

const EXPLAIN_REQUEST_PARAMS: ReadonlySet<string> = new Set(["requestId"]);
const MAX_DISMISS_VIA_CHARS = 64;
const MAX_DISMISS_FROM_FIELD_CHARS = 200;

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
function readRequestCursor(value: unknown): OperatorRequestCursor | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const { createdAt, id } = value as Record<string, unknown>;
  return typeof createdAt === "string" && createdAt && typeof id === "string" && id ? { createdAt, id } : null;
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

/**
 * A request as the inbox reads it: its canonical `inboxKind`, its project, and
 * `explainable: true` when "Explain more" can reach a chat (`operatorRequestExplainable`),
 * worked out here on every read and never stored.
 */
function forTheInbox(
  request: OperatorRequest,
): OperatorRequest & { inboxKind: InboxItemKind; projectId?: string; explainable?: true } {
  return {
    ...withProjectId(request),
    inboxKind: classifyInboxItem(request),
    ...(operatorRequestExplainable(request) ? { explainable: true as const } : {}),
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

export const operatorHandlers: GatewayRequestHandlers = {
  "operator.ask": async ({ params: raw, respond }) => {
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
        source: (params?.source as OperatorRequestSource) ?? { kind: "agent", agentId: "ui" },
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
    const params = readParams(raw);
    try {
      const result = await respondToOperatorRequest({
        requestId: params?.requestId,
        token: params?.token,
        answer: String(params?.answer ?? ""),
        ...resolveAnswerer(client, params),
        // The operator's own answer carries the operator's origin into the asking chat; read from the connection only.
        ...operatorAnswerOrigin(client),
      });
      respond(result.ok, result);
    } catch (e: any) {
      respond(false, { error: "respond_failed", message: e?.message ?? String(e) });
    }
  },

  // "Explain more" on a question (Frank, 26 Nov 2026): not an answer. The
  // asking chat is asked to explain it, at most once a minute; a press within
  // the minute answers `explained: false`. Where it was pressed is the
  // connection's, as for an answer: an app's press is marked as from that app.
  "operator.explainRequest": async ({ params: raw, respond, client }) => {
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
      });
      respond(result.ok, result.ok && result.request ? { ok: true, request: forTheInbox(result.request) } : result);
    } catch (e: unknown) {
      respond(false, {
        error: "dismiss_failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  },

  "operator.cancelRequest": async ({ params: raw, respond, client }) => {
    const params = readParams(raw);
    // An app's cancel is the operator's from that app, its reason the gateway's own, never what the app sent.
    const cancelledInApp = appAnswerer(client);
    try {
      const result = await cancelOperatorRequest({
        requestId: params?.requestId,
        reason: cancelledInApp
          ? `cancelled by the operator from the ${cancelledInApp.from.displayName} app`
          : (params?.reason ?? "cancelled_by_operator"),
        ...resolveAnswerer(client, {}),
      });
      respond(result.ok, result);
    } catch (e: any) {
      respond(false, { error: "cancel_failed", message: e?.message ?? String(e) });
    }
  },

  "operator.claimAction": async ({ params: raw, respond }) => {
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

  "operator.finaliseAction": async ({ params: raw, respond }) => {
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

  "operator.releaseAction": async ({ params: raw, respond }) => {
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

  "operator.listRequests": async ({ params: raw, respond }) => {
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
        message: "view must be one of 'bell', 'needs-you', 'org-popup', 'alerts-waiting', or 'alerts-history'.",
      });
    }
    if (params?.preset !== undefined && !isInboxListPresetId(params.preset)) {
      return respond(false, {
        error: "invalid_preset",
        message: "preset must be one of 'all', 'questions', 'notices', 'flows', or 'agents'.",
      });
    }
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
          ...(parsedTagFilter.filter ? { tags: parsedTagFilter.filter } : {}),
          recipient: parsedRecipient.recipient,
          limit: typeof params?.limit === "number" ? params.limit : undefined,
          ...(before ? { before } : {}),
          includeCounts: params?.includeCounts === true,
        });
        return respond(true, {
          requests: result.requests.map(forTheInbox),
          hasMore: result.hasMore,
          nextCursor: result.nextCursor,
          ...(result.counts ? { counts: result.counts } : {}),
        });
      }
      const combinedTags = mergeNotificationTagFilters(
        resolveInboxPresetTagFilter(params?.preset),
        parsedTagFilter.filter,
      );
      const requests = listOperatorRequests({
        status: params?.status,
        limit: typeof params?.limit === "number" ? params.limit : undefined,
        ...(after ? { after } : {}),
        ...(combinedTags ? { tags: combinedTags } : {}),
        recipient: parsedRecipient.recipient,
        // The notices the bell still shows (#880); they are closed rows, so no
        // status finds them.
        ...(params?.unreadNotices === true ? { unreadNotices: true } : {}),
      }).map(forTheInbox);
      respond(true, { requests });
    } catch (e: any) {
      respond(false, { error: "list_failed", message: e?.message ?? String(e) });
    }
  },

  // The operator read or dismissed notices in the bell (#880). They leave the
  // bell and stay in the Alerts history.
  "operator.markNoticesRead": async ({ params: raw, respond }) => {
    const params = readParams(raw);
    const requestIds = Array.isArray(params?.requestIds)
      ? params.requestIds.filter((id: unknown): id is string => typeof id === "string")
      : [];
    if (requestIds.length === 0) {
      return respond(false, { error: "missing_param", message: "requestIds is required" });
    }
    try {
      respond(true, markOperatorNoticesRead(requestIds));
    } catch (e: any) {
      respond(false, { error: "mark_read_failed", message: e?.message ?? String(e) });
    }
  },

  "operator.getRequest": async ({ params: raw, respond }) => {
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

  "operator.getConfig": async ({ respond }) => {
    try {
      const parsed = readOperatorChannelConfig();
      const unverifiedChannels = safeListUnverifiedOperatorChannelRows();
      respond(true, {
        channels: normaliseChannelTargets(parsed.channels),
        routing: parsed.routing ?? {},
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
  "operator.setConfig": async ({ params: raw, respond, client }) => {
    const params = readParams(raw);
    try {
      const existing = readOperatorChannelConfig();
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

      const next = { channels: mergedChannels, routing: mergedRouting };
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
  "operator.testChannel": async ({ params: raw, respond }) => {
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
      const { requestId, notifiedChannels, failedChannels } = await notifyOperator({
        message,
        source,
        urgency,
        ...(reasonCheck.reason ? { reason: reasonCheck.reason } : {}),
      });
      respond(true, {
        requestId,
        notified: notifiedChannels.length > 0,
        channels: notifiedChannels,
        failedChannels,
      });
    } catch (e: unknown) {
      respond(false, {
        error: "notify_failed",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  },
};
