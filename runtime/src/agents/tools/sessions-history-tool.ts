import { Type } from "@sinclair/typebox";
import { LEGACY_TRANSCRIPT_KEYS } from "../../canon/legacy-names.js";
import { type PlayerOneConfig, loadConfig } from "../../config/config.js";
import { callGateway } from "../../gateway/call.js";
import { capArrayByJsonBytes } from "../../gateway/session-utils.fs.js";
import { jsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";
import { filterTranscriptMessagesForNonOwner } from "../../sessions/owner-failure-redaction.js";
import {
  PUBLIC_CHATS_PARAM,
  PUBLIC_CHATS_PARAM_DESCRIPTION,
  UNTRUSTED_CHAT_NOTICE,
} from "../../sessions/public-chat.js";
import { isCardOnlyFailureEntry } from "../../sessions/system-entry-reader.js";
import { truncateUtf16Safe } from "../../utils.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readStringParam, textResult } from "./common.js";
import { standInsInText } from "./sandboxed-profile-ids.js";
import {
  createSessionVisibilityGuard,
  createAgentToAgentPolicy,
  isOutsideSessionToolTurn,
  resolveEffectiveSessionToolsVisibility,
  resolveSessionReference,
  resolveSandboxedSessionToolContext,
  resolveVisibleSessionReference,
  stripToolMessages,
} from "./sessions-helpers.js";
import {
  formatHistoryMessage,
  historyMessageSpeaker,
  type HistoryMarker,
  type HistorySanitizeOptions,
  historyMessageText,
  historyForSandboxedReader,
  historyRecord,
  isChatHistoryMessage,
  isSystemHistoryMessage,
  NON_TEXT_HISTORY_MESSAGE,
  readHistoryMarker,
  sanitizeHistoryMessage,
} from "./sessions-history-format.js";
import {
  fenceExternalSenderSummaryRow,
  fencePublicChatSummaryRow,
  projectedSpeaker,
  projectExternalSenderMessage,
  projectPublicChatMessage,
  publicChatHeaderLine,
  publicChatMarker,
} from "./sessions-public-chat.js";

const SessionsHistoryToolSchema = Type.Object({
  sessionKey: Type.String({
    description:
      "Canonical agent:... key or a context_search chat reference such as chat:main/aa/<uuid>@entryId. A reference entry marker becomes aroundEntry when no other locator mode is supplied.",
  }),
  limit: Type.Optional(Type.Number({ minimum: 1 })),
  maxBytes: Type.Optional(
    Type.Integer({
      minimum: 1024,
      maximum: 80 * 1024,
      description: "Maximum JSON bytes of transcript messages to return (hard ceiling: 81920).",
    }),
  ),
  aroundEntry: Type.Optional(
    Type.Object(
      {
        entryId: Type.String({ minLength: 1 }),
        ts: Type.Optional(Type.Integer({ minimum: 0 })),
      },
      { additionalProperties: false },
    ),
  ),
  turnRange: Type.Optional(
    Type.Object(
      {
        from: Type.Integer({ minimum: 1 }),
        to: Type.Integer({ minimum: 1 }),
      },
      { additionalProperties: false },
    ),
  ),
  range: Type.Optional(
    Type.Object(
      {
        from: Type.Integer({ minimum: 1 }),
        to: Type.Integer({ minimum: 1 }),
        lineage: Type.Optional(Type.String({ minLength: 1 })),
      },
      { additionalProperties: false },
    ),
  ),
  cursor: Type.Optional(
    Type.Object(
      {
        direction: Type.Union([Type.Literal("before"), Type.Literal("after")]),
        seq: Type.Integer({ minimum: 1 }),
        lineage: Type.String({ minLength: 1 }),
      },
      { additionalProperties: false },
    ),
  ),
  includeTools: Type.Optional(Type.Boolean()),
  format: Type.Optional(
    Type.Union([Type.Literal("json"), Type.Literal("chat"), Type.Literal("summary")], {
      description:
        "Output format. chat returns a compact User/Agent transcript; summary returns bounded excerpts, typed system events and exact paging/expansion hints; json preserves the structured diagnostic payload. Default: chat.",
    }),
  ),
  includeSystem: Type.Optional(
    Type.Boolean({
      description:
        "In chat format, include typed system events such as compaction, model changes and gateway notices (omitted by default). Summary format always includes typed system events.",
    }),
  ),
  includeReasoning: Type.Optional(
    Type.Boolean({
      description: "Include assistant reasoning/thinking blocks (omitted by default).",
    }),
  ),
  includeTurnInfo: Type.Optional(
    Type.Boolean({
      description:
        "Include per-turn agent metadata on messages: model, provider, token usage, cost, stop reason, error (omitted by default).",
    }),
  ),
  [PUBLIC_CHATS_PARAM]: Type.Optional(Type.Boolean({ description: PUBLIC_CHATS_PARAM_DESCRIPTION })),
});

const SESSIONS_HISTORY_MAX_BYTES = 80 * 1024;
const SESSIONS_HISTORY_MIN_BYTES = 1024;
const SESSIONS_HISTORY_SUMMARY_EXCERPT_CHARS = 320;

type NormalizedSearchSessionReference = {
  sessionKey: string;
  entryId?: string;
};

/**
 * Accepts the `chat:main/aa/<uuid>[@<entryId>]` reference that context_search
 * prints, and the legacy `session:agent:main:aa:<uuid>[@<entryId>]` form.
 *
 * Search output deliberately no longer prints canonical session keys: a key is
 * a routing identity, and printing one into a worker's context hands it a
 * string it can mistake for a reply route (see sessions/chat-reference.ts).
 * Reading the legacy form stays supported because notes, memories and already
 * indexed content still contain it -- we stopped emitting routable keys, not
 * understanding them.
 */
function normalizeSearchSessionReference(value: string): NormalizedSearchSessionReference {
  const isChatRef = value.startsWith("chat:");
  if (!isChatRef && !value.startsWith("session:")) {
    return { sessionKey: value };
  }
  const reference = value.slice((isChatRef ? "chat:" : "session:").length);
  const markerOffset = reference.lastIndexOf("@");
  const hasMarker = markerOffset > 0 && markerOffset !== reference.length - 1;
  const rawKey = hasMarker ? reference.slice(0, markerOffset) : reference;
  // `chat:` refs replace the key's colons with slashes so the printed form is
  // not usable as a sessionKey argument. Segments are validated ids and uuids,
  // which never contain `/`, so this restores the canonical key exactly.
  const sessionKey = isChatRef ? `agent:${rawKey.split("/").join(":")}` : rawKey;
  return hasMarker ? { sessionKey, entryId: reference.slice(markerOffset + 1) } : { sessionKey };
}
// Per-turn agent run metadata carried on transcript messages (pi AssistantMessage
// fields). Stripped by default to keep recall output lean; returned when the
// caller sets includeTurnInfo.
type GatewayCaller = typeof callGateway;

type HistoryResolution =
  | {
      state: "summarised";
      compaction: { operationId: string; compactionEntryId: string };
    }
  | { state: "gone"; reason?: string }
  | { state: "unindexed"; reason?: string };

type HistoryRange = { from: number; to: number; lineage?: string };
type HistoryCursor = { direction: "before" | "after"; seq: number; lineage: string };
type HistoryOutputFormat = "json" | "chat" | "summary";

/**
 * The name an agent calls this tool by. The factory below builds it as
 * `sessions_history` and `createPlayerOneTools` registers it under the `oc_` prefix,
 * which is also the catalogue's name, so every invocation this tool hands back
 * names the registered tool; the bare name is not one (#869).
 */
export const SESSIONS_HISTORY_TOOL_NAME = "oc_sessions_history";

type HistoryToolInvocation = {
  tool: typeof SESSIONS_HISTORY_TOOL_NAME;
  arguments: Record<string, unknown>;
};

type HistorySummaryRow = {
  kind: "turn" | "system" | "tool";
  role: string;
  /** A public chat's row: who said it, decided by the platform (`sessions-public-chat.ts`). */
  speaker?: string;
  excerpt: string;
  excerptChars: number;
  originalChars: number | null;
  omittedChars: number | null;
  omitted: boolean;
  omissionReason?: string;
  sourceBytes?: number;
  sourceTruncated?: boolean;
  seq?: number;
  entryId?: string;
  turn?: number;
  timestamp?: number;
  eventType?: string;
  eventState?: string;
  eventSeverity?: string;
  eventReason?: string;
  operationId?: string;
  expand: HistoryToolInvocation;
};

function historySummaryInvocation(args: Record<string, unknown>): HistoryToolInvocation {
  return { tool: SESSIONS_HISTORY_TOOL_NAME, arguments: args };
}

function historySummaryExpandArguments(params: {
  sessionKey: string;
  marker?: HistoryMarker;
  system: boolean;
  tool: boolean;
}): Record<string, unknown> {
  const marker = params.marker;
  return {
    sessionKey: params.sessionKey,
    ...(marker?.id
      ? {
          aroundEntry: {
            entryId: marker.id,
            ...(marker.ts === undefined ? {} : { ts: marker.ts }),
          },
        }
      : marker
        ? { range: { from: marker.seq, to: marker.seq } }
        : { limit: 1 }),
    format: "chat",
    ...(params.system ? { includeSystem: true } : {}),
    ...(params.tool ? { includeTools: true } : {}),
  };
}

function readHistorySourceOmission(value: unknown): {
  omitted: boolean;
  reason?: string;
  bytes?: number;
} {
  const marker = historyRecord(historyRecord(value)?.__playerOne);
  return {
    omitted: marker?.truncated === true,
    ...(typeof marker?.reason === "string" && marker.reason ? { reason: marker.reason } : {}),
    ...(Number.isSafeInteger(marker?.bytes) && (marker?.bytes as number) >= 0
      ? { bytes: marker?.bytes as number }
      : {}),
  };
}

function readHistorySystemFields(
  value: unknown,
): Pick<HistorySummaryRow, "eventType" | "eventState" | "eventSeverity" | "eventReason" | "operationId"> {
  const message = historyRecord(value);
  const marker = historyRecord(message?.__playerOne);
  const system =
    historyRecord(message?.playerOneSystem ?? message?.[LEGACY_TRANSCRIPT_KEYS.system]) ??
    historyRecord(historyRecord(marker)?.system);
  const data = historyRecord(system?.data);
  const eventType =
    typeof system?.type === "string" && system.type
      ? system.type
      : typeof marker?.kind === "string" && marker.kind
        ? marker.kind
        : "system";
  const eventState =
    typeof data?.state === "string" ? data.state : typeof system?.state === "string" ? system.state : undefined;
  const eventReason =
    typeof data?.reason === "string" ? data.reason : typeof system?.reason === "string" ? system.reason : undefined;
  const operationId =
    typeof data?.operationId === "string"
      ? data.operationId
      : typeof system?.operationId === "string"
        ? system.operationId
        : undefined;
  return {
    eventType,
    ...(eventState ? { eventState } : {}),
    ...(typeof system?.severity === "string" ? { eventSeverity: system.severity } : {}),
    ...(eventReason ? { eventReason } : {}),
    ...(operationId ? { operationId } : {}),
  };
}

function buildHistorySummaryRow(params: {
  message: unknown;
  sessionKey: string;
  includeTools: boolean;
}): HistorySummaryRow {
  const message = historyRecord(params.message);
  const marker = readHistoryMarker(message);
  const system = isSystemHistoryMessage(message);
  const tool = message?.role === "tool" || message?.role === "toolResult";
  const sourceOmission = readHistorySourceOmission(message);
  const text = historyMessageText(message, params.includeTools);
  const nonText = text === NON_TEXT_HISTORY_MESSAGE;
  const needsExcerpt = text.length > SESSIONS_HISTORY_SUMMARY_EXCERPT_CHARS;
  const excerptText = needsExcerpt ? truncateUtf16Safe(text, SESSIONS_HISTORY_SUMMARY_EXCERPT_CHARS - 1) : text;
  const excerpt = needsExcerpt ? `${excerptText}…` : excerptText;
  const sourceUnavailable = sourceOmission.reason === "oversized" || nonText;
  const omitted = sourceOmission.omitted || needsExcerpt || nonText;
  const timestamp =
    marker?.ts ?? (Number.isSafeInteger(message?.timestamp) ? (message?.timestamp as number) : undefined);
  const role = system
    ? "system"
    : message?.role === "assistant"
      ? "agent"
      : typeof message?.role === "string"
        ? message.role
        : "message";
  return {
    kind: system ? "system" : tool ? "tool" : "turn",
    role,
    excerpt,
    excerptChars: excerptText.length,
    originalChars: sourceUnavailable ? null : text.length,
    omittedChars: sourceUnavailable ? null : Math.max(0, text.length - excerptText.length),
    omitted,
    ...(sourceOmission.reason === "oversized"
      ? { omissionReason: "source_oversized" }
      : nonText
        ? { omissionReason: "non_text" }
        : needsExcerpt
          ? { omissionReason: "excerpt_limit" }
          : sourceOmission.omitted
            ? { omissionReason: sourceOmission.reason ?? "source_truncated" }
            : {}),
    ...(sourceOmission.bytes === undefined ? {} : { sourceBytes: sourceOmission.bytes }),
    ...(sourceOmission.omitted ? { sourceTruncated: true } : {}),
    ...(marker ? { seq: marker.seq } : {}),
    ...(marker?.id ? { entryId: marker.id } : {}),
    ...(marker?.turnNo === undefined ? {} : { turn: marker.turnNo }),
    ...(timestamp === undefined ? {} : { timestamp }),
    ...(system ? readHistorySystemFields(message) : {}),
    expand: historySummaryInvocation(
      historySummaryExpandArguments({
        sessionKey: params.sessionKey,
        marker,
        system,
        tool,
      }),
    ),
  };
}

function readHistorySummaryMarker(value: unknown): HistoryMarker | undefined {
  const row = historyRecord(value);
  if (!row || !Number.isSafeInteger(row.seq) || (row.seq as number) < 1) {
    return undefined;
  }
  return {
    ...(typeof row.entryId === "string" && row.entryId ? { id: row.entryId } : {}),
    seq: row.seq as number,
    ...(Number.isSafeInteger(row.timestamp) ? { ts: row.timestamp as number } : {}),
    ...(Number.isSafeInteger(row.turn) ? { turnNo: row.turn as number } : {}),
    ...(typeof row.kind === "string" && row.kind ? { kind: row.kind } : {}),
  };
}

function formatChatHistoryPayload(
  payload: {
    sessionKey: string;
    messages: unknown[];
    page?: Record<string, unknown>;
    truncated: boolean;
    droppedMessages: boolean;
    contentTruncated: boolean;
    contentRedacted: boolean;
    bytes: number;
  },
  includeTools: boolean,
  /** The line a chat with fenced messages opens with (a public chat's, or the fence notice). */
  fencedHeader?: string,
): string {
  const lines = [`Session: ${payload.sessionKey}`, ...(fencedHeader ? [fencedHeader] : [])];
  const page = payload.page;
  if (page) {
    const firstSeq = typeof page.firstSeq === "number" ? page.firstSeq : "?";
    const lastSeq = typeof page.lastSeq === "number" ? page.lastSeq : "?";
    const latestSeq = typeof page.latestSeq === "number" ? page.latestSeq : "?";
    lines.push(
      `Page: seq ${String(firstSeq)}-${String(lastSeq)} of ${String(latestSeq)} · ${payload.messages.length} messages · ${payload.bytes} bytes`,
    );
    if (page.older) {
      lines.push(`Older cursor: ${JSON.stringify(page.older)}`);
    }
    if (page.newer) {
      lines.push(`Newer cursor: ${JSON.stringify(page.newer)}`);
    }
    if (page.rangeContinuation) {
      lines.push(`Range continuation: ${JSON.stringify(page.rangeContinuation)}`);
    }
  } else {
    lines.push(`${payload.messages.length} messages · ${payload.bytes} bytes`);
  }
  if (payload.truncated || payload.contentRedacted) {
    const flags = [
      ...(payload.droppedMessages ? ["messages dropped by byte limit"] : []),
      ...(payload.contentTruncated ? ["content truncated"] : []),
      ...(payload.contentRedacted ? ["sensitive content redacted"] : []),
    ];
    if (flags.length > 0) {
      lines.push(`Notice: ${flags.join("; ")}`);
    }
  }
  lines.push("");
  for (const message of payload.messages) {
    // A message this tool projected names its speaker; any other is labelled as usual.
    lines.push(formatHistoryMessage(message, includeTools, projectedSpeaker(message)));
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

function buildHistorySummaryActions(params: {
  sessionKey: string;
  page?: Record<string, unknown>;
  limit?: number;
  maxBytes: number;
  includeTools: boolean;
  includeReasoning: boolean;
  includeTurnInfo: boolean;
}): Record<string, HistoryToolInvocation> {
  const baseArguments = {
    sessionKey: params.sessionKey,
    format: "summary",
    maxBytes: params.maxBytes,
    ...(params.limit === undefined ? {} : { limit: params.limit }),
    ...(params.includeTools ? { includeTools: true } : {}),
    ...(params.includeReasoning ? { includeReasoning: true } : {}),
    ...(params.includeTurnInfo ? { includeTurnInfo: true } : {}),
  };
  const older = historyRecord(params.page?.older);
  const newer = historyRecord(params.page?.newer);
  const rangeContinuation = historyRecord(params.page?.rangeContinuation);
  return {
    ...(older
      ? {
          older: historySummaryInvocation({ ...baseArguments, cursor: older }),
        }
      : {}),
    ...(newer
      ? {
          newer: historySummaryInvocation({ ...baseArguments, cursor: newer }),
        }
      : {}),
    ...(rangeContinuation
      ? {
          rangeContinuation: historySummaryInvocation({
            ...baseArguments,
            range: rangeContinuation,
          }),
        }
      : {}),
  };
}

function historySummaryActionText(action: HistoryToolInvocation): string {
  return `${action.tool} ${JSON.stringify(action.arguments)}`;
}

function historySummaryRowLabel(row: HistorySummaryRow): string {
  if (row.speaker) {
    return row.speaker;
  }
  if (row.kind === "system") {
    return row.eventType ? `System:${row.eventType}` : "System";
  }
  if (row.role === "user") {
    return "User";
  }
  if (row.role === "agent") {
    return "Agent";
  }
  if (row.role === "toolResult") {
    return "Tool result";
  }
  if (row.role === "tool") {
    return "Tool";
  }
  return row.role;
}

function formatSummaryHistoryPayload(payload: {
  sessionKey: string;
  publicChat?: { agentId: string; notice: string; header: string };
  fencedHeader?: string;
  rows: HistorySummaryRow[];
  page?: Record<string, unknown>;
  actions: Record<string, HistoryToolInvocation>;
  truncated: boolean;
  droppedMessages: boolean;
  contentTruncated: boolean;
  contentRedacted: boolean;
  excerptsTruncated: boolean;
  bytes: number;
}): string {
  const lines = [
    `Session summary: ${payload.sessionKey}`,
    ...(payload.fencedHeader ? [payload.fencedHeader] : []),
    `${payload.rows.length} rows · ${payload.bytes} bytes · excerpts up to ${SESSIONS_HISTORY_SUMMARY_EXCERPT_CHARS} characters`,
    `Expand any row with the exact ${SESSIONS_HISTORY_TOOL_NAME} invocation shown beneath it.`,
  ];
  const page = payload.page;
  if (page) {
    const firstSeq = typeof page.firstSeq === "number" ? page.firstSeq : "?";
    const lastSeq = typeof page.lastSeq === "number" ? page.lastSeq : "?";
    const latestSeq = typeof page.latestSeq === "number" ? page.latestSeq : "?";
    lines.push(`Page: seq ${String(firstSeq)}-${String(lastSeq)} of ${String(latestSeq)}`);
  }
  if (payload.truncated || payload.contentRedacted) {
    const flags = [
      ...(payload.droppedMessages ? ["rows dropped by byte limit"] : []),
      ...(payload.excerptsTruncated ? ["long content excerpted"] : []),
      ...(payload.contentTruncated ? ["source content truncated"] : []),
      ...(payload.contentRedacted ? ["sensitive content redacted"] : []),
    ];
    if (flags.length > 0) {
      lines.push(`Notice: ${flags.join("; ")}`);
    }
  }
  for (const [label, action] of Object.entries(payload.actions)) {
    const actionLabel = label === "rangeContinuation" ? "Continue range" : `Continue ${label}`;
    lines.push(`${actionLabel}: ${historySummaryActionText(action)}`);
  }
  lines.push("");
  for (const row of payload.rows) {
    const coordinates = [
      ...(row.seq === undefined ? [] : [`seq=${row.seq}`]),
      ...(row.entryId ? [`entryId=${row.entryId}`] : []),
      ...(row.turn === undefined ? [] : [`turn=${row.turn}`]),
      ...(row.timestamp === undefined ? [] : [`timestamp=${row.timestamp}`]),
    ];
    const event = [
      ...(row.eventType ? [`type=${row.eventType}`] : []),
      ...(row.eventState ? [`state=${row.eventState}`] : []),
    ];
    const size =
      row.originalChars === null
        ? row.sourceBytes === undefined
          ? "original size unavailable"
          : `sourceBytes=${row.sourceBytes}`
        : `chars=${row.excerptChars}/${row.originalChars}`;
    lines.push(
      `[${historySummaryRowLabel(row)} | ${[
        ...event,
        ...coordinates,
        size,
        ...(row.omissionReason ? [`omission=${row.omissionReason}`] : []),
      ].join(" ")}]`,
    );
    lines.push(row.excerpt);
    lines.push(`Expand: ${historySummaryActionText(row.expand)}`);
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

// sandbox policy handling is shared with sessions-list-tool via sessions-helpers.ts

function enforceSessionsHistoryHardCap(params: {
  items: unknown[];
  bytes: number;
  maxBytes: number;
  placeholder?: unknown[];
}): { items: unknown[]; bytes: number; hardCapped: boolean } {
  if (params.bytes <= params.maxBytes) {
    return { items: params.items, bytes: params.bytes, hardCapped: false };
  }

  const last = params.items.at(-1);
  const lastOnly = last ? [last] : [];
  const lastBytes = jsonUtf8Bytes(lastOnly);
  if (lastBytes <= params.maxBytes) {
    return { items: lastOnly, bytes: lastBytes, hardCapped: true };
  }

  const placeholder = params.placeholder ?? [
    {
      role: "assistant",
      content: "[sessions_history omitted: message too large]",
    },
  ];
  return { items: placeholder, bytes: jsonUtf8Bytes(placeholder), hardCapped: true };
}

function readAroundEntryParam(value: unknown): { entryId: string; ts?: number } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const entryId = typeof record.entryId === "string" ? record.entryId.trim() : "";
  const ts = record.ts;
  if (!entryId || (ts !== undefined && (!Number.isSafeInteger(ts) || (ts as number) < 0))) {
    return null;
  }
  return { entryId, ...(ts === undefined ? {} : { ts: ts as number }) };
}

function readTurnRangeParam(value: unknown): { from: number; to: number } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(record.from) ||
    !Number.isSafeInteger(record.to) ||
    (record.from as number) < 1 ||
    (record.to as number) < (record.from as number)
  ) {
    return null;
  }
  return { from: record.from as number, to: record.to as number };
}

function readHistoryRangeParam(value: unknown): HistoryRange | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const lineage = typeof record.lineage === "string" ? record.lineage.trim() : undefined;
  if (
    !Number.isSafeInteger(record.from) ||
    !Number.isSafeInteger(record.to) ||
    (record.from as number) < 1 ||
    (record.to as number) < (record.from as number) ||
    (record.lineage !== undefined && !lineage)
  ) {
    return null;
  }
  return {
    from: record.from as number,
    to: record.to as number,
    ...(lineage ? { lineage } : {}),
  };
}

function readHistoryCursorParam(value: unknown): HistoryCursor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const direction = record.direction;
  const lineage = typeof record.lineage === "string" ? record.lineage.trim() : "";
  if (
    (direction !== "before" && direction !== "after") ||
    !Number.isSafeInteger(record.seq) ||
    (record.seq as number) < 1 ||
    !lineage
  ) {
    return null;
  }
  return { direction, seq: record.seq as number, lineage };
}

