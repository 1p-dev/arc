import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { loadConfig } from "../config/config.js";
import { isA2aSessionKeyShape } from "./session-key-utils.js";
import { isTeamExcludedSessionKey } from "./session-lineage.js";

/**
 * Which chats are brought into an arc, and which sessions may manage one: the
 * operator's `arc.move` and an attach (`teammate action=place`) ask the same.
 */

/** Why the session a chat would go under may not manage a chat of the operator's. */
export function closedManager(underKey: string | undefined): string | undefined {
  if (!underKey) {
    return undefined;
  }
  if (isA2aSessionKeyShape(underKey)) {
    return "The division is led by a chat another instance opened, which cannot manage a chat of yours.";
  }
  if (resolveSandboxRuntimeStatus({ cfg: loadConfig(), sessionKey: underKey }).sandboxed) {
    return "The division is led by a sandboxed session, which cannot manage a chat outside its sandbox.";
  }
  return undefined;
}

/** Why a chat is not one to bring into an arc, when it is not. */
export function notAdoptable(sessionKey: string): string | undefined {
  if (isTeamExcludedSessionKey(sessionKey)) {
    return "A scheduled run, a flow's run or a chat an app opened on the API is not brought into an arc.";
  }
  if (isA2aSessionKeyShape(sessionKey)) {
    return "A chat another instance opened is not brought into an arc.";
  }
  if (resolveSandboxRuntimeStatus({ cfg: loadConfig(), sessionKey }).sandboxed) {
    return "A sandboxed chat is not brought into an arc.";
  }
  return undefined;
}
