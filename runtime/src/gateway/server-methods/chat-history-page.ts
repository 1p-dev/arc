import fs from "node:fs";
import path from "node:path";
import { upgradeLegacySessionVersion } from "../../sessions/legacy-session-version.js";
import {
  type HistoryPageOptions,
  missingHistoryRev,
  readHistoryPage,
  readHistoryPageAsync,
} from "../chat-history-index.js";
import { findDamagedChatTranscript } from "../damaged-chat-history.js";
import { damagedChatOf } from "../damaged-chat-refusal.js";
import { filterMessagesForClient } from "../owner-failure-visibility.js";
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
  playerOneSessionVersion?: number;
};

type HistorySourceErrorCode = "session_not_found" | "transcript_not_found";

type HistorySourceFailure = {
  error: HistorySourceErrorCode;
  message: string;
  /** Present for `transcript_not_found`: the session is real, its file is not. */
  sessionId?: string;
  playerOneSessionVersion?: number;
};

type HistorySourceResolution = { source: ResolvedHistorySource } | HistorySourceFailure;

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
  /** In-process only (the inbox thread reader); not a wire parameter. See `HistoryPageOptions`. */
  aroundClientMessageId?: string;
  notBeforeTs?: number;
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
  playerOneSessionVersion?: number;
  resetReason?: string;
  resolution?: ReturnType<typeof readHistoryPage>["resolution"];
  resolvedEntryId?: ReturnType<typeof readHistoryPage>["resolvedEntryId"];
};

export type ChatHistoryPageReadResult =
  | { ok: true; payload: ChatHistoryPagePayload }
  | { ok: false; error: ErrorShape };

function hasInvalidLocatorWindow(params: unknown): boolean {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return false;
  }
  const record = params as Record<string, unknown>;
  if (record.aroundTs !== undefined && (!Number.isSafeInteger(record.aroundTs) || (record.aroundTs as number) < 0)) {
    return true;
  }
  if (record.turnRange === undefined) {
    return false;
  }
  if (!record.turnRange || typeof record.turnRange !== "object" || Array.isArray(record.turnRange)) {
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
  const loaded = loadSessionEntry(sessionKey);
  if (damagedChatOf(loaded)) {
    const source = findDamagedChatTranscript(loaded.storePath, loaded.canonicalKey);
    return source ? { source } : { error: "session_not_found", message: `No session for ${loaded.canonicalKey}` };
  }
  const { storePath, entry, canonicalKey } = loaded;
  // A legacy chat read here is upgraded to the current Player One session version
  // first, so this very page is read, and its index rebuilt, at that version
  // (sessions/legacy-session-version.ts).
  upgradeLegacySessionVersion({ entry, storePath, sessionKey: canonicalKey ?? sessionKey });
  const sessionId = entry?.sessionId?.trim();
  if (!sessionId) {
    return { error: "session_not_found", message: `No session for ${sessionKey}` };
  }

  const rawPlayerOneSessionVersion = (entry as { playerOneSessionVersion?: unknown } | undefined)
    ?.playerOneSessionVersion;
  const playerOneSessionVersion =
    typeof rawPlayerOneSessionVersion === "number" &&
    Number.isSafeInteger(rawPlayerOneSessionVersion) &&
    rawPlayerOneSessionVersion > 0
      ? rawPlayerOneSessionVersion
      : undefined;

  const filePath = resolveSessionTranscriptCandidates(sessionId, storePath, entry?.sessionFile).find((candidate) =>
    fs.existsSync(candidate),
  );
  if (!filePath) {
    // The session is real; its transcript is not written yet. Carry the id so
    // the caller can answer an empty page for it rather than a refusal.
    return {
      error: "transcript_not_found",
      message: "Could not locate transcript file.",
      sessionId,
      ...(playerOneSessionVersion !== undefined ? { playerOneSessionVersion } : {}),
    };
  }

  return {
    source: {
      sessionId,
      filePath: path.resolve(filePath),
      ...(playerOneSessionVersion !== undefined ? { playerOneSessionVersion } : {}),
    },
  };
}

function isSameHistorySource(left: ResolvedHistorySource, right: ResolvedHistorySource): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.filePath === right.filePath &&
    left.playerOneSessionVersion === right.playerOneSessionVersion
  );
}

function sourceErrorShape(resolution: HistorySourceFailure): ErrorShape {
  return errorShape(ErrorCodes.INVALID_REQUEST, resolution.message, {
    details: { reason: resolution.error },
  });
}

/**
 * The page of a session that exists and has written nothing.
 *
 * A transcript file does not appear until the first assistant reply lands, so
 * every freshly created chat spends its opening moments with a session row and
 * no file (new-chat transcript deferral; see `docs/technical/runtime/sessions.md`).
 * Reading one used to answer `INVALID_REQUEST: Could not locate transcript file.` --
 * four of them in the v0.3.193 shakedown, plus the `sessions.messages.open`
 * calls that read through this same function -- for the ordinary act of opening
 * a new chat.
 *
 * The HTTP reader already answers this as an empty page
 * (`sessions-history-http.ts`), so the refusal was two readers of one fact
 * disagreeing rather than a contract. The revision comes from the one owner
 * both readers share: the indexer compares the two for equality, and two
 * spellings of "no transcript" made every such session re-read forever (#522).
 */
function emptyHistoryPage(sessionKey: string, resolution: HistorySourceFailure & { sessionId: string }) {
  return {
    sessionKey,
    sessionId: resolution.sessionId,
    messages: [],
    hasMore: false,
    oldestSeq: null,
    totalCount: 0,
    latestSeq: 0,
    lineage: null,
    throughSeq: 0,
    rev: missingHistoryRev(resolution.sessionId),
    resetRequired: false,
    ...(resolution.playerOneSessionVersion !== undefined
      ? { playerOneSessionVersion: resolution.playerOneSessionVersion }
      : {}),
  } satisfies ChatHistoryPagePayload;
}