function readHistoryMaxBytes(value: unknown): number | null {
  if (value === undefined) {
    return SESSIONS_HISTORY_MAX_BYTES;
  }
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < SESSIONS_HISTORY_MIN_BYTES ||
    (value as number) > SESSIONS_HISTORY_MAX_BYTES
  ) {
    return null;
  }
  return value as number;
}

function capHistoryItemsByDirection<T>(
  items: T[],
  maxBytes: number,
  retainOldest: boolean,
): { items: T[]; bytes: number } {
  if (!retainOldest) {
    return capArrayByJsonBytes(items, maxBytes);
  }
  const capped = capArrayByJsonBytes([...items].toReversed(), maxBytes);
  capped.items.reverse();
  return capped;
}

function historyResolutionText(resolution: HistoryResolution): string {
  if (resolution.state === "summarised") {
    return `The requested history was summarised. Fetch report ${resolution.compaction.operationId} and navigate from ${resolution.compaction.compactionEntryId}.`;
  }
  if (resolution.state === "unindexed" && resolution.reason === "legacy_turns_unlabelled") {
    return "This legacy history has no durable labels for that turn range. Use an entry marker or sequence range instead.";
  }
  if (resolution.state === "unindexed") {
    return "The requested history is not indexed yet. Retry after the session index catches up.";
  }
  return resolution.reason === "truncated"
    ? "The requested history was truncated and has no covering report."
    : "The requested history entry is gone.";
}

