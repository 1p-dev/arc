import { Type } from "@sinclair/typebox";
import { type OpenClawConfig, loadConfig } from "../../config/config.js";
import { callGateway } from "../../gateway/call.js";
import { capArrayByJsonBytes } from "../../gateway/session-utils.fs.js";
import { jsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { truncateUtf16Safe } from "../../utils.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readStringParam } from "./common.js";
import {
  createSessionVisibilityGuard,
  createAgentToAgentPolicy,
  resolveEffectiveSessionToolsVisibility,
  resolveSessionReference,
  resolveSandboxedSessionToolContext,
  resolveVisibleSessionReference,
  stripToolMessages,
} from "./sessions-helpers.js";

const SessionsHistoryToolSchema = Type.Object({
  sessionKey: Type.String(),
  limit: Type.Optional(Type.Number({ minimum: 1 })),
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
  includeTools: Type.Optional(Type.Boolean()),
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
});

const SESSIONS_HISTORY_MAX_BYTES = 80 * 1024;
const SESSIONS_HISTORY_TEXT_MAX_CHARS = 100000;
// Per-turn agent run metadata carried on transcript messages (pi AssistantMessage
// fields). Stripped by default to keep recall output lean; returned when the
// caller sets includeTurnInfo.
const TURN_INFO_FIELDS = ["api", "provider", "model", "responseId", "stopReason", "errorMessage"];
type GatewayCaller = typeof callGateway;

type HistoryResolution =
  | {
      state: "summarised";
      compaction: { operationId: string; compactionEntryId: string };
    }
  | { state: "gone"; reason?: string }
  | { state: "unindexed"; reason?: string };

type HistorySanitizeOptions = {
  includeReasoning: boolean;
  includeTurnInfo: boolean;
};

function isReasoningBlock(block: unknown): boolean {
  if (!block || typeof block !== "object") {
    return false;
  }
  const type = (block as { type?: unknown }).type;
  return type === "thinking" || type === "redacted_thinking";
}

// sandbox policy handling is shared with sessions-list-tool via sessions-helpers.ts

function truncateHistoryText(text: string): {
  text: string;
  truncated: boolean;
  redacted: boolean;
} {
  // Redact credentials, API keys, tokens before returning session history.
  // Prevents sensitive data leakage via sessions_history tool (OC-07).
  const sanitized = redactSensitiveText(text);
  const redacted = sanitized !== text;
  if (sanitized.length <= SESSIONS_HISTORY_TEXT_MAX_CHARS) {
    return { text: sanitized, truncated: false, redacted };
  }
  const cut = truncateUtf16Safe(sanitized, SESSIONS_HISTORY_TEXT_MAX_CHARS);
  return { text: `${cut}\n…(truncated)…`, truncated: true, redacted };
}

function sanitizeHistoryContentBlock(block: unknown): {
  block: unknown;
  truncated: boolean;
  redacted: boolean;
} {
  if (!block || typeof block !== "object") {
    return { block, truncated: false, redacted: false };
  }
  const entry = { ...(block as Record<string, unknown>) };
  let truncated = false;
  let redacted = false;
  const type = typeof entry.type === "string" ? entry.type : "";
  if (typeof entry.text === "string") {
    const res = truncateHistoryText(entry.text);
    entry.text = res.text;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  }
  if (type === "thinking") {
    if (typeof entry.thinking === "string") {
      const res = truncateHistoryText(entry.thinking);
      entry.thinking = res.text;
      truncated ||= res.truncated;
      redacted ||= res.redacted;
    }
    // The encrypted signature can be extremely large and is not useful for history recall.
    if ("thinkingSignature" in entry) {
      delete entry.thinkingSignature;
      truncated = true;
    }
  }
  if (typeof entry.partialJson === "string") {
    const res = truncateHistoryText(entry.partialJson);
    entry.partialJson = res.text;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  }
  if (type === "image") {
    const data = typeof entry.data === "string" ? entry.data : undefined;
    const bytes = data ? data.length : undefined;
    if ("data" in entry) {
      delete entry.data;
      truncated = true;
    }
    entry.omitted = true;
    if (bytes !== undefined) {
      entry.bytes = bytes;
    }
  }
  return { block: entry, truncated, redacted };
}

function sanitizeHistoryMessage(
  message: unknown,
  opts: HistorySanitizeOptions,
): {
  message: unknown;
  truncated: boolean;
  redacted: boolean;
  drop: boolean;
} {
  if (!message || typeof message !== "object") {
    return { message, truncated: false, redacted: false, drop: false };
  }
  const entry = { ...(message as Record<string, unknown>) };
  let truncated = false;
  let redacted = false;
  let drop = false;
  // Tool result details often contain very large nested payloads.
  if ("details" in entry) {
    delete entry.details;
    truncated = true;
  }
  if (!opts.includeTurnInfo) {
    if ("usage" in entry) {
      delete entry.usage;
      truncated = true;
    }
    if ("cost" in entry) {
      delete entry.cost;
      truncated = true;
    }
    for (const field of TURN_INFO_FIELDS) {
      if (field in entry) {
        delete entry[field];
      }
    }
  } else {
    const meta =
      entry.__openclaw && typeof entry.__openclaw === "object" && !Array.isArray(entry.__openclaw)
        ? (entry.__openclaw as Record<string, unknown>)
        : undefined;
    if (Number.isSafeInteger(meta?.turnNo) && (meta?.turnNo as number) > 0) {
      entry.turnLabel = `Turn ${String(meta!.turnNo)}`;
    }
  }

  if (typeof entry.content === "string") {
    const res = truncateHistoryText(entry.content);
    entry.content = res.text;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  } else if (Array.isArray(entry.content)) {
    const blocks = opts.includeReasoning
      ? entry.content
      : entry.content.filter((block) => !isReasoningBlock(block));
    // A reasoning-only message has nothing left to show once its thinking
    // blocks are excluded; drop it rather than returning an empty shell.
    if (blocks.length === 0 && entry.content.length > 0) {
      drop = true;
    }
    const updated = blocks.map((block) => sanitizeHistoryContentBlock(block));
    entry.content = updated.map((item) => item.block);
    truncated ||= updated.some((item) => item.truncated);
    redacted ||= updated.some((item) => item.redacted);
  }
  if (typeof entry.text === "string") {
    const res = truncateHistoryText(entry.text);
    entry.text = res.text;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  }
  return { message: entry, truncated, redacted, drop };
}

function enforceSessionsHistoryHardCap(params: {
  items: unknown[];
  bytes: number;
  maxBytes: number;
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

  const placeholder = [
    {
      role: "assistant",
      content: "[sessions_history omitted: message too large]",
    },
  ];
  return { items: placeholder, bytes: jsonUtf8Bytes(placeholder), hardCapped: true };
}

function readAroundEntryParam(value: unknown): { entryId: string; ts?: number } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const entryId = typeof record.entryId === "string" ? record.entryId.trim() : "";
  const ts = record.ts;
  if (!entryId || (ts !== undefined && (!Number.isSafeInteger(ts) || (ts as number) < 0))) {
    return null;
  }
  return { entryId, ...(ts === undefined ? {} : { ts: ts as number }) };
}

function readTurnRangeParam(value: unknown): { from: number; to: number } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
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

function historyResolutionText(resolution: HistoryResolution): string {
  if (resolution.state === "summarised") {
    return `The requested history was summarised. Fetch report ${resolution.compaction.operationId} and navigate from ${resolution.compaction.compactionEntryId}.`;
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
  config?: OpenClawConfig;
  callGateway?: GatewayCaller;
}): AnyAgentTool {
  return {
    label: "Session History",
    name: "sessions_history",
    description:
      "Fetch a session tail, a window around one entry, or a numbered turn range. Tool calls/results, assistant reasoning, and per-turn agent metadata (model, token usage, stop reason) are omitted by default; set includeTools / includeReasoning / includeTurnInfo to return them.",
    parameters: SessionsHistoryToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const gatewayCall = opts?.callGateway ?? callGateway;
      const sessionKeyParam = readStringParam(params, "sessionKey", {
        required: true,
      });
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

      const a2aPolicy = createAgentToAgentPolicy(cfg, {
        requesterSandboxed: opts?.sandboxed === true,
      });
      const visibility = resolveEffectiveSessionToolsVisibility({
        cfg,
        sandboxed: opts?.sandboxed === true,
      });
      const visibilityGuard = await createSessionVisibilityGuard({
        action: "history",
        requesterSessionKey: effectiveRequesterKey,
        visibility,
        a2aPolicy,
      });
      const access = visibilityGuard.check(resolvedKey);
      if (!access.allowed) {
        return jsonResult({
          status: access.status,
          error: access.error,
        });
      }

      const hasAroundEntry = params.aroundEntry !== undefined;
      const hasTurnRange = params.turnRange !== undefined;
      if (hasAroundEntry && hasTurnRange) {
        return jsonResult({
          status: "error",
          error: "aroundEntry and turnRange are mutually exclusive",
        });
      }
      const aroundEntry = hasAroundEntry ? readAroundEntryParam(params.aroundEntry) : undefined;
      const turnRange = hasTurnRange ? readTurnRangeParam(params.turnRange) : undefined;
      if (hasAroundEntry && !aroundEntry) {
        return jsonResult({ status: "error", error: "aroundEntry is invalid" });
      }
      if (hasTurnRange && !turnRange) {
        return jsonResult({ status: "error", error: "turnRange is invalid" });
      }
      const locatorMode = Boolean(aroundEntry || turnRange);
      const limit =
        typeof params.limit === "number" && Number.isFinite(params.limit)
          ? Math.min(locatorMode ? 500 : 1000, Math.max(1, Math.floor(params.limit)))
          : undefined;
      const includeTools = Boolean(params.includeTools);
      const sanitizeOptions: HistorySanitizeOptions = {
        includeReasoning: Boolean(params.includeReasoning),
        includeTurnInfo: Boolean(params.includeTurnInfo),
      };
      const result = await gatewayCall<{
        messages: Array<unknown>;
        found?: boolean;
        resolution?: HistoryResolution;
      }>({
        method: locatorMode ? "chat.history.page" : "chat.history",
        params: locatorMode
          ? {
              sessionKey: resolvedKey,
              ...(limit === undefined ? {} : { limit }),
              ...(aroundEntry
                ? {
                    aroundEntryId: aroundEntry.entryId,
                    ...(aroundEntry.ts === undefined ? {} : { aroundTs: aroundEntry.ts }),
                  }
                : {}),
              ...(turnRange ? { turnRange } : {}),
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
      const rawMessages = Array.isArray(result?.messages) ? result.messages : [];
      const selectedMessages = includeTools ? rawMessages : stripToolMessages(rawMessages);
      const sanitizedMessages = selectedMessages
        .map((message) => sanitizeHistoryMessage(message, sanitizeOptions))
        .filter((entry) => !entry.drop);
      const contentTruncated = sanitizedMessages.some((entry) => entry.truncated);
      const contentRedacted = sanitizedMessages.some((entry) => entry.redacted);
      const cappedMessages = capArrayByJsonBytes(
        sanitizedMessages.map((entry) => entry.message),
        SESSIONS_HISTORY_MAX_BYTES,
      );
      // Byte-budget drops only: reasoning-only messages excluded by the
      // includeReasoning default are a selection choice, not truncation.
      const droppedMessages = cappedMessages.items.length < sanitizedMessages.length;
      const hardened = enforceSessionsHistoryHardCap({
        items: cappedMessages.items,
        bytes: cappedMessages.bytes,
        maxBytes: SESSIONS_HISTORY_MAX_BYTES,
      });
      return jsonResult({
        sessionKey: displayKey,
        messages: hardened.items,
        truncated: droppedMessages || contentTruncated || hardened.hardCapped,
        droppedMessages: droppedMessages || hardened.hardCapped,
        contentTruncated,
        contentRedacted,
        bytes: hardened.bytes,
      });
    },
  };
}
