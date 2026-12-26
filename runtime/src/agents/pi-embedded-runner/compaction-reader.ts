import type { PlayerOneConfig } from "../../config/config.js";
import { sessionSandboxedOrUnknown } from "../sandbox/runtime-status.js";
import { sandboxedAccountRef, standInsInText, withStandInsInErrors } from "../tools/sandboxed-profile-ids.js";
import { runForSandboxedReader } from "../turn-use-scope.js";
import type { EmbeddedPiCompactResult } from "./types.js";

/**
 * Runs a compaction for whoever reads why it failed. In a sandboxed chat that text names no account, on the owner's own
 * `/compact` too, and an account id in it is its stand-in. Wording only: which account pays is decided as elsewhere.
 * Entered inside the lane's task, as the compaction's turn is: a lane runs its tasks outside the caller's scopes.
 */
export async function compactForReader(
  chat: { config?: PlayerOneConfig; sessionKey?: string; sessionId: string; agentDir?: string },
  compact: () => Promise<EmbeddedPiCompactResult>,
): Promise<EmbeddedPiCompactResult> {
  const { config, sessionKey, sessionId, agentDir } = chat;
  if (!sessionSandboxedOrUnknown({ cfg: config, sessionKey, sessionId })) {
    return await compact();
  }
  const result = await runForSandboxedReader(() => withStandInsInErrors(compact, { agentDir }), sandboxedAccountRef);
  return result.reason ? { ...result, reason: standInsInText(result.reason, { agentDir }) } : result;
}
