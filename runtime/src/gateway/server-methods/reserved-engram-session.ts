import { isRegisteredAgentId, resolveSessionAgentId } from "../../agents/agent-scope.js";
import { isAuthorizedAcpSession } from "../../agents/harness-permissions/index.js";
import type { PlayerOneConfig } from "../../config/types.player-one.js";
import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { isAcpSessionKey, isValidAgentId, normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { FALLBACK_AGENT_ID } from "../http-utils.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { loadSessionEntry } from "../session-utils.js";
import { readSessionKeyParam } from "./session-key-param.js";
import type { RespondFn } from "./types.js";

export const ENGRAM_SESSION_READ_ONLY_ERROR = "engram_session_read_only";

/**
 * The parameter each mutation names its session key with -- the PRIMARY name.
 * The two families disagree by design (`session_index.*` says `sessionKey`,
 * `trash.*` says `key`) and each accepts the other as an alias, so this guard
 * reads BOTH through `readSessionKeyParam`: a guard that reads one name while
 * the handler accepts two is a mutation that walks past the read-only policy.
 */
const RESERVED_ENGRAM_MUTATION_SESSION_KEY_PARAMS: Readonly<Record<string, string>> = {
  "chat.appendMessage": "sessionKey",
  "chat.deleteMessage": "sessionKey",
  "chat.fork": "sourceSessionKey",
  "chat.mode": "sessionKey",
  "chat.rewind": "sessionKey",
  "session_index.assignInitial": "sessionKey",
  "session_index.archive": "sessionKey",
  "session_index.delete": "sessionKey",
  "session_index.pin": "sessionKey",
  "session_index.purge": "sessionKey",
  "session_index.restore": "sessionKey",
  "session_index.setProject": "sessionKey",
  "session_index.unpin": "sessionKey",
  "session_index.unarchive": "sessionKey",
  "sessions.title.set": "sessionKey",
  "trash.cleanupAbsent": "key",
  "trash.move": "key",
  "trash.purge": "key",
  "trash.restore": "key",
};

function reservedMutationSessionKeys(method: string, requestParams: Record<string, unknown>): string[] {
  if (method === "chat.mode" && requestParams.action !== "set") {
    return [];
  }
  if (method.startsWith("trash.") && requestParams.type !== "chat") {
    return [];
  }
  if (method === "session_index.archiveMany" || method === "session_index.setProjects") {
    const values = requestParams.sessionKeys;
    if (!Array.isArray(values)) {
      return [];
    }
    return values
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim())
      .filter(Boolean);
  }
  const paramName = RESERVED_ENGRAM_MUTATION_SESSION_KEY_PARAMS[method];
  if (!paramName) {
    return [];
  }
  // `sourceSessionKey` (chat.fork) has no alias; the two interchangeable names
  // go through the shared reader so this guard and the handlers agree.
  const value =
    paramName === "sessionKey" || paramName === "key"
      ? readSessionKeyParam(requestParams, paramName)
      : requestParams[paramName];
  return typeof value === "string" && value.trim() ? [value.trim()] : [];
}

export function isReservedEngramSession(params: { sessionKey: string; config: PlayerOneConfig }): boolean {
  return isEngramAgentId(
    resolveSessionAgentId({
      sessionKey: params.sessionKey,
      config: params.config,
    }),
  );
}

/**
 * Keep coordinator-owned Engram transcripts inspectable but immutable through
 * the generic chat and session RPC surfaces.
 */
export function rejectReservedEngramSessionMutation(params: {
  sessionKey: string;
  config: PlayerOneConfig;
  respond: RespondFn;
}): boolean {
  if (!isReservedEngramSession(params)) {
    return false;
  }
  params.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, ENGRAM_SESSION_READ_ONLY_ERROR));
  return true;
}

/**
 * Apply the same read-only policy before plugin-registered chat and session
 * mutations run. These methods otherwise bypass the core handler guards.
 */
export function rejectReservedEngramGatewayMutation(params: {
  method: string;
  requestParams: Record<string, unknown>;
  loadConfig: () => PlayerOneConfig;
  respond: RespondFn;
}): boolean {
  const sessionKeys = reservedMutationSessionKeys(params.method, params.requestParams);
  if (sessionKeys.length === 0) {
    return false;
  }
  const config = params.loadConfig();
  for (const sessionKey of sessionKeys) {
    if (
      rejectReservedEngramSessionMutation({
        sessionKey,
        config,
        respond: params.respond,
      })
    ) {
      return true;
    }
  }
  return false;
}

/** Plugin chat append is an external mutation surface, so enforce the same
 * registered-agent admission as native chat.send before the plugin can create
 * Store or transcript state. */
export function rejectUnregisteredPluginChatAppend(params: {
  method: string;
  requestParams: Record<string, unknown>;
  loadConfig: () => PlayerOneConfig;
  respond: RespondFn;
}): boolean {
  if (params.method !== "chat.appendMessage") {
    return false;
  }
  const rawSessionKey = params.requestParams.sessionKey;
  if (typeof rawSessionKey !== "string" || !rawSessionKey.trim()) {
    return false;
  }
  const sessionKey = rawSessionKey.trim();
  if (sessionKey.toLowerCase().startsWith("agent:")) {
    const parsed = parseAgentSessionKey(sessionKey);
    const canonical = parsed ? `agent:${parsed.agentId}:${parsed.rest}` : undefined;
    if (!canonical || canonical !== sessionKey) {
      params.respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "chat.appendMessage noncanonical session key"),
      );
      return true;
    }
  }
  // Mirror the plugin append helper's storage namespace resolution. It accepts
  // agent:<id>:..., malformed agent:<id>, and bare agent ids; everything else
  // is legacy main-session syntax.
  const scopedMatch = /^agent:([^:]+)/.exec(sessionKey);
  const rawAgentId = scopedMatch?.[1] ?? (!sessionKey.includes(":") && !sessionKey.includes("/") ? sessionKey : "main");
  if (!isValidAgentId(rawAgentId)) {
    params.respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, "chat.appendMessage invalid session agent id"),
    );
    return true;
  }
  const agentId = normalizeAgentId(rawAgentId);
  if (rawAgentId !== agentId) {
    params.respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, "chat.appendMessage noncanonical agent id"),
    );
    return true;
  }
  const config = params.loadConfig();
  if (isEngramAgentId(agentId)) {
    params.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, ENGRAM_SESSION_READ_ONLY_ERROR));
    return true;
  }
  if (agentId === FALLBACK_AGENT_ID) {
    params.respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, "chat.appendMessage unavailable system agent"),
    );
    return true;
  }
  // ACP harness ids are a separate runtime authority, but append may only
  // target an already-created ACP session. It must never manufacture one.
  if (isAcpSessionKey(sessionKey)) {
    const loaded = loadSessionEntry(sessionKey);
    if (isAuthorizedAcpSession(loaded.canonicalKey, loaded.entry)) {
      return false;
    }
    params.respond(
      false,
      undefined,
      errorShape(ErrorCodes.INVALID_REQUEST, "chat.appendMessage unavailable ACP session"),
    );
    return true;
  }
  if (isRegisteredAgentId(config, agentId)) {
    return false;
  }
  params.respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, `chat.appendMessage unknown agent id "${agentId}"`),
  );
  return true;
}