export function createSessionsHistoryTool(opts?: {
  agentSessionKey?: string;
  sandboxed?: boolean;
  runId?: string;
  senderIsOwner?: boolean;
  config?: PlayerOneConfig;
  callGateway?: GatewayCaller;
}): AnyAgentTool {
  return {
    label: "Session History",
    name: "sessions_history",
    description:
      "Read bounded session transcript data as a compact User/Agent chat by default. Accepts a canonical sessionKey or the chat:...@entryId reference from context_search. Use format='summary' for bounded excerpts, typed system-event state, source omission metadata and ready-to-call expansion/continuation hints; use format='json' for the structured diagnostic payload. Start with aroundEntry, then follow the returned older/newer cursor; use range for an inclusive sequence range, turnRange for durable numbered turns, or limit for a bounded tail. maxBytes controls the returned message or summary-row budget. Every chat/json message retains its __playerOne marker. Tool calls/results, assistant reasoning and per-turn metadata are omitted by default; opt in with includeTools, includeReasoning or includeTurnInfo.",
    parameters: SessionsHistoryToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const gatewayCall = opts?.callGateway ?? callGateway;
      const rawSessionKeyParam = readStringParam(params, "sessionKey", {
        required: true,
      });
      const normalizedReference = normalizeSearchSessionReference(rawSessionKeyParam);
      const sessionKeyParam = normalizedReference.sessionKey;
      const cfg = opts?.config ?? loadConfig();
      const { mainKey, alias, mainSessionKey, effectiveRequesterKey, restrictToSpawned } =
        resolveSandboxedSessionToolContext({
          cfg,
          agentSessionKey: opts?.agentSessionKey,
          sandboxed: opts?.sandboxed,
        });
      const resolvedSession = await resolveSessionReference({
        sessionKey: sessionKeyParam,
        alias,
        mainKey,
        requesterInternalKey: effectiveRequesterKey,
        restrictToSpawned,
        mainTargetKey: mainSessionKey,
      });
      if (!resolvedSession.ok) {
        return jsonResult({ status: resolvedSession.status, error: resolvedSession.error });
      }
      const visibleSession = await resolveVisibleSessionReference({
        resolvedSession,
        requesterSessionKey: effectiveRequesterKey,
        restrictToSpawned,
        visibilitySessionKey: sessionKeyParam,
      });
      if (!visibleSession.ok) {
        return jsonResult({
          status: visibleSession.status,
          error: visibleSession.error,
        });
      }
      // From here on, use the canonical key (sessionId inputs already resolved).
      const resolvedKey = visibleSession.key;
      const displayKey = visibleSession.displayKey;

      const outsideTurn = isOutsideSessionToolTurn(opts?.runId);
      const a2aPolicy = createAgentToAgentPolicy(cfg, {
        requesterSandboxed: opts?.sandboxed === true,
        outsideTurn,
      });
      const visibility = resolveEffectiveSessionToolsVisibility({
        cfg,
        sandboxed: opts?.sandboxed === true,
        outsideTurn,
      });
      const visibilityGuard = await createSessionVisibilityGuard({
        action: "history",
        requesterSessionKey: effectiveRequesterKey,
        visibility,
        a2aPolicy,
        publicChats: params[PUBLIC_CHATS_PARAM] === true,
      });
      const access = visibilityGuard.check(resolvedKey);
      if (!access.allowed) {
        return jsonResult({
          status: access.status,
          error: access.error,
        });
      }
      // A public sandboxed agent's chat this reader may see: every message
      // names its speaker and comes fenced (audit item A3).
      const publicChat = access.publicChat
        ? { ...publicChatMarker(resolvedKey), header: publicChatHeaderLine(resolvedKey) }
        : undefined;

      const hasAroundEntryParam = params.aroundEntry !== undefined;
      const hasTurnRange = params.turnRange !== undefined;
      const hasRange = params.range !== undefined;
      const hasCursor = params.cursor !== undefined;
      if ([hasAroundEntryParam, hasTurnRange, hasRange, hasCursor].filter(Boolean).length > 1) {
        return jsonResult({
          status: "error",
          error: "aroundEntry, turnRange, range, and cursor are mutually exclusive",
        });
      }
      const explicitAroundEntry = hasAroundEntryParam ? readAroundEntryParam(params.aroundEntry) : undefined;
      const turnRange = hasTurnRange ? readTurnRangeParam(params.turnRange) : undefined;
      const range = hasRange ? readHistoryRangeParam(params.range) : undefined;
      const cursor = hasCursor ? readHistoryCursorParam(params.cursor) : undefined;
      const maxBytes = readHistoryMaxBytes(params.maxBytes);
      if (hasAroundEntryParam && !explicitAroundEntry) {
        return jsonResult({ status: "error", error: "aroundEntry is invalid" });
      }
      if (
        explicitAroundEntry &&
        normalizedReference.entryId &&
        explicitAroundEntry.entryId !== normalizedReference.entryId
      ) {
        return jsonResult({
          status: "error",
          error: "sessionKey reference and aroundEntry identify different entries",
        });
      }
      if (hasTurnRange && !turnRange) {
        return jsonResult({ status: "error", error: "turnRange is invalid" });
      }
      if (hasRange && !range) {
        return jsonResult({ status: "error", error: "range is invalid" });
      }
      if (hasCursor && !cursor) {
        return jsonResult({ status: "error", error: "cursor is invalid" });
      }
      if (maxBytes === null) {
        return jsonResult({ status: "error", error: "maxBytes must be between 1024 and 81920" });
      }
      const aroundEntry =
        explicitAroundEntry ??
        (!turnRange && !range && !cursor && normalizedReference.entryId
          ? { entryId: normalizedReference.entryId }
          : undefined);
      const pageMode = Boolean(
        aroundEntry || turnRange || range || cursor || params.maxBytes || params.format === "summary",
      );
      const requestedLimit =
        typeof params.limit === "number" && Number.isFinite(params.limit)
          ? Math.min(pageMode ? 500 : 1000, Math.max(1, Math.floor(params.limit)))
          : undefined;
      const limit = range
        ? Math.min(requestedLimit ?? 500, range.to - range.from + 1)
        : cursor
          ? (requestedLimit ?? 500)
          : requestedLimit;
      const includeTools = Boolean(params.includeTools);
      const outputFormat: HistoryOutputFormat =
        params.format === "json" || params.format === "summary" ? params.format : "chat";
      const includeSystem = Boolean(params.includeSystem);
      const sanitizeOptions: HistorySanitizeOptions = {
        includeReasoning: Boolean(params.includeReasoning),
        includeTurnInfo: Boolean(params.includeTurnInfo),
        hideKeys: opts?.sandboxed === true || outsideTurn,
      };
      const result = await gatewayCall<{
        messages: Array<unknown>;
        found?: boolean;
        resolution?: HistoryResolution;
        oldestSeq?: number | null;
        latestSeq?: number;
        throughSeq?: number;
        lineage?: string | null;
        resetRequired?: boolean;
        resetReason?: string;
        resolvedEntryId?: string;
      }>({
        method: pageMode ? "chat.history.page" : "chat.history",
        params: pageMode
          ? {
              sessionKey: resolvedKey,
              ...(limit === undefined ? {} : { limit }),
              maxBytes,
              ...(aroundEntry
                ? {
                    aroundEntryId: aroundEntry.entryId,
                    ...(aroundEntry.ts === undefined ? {} : { aroundTs: aroundEntry.ts }),
                  }
                : {}),
              ...(turnRange ? { turnRange } : {}),
              ...(range
                ? {
                    after: range.from - 1,
                    ...(range.lineage ? { afterLineage: range.lineage } : {}),
                  }
                : {}),
              ...(cursor?.direction === "before" ? { before: cursor.seq, beforeLineage: cursor.lineage } : {}),
              ...(cursor?.direction === "after" ? { after: cursor.seq, afterLineage: cursor.lineage } : {}),
            }
          : { sessionKey: resolvedKey, limit },
      });
      if (result?.resolution) {
        return jsonResult({
          sessionKey: displayKey,
          resolution: result.resolution,
          message: historyResolutionText(result.resolution),
          messages: [],
          truncated: false,
          droppedMessages: false,
          contentTruncated: false,
          contentRedacted: false,
          bytes: 2,
        });
      }
      if (result?.resetRequired) {
        return jsonResult({
          status: "stale_cursor",
          error: "The transcript changed while paging. Restart from a durable entry marker.",
          resetReason: result.resetReason,
          lineage: result.lineage ?? null,
          messages: [],
        });
      }
      // Only exact false counts: the flag distinguishes a missing session from
      // an existing one with an empty transcript (both return messages: []).
      // The requester's own main (and global) are always addressable even
      // before their first message materializes a store entry -- report those
      // as an empty transcript, not an error.
      if (result?.found === false && resolvedKey !== mainSessionKey && resolvedKey !== "global") {
        return jsonResult({
          status: "error",
          error: `Session not found: ${displayKey} (use the full sessionKey from sessions_list)`,
        });
      }
      // Why a contact's message failed is the owner's to read: the agent answering that contact may be the reader.
      const nonOwnerReader = outsideTurn || opts?.senderIsOwner === false;
      const resultMessages = Array.isArray(result?.messages) ? result.messages : [];
      const transcriptMessages = nonOwnerReader
        ? filterTranscriptMessagesForNonOwner(resultMessages, { omitOutsideTurnNotices: true })
        : resultMessages.filter((message) => !isCardOnlyFailureEntry(message));
      // A sandboxed reader never reads what the operator's card alone shows, nor the names a system entry's data holds.
      const rawMessages =
        opts?.sandboxed === true ? historyForSandboxedReader(transcriptMessages, standInsInText) : transcriptMessages;
      const toolFilteredMessages = includeTools ? rawMessages : stripToolMessages(rawMessages);
      const selectedMessages =
        outputFormat === "json"
          ? toolFilteredMessages
          : toolFilteredMessages.filter((message) =>
              isChatHistoryMessage(message, {
                includeSystem: outputFormat === "summary" || includeSystem,
                includeTools,
              }),
            );
      const sanitizedMessages = selectedMessages
        .map((message) => sanitizeHistoryMessage(message, sanitizeOptions))
        .filter((entry) => !entry.drop);
      const contentTruncated = sanitizedMessages.some((entry) => entry.truncated);
      const contentRedacted = sanitizedMessages.some((entry) => entry.redacted);
      const sanitizedItems = sanitizedMessages.map((entry) => entry.message);
      // An ordinary chat's stranger: a user row naming nobody, in a chat on a
      // channel, an A2A link or a hook, is an external sender's, fenced (S2).
      const speakerOf = (message: unknown) => historyMessageSpeaker(message, resolvedKey);
      const strangersFenced = !publicChat && sanitizedItems.some((message) => speakerOf(message).untrusted);
      const projectedItems =
        outputFormat === "summary"
          ? sanitizedItems.map((message) => {
              const row = buildHistorySummaryRow({ message, sessionKey: displayKey, includeTools });
              // The excerpt is cut first and fenced after, so no cut drops the fence's end.
              if (publicChat) {
                return fencePublicChatSummaryRow(row, message, resolvedKey);
              }
              const speaker = speakerOf(message);
              return speaker.untrusted ? fenceExternalSenderSummaryRow(row, speaker.label, resolvedKey) : row;
            })
          : sanitizedItems.map((message) => {
              if (publicChat) {
                return projectPublicChatMessage(message, resolvedKey);
              }
              const speaker = speakerOf(message);
              return speaker.untrusted ? projectExternalSenderMessage(message, resolvedKey, speaker.label) : message;
            });
      const fencedHeader = publicChat?.header ?? (strangersFenced ? UNTRUSTED_CHAT_NOTICE : undefined);
      const readOutputMarker = outputFormat === "summary" ? readHistorySummaryMarker : readHistoryMarker;
      const retainOldest = Boolean(aroundEntry || turnRange || range || cursor?.direction === "after");
      let cappedMessages = capHistoryItemsByDirection(projectedItems, maxBytes, retainOldest);
      const resolvedAnchorId = result.resolvedEntryId ?? aroundEntry?.entryId;
      if (
        resolvedAnchorId &&
        !cappedMessages.items.some((message) => readOutputMarker(message)?.id === resolvedAnchorId)
      ) {
        const anchorIndex = projectedItems.findIndex((message) => readOutputMarker(message)?.id === resolvedAnchorId);
        if (anchorIndex >= 0) {
          cappedMessages = capHistoryItemsByDirection(projectedItems.slice(anchorIndex), maxBytes, true);
        }
      }
      // Byte-budget drops only: reasoning-only messages excluded by the
      // includeReasoning default are a selection choice, not truncation.
      const droppedMessages = cappedMessages.items.length < sanitizedMessages.length;
      const hardened = enforceSessionsHistoryHardCap({
        items: cappedMessages.items,
        bytes: cappedMessages.bytes,
        maxBytes,
        ...(outputFormat === "summary"
          ? {
              placeholder: [
                {
                  kind: "turn",
                  role: "agent",
                  excerpt: "[sessions_history summary omitted: row too large]",
                  excerptChars: 49,
                  originalChars: null,
                  omittedChars: null,
                  omitted: true,
                  omissionReason: "summary_row_too_large",
                  expand: historySummaryInvocation({ sessionKey: displayKey, format: "chat" }),
                },
              ],
            }
          : {}),
      });
      const markers = hardened.items
        .map((message) => readOutputMarker(message))
        .filter((marker): marker is HistoryMarker => marker !== undefined);
      const firstMarker = markers[0];
      const lastMarker = markers.at(-1);
      const byteDropped = droppedMessages || hardened.hardCapped;
      const firstSeq =
        byteDropped && firstMarker
          ? firstMarker.seq
          : typeof result.oldestSeq === "number"
            ? result.oldestSeq
            : (firstMarker?.seq ?? null);
      const lastSeq =
        byteDropped && lastMarker
          ? lastMarker.seq
          : typeof result.throughSeq === "number"
            ? result.throughSeq
            : (lastMarker?.seq ?? null);
      const latestSeq = typeof result.latestSeq === "number" ? result.latestSeq : lastSeq;
      const lineage = typeof result.lineage === "string" ? result.lineage : null;
      const hasMoreBefore = firstSeq !== null && firstSeq > 1;
      const hasMoreAfter =
        lastSeq !== null && latestSeq !== null && Number.isSafeInteger(latestSeq) && lastSeq < latestSeq;
      const page = pageMode
        ? {
            lineage,
            firstSeq,
            lastSeq,
            latestSeq,
            hasMoreBefore,
            hasMoreAfter,
            ...(firstMarker ? { firstMarker } : {}),
            ...(lastMarker ? { lastMarker } : {}),
            ...(lineage && hasMoreBefore && firstSeq !== null
              ? { older: { direction: "before", seq: firstSeq, lineage } }
              : {}),
            ...(lineage && hasMoreAfter && lastSeq !== null
              ? { newer: { direction: "after", seq: lastSeq, lineage } }
              : {}),
            ...(range && lineage && lastSeq !== null && latestSeq !== null
              ? {
                  rangeContinuation:
                    lastSeq < Math.min(range.to, latestSeq) ? { from: lastSeq + 1, to: range.to, lineage } : null,
                }
              : {}),
          }
        : undefined;
      const excerptsTruncated =
        outputFormat === "summary" && projectedItems.some((item) => historyRecord(item)?.omitted === true);
      if (outputFormat === "summary") {
        const actions = buildHistorySummaryActions({
          sessionKey: displayKey,
          ...(page ? { page } : {}),
          ...(limit === undefined ? {} : { limit }),
          maxBytes,
          includeTools,
          includeReasoning: sanitizeOptions.includeReasoning,
          includeTurnInfo: sanitizeOptions.includeTurnInfo,
        });
        const payload = {
          sessionKey: displayKey,
          ...(publicChat ? { publicChat } : {}),
          ...(fencedHeader ? { fencedHeader } : {}),
          format: "summary" as const,
          excerptLimitChars: SESSIONS_HISTORY_SUMMARY_EXCERPT_CHARS,
          rows: hardened.items as HistorySummaryRow[],
          ...(page ? { page } : {}),
          actions,
          truncated: droppedMessages || contentTruncated || excerptsTruncated || hardened.hardCapped,
          droppedMessages: droppedMessages || hardened.hardCapped,
          contentTruncated,
          contentRedacted,
          excerptsTruncated,
          bytes: hardened.bytes,
        };
        return textResult(formatSummaryHistoryPayload(payload), payload);
      }
      const payload = {
        sessionKey: displayKey,
        ...(publicChat ? { publicChat: { agentId: publicChat.agentId, notice: publicChat.notice } } : {}),
        ...(strangersFenced ? { notice: UNTRUSTED_CHAT_NOTICE } : {}),
        messages: hardened.items,
        ...(page ? { page } : {}),
        truncated: droppedMessages || contentTruncated || hardened.hardCapped,
        droppedMessages: droppedMessages || hardened.hardCapped,
        contentTruncated,
        contentRedacted,
        bytes: hardened.bytes,
      };
      return outputFormat === "chat"
        ? textResult(formatChatHistoryPayload(payload, includeTools, fencedHeader), payload)
        : jsonResult(payload);
    },
  };
}
