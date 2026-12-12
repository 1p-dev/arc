/**
 * Cancels a session's outstanding `session_notice` endpoints when the session
 * is halted, moved to the Trash, deleted, or reset (T-1212). Best-effort and
 * never throws, mirroring `seat-keys/end.ts`: a failure is logged and the
 * expiry sweep and live POST guards still refuse delivery for halted, trashed,
 * or missing sessions.
 */

import { revokeSessionNoticeEndpoints, type WebhookRevokeReason } from "../infra/webhook-endpoints.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("run-notice");

export function cancelSessionRunNotices(
  sessionKey: string,
  reason: WebhookRevokeReason = "run_terminated",
  nowMs: number = Date.now(),
): number {
  const trimmed = sessionKey.trim();
  if (!trimmed) {
    return 0;
  }
  try {
    const count = revokeSessionNoticeEndpoints(trimmed, reason, nowMs);
    if (count > 0) {
      log.info(`evt=run-notice-cancelled session=${trimmed} count=${count} reason=${reason}`);
    }
    return count;
  } catch (error) {
    log.warn(`evt=run-notice-cancel-failed session=${trimmed} reason=${reason} error=${String(error)}`);
    return 0;
  }
}
