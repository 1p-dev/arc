import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { loadConfig } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { onSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import { authorizeHttpGatewayConnect, type ResolvedGatewayAuth } from "./auth.js";
import { readHistoryPage } from "./chat-history-index.js";
import { stripEnvelopeFromMessage } from "./chat-sanitize.js";
import {
  sendGatewayAuthFailure,
  sendInvalidRequest,
  sendJson,
  sendMethodNotAllowed,
  setSseHeaders,
} from "./http-common.js";
import { getBearerToken, getHeader } from "./http-utils.js";
import {
  attachOpenClawTranscriptMeta,
  resolveGatewaySessionStoreTarget,
  resolveSessionTranscriptCandidates,
} from "./session-utils.js";

const MAX_SESSION_HISTORY_LIMIT = 1000;

function resolveSessionHistoryPath(req: IncomingMessage): string | null {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const match = url.pathname.match(/^\/sessions\/([^/]+)\/history$/);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1] ?? "").trim() || null;
  } catch {
    return "";
  }
}

function shouldStreamSse(req: IncomingMessage): boolean {
  const accept = getHeader(req, "accept")?.toLowerCase() ?? "";
  return accept.includes("text/event-stream");
}

function getRequestUrl(req: IncomingMessage): URL {
  return new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
}

function resolveLimit(req: IncomingMessage): number | undefined {
  const raw = getRequestUrl(req).searchParams.get("limit");
  if (raw == null || raw.trim() === "") {
    return undefined;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 1) {
    return 1;
  }
  return Math.min(MAX_SESSION_HISTORY_LIMIT, Math.max(1, value));
}

function resolveCursor(req: IncomingMessage): string | undefined {
  const raw = getRequestUrl(req).searchParams.get("cursor");
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

type PaginatedSessionHistory = {
  items: unknown[];
  messages: unknown[];
  nextCursor?: string;
  hasMore: boolean;
};

function resolveCursorSeq(cursor: string | undefined): number | undefined {
  if (!cursor) {
    return undefined;
  }
  const normalized = cursor.startsWith("seq:") ? cursor.slice(4) : cursor;
  const value = Number.parseInt(normalized, 10);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function paginateSessionMessages(
  sessionId: string,
  transcriptPath: string | undefined,
  limit: number,
  cursor: string | undefined,
): PaginatedSessionHistory {
  if (!transcriptPath) {
    return { items: [], messages: [], hasMore: false };
  }
  const before = resolveCursorSeq(cursor);
  const page = readHistoryPage(sessionId, transcriptPath, {
    limit,
    ...(before === undefined ? {} : { before }),
  });
  return {
    items: page.messages,
    messages: page.messages,
    hasMore: page.hasMore,
    ...(page.hasMore && page.oldestSeq !== null ? { nextCursor: String(page.oldestSeq) } : {}),
  };
}

function canonicalizePath(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  const resolved = path.resolve(trimmed);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function sseWrite(res: ServerResponse, event: string, payload: unknown): void {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

export async function handleSessionHistoryHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    auth: ResolvedGatewayAuth;
    trustedProxies?: string[];
    allowRealIpFallback?: boolean;
    rateLimiter?: AuthRateLimiter;
  },
): Promise<boolean> {
  const sessionKey = resolveSessionHistoryPath(req);
  if (sessionKey === null) {
    return false;
  }
  if (!sessionKey) {
    sendInvalidRequest(res, "invalid session key");
    return true;
  }
  if (req.method !== "GET") {
    sendMethodNotAllowed(res, "GET");
    return true;
  }

  const cfg = loadConfig();
  const token = getBearerToken(req);
  const authResult = await authorizeHttpGatewayConnect({
    auth: opts.auth,
    connectAuth: token ? { token, password: token } : null,
    req,
    trustedProxies: opts.trustedProxies ?? cfg.gateway?.trustedProxies,
    allowRealIpFallback: opts.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
    rateLimiter: opts.rateLimiter,
  });
  if (!authResult.ok) {
    sendGatewayAuthFailure(res, authResult);
    return true;
  }

  const target = resolveGatewaySessionStoreTarget({ cfg, key: sessionKey });
  const entry = target.storeKeys
    .map((key) => SessionStore.get(target.storePath, key))
    .find(Boolean);
  if (!entry?.sessionId) {
    sendJson(res, 404, {
      ok: false,
      error: {
        type: "not_found",
        message: `Session not found: ${sessionKey}`,
      },
    });
    return true;
  }
  const requestedLimit = resolveLimit(req);
  const limit = requestedLimit ?? MAX_SESSION_HISTORY_LIMIT;
  const cursor = resolveCursor(req);
  const resolveTranscriptPath = () =>
    resolveSessionTranscriptCandidates(
      entry.sessionId,
      target.storePath,
      entry.sessionFile,
      target.agentId,
    ).find((candidate) => fs.existsSync(candidate));
  const readCurrentHistory = () =>
    paginateSessionMessages(entry.sessionId, resolveTranscriptPath(), limit, cursor);
  const history = readCurrentHistory();

  const transcriptCandidates = new Set(
    resolveSessionTranscriptCandidates(
      entry.sessionId,
      target.storePath,
      entry.sessionFile,
      target.agentId,
    )
      .map((candidate) => canonicalizePath(candidate))
      .filter((candidate): candidate is string => typeof candidate === "string"),
  );

  if (!shouldStreamSse(req)) {
    sendJson(res, 200, {
      sessionKey: target.canonicalKey,
      ...history,
    });
    return true;
  }

  let sentHistory = history;
  setSseHeaders(res);
  res.write("retry: 1000\n\n");
  sseWrite(res, "history", {
    sessionKey: target.canonicalKey,
    ...sentHistory,
  });

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(": keepalive\n\n");
    }
  }, 15_000);

  const unsubscribe = onSessionTranscriptUpdate((update) => {
    if (res.writableEnded) {
      return;
    }
    const updatePath = canonicalizePath(update.sessionFile);
    if (!updatePath || !transcriptCandidates.has(updatePath)) {
      return;
    }
    if (
      update.message !== undefined &&
      typeof update.messageId === "string" &&
      update.messageId.trim()
    ) {
      const messageSeq =
        typeof update.messageSeq === "number" &&
        Number.isSafeInteger(update.messageSeq) &&
        update.messageSeq > 0
          ? update.messageSeq
          : undefined;
      const nextMessage = attachOpenClawTranscriptMeta(stripEnvelopeFromMessage(update.message), {
        ...(typeof update.messageId === "string" ? { id: update.messageId } : {}),
        ...(messageSeq === undefined ? {} : { seq: messageSeq }),
      });
      if (requestedLimit === undefined && cursor === undefined) {
        sseWrite(res, "message", {
          sessionKey: target.canonicalKey,
          message: nextMessage,
          ...(typeof update.messageId === "string" ? { messageId: update.messageId } : {}),
          ...(messageSeq === undefined ? {} : { messageSeq }),
        });
        return;
      }
    }
    sentHistory = readCurrentHistory();
    sseWrite(res, "history", {
      sessionKey: target.canonicalKey,
      ...sentHistory,
    });
  });

  const cleanup = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("finish", cleanup);
  return true;
}
