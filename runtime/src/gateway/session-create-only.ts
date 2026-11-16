import { ErrorCodes, errorShape } from "./protocol/schema/error-codes.js";
import type { ErrorShape } from "./protocol/schema/types.js";

/**
 * The refusal of a create-only write (`failIfExists` on `sessions.patch` and
 * `sessions.create`) whose key already has a row. Its `details.reason` tells a
 * caller this refusal from any other, so a spawn that is refused here knows
 * the row under its key is not its own and leaves it alone.
 */
export const SESSION_EXISTS_REASON = "session_exists";

export function sessionExistsRefusal(sessionKey: string): ErrorShape {
  return errorShape(ErrorCodes.INVALID_REQUEST, `session already exists: ${sessionKey}`, {
    details: { reason: SESSION_EXISTS_REASON },
  });
}

/** Whether a thrown gateway error is the create-only refusal above. */
export function isSessionExistsRefusal(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const details = (err as { details?: unknown }).details;
  return (
    typeof details === "object" &&
    details !== null &&
    (details as { reason?: unknown }).reason === SESSION_EXISTS_REASON
  );
}