function buildHistoryPageOptions(
  source: ResolvedHistorySource,
  params: ChatHistoryPageParams,
  limit: number,
  sessionChanged: boolean,
): HistoryPageOptions {
  if (sessionChanged) {
    return {
      limit,
      sessionKey: params.sessionKey,
      after: Number.MAX_SAFE_INTEGER,
      ...(source.playerOneSessionVersion !== undefined
        ? { playerOneSessionVersion: source.playerOneSessionVersion }
        : {}),
    };
  }
  return {
    limit,
    sessionKey: params.sessionKey,
    ...(params.before !== undefined ? { before: params.before } : {}),
    ...(params.beforeLineage !== undefined ? { beforeLineage: params.beforeLineage } : {}),
    ...(params.after !== undefined ? { after: params.after } : {}),
    ...(params.afterLineage !== undefined ? { afterLineage: params.afterLineage } : {}),
    ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
    ...(params.aroundEntryId !== undefined ? { aroundEntryId: params.aroundEntryId } : {}),
    ...(params.aroundTs !== undefined ? { aroundTs: params.aroundTs } : {}),
    ...(params.aroundClientMessageId !== undefined ? { aroundClientMessageId: params.aroundClientMessageId } : {}),
    ...(params.notBeforeTs !== undefined ? { notBeforeTs: params.notBeforeTs } : {}),
    ...(params.turnRange !== undefined ? { turnRange: params.turnRange } : {}),
    ...(source.playerOneSessionVersion !== undefined
      ? { playerOneSessionVersion: source.playerOneSessionVersion }
      : {}),
  };
}

function toChatHistoryPageResult(
  sessionKey: string,
  source: ResolvedHistorySource,
  page: ReturnType<typeof readHistoryPage>,
  sessionChanged: boolean,
): ChatHistoryPageReadResult {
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
      ...(source.playerOneSessionVersion !== undefined
        ? { playerOneSessionVersion: source.playerOneSessionVersion }
        : page.playerOneSessionVersion !== undefined
          ? { playerOneSessionVersion: page.playerOneSessionVersion }
          : {}),
      ...(sessionChanged
        ? { resetReason: "session_changed" }
        : page.resetReason
          ? { resetReason: page.resetReason }
          : {}),
    },
  };
}

function finalizeFailedChatHistoryPageRead(
  sessionKey: string,
  sourceChangedDuringRead: boolean,
  lastResolutionError: HistorySourceFailure | undefined,
): ChatHistoryPageReadResult {
  if (!sourceChangedDuringRead && lastResolutionError) {
    if (lastResolutionError.error === "transcript_not_found" && lastResolutionError.sessionId) {
      return {
        ok: true,
        payload: emptyHistoryPage(sessionKey, {
          ...lastResolutionError,
          sessionId: lastResolutionError.sessionId,
        }),
      };
    }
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

/** Read one stable bounded page without yielding the runtime event loop. */
export function readChatHistoryPage(params: ChatHistoryPageParams): ChatHistoryPageReadResult {
  const { sessionKey, limit = DEFAULT_PAGE_LIMIT, afterSessionId } = params;
  let lastResolutionError: HistorySourceFailure | undefined;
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
        buildHistoryPageOptions(source, params, limit, sessionChanged),
      );
    } catch (error) {
      const confirmedAfterError = resolveHistorySource(sessionKey);
      if ("source" in confirmedAfterError && isSameHistorySource(source, confirmedAfterError.source)) {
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

    return toChatHistoryPageResult(sessionKey, source, page, sessionChanged);
  }

  return finalizeFailedChatHistoryPageRead(sessionKey, sourceChangedDuringRead, lastResolutionError);
}

/** Non-blocking counterpart to `readChatHistoryPage` for async gateway handlers. */
export async function readChatHistoryPageAsync(params: ChatHistoryPageParams): Promise<ChatHistoryPageReadResult> {
  const { sessionKey, limit = DEFAULT_PAGE_LIMIT, afterSessionId } = params;
  let lastResolutionError: HistorySourceFailure | undefined;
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
      page = await readHistoryPageAsync(
        source.sessionId,
        source.filePath,
        buildHistoryPageOptions(source, params, limit, sessionChanged),
      );
    } catch (error) {
      const confirmedAfterError = resolveHistorySource(sessionKey);
      if ("source" in confirmedAfterError && isSameHistorySource(source, confirmedAfterError.source)) {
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

    return toChatHistoryPageResult(sessionKey, source, page, sessionChanged);
  }

  return finalizeFailedChatHistoryPageRead(sessionKey, sourceChangedDuringRead, lastResolutionError);
}

export const chatHistoryPageHandlers: GatewayRequestHandlers = {
  "chat.history.page": async ({ params, respond, client }) => {
    const schemaValid = validateChatHistoryPageParams(params);
    if (!schemaValid || hasInvalidLocatorWindow(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid chat.history.page params: ${
            schemaValid ? "invalid locator window" : formatValidationErrors(validateChatHistoryPageParams.errors)
          }`,
        ),
      );
      return;
    }

    const result = await readChatHistoryPageAsync(params as ChatHistoryPageParams);
    if (!result.ok) {
      respond(false, undefined, result.error);
      return;
    }
    const messages = filterMessagesForClient(result.payload.messages, client);
    respond(true, messages === result.payload.messages ? result.payload : { ...result.payload, messages });
  },
};
