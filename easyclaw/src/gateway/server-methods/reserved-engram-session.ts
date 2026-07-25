import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { RespondFn } from "./types.js";

export const ENGRAM_SESSION_READ_ONLY_ERROR = "engram_session_read_only";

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
  "session_index.setTitle": "sessionKey",
  "session_index.unpin": "sessionKey",
  "session_index.unarchive": "sessionKey",
  "trash.cleanupAbsent": "key",
  "trash.move": "key",
  "trash.purge": "key",
  "trash.restore": "key",
};

function reservedMutationSessionKey(
  method: string,
  requestParams: Record<string, unknown>,
): string | undefined {
  if (method === "chat.mode" && requestParams.action !== "set") return undefined;
  if (method.startsWith("trash.") && requestParams.type !== "chat") return undefined;
  const paramName = RESERVED_ENGRAM_MUTATION_SESSION_KEY_PARAMS[method];
  if (!paramName) return undefined;
  const value = requestParams[paramName];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function isReservedEngramSession(params: {
  sessionKey: string;
  config: OpenClawConfig;
}): boolean {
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
  config: OpenClawConfig;
  respond: RespondFn;
}): boolean {
  if (!isReservedEngramSession(params)) {
    return false;
  }
  params.respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, ENGRAM_SESSION_READ_ONLY_ERROR),
  );
  return true;
}

/**
 * Apply the same read-only policy before plugin-registered chat and session
 * mutations run. These methods otherwise bypass the core handler guards.
 */
export function rejectReservedEngramGatewayMutation(params: {
  method: string;
  requestParams: Record<string, unknown>;
  loadConfig: () => OpenClawConfig;
  respond: RespondFn;
}): boolean {
  const sessionKey = reservedMutationSessionKey(params.method, params.requestParams);
  if (!sessionKey) return false;
  return rejectReservedEngramSessionMutation({
    sessionKey,
    config: params.loadConfig(),
    respond: params.respond,
  });
}
