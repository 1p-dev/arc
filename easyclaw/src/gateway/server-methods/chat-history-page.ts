import fs from "node:fs";
import path from "node:path";
import { readHistoryPage } from "../chat-history-index.js";
import {
  ErrorCodes,
  type ErrorShape,
  errorShape,
  formatValidationErrors,
  validateChatHistoryPageParams,
} from "../protocol/index.js";
import { loadSessionEntry, resolveSessionTranscriptCandidates } from "../session-utils.js";
import type { GatewayRequestHandlers } from "./types.js";

const DEFAULT_PAGE_LIMIT = 50;
const MAX_SESSION_RESOLUTION_ATTEMPTS = 3;

type ResolvedHistorySource = {
  sessionId: string;
  filePath: string;
  easySessionVersion?: number;
};

type HistorySourceErrorCode = "session_not_found" | "transcript_not_found";

type HistorySourceResolution =
  | { source: ResolvedHistorySource }
  | { error: HistorySourceErrorCode; message: string };

export type ChatHistoryPageParams = {
  sessionKey: string;
  limit?: number;
  before?: number;
  beforeLineage?: string;
  after?: number;
  afterSessionId?: string;
  afterLineage?: string;
  maxBytes?: number;
  aroundEntryId?: string;
  aroundTs?: number;
  turnRange?: { from: number; to: number };
};

export type ChatHistoryPagePayload = {
  sessionKey: string;
  sessionId: string;
  messages: ReturnType<typeof readHistoryPage>["messages"];
  hasMore: boolean;
  oldestSeq: number | null;
  totalCount: number;
  latestSeq: number;
  lineage: string | null;
  throughSeq: number;
  rev: string;
  resetRequired: boolean;
  easySessionVersion?: number;
  resetReason?: string;
  resolution?: ReturnType<typeof readHistoryPage>["resolution"];
  resolvedEntryId?: ReturnType<typeof readHistoryPage>["resolvedEntryId"];
};

export type ChatHistoryPageReadResult =
  | { ok: true; payload: ChatHistoryPagePayload }
  | { ok: false; error: ErrorShape };

function hasInvalidLocatorWindow(params: unknown): boolean {
  if (!params || typeof params !== "object" || Array.isArray(params)) return false;
  const record = params as Record<string, unknown>;
  if (
    record.aroundTs !== undefined &&
    (!Number.isSafeInteger(record.aroundTs) || (record.aroundTs as number) < 0)
  ) {
    return true;
  }
  if (record.turnRange === undefined) return false;
  if (
    !record.turnRange ||
    typeof record.turnRange !== "object" ||
    Array.isArray(record.turnRange)
  ) {
    return true;
  }
  const range = record.turnRange as Record<string, unknown>;
  return (
    !Number.isSafeInteger(range.from) ||
    !Number.isSafeInteger(range.to) ||
    (range.from as number) < 1 ||
    (range.to as number) < (range.from as number)
  );
}

function resolveHistorySource(sessionKey: string): HistorySourceResolution {
  const { storePath, entry } = loadSessionEntry(sessionKey);
  const sessionId = entry?.sessionId?.trim();
  if (!sessionId) {
    return { error: "session_not_found", message: `No session for ${sessionKey}` };
  }

  const filePath = resolveSessionTranscriptCandidates(
    sessionId,
    storePath,
    entry?.sessionFile,
  ).find((candidate) => fs.existsSync(candidate));
  if (!filePath) {
    return {
      error: "transcript_not_found",
      message: "Could not locate transcript file.",
    };
  }

  const rawEasySessionVersion = (entry as { easySessionVersion?: unknown } | undefined)
    ?.easySessionVersion;
  const easySessionVersion =
    typeof rawEasySessionVersion === "number" &&
    Number.isSafeInteger(rawEasySessionVersion) &&
    rawEasySessionVersion > 0
      ? rawEasySessionVersion
      : undefined;

  return {
    source: {
      sessionId,
      filePath: path.resolve(filePath),
      ...(easySessionVersion !== undefined ? { easySessionVersion } : {}),
    },
  };
}

function isSameHistorySource(left: ResolvedHistorySource, right: ResolvedHistorySource): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.filePath === right.filePath &&
    left.easySessionVersion === right.easySessionVersion
  );
}

function sourceErrorShape(
  resolution: Exclude<HistorySourceResolution, { source: ResolvedHistorySource }>,
): ErrorShape {
  return errorShape(ErrorCodes.INVALID_REQUEST, resolution.message, {
    details: { reason: resolution.error },
  });
}

