import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { RespondFn } from "./types.js";

export const ENGRAM_SESSION_READ_ONLY_ERROR = "engram_session_read_only";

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