/** Read one stable bounded page without yielding the gateway event loop. */
export function readChatHistoryPage({
  sessionKey,
  limit = DEFAULT_PAGE_LIMIT,
  before,
  beforeLineage,
  after,
  afterSessionId,
  afterLineage,
  maxBytes,
  aroundEntryId,
  aroundTs,
  turnRange,
}: ChatHistoryPageParams): ChatHistoryPageReadResult {
  let lastResolutionError:
    | Exclude<HistorySourceResolution, { source: ResolvedHistorySource }>
    | undefined;
  let sourceChangedDuringRead = false;

  for (let attempt = 0; attempt < MAX_SESSION_RESOLUTION_ATTEMPTS; attempt += 1) {
    const resolved = resolveHistorySource(sessionKey);
    if (!("source" in resolved)) {
      lastResolutionError = resolved;
      continue;
    }

    const source = resolved.source;
    const sessionChanged = afterSessionId !== undefined && afterSessionId !== source.sessionId;
    let page: ReturnType<typeof readHistoryPage>;
    try {
      page = readHistoryPage(
        source.sessionId,
        source.filePath,
        sessionChanged
          ? {
              limit,
              sessionKey,
              after: Number.MAX_SAFE_INTEGER,
              ...(source.easySessionVersion !== undefined
                ? { easySessionVersion: source.easySessionVersion }
                : {}),
            }
          : {
              limit,
              sessionKey,
              ...(before !== undefined ? { before } : {}),
              ...(beforeLineage !== undefined ? { beforeLineage } : {}),
              ...(after !== undefined ? { after } : {}),
              ...(afterLineage !== undefined ? { afterLineage } : {}),
              ...(maxBytes !== undefined ? { maxBytes } : {}),
              ...(aroundEntryId !== undefined ? { aroundEntryId } : {}),
              ...(aroundTs !== undefined ? { aroundTs } : {}),
              ...(turnRange !== undefined ? { turnRange } : {}),
              ...(source.easySessionVersion !== undefined
                ? { easySessionVersion: source.easySessionVersion }
                : {}),
            },
      );
    } catch (error) {
      const confirmedAfterError = resolveHistorySource(sessionKey);
      if (
        "source" in confirmedAfterError &&
        isSameHistorySource(source, confirmedAfterError.source)
      ) {
        throw error;
      }
      if (!("source" in confirmedAfterError)) {
        lastResolutionError = confirmedAfterError;
      }
      sourceChangedDuringRead = true;
      continue;
    }

    // A session key can be repointed while its page is being read. Never
    // return content until both identifiers still resolve to the same file.
    const confirmed = resolveHistorySource(sessionKey);
    if (!("source" in confirmed)) {
      lastResolutionError = confirmed;
      sourceChangedDuringRead = true;
      continue;
    }
    if (!isSameHistorySource(source, confirmed.source)) {
      sourceChangedDuringRead = true;
      continue;
    }

    return {
      ok: true,
      payload: {
        sessionKey,
        sessionId: source.sessionId,
        messages: page.messages,
        hasMore: page.hasMore,
        oldestSeq: page.oldestSeq,
        totalCount: page.totalCount,
        latestSeq: page.latestSeq,
        lineage: page.lineage,
        throughSeq: page.throughSeq,
        rev: page.rev,
        resetRequired: sessionChanged || page.resetRequired,
        ...(page.resolution ? { resolution: page.resolution } : {}),
        ...(page.resolvedEntryId ? { resolvedEntryId: page.resolvedEntryId } : {}),
        ...(source.easySessionVersion !== undefined
          ? { easySessionVersion: source.easySessionVersion }
          : page.easySessionVersion !== undefined
            ? { easySessionVersion: page.easySessionVersion }
            : {}),
        ...(sessionChanged
          ? { resetReason: "session_changed" }
          : page.resetReason
            ? { resetReason: page.resetReason }
            : {}),
      },
    };
  }

  if (!sourceChangedDuringRead && lastResolutionError) {
    return { ok: false, error: sourceErrorShape(lastResolutionError) };
  }

  return {
    ok: false,
    error: errorShape(ErrorCodes.UNAVAILABLE, "Session changed while reading history; retry.", {
      retryable: true,
      details: { reason: "session_changed_during_read" },
    }),
  };
}

export const chatHistoryPageHandlers: GatewayRequestHandlers = {
  "chat.history.page": async ({ params, respond }) => {
    const schemaValid = validateChatHistoryPageParams(params);
    if (!schemaValid || hasInvalidLocatorWindow(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.history.page params: ${
            schemaValid
              ? "invalid locator window"
              : formatValidationErrors(validateChatHistoryPageParams.errors)
          }`,
        ),
      );
      return;
    }

    const result = readChatHistoryPage(params as ChatHistoryPageParams);
    if (!result.ok) {
      respond(false, undefined, result.error);
      return;
    }
    respond(true, result.payload);
  },
};
